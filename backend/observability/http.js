// Express 侧接入：请求上下文 + 服务端 span + 访问日志 + 全局错误现场。
//
// 必须挂在最前面（express.json 之前），这样：
//   1. body 解析失败（超大 body / 非法 JSON）也能拿到 traceId 并落 incident；
//   2. 所有下游 controller 都在同一个上下文里，日志自动带 requestId/traceId。

import crypto from 'node:crypto';
import { runWithContext, setContext, ctx } from './context.js';
import { startSpan, parseTraceparent, describeError, SPAN_KIND, STATUS_CODE } from './trace.js';
import { logger } from './logger.js';
import { redactBody, redactHeaders, redactValue, summarizeText } from './redact.js';
import { dumpIncident, startFlight } from './flight.js';

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  return req.socket?.remoteAddress || null;
}

/** 噪声请求不打访问日志（健康检查、静态资源、SW） */
function isNoise(req) {
  const p = req.path || '';
  if (p === '/healthz' || p === '/api/health') return true;
  if (p === '/sw.js' || p === '/manifest.webmanifest') return true;
  return false;
}

export function requestContextMiddleware() {
  return function obsRequestContext(req, res, next) {
    const remote = parseTraceparent(req.headers.traceparent);
    const incomingRequestId =
      (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].slice(0, 64)) || null;
    const requestId = incomingRequestId || crypto.randomBytes(8).toString('hex');

    const span = startSpan(`${req.method} ${req.path}`, {
      kind: SPAN_KIND.SERVER,
      remoteParent: remote,
      attributes: {
        'http.request.method': req.method,
        'url.path': req.path,
        'url.query': redactValue(req.query || {}, { maxLen: 200, maxDepth: 2 }),
        'server.address': req.headers.host || '',
        'user_agent.original': String(req.headers['user-agent'] || '').slice(0, 200),
        'client.address': clientIp(req) || '',
        'xsolve.request_id': requestId,
      },
    });

    // 回传关联键：前端报错时把 x-trace-id 报给后端，就能直接定位到这次的完整现场
    try {
      res.setHeader('x-trace-id', span.traceId);
      res.setHeader('x-request-id', requestId);
    } catch { /* headers 已发送时忽略 */ }

    const startedAt = Date.now();
    runWithContext(
      {
        requestId,
        traceId: span.traceId,
        spanId: span.spanId,
        span,
        route: `${req.method} ${req.path}`,
        clientIp: clientIp(req),
      },
      () => {
        // 懒摘要：只在出错时才真的计算 body 摘要（正常请求不付这个成本）
        req.obsBodySummary = () => {
          try {
            return redactBody(req.body, { maxLen: 300 });
          } catch {
            return '(body 摘要失败)';
          }
        };
        req.obsHeaderSummary = () => redactHeaders(req.headers);

        const flight = startFlight({ label: `${req.method} ${req.path}` });
        flight.record('request', {
          method: req.method,
          path: req.path,
          query: redactValue(req.query || {}, { maxLen: 200, maxDepth: 2 }),
          ip: clientIp(req),
          ua: String(req.headers['user-agent'] || '').slice(0, 120),
          traceparent: req.headers.traceparent || null,
          body: req.obsBodySummary(),
        });

        let finished = false;
        const finalize = (aborted) => {
          if (finished) return;
          finished = true;
          const durationMs = Date.now() - startedAt;
          const status = res.statusCode;
          span.setAttribute('http.response.status_code', status);
          span.setAttribute('xsolve.duration_ms', durationMs);
          const setCookie = res.getHeader('content-length');
          if (setCookie) span.setAttribute('http.response.body.size', Number(setCookie) || 0);
          if (aborted) {
            span.setStatus(STATUS_CODE.ERROR, 'client aborted');
            span.setAttribute('xsolve.client_aborted', true);
          } else if (status >= 500) {
            span.setStatus(STATUS_CODE.ERROR, `HTTP ${status}`);
          } else {
            span.setStatus(STATUS_CODE.OK);
          }
          span.end();

          if (aborted) {
            flight.record('client_abort', { status, duration_ms: durationMs });
          }
          if (!isNoise(req)) {
            const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info';
            logger[level]('http_request', {
              method: req.method,
              path: req.path,
              status,
              duration_ms: durationMs,
              ...(aborted ? { aborted: true } : {}),
            });
          }
        };

        res.on('finish', () => finalize(false));
        res.on('close', () => finalize(!res.writableEnded));

        try {
          next();
        } catch (e) {
          next(e);
        }
      },
    );
  };
}

/**
 * 全局错误处理（必须 4 个参数，Express 靠 arity 识别）。
 * 出错即 dump 现场；响应里带上 traceId，前端可以直接报给后端排查。
 */
export function errorMiddleware() {
  return function obsErrorHandler(err, req, res, _next) {
    const c = ctx();
    const status = err.status || err.statusCode || 500;
    try {
      const flight = c.flight;
      if (flight) {
        flight.record('error', { err, status, path: req.path });
        // 出错才补记完整 header（平时不落，避免把 Cookie 之类长期留档）
        flight.record('request_headers', req.obsHeaderSummary ? req.obsHeaderSummary() : null);
      }
    } catch { /* ignore */ }

    dumpIncident('express_error', {
      err,
      summary: `${req.method} ${req.path} → ${status}`,
      status,
    });

    // 异常也要挂到 server span 上，否则在 Jaeger/Tempo 里只能看到「400」，
    // 看不到「为什么 400」（比如 body 解析失败、某个 controller 抛错）。
    // 注意 OTel 约定：4xx 是客户端错误，span 状态不该是 ERROR，只补 exception 事件。
    try {
      const span = c.span;
      if (span) {
        const info = describeError(err);
        span.addEvent('exception', {
          'exception.type': info.type,
          'exception.message': info.message,
          'exception.stacktrace': info.stack || '',
        });
        span.setAttribute('error.type', info.type);
        span.setAttribute('xsolve.error.handled_by', 'express_error_middleware');
        if (status >= 500) span.setStatus(STATUS_CODE.ERROR, info.message);
      }
    } catch { /* ignore */ }

    if (res.headersSent) {
      // SSE 已经开流：只能补一个 error 事件再收尾
      try {
        res.write(`event: error\ndata: ${JSON.stringify({ message: err.message || 'internal error', traceId: c.traceId })}\n\n`);
        res.end();
      } catch { /* ignore */ }
      return;
    }
    res.status(status).json({
      error: err.message || 'internal server error',
      traceId: c.traceId || null,
      requestId: c.requestId || null,
    });
  };
}

/** 404 也给 traceId（前端埋点/用户报障时有用） */
export function notFoundMiddleware() {
  return function obsNotFound(req, res) {
    const c = ctx();
    logger.warn('http_not_found', { method: req.method, path: req.path, query: summarizeText(JSON.stringify(req.query || {}), { maxLen: 120 }) });
    res.status(404).json({ error: 'not found', path: req.path, traceId: c.traceId || null });
  };
}

/** 供 controller 在业务校验失败时补一条上下文（不改状态码，只 enrich） */
export function enrichContext(fields) {
  return setContext(fields);
}
