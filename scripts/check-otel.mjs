#!/usr/bin/env node
// 可观测性回归检查：结构化日志 + OTel trace + 出错现场还原。
//
//   node scripts/check-otel.mjs
//
// 三段验证（任何一段失败都会让退出码非 0）：
//   A. 核心库（进程内）：traceparent 解析、span 树、GenAI 语义属性、incident 现场、脱敏、落盘
//   B. 真实 LLM 调用链：mock 一个 OpenAI 兼容端点，跑 backend/memory/llm.js，
//      验证出站请求带 traceparent、usage / finish_reason 进 span、span 推到 OTLP collector
//   C. 真实 HTTP 服务：起 backend/server.js，验证入站 traceparent 沿用、x-trace-id 回传、
//      404 / 异常响应带 traceId、异常落 incident、凭据不进日志、span 推到 mock collector
//
// 不会碰现网库：服务端用临时 DB_PATH；日志与 incident 落在临时目录。
// 可用环境变量：CHECK_OTEL_PORT（默认 8798）、CHECK_OTEL_DIR（默认系统临时目录）

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = process.env.CHECK_OTEL_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'xsolve-otel-'));
const LOG_DIR = path.join(TMP, 'logs');
const SERVER_LOG_DIR = path.join(TMP, 'server-logs');
const PORT = Number(process.env.CHECK_OTEL_PORT || 8798);
const NODE = process.execPath;

fs.mkdirSync(LOG_DIR, { recursive: true });
fs.mkdirSync(SERVER_LOG_DIR, { recursive: true });

// ---------- 结果收集 ----------
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
}
function section(title) {
  console.log(`\n=== ${title} ===`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 8000, interval = 200 } = {}) {
  const t0 = Date.now();
  for (;;) {
    let v = null;
    try { v = await fn(); } catch { /* ignore */ }
    if (v) return v;
    if (Date.now() - t0 > timeout) return null;
    await sleep(interval);
  }
}

// ---------- mock OTLP collector ----------
const otlpPayloads = [];
const collector = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    try { otlpPayloads.push(JSON.parse(body)); } catch { /* ignore */ }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
});
await new Promise((r) => collector.listen(0, '127.0.0.1', r));
const collectorPort = collector.address().port;
const collectorUrl = `http://127.0.0.1:${collectorPort}`;

// ---------- mock LLM（OpenAI 兼容）----------
const llmCalls = [];
let llmNextStatus = 200;
const llm = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    let parsed = null;
    try { parsed = JSON.parse(body); } catch { /* ignore */ }
    llmCalls.push({ url: req.url, headers: req.headers, body: parsed });
    if (llmNextStatus !== 200) {
      res.writeHead(llmNextStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'mock upstream failure' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-mock-1',
      model: 'mock-judge',
      choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 31, completion_tokens: 7 },
    }));
  });
});
await new Promise((r) => llm.listen(0, '127.0.0.1', r));
const llmPort = llm.address().port;

// ---------- 环境变量（必须在 import 观测库之前定好）----------
process.env.LOG_CONSOLE = 'false';
process.env.LOG_LEVEL = 'debug';
process.env.OBS_LOG_DIR = LOG_DIR;
process.env.OBS_OTLP_EXPORT = 'true';
process.env.OTEL_EXPORTER_OTLP_ENDPOINT = collectorUrl;
process.env.OBS_TRACE_FLUSH_MS = '300';
process.env.OBS_TRACE_BATCH_SIZE = '8';
process.env.OTEL_SERVICE_NAME = 'xsolve-backend';

const obs = await import(path.join(ROOT, 'backend/observability/index.js'));
obs.initObservability();
const {
  logger, withSpan, runWithContext, withGenAiSpan, withToolSpan, note, dumpIncident,
  flushTraces, parseTraceparent, formatTraceparent, setUsage, recordMessage,
  redactValue, startFlight, FlightRecorder,
} = obs;

const allSpans = () => otlpPayloads.flatMap((p) => (p.resourceSpans || []).flatMap((rs) => (rs.scopeSpans || []).flatMap((ss) => ss.spans || [])));
const attrsOf = (span) => Object.fromEntries((span.attributes || []).map((a) => [a.key, a.value]));
const attrStr = (span, key) => attrsOf(span)[key]?.stringValue;

// =====================================================================
// A. 核心库
// =====================================================================
section('A. 核心库（进程内）');

const tp = formatTraceparent({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), flags: 1 });
const parsedTp = parseTraceparent(tp);
check('traceparent round-trip', parsedTp && parsedTp.traceId === 'a'.repeat(32) && parsedTp.spanId === 'b'.repeat(16) && parsedTp.sampled === true, tp);
check('traceparent 拒绝全零', parseTraceparent(`00-${'0'.repeat(32)}-${'0'.repeat(16)}-01`) === null);
check('traceparent 拒绝 ff 版本', parseTraceparent(`ff-${'a'.repeat(32)}-${'b'.repeat(16)}-01`) === null);
check('traceparent 拒绝乱串', parseTraceparent('hello') === null);

let outerSpanId = null;
let innerParent = null;
let boomCaught = false;
await runWithContext({ requestId: 'req-1', sessionId: 'sess-1' }, async () => {
  startFlight({ label: 'check-otel' });
  await withSpan('POST /api/session/x/turn', { kind: 2 }, async (span) => {
    outerSpanId = span.spanId;
    logger.info('上下文内的日志', { component: 'check-otel' });
    check('上下文里能拿到 requestId', obs.ctx().requestId === 'req-1');
    await withGenAiSpan(
      { system: 'deepseek', model: 'deepseek-chat', maxTokens: 2048, url: 'https://api.deepseek.com/v1/messages?key=secret' },
      async (s) => {
        innerParent = s.parentSpanId;
        s.setAttribute('gen_ai.response.id', 'msg_1');
        setUsage(s, { input_tokens: 120, output_tokens: 45 });
        recordMessage(s, { role: 'user', content: '小明有 12 个苹果，吃了 3 个，还剩几个？' });
        note('llm_custom', { hello: 'world' });
      },
    );
    await withToolSpan('mcp__tutor__check_answer', { callId: 'toolu_1', input: { user_answer: '9' } }, async () => 'ok');
    try {
      await withSpan('boom', {}, async () => { throw {}; }); // 模拟 SDK 抛空对象
    } catch {
      boomCaught = true;
      note('error', { err: {} });
    }
  });
});
check('子 span 的 parent 指向父 span', innerParent === outerSpanId, `inner=${innerParent} outer=${outerSpanId}`);
check('异常被捕获且未中断主流程', boomCaught);

// incident 现场：真实场景里 dump 常发生在后台循环（ALS 已断），必须显式传 flight / traceId
const flight = new FlightRecorder({ label: 'check-otel-incident' });
flight.record('sdk_message', { type: 'assistant', size: 1234 });
flight.record('sdk_stderr', { text: 'No conversation found for session abc' });
flight.recordError({}, { where: 'sdk' });
const inc = dumpIncident('check_otel', {
  err: {},
  flight,
  traceId: 'c'.repeat(32),
  session: { id: 'sess-1', sdkSessionId: null, apiKey: 'sk-ant-abcdefghijklmnop' },
  summary: '回归检查',
});
check('incident 生成', inc && inc.kind === 'xsolve.incident');
check('incident 落盘', inc && inc.file && fs.existsSync(inc.file), inc && inc.file);
check('incident 里空对象错误可读', inc && inc.error && /empty object|no message/i.test(inc.error.message || ''), inc && inc.error && inc.error.message);
check('incident 脱敏了 apiKey', inc && JSON.stringify(inc.session).includes('***') && !JSON.stringify(inc.session).includes('sk-ant-abcdefghijklmnop'));
check('incident 带 timeline', inc && inc.timeline && inc.timeline.events.length >= 3, inc && inc.timeline ? `${inc.timeline.events.length} events` : 'null');
check('incident timeline 含 stderr 原文', inc && inc.timeline && inc.timeline.events.some((e) => e.type === 'sdk_stderr' && /No conversation found/.test(JSON.stringify(e))));
check('incident ids 带传入的 traceId', inc && inc.ids.traceId === 'c'.repeat(32));
check('incident 带环境指纹', inc && inc.env && inc.env.node && inc.env.config);
check('incident 带同 trace 日志', inc && Array.isArray(inc.recent_logs));

// 脱敏
const big = 'data:image/jpeg;base64,' + 'A'.repeat(3000);
const red = redactValue({ image: big, authorization: 'Bearer abcdefghijklmnop', note: 'sk-ant-XXXXXXXXXXXXXXXX' });
check('base64 降级为指纹', red.image && red.image.__binary && red.image.len > 3000 && !JSON.stringify(red).includes('A'.repeat(100)));
check('authorization 打码', red.authorization === '***');
check('凭据字符串打码', /\*\*\*/.test(red.note), red.note);

// =====================================================================
// B. 真实 LLM 调用链（memory/llm.js → mock 上游）
// =====================================================================
section('B. LLM 调用链（mock 上游）');

process.env.JUDGE_BASE_URL = `http://127.0.0.1:${llmPort}`;
process.env.JUDGE_API_KEY = 'sk-mock-1234567890abcdef';
process.env.JUDGE_MODEL = 'mock-judge';
process.env.VISION_API_FORMAT = 'openai'; // 让 resolveApiFormat 走 openai 兼容分支

const { callMemoryLLM } = await import(path.join(ROOT, 'backend/memory/llm.js'));

let parentTraceId = null;
let parentSpanId = null;
let llmText = null;
await runWithContext({ requestId: 'req-b', sessionId: 'sess-b' }, async () => {
  startFlight({ label: 'part-b' });
  await withSpan('POST /api/memory/consolidate', { kind: 2 }, async (span) => {
    parentTraceId = span.traceId;
    parentSpanId = span.spanId;
    llmText = await callMemoryLLM('学生画像', '你是评估器', { tag: 'consolidate' });
  });
});
check('LLM 返回内容正确', llmText === '{"ok":true}', String(llmText));
check('mock 上游收到了请求', llmCalls.length === 1, `${llmCalls.length} 次`);
const outboundTp = llmCalls[0]?.headers?.traceparent;
const outboundParsed = parseTraceparent(outboundTp || '');
check('出站请求带 traceparent', !!outboundParsed, outboundTp || '(缺失)');
check('出站 traceparent 沿用父 trace', outboundParsed && outboundParsed.traceId === parentTraceId);
check('出站 spanId 不是父 span', outboundParsed && outboundParsed.spanId !== parentSpanId);

// 失败路径：上游 500
llmNextStatus = 500;
let llmErr = null;
await runWithContext({ requestId: 'req-b2' }, async () => {
  startFlight({ label: 'part-b-error' });
  await withSpan('POST /api/memory/compress', { kind: 2 }, async () => {
    try {
      await callMemoryLLM('压缩', '你是评估器', { tag: 'compress' });
    } catch (e) {
      llmErr = e;
    }
  });
});
check('上游 500 时抛出可读错误', llmErr && /500/.test(llmErr.message), llmErr && llmErr.message);
llmNextStatus = 200;

await flushTraces();
await sleep(300);

const spansA = allSpans();
const llmSpan = spansA.find((s) => s.name === 'chat mock-judge');
check('LLM span 已导出', !!llmSpan);
if (llmSpan) {
  check('LLM span 挂在父 span 下', llmSpan.parentSpanId === parentSpanId, `parent=${llmSpan.parentSpanId}`);
  check('gen_ai.system 正确', attrStr(llmSpan, 'gen_ai.system') === '127.0.0.1' || !!attrStr(llmSpan, 'gen_ai.system'), attrStr(llmSpan, 'gen_ai.system'));
  check('gen_ai.request.model 正确', attrStr(llmSpan, 'gen_ai.request.model') === 'mock-judge');
  check('gen_ai.usage.input_tokens 为 int 字符串', attrsOf(llmSpan)['gen_ai.usage.input_tokens']?.intValue === '31', JSON.stringify(attrsOf(llmSpan)['gen_ai.usage.input_tokens']));
  check('gen_ai.usage.output_tokens 正确', attrsOf(llmSpan)['gen_ai.usage.output_tokens']?.intValue === '7');
  check('gen_ai.response.id 正确', attrStr(llmSpan, 'gen_ai.response.id') === 'chatcmpl-mock-1');
  check('finish_reasons 记录', (attrsOf(llmSpan)['gen_ai.response.finish_reasons']?.arrayValue?.values || []).some((v) => v.stringValue === 'stop'));
  check('url.full 不含 query', !String(attrStr(llmSpan, 'url.full') || '').includes('?'));
  check('回复事件默认不含全文', llmSpan.events.some((e) => e.name === 'gen_ai.assistant.message' && !('content' in Object.fromEntries((e.attributes || []).map((a) => [a.key, a.value])))));
  check('LLM span kind = CLIENT(3)', llmSpan.kind === 3, String(llmSpan.kind));
}
const failedLlmSpan = spansA.find((s) => s.name === 'chat mock-judge' && s.status?.code === 2);
check('失败的那次 LLM span 状态为 ERROR', !!failedLlmSpan);
check('失败 span 有 exception 事件', failedLlmSpan && failedLlmSpan.events.some((e) => e.name === 'exception'));

const toolSpan = spansA.find((s) => s.name === 'execute_tool mcp__tutor__check_answer');
check('工具 span 已导出', !!toolSpan);
if (toolSpan) {
  check('工具 span 带 gen_ai.tool.name', attrStr(toolSpan, 'gen_ai.tool.name') === 'mcp__tutor__check_answer');
  check('工具 span 带 call id', attrStr(toolSpan, 'gen_ai.tool.call.id') === 'toolu_1');
}
const boomSpan = spansA.find((s) => s.name === 'boom');
check('异常 span 状态为 ERROR(2)', boomSpan && boomSpan.status?.code === 2);
check('异常 span 有 exception 事件', boomSpan && boomSpan.events.some((e) => e.name === 'exception'));
check('resource 带 service.name', otlpPayloads.some((p) => (p.resourceSpans || []).some((rs) => (rs.resource?.attributes || []).some((a) => a.key === 'service.name' && a.value?.stringValue === 'xsolve-backend'))));

// 落盘（先 shutdown 刷干净，文件句柄是异步打开的）
await obs.shutdownObservability();
const appLogPath = path.join(LOG_DIR, 'app.jsonl');
const traceLogPath = path.join(LOG_DIR, 'traces.jsonl');
check('app.jsonl 存在', fs.existsSync(appLogPath));
check('traces.jsonl 存在', fs.existsSync(traceLogPath));
if (fs.existsSync(appLogPath)) {
  const logLines = fs.readFileSync(appLogPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  check('日志带 traceId/spanId', logLines.some((l) => l.traceId && l.spanId));
  check('日志带 requestId/sessionId', logLines.some((l) => l.requestId === 'req-1' && l.sessionId === 'sess-1'));
  check('日志含 incident 记录', logLines.some((l) => l.msg === 'incident' && l.incident_reason === 'check_otel'));
}

// =====================================================================
// C. 真实 HTTP 服务
// =====================================================================
section('C. 真实 HTTP 服务');

const serverEnv = {
  ...process.env,
  SKIP_STARTUP_CHECK: '1',
  PORT: String(PORT),
  HTTPS_ENABLED: '0',
  DB_PATH: path.join(TMP, 'xsolve-check.db'),
  OBS_LOG_DIR: SERVER_LOG_DIR,
  LOG_LEVEL: 'debug',
  LOG_CONSOLE: 'false',
  OBS_OTLP_EXPORT: 'true',
  OTEL_EXPORTER_OTLP_ENDPOINT: collectorUrl,
  OBS_TRACE_FLUSH_MS: '300',
  OBS_TRACE_BATCH_SIZE: '4',
  OTEL_SERVICE_NAME: 'xsolve-backend',
};
const serverOut = [];
const child = spawn(NODE, [path.join(ROOT, 'backend/server.js')], {
  cwd: ROOT,
  env: serverEnv,
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (d) => serverOut.push(d.toString()));
child.stderr.on('data', (d) => serverOut.push(d.toString()));
let serverExited = false;
child.on('exit', () => { serverExited = true; });

const base = `http://127.0.0.1:${PORT}`;
const ready = await waitFor(async () => {
  const r = await fetch(`${base}/healthz`);
  return r.ok;
}, { timeout: 25000, interval: 300 });
check('服务启动成功', !!ready, ready ? '' : serverOut.join('').slice(-800));

if (ready) {
  // 1) 入站 traceparent 沿用 + 响应头回传
  const inTrace = '1'.repeat(32);
  const inSpan = '2'.repeat(16);
  const r1 = await fetch(`${base}/healthz`, { headers: { traceparent: `00-${inTrace}-${inSpan}-01` } });
  check('健康检查 200', r1.status === 200);
  check('响应头回传 x-trace-id（沿用入站 traceId）', r1.headers.get('x-trace-id') === inTrace, r1.headers.get('x-trace-id'));
  check('响应头回传 x-request-id', !!r1.headers.get('x-request-id'));

  // 2) 404 带 traceId
  const r2 = await fetch(`${base}/api/definitely-not-here`);
  const b2 = await r2.json().catch(() => ({}));
  check('404 状态码', r2.status === 404);
  check('404 响应带 traceId', !!b2.traceId, JSON.stringify(b2).slice(0, 160));

  // 3) 非法 JSON → 全局错误中间件 → incident
  const SECRET = 'SUPERSECRET-TOKEN-123';
  const r3 = await fetch(`${base}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` },
    body: '{"broken": ',
  });
  const b3 = await r3.json().catch(() => ({}));
  check('非法 JSON 走错误中间件（4xx/5xx）', r3.status >= 400, String(r3.status));
  check('错误响应带 traceId', !!b3.traceId, JSON.stringify(b3).slice(0, 160));

  const incidentDir = path.join(SERVER_LOG_DIR, 'incidents');
  const incidentFile = await waitFor(() => {
    if (!fs.existsSync(incidentDir)) return null;
    const files = fs.readdirSync(incidentDir).filter((f) => f.endsWith('.json'));
    return files.length ? path.join(incidentDir, files[0]) : null;
  }, { timeout: 6000 });
  check('异常落 incident 文件', !!incidentFile, incidentFile || '(无)');
  if (incidentFile) {
    const incident = JSON.parse(fs.readFileSync(incidentFile, 'utf8'));
    check('incident reason = express_error', incident.reason === 'express_error', incident.reason);
    check('incident 带 timeline', incident.timeline && incident.timeline.events.length > 0);
    check('incident 带环境指纹', incident.env && incident.env.node);
    check('incident 不含凭据原文', !JSON.stringify(incident).includes(SECRET));
  }

  // 4) span 推到 collector
  const serverSpan = await waitFor(() => allSpans().find((s) => s.traceId === inTrace), { timeout: 8000 });
  check('服务端 span 沿用入站 traceId 并推到 collector', !!serverSpan, serverSpan ? serverSpan.name : '(未收到)');
  const errSpan = await waitFor(() => allSpans().find((s) => s.name === 'POST /api/session' && (s.events || []).some((e) => e.name === 'exception')), { timeout: 8000 });
  check('出错请求的 server span 记录了 exception 事件', !!errSpan);
  if (errSpan) {
    check('exception 事件带 error.type', !!attrStr(errSpan, 'error.type'), attrStr(errSpan, 'error.type'));
    // OTel 约定：4xx 属于客户端错误，server span 状态不应是 ERROR
    check('4xx 的 server span 状态不是 ERROR', errSpan.status?.code !== 2, JSON.stringify(errSpan.status));
  }

  // 5) 凭据不进日志
  await sleep(500);
  const serverLog = path.join(SERVER_LOG_DIR, 'app.jsonl');
  const logText = fs.existsSync(serverLog) ? fs.readFileSync(serverLog, 'utf8') : '';
  check('服务端日志已落盘', logText.length > 0, `${logText.length} bytes`);
  check('日志不含 Authorization 原文', !logText.includes(SECRET));
  check('日志含 http_request 访问记录', logText.includes('http_request'));
}

child.kill('SIGTERM');
await waitFor(() => serverExited, { timeout: 6000 });
if (!serverExited) child.kill('SIGKILL');

await new Promise((r) => collector.close(r));
await new Promise((r) => llm.close(r));

// ---------- 汇总 ----------
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) {
  console.log('失败项：');
  for (const f of failed) console.log(' - ' + f.name + (f.detail ? '  → ' + f.detail : ''));
  process.exitCode = 1;
}
console.log(`临时目录：${TMP}`);
process.exit(process.exitCode || 0);
