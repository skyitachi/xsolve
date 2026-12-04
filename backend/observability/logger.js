// 结构化日志：JSON Lines 落盘 + 终端可读输出 + 内存环形缓冲。
//
// 相比 console.* 的关键差别：
//   - 每条日志自动带上当前上下文（requestId / traceId / spanId / sessionId / turnId / userId），
//     排查时按 traceId 一 grep 就是完整现场，不用靠时间戳猜哪条属于哪次请求；
//   - 错误统一走 describeError()，空对象 / 无 message / 非 Error 都能序列化出有用信息
//     （`[sdk error] {}` 这种日志本项目真实出现过，事后完全无从查起）；
//   - 所有字段过 redactValue()，API Key / Cookie / base64 图片不会进日志。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ctx } from './context.js';
import { redactValue } from './redact.js';
import { describeError } from './trace.js';

const LEVELS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 };
const LEVEL_NAMES = Object.fromEntries(Object.entries(LEVELS).map(([k, v]) => [v, k]));

const state = {
  initialized: false,
  level: LEVELS.info,
  stream: null,
  filePath: null,
  bytes: 0,
  maxBytes: 20 * 1024 * 1024,
  ring: [],
  ringMax: 1000,
  console: true,
  jsonConsole: false,
  stats: { written: 0, dropped: 0, fileErrors: 0 },
};

function envBool(name, def) {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  return String(v).toLowerCase() !== 'false' && v !== '0';
}

export function initLogger(opts = {}) {
  if (state.initialized) return state;
  state.initialized = true;

  const levelName = (opts.level || process.env.LOG_LEVEL || 'info').toLowerCase();
  state.level = LEVELS[levelName] ?? LEVELS.info;
  state.console = opts.console ?? envBool('LOG_CONSOLE', true);
  state.jsonConsole = opts.jsonConsole ?? envBool('LOG_CONSOLE_JSON', false);
  state.ringMax = Number(process.env.LOG_RING_SIZE) || 1000;

  if (opts.file !== false && envBool('LOG_FILE', true)) {
    try {
      const dir = opts.dir || process.env.OBS_LOG_DIR || path.resolve(process.cwd(), 'logs');
      fs.mkdirSync(dir, { recursive: true });
      state.filePath = path.join(dir, 'app.jsonl');
      state.stream = fs.createWriteStream(state.filePath, { flags: 'a' });
      state.stream.on('error', () => { state.stats.fileErrors++; });
      try { state.bytes = fs.statSync(state.filePath).size; } catch { state.bytes = 0; }
    } catch {
      state.stream = null;
    }
  }
  return state;
}

function rotateIfNeeded() {
  if (!state.filePath || state.bytes < state.maxBytes) return;
  try {
    state.stream.end();
    for (let i = 2; i >= 1; i--) {
      const src = `${state.filePath}.${i}`;
      if (fs.existsSync(src)) fs.renameSync(src, `${state.filePath}.${i + 1}`);
    }
    fs.renameSync(state.filePath, `${state.filePath}.1`);
  } catch {
    state.stats.fileErrors++;
  }
  try {
    state.stream = fs.createWriteStream(state.filePath, { flags: 'a' });
    state.stream.on('error', () => { state.stats.fileErrors++; });
    state.bytes = 0;
  } catch {
    state.stream = null;
  }
}

function baseFields() {
  return {
    ts: new Date().toISOString(),
    service: process.env.OTEL_SERVICE_NAME || 'xsolve-backend',
    env: process.env.NODE_ENV || 'development',
    pid: process.pid,
    host: os.hostname(),
  };
}

/** 从上下文里挑出关联键（不把整个 span 对象塞进日志） */
function contextFields() {
  const c = ctx();
  const out = {};
  for (const k of ['requestId', 'traceId', 'spanId', 'sessionId', 'turnId', 'userId', 'studentId', 'problemId', 'route']) {
    if (c[k] !== undefined && c[k] !== null) out[k] = c[k];
  }
  // 没显式记录 traceId 时，从当前 span 补
  const span = c.span;
  if (span) {
    if (!out.traceId) out.traceId = span.traceId;
    if (!out.spanId) out.spanId = span.spanId;
  }
  return out;
}

function normalizeFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) {
    if (v === undefined) continue;
    if (k === 'err' || k === 'error') {
      out.error = describeError(v);
    } else {
      out[k] = redactValue(v, { maxLen: 400, maxDepth: 4 });
    }
  }
  return out;
}

function write(level, msg, fields, options = {}) {
  if (level < state.level) return;
  const record = {
    ...baseFields(),
    level: LEVEL_NAMES[level],
    msg: typeof msg === 'string' ? redactValue(msg, { maxLen: 2000 }) : String(msg),
    ...contextFields(),
    ...normalizeFields(fields),
  };

  // 内存环形缓冲（/api/logs 与 incident 快照用）
  state.ring.push(record);
  if (state.ring.length > state.ringMax) state.ring.shift();

  if (state.stream) {
    try {
      const line = JSON.stringify(record) + '\n';
      state.stream.write(line);
      state.bytes += Buffer.byteLength(line);
      state.stats.written++;
      rotateIfNeeded();
    } catch {
      state.stats.fileErrors++;
    }
  }

  if (state.console && !options.noConsole) {
    if (state.jsonConsole) {
      process.stdout.write(JSON.stringify(record) + '\n');
    } else {
      const { ts, level: lv, msg: m, ...rest } = record;
      const tail = Object.keys(rest).length
        ? ' ' + Object.entries(rest)
            .filter(([k]) => !['service', 'env', 'pid', 'host'].includes(k))
            .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
            .join(' ')
        : '';
      const line = `${ts} ${lv.toUpperCase().padEnd(5)} ${m}${tail}`;
      if (level >= LEVELS.error) process.stderr.write(line + '\n');
      else process.stdout.write(line + '\n');
    }
  }
}

function makeLogger(defaultFields = {}) {
  const api = {
    trace: (msg, f) => write(LEVELS.trace, msg, { ...defaultFields, ...f }),
    debug: (msg, f) => write(LEVELS.debug, msg, { ...defaultFields, ...f }),
    info: (msg, f) => write(LEVELS.info, msg, { ...defaultFields, ...f }),
    warn: (msg, f) => write(LEVELS.warn, msg, { ...defaultFields, ...f }),
    error: (msg, f) => write(LEVELS.error, msg, { ...defaultFields, ...f }),
    fatal: (msg, f) => write(LEVELS.fatal, msg, { ...defaultFields, ...f }),
    /** 派生一个固定带字段的 logger（如 { component: 'vision' }） */
    child: (fields) => makeLogger({ ...defaultFields, ...fields }),
  };
  return api;
}

export const logger = makeLogger();

/** 最近的日志（新的在后）。limit 默认全部；filter 可按字段精确匹配 */
export function getRecentLogs({ limit = 200, filter } = {}) {
  let list = state.ring;
  if (filter) list = list.filter((r) => Object.entries(filter).every(([k, v]) => r[k] === v));
  return list.slice(-limit);
}

export function loggerStats() {
  return { ...state.stats, level: LEVEL_NAMES[state.level], filePath: state.filePath, ringSize: state.ring.length };
}

/** 优雅退出时调用 */
export async function shutdownLogger() {
  if (!state.stream) return;
  await new Promise((resolve) => state.stream.end(resolve));
  state.stream = null;
}

/**
 * 把 console.* 接到 logger。
 * 终端输出仍由原始 console 负责（保持 Docker / 手动运行时看到的格式不变），
 * 结构化副本只进日志文件与环形缓冲 —— 所以这里用 noConsole 抑制 logger 自己的终端输出，
 * 否则每条日志会打印两遍。
 * 注意：必须在 initLogger() 之后调用。
 */
export function bridgeConsole() {
  const map = { log: 'info', info: 'info', debug: 'debug', warn: 'warn', error: 'error' };
  for (const [method, level] of Object.entries(map)) {
    const original = console[method].bind(console);
    console[method] = (...args) => {
      const msg = args
        .map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.message || String(a) : safeStringify(a)))
        .join(' ');
      try {
        const errArg = args.find((a) => a instanceof Error);
        write(LEVELS[level], msg, errArg ? { err: errArg, via_console: true } : { via_console: true }, { noConsole: true });
      } catch {
        /* ignore */
      }
      original(...args);
    };
  }
}

function safeStringify(v) {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
