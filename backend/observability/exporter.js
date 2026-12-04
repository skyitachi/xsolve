// Span 导出器：本地 JSONL（默认）+ OTLP/HTTP JSON（配置了 endpoint 才启用）。
//
// 两条出口互不影响：本地文件是「出事时一定有东西可查」的兜底，OTLP 是接
// Jaeger / Tempo / Langfuse 之类后端用的。导出失败绝不抛给业务代码 ——
// 可观测性系统把主流程搞挂是最坏的结果，这里所有错误都降级成计数。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileSink } from './fileSink.js';

const SCOPE = { name: 'xsolve.observability', version: '1.0.0' };

const state = {
  initialized: false,
  queue: [],
  timer: null,
  flushing: false,
  stats: { queued: 0, exported: 0, dropped: 0, otlpSent: 0, otlpFailed: 0, fileErrors: 0 },
  fileSink: null,
  filePath: null,
  otlpUrl: null,
  otlpHeaders: {},
  maxQueue: 2000,
  batchSize: 64,
  flushIntervalMs: 2000,
};

function envBool(name, def) {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  return String(v).toLowerCase() !== 'false' && v !== '0';
}

function resourceAttributes() {
  return {
    'service.name': process.env.OTEL_SERVICE_NAME || 'xsolve-backend',
    'service.version': process.env.SERVICE_VERSION || '0.1.0',
    'deployment.environment': process.env.NODE_ENV || 'development',
    'telemetry.sdk.name': 'xsolve-observability',
    'telemetry.sdk.language': 'nodejs',
    'telemetry.sdk.version': '1.0.0',
    'process.runtime.name': 'nodejs',
    'process.runtime.version': process.versions.node,
    'process.pid': process.pid,
    'host.name': os.hostname(),
    'os.type': process.platform,
  };
}

/** OTLP JSON 的属性值编码（int64 必须是字符串） */
function encodeAttrValue(v) {
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'bigint') return { intValue: String(v) };
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  }
  if (Array.isArray(v)) return { arrayValue: { values: v.map(encodeAttrValue) } };
  if (v && typeof v === 'object') {
    return { kvlistValue: { values: Object.entries(v).map(([k, val]) => ({ key: k, value: encodeAttrValue(val) })) } };
  }
  return { stringValue: String(v) };
}

function encodeAttributes(attrs) {
  const list = [];
  // 兼容三种形态：Map（Span 内部）、entries 数组、普通对象（事件属性 / resource）
  let entries;
  if (attrs instanceof Map) entries = [...attrs.entries()];
  else if (Array.isArray(attrs)) entries = attrs;
  else entries = Object.entries(attrs || {});
  for (const [key, value] of entries) {
    if (value === undefined || value === null) continue;
    list.push({ key, value: encodeAttrValue(value) });
  }
  return list;
}

function encodeEvents(events) {
  return (events || []).map((e) => ({
    name: e.name,
    timeUnixNano: String(e.timeUnixNano),
    attributes: encodeAttributes(e.attributes),
  }));
}

function encodeSpan(span) {
  const d = span.toJSON ? span.toJSON() : span;
  return {
    traceId: d.traceId,
    spanId: d.spanId,
    ...(d.parentSpanId ? { parentSpanId: d.parentSpanId } : {}),
    name: d.name,
    kind: d.kind,
    startTimeUnixNano: String(d.startTimeUnixNano),
    endTimeUnixNano: String(d.endTimeUnixNano),
    attributes: encodeAttributes(d.attributes),
    events: encodeEvents(d.events),
    status: { code: d.status.code, ...(d.status.message ? { message: d.status.message } : {}) },
  };
}

/** 一批 span → OTLP JSON（resourceSpans 包装） */
export function toOtlpJson(spans, resource = resourceAttributes()) {
  return {
    resourceSpans: [
      {
        resource: { attributes: encodeAttributes(resource) },
        scopeSpans: [{ scope: SCOPE, spans: spans.map(encodeSpan) }],
      },
    ],
  };
}

function ensureInit() {
  if (state.initialized) return;
  state.initialized = true;

  const dir = process.env.OBS_LOG_DIR || path.resolve(process.cwd(), 'logs');
  if (envBool('OBS_TRACE_FILE', true)) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      state.filePath = path.join(dir, 'traces.jsonl');
      // 与 app.jsonl 共用带轮转的 sink：span 体积通常是日志的数倍，不轮转会无限增长
      state.fileSink = createFileSink({
        filePath: state.filePath,
        maxBytes: Number(process.env.OBS_TRACE_MAX_BYTES) || undefined,
        keep: Number(process.env.OBS_TRACE_KEEP) || undefined,
        onError: () => { state.stats.fileErrors++; },
      });
    } catch {
      state.fileSink = null;
    }
  }

  const endpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (endpoint && envBool('OBS_OTLP_EXPORT', true)) {
    const base = endpoint.replace(/\/+$/, '');
    state.otlpUrl = /\/v1\/traces$/.test(base) ? base : `${base}/v1/traces`;
    const headers = {};
    if (process.env.OTEL_EXPORTER_OTLP_HEADERS) {
      for (const pair of process.env.OTEL_EXPORTER_OTLP_HEADERS.split(',')) {
        const i = pair.indexOf('=');
        if (i > 0) headers[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
      }
    }
    state.otlpHeaders = headers;
  }

  if (Number(process.env.OBS_TRACE_BATCH_SIZE) > 0) state.batchSize = Number(process.env.OBS_TRACE_BATCH_SIZE);
  if (Number(process.env.OBS_TRACE_FLUSH_MS) > 0) state.flushIntervalMs = Number(process.env.OBS_TRACE_FLUSH_MS);
}

function scheduleFlush() {
  if (state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    void flush();
  }, state.flushIntervalMs);
  if (typeof state.timer.unref === 'function') state.timer.unref();
}

/** span 结束时调用（trace.js 内部使用） */
export function emitSpan(span) {
  try {
    ensureInit();
    state.stats.queued++;
    if (state.queue.length >= state.maxQueue) {
      state.queue.shift();
      state.stats.dropped++;
    }
    state.queue.push(span);
    if (state.queue.length >= state.batchSize) void flush();
    else scheduleFlush();
  } catch {
    /* 观测系统自身故障不影响主流程 */
  }
}

async function sendOtlp(payload) {
  if (!state.otlpUrl) return;
  const body = JSON.stringify(payload);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const ac = new AbortController();
      const to = setTimeout(() => ac.abort(), 5000);
      const resp = await fetch(state.otlpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...state.otlpHeaders },
        body,
        signal: ac.signal,
      });
      clearTimeout(to);
      if (resp.ok) {
        state.stats.otlpSent++;
        return;
      }
      // 4xx（除 429）重试没意义，直接放弃这一批
      if (resp.status >= 400 && resp.status < 500 && resp.status !== 429) break;
    } catch {
      /* 网络错误重试一次 */
    }
    await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
  }
  state.stats.otlpFailed++;
}

function writeFile(payload) {
  if (!state.fileSink) return;
  try {
    state.fileSink.write(JSON.stringify(payload) + '\n');
  } catch {
    state.stats.fileErrors++;
  }
}

/** 立即导出队列里的 span（测试 / 优雅退出时也会调用） */
export async function flush() {
  if (state.flushing) return;
  if (state.queue.length === 0) return;
  state.flushing = true;
  const batch = state.queue.splice(0, state.queue.length);
  try {
    const payload = toOtlpJson(batch);
    writeFile(payload);
    await sendOtlp(payload);
    state.stats.exported += batch.length;
  } catch {
    state.stats.dropped += batch.length;
  } finally {
    state.flushing = false;
    if (state.queue.length > 0) scheduleFlush();
  }
}

export async function shutdown() {
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  await flush();
  if (state.fileSink) {
    const sink = state.fileSink;
    state.fileSink = null;
    await sink.end();
  }
  state.initialized = false;
}

export function exporterStats() {
  return {
    ...state.stats,
    queueLength: state.queue.length,
    filePath: state.filePath,
    otlpUrl: state.otlpUrl,
    ...(state.fileSink ? { rotations: state.fileSink.stats.rotations, bytes: state.fileSink.stats.bytes } : {}),
  };
}

/** 读回最近写入的 span（自检脚本用；只读，不影响队列） */
export function peekQueue() {
  return state.queue.map((s) => s.toJSON());
}
