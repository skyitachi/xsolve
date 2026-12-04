// 可观测性统一出口。
//
// 用法：
//   import { logger, withSpan, note, dumpIncident, withGenAiSpan } from './observability/index.js';
//
// 环境变量（都有合理默认值，不配也能跑）：
//   LOG_LEVEL=info                 日志级别 trace|debug|info|warn|error|fatal
//   LOG_FILE=true                  是否写 logs/app.jsonl
//   LOG_CONSOLE=true               是否同时输出到终端
//   LOG_CONSOLE_JSON=false         终端是否用 JSON（Docker 采集建议 true）
//   OBS_LOG_DIR=./logs             日志目录
//   OBS_TRACE_FILE=true            是否写 logs/traces.jsonl（OTLP JSON）
//   OBS_OTLP_EXPORT=true           是否 POST 到 OTLP collector
//   OTEL_EXPORTER_OTLP_ENDPOINT    collector 地址（例：http://localhost:4318）
//   OTEL_EXPORTER_OTLP_HEADERS     k=v,k2=v2
//   OTEL_SERVICE_NAME=xsolve-backend
//   OTEL_TRACES_SAMPLE_RATIO=1     采样率 0~1
//   OTEL_TRACES_DISABLED=0
//   OBS_LOG_PROMPT_CONTENT=0       是否把 prompt/回复全文写进 span 事件（隐私，默认关）
//   OBS_INCIDENT_FILE=true         出错是否落 logs/incidents/*.json
//   OBS_FLIGHT_LIMIT=400           现场缓冲事件上限

export { ctx, runWithContext, withFields, setContext, ctxGet, hasContext } from './context.js';
export {
  Span,
  SPAN_KIND,
  STATUS_CODE,
  startSpan,
  withSpan,
  withSpanSync,
  currentSpan,
  parseTraceparent,
  formatTraceparent,
  newTraceId,
  newSpanId,
  describeError,
  outboundTraceHeaders,
} from './trace.js';
export { logger, initLogger, bridgeConsole, getRecentLogs, loggerStats, shutdownLogger } from './logger.js';
export { emitSpan, flush as flushTraces, shutdown as shutdownTraces, exporterStats, toOtlpJson, peekQueue } from './exporter.js';
export { FlightRecorder, startFlight, getFlight, note, dumpIncident, envFingerprint } from './flight.js';
export { requestContextMiddleware, errorMiddleware, notFoundMiddleware, enrichContext } from './http.js';
export {
  GEN_AI_OPERATION,
  genAiSystem,
  genAiRequestAttrs,
  genAiResponseAttrs,
  spanNameFor,
  setUsage,
  recordMessage,
  withGenAiSpan,
  withToolSpan,
  startGenAiSpan,
  injectTraceHeaders,
  resolveParent,
} from './genai.js';
export { redactValue, redactString, redactHeaders, redactBody, redactUrl, summarizeText } from './redact.js';

import { initLogger } from './logger.js';
import { flush as flushTraces, shutdown as shutdownTraces } from './exporter.js';
import { shutdownLogger } from './logger.js';

/** 进程退出前调用：把队列里的 span 与日志刷干净 */
export async function shutdownObservability() {
  try {
    await flushTraces();
    await shutdownTraces();
  } catch { /* ignore */ }
  try {
    await shutdownLogger();
  } catch { /* ignore */ }
}

/** 初始化（幂等） */
export function initObservability(opts = {}) {
  return initLogger(opts);
}
