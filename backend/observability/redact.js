// 脱敏与摘要。
//
// 两条硬规则：
//   1. 任何要落盘/上报的东西都先过这里 —— 日志和 span 会长期留存，API Key、
//      Cookie、学生的图片/语音 base64 绝不能原样写进去。
//   2. 体积大的字段不删掉，而是降级成「长度 + sha256 指纹」：既能判断
//      「这次是不是同一张图 / 同一段 prompt」，又不会把 5MB base64 写进日志。

import crypto from 'node:crypto';

const SENSITIVE_KEY_RE =
  /(^|[_-])(api[_-]?key|auth[_-]?token|authorization|cookie|set[_-]?cookie|password|passwd|secret|token|session[_-]?token|credential)([_-]|$)/i;

const TOKEN_PATTERNS = [
  /\bsk-ant-[A-Za-z0-9_-]{8,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}/gi,
  /\bfile-[A-Za-z0-9_-]{12,}/g, // DeepSeek Files API 的 file_id（本身不是密钥，但属于可复用的资源句柄）
];

/** 字符串里的凭据统一打码 */
export function redactString(s) {
  if (typeof s !== 'string' || !s) return s;
  let out = s;
  for (const re of TOKEN_PATTERNS) out = out.replace(re, (m) => m.slice(0, 6) + '***');
  return out;
}

/** 短摘要：长度 + 指纹 + 开头一小段（足够人眼判断内容，又不泄露全文） */
export function summarizeText(value, { maxLen = 200 } = {}) {
  const s = typeof value === 'string' ? value : String(value ?? '');
  const len = s.length;
  const sha256 = crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
  return {
    len,
    sha256,
    head: redactString(s.slice(0, maxLen)),
    ...(len > maxLen ? { truncated: true } : {}),
  };
}

/** 判断是不是 base64 / dataURL 大块（二进制内容不落原文） */
function isBinaryish(s) {
  if (s.length < 512) return false;
  if (s.startsWith('data:')) return true;
  // 纯 base64 字符且很长
  return /^[A-Za-z0-9+/=\r\n]+$/.test(s.slice(0, 2048));
}

/**
 * 递归脱敏任意值。
 * @param {*} value
 * @param {{maxDepth?:number, maxLen?:number, maxArray?:number}} opts
 */
export function redactValue(value, opts = {}) {
  const maxDepth = opts.maxDepth ?? 4;
  const maxLen = opts.maxLen ?? 200;
  const maxArray = opts.maxArray ?? 50;
  return walk(value, 0, maxDepth, maxLen, maxArray, new WeakSet());
}

function walk(value, depth, maxDepth, maxLen, maxArray, seen) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'number' || t === 'boolean') return value;
  if (t === 'bigint') return String(value);
  if (t === 'function') return `[Function ${value.name || 'anonymous'}]`;
  if (t === 'symbol') return String(value);
  if (t === 'string') {
    if (isBinaryish(value)) {
      return {
        __binary: true,
        len: value.length,
        sha256: crypto.createHash('sha256').update(value).digest('hex').slice(0, 16),
      };
    }
    return value.length > maxLen ? { ...summarizeText(value, { maxLen }), __truncated: true } : redactString(value);
  }
  if (value instanceof Error) return redactString(value.message);
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return { __buffer: true, len: value.length };
  if (depth >= maxDepth) return Array.isArray(value) ? `[Array(${value.length})]` : '[Object]';
  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    if (Array.isArray(value)) {
      const out = value.slice(0, maxArray).map((v) => walk(v, depth + 1, maxDepth, maxLen, maxArray, seen));
      if (value.length > maxArray) out.push(`[+${value.length - maxArray} more]`);
      return out;
    }
    if (value instanceof Map) return walk(Object.fromEntries(value), depth + 1, maxDepth, maxLen, maxArray, seen);
    if (value instanceof Set) return walk([...value], depth + 1, maxDepth, maxLen, maxArray, seen);
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '***' : walk(v, depth + 1, maxDepth, maxLen, maxArray, seen);
    }
    return out;
  }
  return String(value);
}

/** 请求头脱敏（保留键名，敏感值打码） */
export function redactHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    out[k] = SENSITIVE_KEY_RE.test(k) ? '***' : redactString(String(v));
  }
  return out;
}

/**
 * 请求体脱敏：图片/音频/文件只留指纹，用户输入的文本保留（排查「学生到底发了什么」必须靠它），
 * 但仍然过一遍凭据打码与长度上限。
 */
export function redactBody(body, opts = {}) {
  return redactValue(body, { maxLen: opts.maxLen ?? 500, maxDepth: opts.maxDepth ?? 5 });
}

/** URL 脱敏（去掉 query 里的敏感值，保留 query 键名） */
export function redactUrl(url) {
  try {
    const u = new URL(url, 'http://localhost');
    const q = {};
    for (const [k, v] of u.searchParams.entries()) {
      q[k] = SENSITIVE_KEY_RE.test(k) ? '***' : redactString(v);
    }
    return { path: u.pathname, query: q, host: u.host };
  } catch {
    return { raw: redactString(String(url)) };
  }
}
