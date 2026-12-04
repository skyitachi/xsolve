# 可观测性：结构化日志 / OTel Trace / 出错现场还原

目标只有一句话：**出事时能在一分钟内还原现场**，并且和模型的每一次交互都能在标准
OTel 后端（Jaeger / Tempo / Langfuse / Honeycomb）里直接看成分布式追踪。

零第三方依赖，纯 Node 原生实现，全部代码在 `backend/observability/`（约 1700 行）。

---

## 1. 开箱即用

不做任何配置也会生效：

| 产物 | 位置 | 说明 |
|---|---|---|
| 结构化日志 | `logs/app.jsonl` | 每行一个 JSON，带 `traceId` / `spanId` / `requestId` / `sessionId` |
| Span | `logs/traces.jsonl` | OTLP JSON（和发给 collector 的格式完全一致），本地兜底 |
| 出错现场 | `logs/incidents/<ts>-<traceId>.json` | timeline + 环境指纹 + 会话快照 + 同 trace 日志 |

`logs/` 已在 `.gitignore` 里。所有开关见 `.env.example` 的「可观测性」段。

**日志轮转**：`app.jsonl` 与 `traces.jsonl` 共用同一套轮转（`observability/fileSink.js`）——
单文件超过 `LOG_MAX_BYTES` / `OBS_TRACE_MAX_BYTES`（默认 20 MB）后转成 `.1`，历史保留
`LOG_KEEP` / `OBS_TRACE_KEEP`（默认 3）份，最老的自动删除。轮转是异步的：rename 发生在旧流
`end()` 回调里，这期间到达的行暂存在内存、rename 完补写，**不会丢行**（旧实现同步 rename
会丢最后几行）。`/api/logs` 的 `stats` 里能看到 `rotations` 与当前 `bytes`。

**前端报障时怎么用**：每个响应都带 `x-trace-id` / `x-request-id` 头，SSE 的 `done` / `error`
事件体里也带 `traceId`。拿到这个 id 就能在 `logs/` 里精确定位这一次请求的全部日志、span 与 incident。

---

## 2. 模块职责

| 文件 | 职责 |
|---|---|
| `context.js` | `AsyncLocalStorage` 上下文（requestId / traceId / span / flight / sessionId …） |
| `trace.js` | W3C `traceparent` 解析与生成、`Span` 类、`withSpan`、错误序列化 `describeError` |
| `exporter.js` | span 队列 → 本地 JSONL + OTLP/HTTP JSON（失败只计数，绝不抛给业务） |
| `fileSink.js` | 带大小轮转的 JSONL sink（logger 与 exporter 共用，轮转期间不丢行） |
| `logger.js` | 结构化 JSONL 日志 + 内存环形缓冲（incident 用）+ `console.*` 桥接 |
| `redact.js` | 脱敏：凭据打码、base64 降级为指纹、超长截断、header/body 摘要 |
| `flight.js` | Flight Recorder（环形事件缓冲）与 `dumpIncident()` |
| `http.js` | Express 中间件：请求上下文、server span、访问日志、全局错误现场、404 |
| `genai.js` | OTel GenAI 语义约定助手（`gen_ai.*` 属性、`withGenAiSpan` / `withToolSpan`） |

---

## 3. 日志

```js
import { logger } from './observability/index.js';
logger.info('turn_finished', { outcome: 'ok', duration_ms: 1815 });
```

- 字段：`ts` `level` `msg` + 业务字段 + 自动注入的 `traceId` `spanId` `requestId` `sessionId` `route` `clientIp`
- 级别：`trace|debug|info|warn|error|fatal`，`LOG_LEVEL` 控制
- `console.log/error/warn` 已被桥接（`server.js` 启动时），所以**历史代码不用改**也会进结构化日志，
  原始终端输出保留（Docker 日志不丢）
- 出错时 `err` 字段由 `describeError()` 展开：`type` / `message` / `stack` / `cause`；
  **SDK 抛空对象 `{}` 也会被序列化成可读文本**（`"(empty object)"`），不再是 `[sdk error] {}`

### 脱敏

- `authorization` / `cookie` / `x-api-key` 等一律 `***`
- `sk-...` / `Bearer ...` 之类的凭据字符串正则打码
- `data:image/...;base64,` 这类大块二进制降级为 `{ __binary: true, len, sha256 }`（不落原文）
- prompt / 模型回复**默认只记长度 + sha256 指纹**（产品面向小学生，隐私优先）；
  需要全文时显式开 `OBS_LOG_PROMPT_CONTENT=1`

---

## 4. Trace（OTel）

### span 树

一次真实 turn 的结构（`scripts/check-otel.mjs` 与 E2E 实测）：

```
POST /api/session/:id/turn          (SERVER, root)         ← HTTP 中间件
└── chat deepseek-v4-flash          (CLIENT, gen_ai.*)     ← turnController：span 边界 = 一轮对话
    ├── execute_tool mcp__tutor__calc        (INTERNAL)   ← mcp-tools.js 的 tool() 包装器
    ├── chat deepseek-v4-flash      (CLIENT)               ← vision.js / memory / eval 的每次出站调用
    └── execute_tool mcp__tutor__recognize_problem_image
```

- 入站 `traceparent` 会被**沿用**（前端/网关可以自己开 trace）
- 出站 LLM 请求自动注入 `traceparent`（`injectTraceHeaders()`），跨服务可串联
- MCP 工具、SDK 后台循环、异步落库这些「ALS 上下文已断」的地方，通过
  `session.turnObs` / `resolveParent()` 显式挂父 span，避免散成孤岛

### GenAI 语义约定

LLM span 遵循 [OTel GenAI Semantic Conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/)：

| 属性 | 说明 |
|---|---|
| `gen_ai.operation.name` | `chat` / `embeddings` / `execute_tool` |
| `gen_ai.system` | `anthropic` / `deepseek` / `openai` / `siliconflow` / 兜底为 host |
| `gen_ai.request.model` / `max_tokens` / `temperature` | 请求侧 |
| `gen_ai.response.id` / `model` / `finish_reasons` | 响应侧 |
| `gen_ai.usage.input_tokens` / `output_tokens` | Anthropic 与 OpenAI 字段名都兼容 |
| `gen_ai.tool.name` / `gen_ai.tool.call.id` | 工具 span |
| 事件 | `gen_ai.user.message` / `gen_ai.assistant.message` / `exception` |

span 名遵循 `{operation} {model}`（如 `chat deepseek-v4-flash`、`execute_tool mcp__tutor__calc`），
所以任何 OTel 后端都能直接把它识别成 LLM 调用。

### 接 collector

```bash
# Jaeger（OTLP HTTP 4318）
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
# Langfuse / 需要鉴权的 collector
OTEL_EXPORTER_OTLP_ENDPOINT=https://cloud.langfuse.com/api/public/otel
OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20<pk>
```

本地 `logs/traces.jsonl` 始终保留（`OBS_TRACE_FILE=true`），collector 挂了也不丢数据。
导出失败只累加 `exporterStats().otlpFailed`，**绝不抛给业务代码**。

---

## 5. 出错现场还原（Flight Recorder）

思路：**平时只记轻量事件，出错才整段 dump**。

1. 每个请求 / turn 开一个环形缓冲（`OBS_FLIGHT_LIMIT=400` 条）
2. 各埋点往里塞 100 字节级事件：
   `request` `prompt` `sdk_message` `sdk_stderr` `tool_call` `tool_result` `llm_request`
   `llm_response` `sse` `db` `error` `turn_stall` …
3. 出错时 `dumpIncident(reason, { err, flight, session })` 一次性写出：
   - `timeline`：本轮完整事件序列（含 SDK stderr 原文、工具入参摘要、注入 prompt 指纹）
   - `env`：Node 版本 / 内存 / git commit / **当时生效的模型与 base host 配置**
   - `session`：`sessionSnapshot()` —— `sdkSessionId`、`queryAlive`、`queuePending`、
     最近 25 条 SDK 消息、最近 15 条 stderr、`lastError`
   - `recent_logs`：同 traceId 的最近日志
   - `error`：`describeError()` 展开（空对象也有可读文本）

### 什么时候会 dump

| reason | 触发点 |
|---|---|
| `express_error` | 全局错误中间件（含 body 解析失败） |
| `turn_error` | SDK 发出 error 事件 |
| `turn_stall` / `turn_timeout` | 看门狗判定卡死（见下节） |
| `turn_enqueue_error` | 构造 prompt / 草稿识别阶段抛错 |
| `turn_persist_error` | 落库失败（静默丢数据的高危场景） |
| `sdk_error` / `sdk_resume_recovery` | session.js 的 SDK 循环异常 / resume 自愈 |
| `uncaught_exception` / `unhandled_rejection` | 进程级 |

---

## 6. turn 看门狗（防「AI 静默挂死」）

**问题**：SDK 零消息时既不 `error` 也不 `done`，SSE 永远不结束 —— 前端表现就是
「一直分析不出来结果」，而且日志里什么都看不到。

**兜底**（`turnController.js`）：

| 阈值 | 默认 | 含义 |
|---|---|---|
| `TURN_STALL_MS` | 120s | 多久没收到**任何** SDK 消息就判卡死（正常生成时 `stream_event` 是持续到达的；单个长工具调用最坏 ~60s，所以默认给到 120s） |
| `TURN_MAX_MS` | 600s | 整轮硬上限 |

触发时：落 incident（`turn_stall` / `turn_timeout`）→ SSE 发 `error`（`code: 'TURN_STALL'`）+ `done`
→ 收尾 span。**不会挂死，也不会静默**。

判定「底层查询是否已坏」：本轮模型**零产出**（只收到 SDK 的 init/system 消息，没有任何文本 /
思考 / 工具调用 / result）→ 标记 `queryAlive=false`，下一轮直接 503 `SESSION_QUERY_DEAD`
明确提示「新建对话」，而不是让孩子再白等一次超时。有产出后才静默的（多半是长工具调用）
不判死，避免误杀健康会话。

---

## 7. 验证

```bash
node scripts/check-otel.mjs        # 69 项断言，约 20s
```

三段：
- **A 核心库**（进程内）：traceparent、span 树、GenAI 属性、incident、脱敏、落盘
- **B LLM 调用链**：mock 一个 OpenAI 兼容端点跑 `memory/llm.js`，验证出站带 `traceparent`、
  usage / finish_reason 进 span、失败时 span 为 ERROR、span 推到 mock collector
- **C 真实服务**：起 `backend/server.js`（临时 DB，不碰现网库），验证入站 traceparent 沿用、
  `x-trace-id` 回传、404 / 异常响应带 traceId、异常落 incident、**凭据不进日志**、span 推到 collector

脚本自己起 mock OTLP collector（`/v1/traces`）与 mock LLM，**不需要网络、不需要 API Key**。

---

## 8. 排障手册

| 现象 | 怎么查 |
|---|---|
| 页面报「分析不出来结果」 | 拿响应头 `x-trace-id` → `logs/incidents/` 找同 traceId 的文件；看 `timeline` 最后几项与 `session.sdk.recentStderr` |
| 怀疑模型 / 端点配置 | incident 的 `env.config`（`chat_model` / `chat_base_host` / `vision_api_format`）就是**当时生效**的值 |
| 想知道模型这轮调了什么工具 | incident `timeline` 的 `tool_call` / `tool_result`；或看 `chat_turns.tool_calls_json` |
| 看某次请求的完整链路 | `logs/traces.jsonl` 按 `traceId` 过滤，或在 Jaeger/Tempo 里搜 |
| 排查后端 5xx | `logs/app.jsonl` 里 `level=error` 的 `http_request` + 同 trace 的 incident |
