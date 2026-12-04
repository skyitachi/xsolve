// 现场还原（Flight Recorder）。
//
// 思路：正常路径只做「轻量记录」（往环形缓冲里塞一条 100 字节级的事件），
// 只有出错时才把整段缓冲 + 环境指纹 + 同 trace 日志一次性 dump 成 incident 文件。
// 这样平时几乎没有开销，出事时又能拿到「当时到底发生了什么」——
// 比事后去翻一整天的日志再靠时间戳猜要可靠得多。
//
// 典型 timeline 内容（由各埋点写入）：
//   request        请求入参摘要（脱敏）
//   prompt         注入模型的最终文本（指纹 + 长度，默认不落全文）
//   sdk_message    SDK 消息序列（type/subtype/大小/关键字段）
//   sdk_stderr     claude-code 子进程 stderr 原文
//   tool_call      工具调用（name + 入参摘要）
//   tool_result    工具返回（摘要 + 耗时 + 是否出错）
//   sse            已发给前端的事件计数
//   llm_request    出站 LLM 请求（model / format / url / timeout）
//   llm_response   出站 LLM 响应（status / usage / finish_reason）
//   error          异常（含 stack / 空对象兜底）
//   db             关键落库操作结果

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ctx } from './context.js';
import { redactValue, redactString } from './redact.js';
import { describeError } from './trace.js';
import { logger, getRecentLogs } from './logger.js';

function envBool(name, def) {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  return String(v).toLowerCase() !== 'false' && v !== '0';
}

function gitCommit() {
  try {
    const dir = process.env.OBS_GIT_DIR || path.resolve(process.cwd(), '.git');
    const head = fs.readFileSync(path.join(dir, 'HEAD'), 'utf8').trim();
    if (!head.startsWith('ref:')) return head.slice(0, 12);
    const ref = head.slice(5).trim();
    const refFile = path.join(dir, ref);
    if (fs.existsSync(refFile)) return fs.readFileSync(refFile, 'utf8').trim().slice(0, 12);
    // packed-refs 兜底
    const packed = path.join(dir, 'packed-refs');
    if (fs.existsSync(packed)) {
      const line = fs.readFileSync(packed, 'utf8').split('\n').find((l) => l.endsWith(' ' + ref));
      if (line) return line.split(' ')[0].slice(0, 12);
    }
  } catch { /* ignore */ }
  return null;
}

/** 环境指纹：出错时最想知道的「当时的配置到底是什么」 */
export function envFingerprint() {
  const mem = process.memoryUsage();
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    hostname: os.hostname(),
    pid: process.pid,
    uptime_s: Math.round(process.uptime()),
    memory_mb: {
      rss: Math.round(mem.rss / 1048576),
      heapUsed: Math.round(mem.heapUsed / 1048576),
      heapTotal: Math.round(mem.heapTotal / 1048576),
    },
    git_commit: gitCommit(),
    config: {
      chat_model: process.env.CLAUDE_MODEL || '(sdk default)',
      vision_model: process.env.VISION_MODEL || '(unset)',
      judge_model: process.env.JUDGE_MODEL || '(unset)',
      chat_base_host: safeHost(process.env.CLAUDE_BASE_URL || process.env.ANTHROPIC_BASE_URL),
      vision_base_host: safeHost(process.env.VISION_BASE_URL),
      vision_api_format: process.env.VISION_API_FORMAT || '(auto)',
      node_env: process.env.NODE_ENV || 'development',
      log_level: process.env.LOG_LEVEL || 'info',
    },
  };
}

function safeHost(url) {
  if (!url) return null;
  try {
    return new URL(url.startsWith('http') ? url : `https://${url}`).host;
  } catch {
    return '(unparsable)';
  }
}

export class FlightRecorder {
  constructor({ limit = 400, label = '' } = {}) {
    this.limit = Number(process.env.OBS_FLIGHT_LIMIT) || limit;
    this.label = label;
    this.t0 = Date.now();
    this.events = [];
    this.dropped = 0;
    this.dumped = false;
  }

  /** 记一条事件。data 会被脱敏 + 截断，放心传原始对象 */
  record(type, data) {
    try {
      const entry = {
        t: Date.now() - this.t0,
        type,
        ...(data && typeof data === 'object' ? redactValue(data, { maxLen: 300, maxDepth: 3 }) : data !== undefined ? { value: redactString(String(data)) } : {}),
      };
      if (entry.err !== undefined) entry.err = describeError(data.err);
      this.events.push(entry);
      if (this.events.length > this.limit) {
        this.events.shift();
        this.dropped++;
      }
    } catch {
      /* 记录失败不影响主流程 */
    }
    return this;
  }

  /** 记异常（自动展开 stack / 空对象兜底） */
  recordError(err, extra) {
    const info = describeError(err);
    return this.record('error', { err: info, ...(extra || {}) });
  }

  snapshot() {
    return {
      label: this.label,
      duration_ms: Date.now() - this.t0,
      dropped_events: this.dropped,
      events: this.events.slice(),
    };
  }

  get size() {
    return this.events.length;
  }
}

/** 在当前上下文里开一个新的 recorder（turn / 请求入口调用） */
export function startFlight(opts = {}) {
  const flight = new FlightRecorder(opts);
  const store = ctx();
  if (store && typeof store === 'object') {
    try {
      Object.assign(store, { flight });
    } catch { /* ignore */ }
  }
  return flight;
}

export function getFlight() {
  return ctx().flight || null;
}

/** 便捷：往当前 flight 记一条（没有 flight 时静默丢弃） */
export function note(type, data) {
  const f = getFlight();
  if (f) f.record(type, data);
  return f;
}

function incidentDir() {
  const base = process.env.OBS_LOG_DIR || path.resolve(process.cwd(), 'logs');
  return path.join(base, 'incidents');
}

/**
 * dump 现场。
 * @param {string} reason 触发原因（error / timeout / client_abort / session_dead ...）
 * @param {object} [extra] 调用方补充（session 快照、异常等）
 * @returns {object|null} incident 对象（已落盘时带 file 字段）
 */
export function dumpIncident(reason, extra = {}) {
  try {
    const c = ctx();
    const flight = extra.flight || c.flight || null;
    const traceId = extra.traceId || c.traceId || (c.span && c.span.traceId) || null;

    const incident = {
      kind: 'xsolve.incident',
      reason,
      ts: new Date().toISOString(),
      ids: {
        traceId,
        spanId: c.spanId || (c.span && c.span.spanId) || null,
        requestId: c.requestId || null,
        sessionId: c.sessionId || null,
        turnId: c.turnId || null,
        userId: c.userId || null,
        studentId: c.studentId || null,
      },
      context: redactValue(
        Object.fromEntries(Object.entries(c).filter(([k]) => !['span', 'flight'].includes(k))),
        { maxLen: 300, maxDepth: 3 },
      ),
      error: extra.err ? describeError(extra.err) : null,
      session: extra.session ? redactValue(extra.session, { maxLen: 400, maxDepth: 4 }) : null,
      timeline: flight ? flight.snapshot() : null,
      env: envFingerprint(),
      recent_logs: getRecentLogs({
        limit: Number(process.env.OBS_INCIDENT_LOGS) || 60,
        filter: traceId ? { traceId } : undefined,
      }),
      extra: redactValue(
        Object.fromEntries(Object.entries(extra).filter(([k]) => !['err', 'session', 'flight', 'traceId'].includes(k))),
        { maxLen: 400, maxDepth: 4 },
      ),
    };

    if (envBool('OBS_INCIDENT_FILE', true)) {
      try {
        const dir = incidentDir();
        fs.mkdirSync(dir, { recursive: true });
        const safeTrace = (traceId || 'notrace').slice(0, 32);
        const file = path.join(dir, `${Date.now()}-${safeTrace}.json`);
        fs.writeFileSync(file, JSON.stringify(incident, null, 2));
        incident.file = file;
      } catch (e) {
        incident.file_error = String(e && e.message ? e.message : e);
      }
    }

    logger.error('incident', {
      incident_reason: reason,
      incident_file: incident.file || null,
      err: extra.err || undefined,
      timeline_events: incident.timeline ? incident.timeline.events.length : 0,
      ...(extra.summary ? { summary: extra.summary } : {}),
    });

    return incident;
  } catch (e) {
    try {
      logger.error('incident dump failed', { err: e });
    } catch { /* ignore */ }
    return null;
  }
}
