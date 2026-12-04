// 极简 OpenTelemetry Tracer：W3C Trace Context + span 树 + GenAI/HTTP 语义属性。
//
// 为什么不用 @opentelemetry/sdk-node：
//   - 本仓库只有 4 个运行时依赖（express / better-sqlite3 / claude-agent-sdk / zod），
//     官方 SDK + auto-instrumentation 会拉进 30+ 包，NAS 镜像和 ABI 风险都变大；
//   - 我们真正需要的只有三件事：W3C 上下文传播、span 树、OTLP/HTTP JSON 导出。
//     auto-instrumentation 对「claude-agent-sdk 子进程里的模型调用」完全无能为力 ——
//     那部分必须手工埋 GenAI 语义属性，手写 tracer 才能和它对齐；
//   - 导出协议本身就是公开的 JSON schema，写起来不到 200 行，且能完全控制
//     脱敏与采样（教学产品，prompt 含未成年人内容，默认不落全文）。

import crypto from 'node:crypto';
import util from 'node:util';
import { ctx, setContext } from './context.js';
import { emitSpan } from './exporter.js';

export const SPAN_KIND = Object.freeze({
  INTERNAL: 1,
  SERVER: 2,
  CLIENT: 3,
  PRODUCER: 4,
  CONSUMER: 5,
});

export const STATUS_CODE = Object.freeze({ UNSET: 0, OK: 1, ERROR: 2 });

const TRACE_FLAGS_SAMPLED = 0x01;
const MAX_ATTRIBUTES = 64;
const MAX_EVENTS = 128;

// 用 hrtime 做单调计时，再换算成 wall-clock nanos：既不受 NTP 回拨影响，
// 又能满足 OTLP 的 startTimeUnixNano / endTimeUnixNano 语义。
const BASE_WALL_NS = BigInt(Date.now()) * 1000000n - process.hrtime.bigint();
function wallNowNs() {
  return BASE_WALL_NS + process.hrtime.bigint();
}

export function newTraceId() {
  return crypto.randomBytes(16).toString('hex');
}
export function newSpanId() {
  return crypto.randomBytes(8).toString('hex');
}

/** 解析 W3C traceparent：`00-<traceId>-<spanId>-<flags>` */
export function parseTraceparent(header) {
  if (typeof header !== 'string') return null;
  const m = header.trim().match(/^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i);
  if (!m) return null;
  const [, version, traceId, spanId, flagsHex] = m;
  if (version.toLowerCase() === 'ff') return null; // 规范禁止 ff 版本
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return null;
  return {
    traceId: traceId.toLowerCase(),
    spanId: spanId.toLowerCase(),
    flags: parseInt(flagsHex, 16),
    sampled: (parseInt(flagsHex, 16) & TRACE_FLAGS_SAMPLED) === TRACE_FLAGS_SAMPLED,
  };
}

export function formatTraceparent({ traceId, spanId, flags = TRACE_FLAGS_SAMPLED }) {
  return `00-${traceId}-${spanId}-${String(flags).padStart(2, '0')}`;
}

function sampleRatio() {
  const raw = process.env.OTEL_TRACES_SAMPLE_RATIO;
  if (raw === undefined || raw === '') return 1;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  return Math.min(1, Math.max(0, n));
}

function shouldSample() {
  if (process.env.OTEL_TRACES_DISABLED === '1') return false;
  const r = sampleRatio();
  if (r >= 1) return true;
  if (r <= 0) return false;
  return Math.random() < r;
}

export class Span {
  constructor({ name, traceId, spanId, parentSpanId, kind, attributes, sampled, flags }) {
    this.name = name;
    this.traceId = traceId;
    this.spanId = spanId;
    this.parentSpanId = parentSpanId || null;
    this.kind = kind || SPAN_KIND.INTERNAL;
    this.sampled = sampled !== false;
    this.flags = flags ?? (this.sampled ? TRACE_FLAGS_SAMPLED : 0);
    this.startTimeUnixNano = wallNowNs();
    this.endTimeUnixNano = null;
    this.attributes = new Map();
    this.events = [];
    this.status = { code: STATUS_CODE.UNSET, message: '' };
    this.ended = false;
    this.dropped = false;
    if (attributes) this.setAttributes(attributes);
  }

  setAttribute(key, value) {
    if (value === undefined || value === null) return this;
    if (this.attributes.size >= MAX_ATTRIBUTES && !this.attributes.has(key)) {
      this.dropped = true;
      return this;
    }
    this.attributes.set(key, value);
    return this;
  }

  setAttributes(attrs) {
    if (!attrs) return this;
    for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
    return this;
  }

  addEvent(name, attributes) {
    if (this.events.length >= MAX_EVENTS) {
      this.dropped = true;
      return this;
    }
    this.events.push({ name, timeUnixNano: wallNowNs(), attributes: attributes || {} });
    return this;
  }

  /** 记录异常：既写 status，也写一个 exception 事件（OTel 约定） */
  recordException(err, extra) {
    const info = describeError(err);
    this.addEvent('exception', {
      'exception.type': info.type,
      'exception.message': info.message,
      'exception.stacktrace': info.stack || '',
      ...(extra || {}),
    });
    this.setStatus(STATUS_CODE.ERROR, info.message);
    return this;
  }

  setStatus(code, message = '') {
    this.status = { code, message: String(message || '').slice(0, 512) };
    return this;
  }

  /** 出站请求注入用 */
  traceparent() {
    return formatTraceparent({ traceId: this.traceId, spanId: this.spanId, flags: this.flags });
  }

  end(endTimeUnixNano) {
    if (this.ended) return this;
    this.ended = true;
    this.endTimeUnixNano = endTimeUnixNano || wallNowNs();
    // 未采样的 trace 不导出（但对象仍可用，方便代码里读属性）
    if (this.sampled) emitSpan(this);
    return this;
  }

  /** 导出前的纯数据形态（exporter 用） */
  toJSON() {
    return {
      name: this.name,
      traceId: this.traceId,
      spanId: this.spanId,
      parentSpanId: this.parentSpanId,
      kind: this.kind,
      startTimeUnixNano: this.startTimeUnixNano,
      endTimeUnixNano: this.endTimeUnixNano,
      // 保持 Map：exporter 靠 instanceof 区分「属性表」与普通对象
      attributes: new Map(this.attributes),
      events: this.events,
      status: this.status,
    };
  }

  get durationMs() {
    if (!this.endTimeUnixNano) return null;
    return Number(this.endTimeUnixNano - this.startTimeUnixNano) / 1e6;
  }
}

/**
 * 错误描述：处理「SDK 抛出空对象」这种没有 message/stack 的情况 —— 本项目真实踩过，
 * 日志里只有 `[sdk error] {}`，事后完全无法判断发生了什么。
 */
export function describeError(err) {
  if (err === null) return { type: 'null', message: 'null', stack: null, raw: 'null' };
  if (err === undefined) return { type: 'undefined', message: 'undefined', stack: null, raw: 'undefined' };
  if (typeof err === 'string') return { type: 'string', message: err, stack: null, raw: err };
  if (err instanceof Error) {
    return {
      type: err.name || 'Error',
      message: err.message || '(empty message)',
      stack: typeof err.stack === 'string' ? err.stack.split('\n').slice(0, 30).join('\n') : null,
      code: err.code,
      status: err.status,
      cause: err.cause ? describeError(err.cause) : undefined,
      raw: safeInspect(err),
    };
  }
  if (typeof err === 'object') {
    const ownKeys = Object.keys(err);
    const ctor = err.constructor && err.constructor.name;
    return {
      type: ctor || 'Object',
      message: err.message || (ownKeys.length ? `(no message; own keys: ${ownKeys.join(',')})` : '(empty object)'),
      stack: typeof err.stack === 'string' ? err.stack.split('\n').slice(0, 30).join('\n') : null,
      code: err.code,
      status: err.status,
      ownKeys,
      raw: safeInspect(err),
    };
  }
  return { type: typeof err, message: String(err), stack: null, raw: String(err) };
}

function safeInspect(value) {
  try {
    return util.inspect(value, { depth: 4, breakLength: 200, maxArrayLength: 20 });
  } catch {
    return null;
  }
}

/**
 * 创建 span。
 * @param {string} name
 * @param {{kind?:number, attributes?:object, parent?:Span|null, remoteParent?:object|null, forceNewTrace?:boolean}} [opts]
 */
export function startSpan(name, opts = {}) {
  const store = ctx();
  const explicitParent = opts.parent || null;
  const current = explicitParent || store.span || null;
  const remote = opts.remoteParent || null;

  let traceId;
  let parentSpanId = null;
  let sampled;
  let flags;

  if (current) {
    traceId = current.traceId;
    parentSpanId = current.spanId;
    sampled = current.sampled;
    flags = current.flags;
  } else if (remote) {
    traceId = remote.traceId;
    parentSpanId = remote.spanId;
    sampled = remote.sampled;
    flags = remote.flags;
  } else {
    traceId = newTraceId();
    sampled = shouldSample();
    flags = sampled ? TRACE_FLAGS_SAMPLED : 0;
  }

  return new Span({
    name,
    traceId,
    spanId: newSpanId(),
    parentSpanId,
    kind: opts.kind,
    attributes: opts.attributes,
    sampled,
    flags,
  });
}

/**
 * 在 span 里跑一段逻辑，自动 end + 记录异常。
 * fn 收到 span，可以自己 setAttribute / addEvent。
 * 若 fn 返回 `{ __spanResult: true, ... }` 形态不会特殊处理 —— 属性由调用方自己写。
 */
export async function withSpan(name, opts, fn) {
  const span = startSpan(name, opts);
  const prev = ctx().span;
  setContext({ span });
  try {
    const out = await fn(span);
    if (span.status.code === STATUS_CODE.UNSET) span.setStatus(STATUS_CODE.OK);
    return out;
  } catch (e) {
    span.recordException(e);
    throw e;
  } finally {
    span.end();
    setContext({ span: prev || null });
  }
}

/** 同步版本（用于纯计算/DB 短操作，不想为它引入 await 边界） */
export function withSpanSync(name, opts, fn) {
  const span = startSpan(name, opts);
  const prev = ctx().span;
  setContext({ span });
  try {
    const out = fn(span);
    if (span.status.code === STATUS_CODE.UNSET) span.setStatus(STATUS_CODE.OK);
    return out;
  } catch (e) {
    span.recordException(e);
    throw e;
  } finally {
    span.end();
    setContext({ span: prev || null });
  }
}

export function currentSpan() {
  return ctx().span || null;
}

/** 出站请求注入 traceparent（没有活跃 span 时返回空对象） */
export function outboundTraceHeaders() {
  const span = currentSpan();
  if (!span) return {};
  return { traceparent: span.traceparent() };
}

export { TRACE_FLAGS_SAMPLED };
