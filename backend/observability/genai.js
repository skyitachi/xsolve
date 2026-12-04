// GenAI 语义约定助手（OpenTelemetry gen_ai.* 属性）。
//
// 目标：与模型交互的 span 能被任何 OTel 后端（Jaeger / Tempo / Langfuse /
// Honeycomb）直接识别成 LLM 调用，而不是一堆看不懂的自定义字段。
//
// 遵循的约定（OTel Semantic Conventions · GenAI）：
//   span.name            = "{gen_ai.operation.name} {gen_ai.request.model}"
//   gen_ai.operation.name= chat | embeddings | execute_tool
//   gen_ai.system        = anthropic | openai | deepseek | ...
//   gen_ai.request.model / max_tokens / temperature
//   gen_ai.response.id / model / finish_reasons
//   gen_ai.usage.input_tokens / output_tokens
//   事件：gen_ai.user.message / gen_ai.assistant.message / gen_ai.choice
//   工具：gen_ai.tool.name / gen_ai.tool.call.id（span name = "execute_tool {name}"）
//
// 隐私：产品面向小学生，prompt / 回复里可能有孩子的作答内容。
// 默认只记录「长度 + sha256 指纹」；要全文需显式开 OBS_LOG_PROMPT_CONTENT=1。

import { withSpan, startSpan, SPAN_KIND, currentSpan } from './trace.js';
import { ctx, setContext } from './context.js';
import { summarizeText, redactValue } from './redact.js';
import { note } from './flight.js';

export const GEN_AI_OPERATION = Object.freeze({
  CHAT: 'chat',
  EMBEDDINGS: 'embeddings',
  EXECUTE_TOOL: 'execute_tool',
});

function envBool(name, def) {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  return String(v).toLowerCase() !== 'false' && v !== '0';
}

/** 由 baseUrl 推断 gen_ai.system（官方约定值优先，其余用 host） */
export function genAiSystem(baseUrl) {
  const raw = String(baseUrl || '').toLowerCase();
  if (!raw) return 'unknown';
  if (raw.includes('anthropic.com')) return 'anthropic';
  if (raw.includes('deepseek.com')) return 'deepseek';
  if (raw.includes('openai.com')) return 'openai';
  if (raw.includes('siliconflow')) return 'siliconflow';
  if (raw.includes('moonshot')) return 'moonshot';
  if (raw.includes('dashscope') || raw.includes('aliyuncs')) return 'dashscope';
  try {
    return new URL(raw.startsWith('http') ? raw : `https://${raw}`).hostname;
  } catch {
    return 'unknown';
  }
}

/** 请求侧属性 */
export function genAiRequestAttrs({ system, operation, model, maxTokens, temperature, topP, baseUrl } = {}) {
  const attrs = {
    'gen_ai.operation.name': operation || GEN_AI_OPERATION.CHAT,
    'gen_ai.system': system || genAiSystem(baseUrl),
  };
  if (model) attrs['gen_ai.request.model'] = model;
  if (Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0) attrs['gen_ai.request.max_tokens'] = Number(maxTokens);
  if (Number.isFinite(Number(temperature))) attrs['gen_ai.request.temperature'] = Number(temperature);
  if (Number.isFinite(Number(topP))) attrs['gen_ai.request.top_p'] = Number(topP);
  return attrs;
}

export function spanNameFor(operation, model) {
  return model ? `${operation} ${model}` : operation;
}

/** 响应侧属性 */
export function genAiResponseAttrs({ id, model, finishReasons } = {}) {
  const attrs = {};
  if (id) attrs['gen_ai.response.id'] = String(id);
  if (model) attrs['gen_ai.response.model'] = String(model);
  if (finishReasons) {
    attrs['gen_ai.response.finish_reasons'] = Array.isArray(finishReasons) ? finishReasons : [String(finishReasons)];
  }
  return attrs;
}

/** token 用量（同时兼容 Anthropic / OpenAI 字段名） */
export function setUsage(span, usage = {}) {
  if (!span || !usage) return span;
  const input = usage.input_tokens ?? usage.prompt_tokens ?? usage.inputTokens;
  const output = usage.output_tokens ?? usage.completion_tokens ?? usage.outputTokens;
  if (input !== undefined && input !== null) span.setAttribute('gen_ai.usage.input_tokens', Number(input) || 0);
  if (output !== undefined && output !== null) span.setAttribute('gen_ai.usage.output_tokens', Number(output) || 0);
  const cacheRead = usage.cache_read_input_tokens ?? usage.cacheReadInputTokens;
  if (cacheRead !== undefined) span.setAttribute('gen_ai.usage.cache_read_input_tokens', Number(cacheRead) || 0);
  const cacheWrite = usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens;
  if (cacheWrite !== undefined) span.setAttribute('gen_ai.usage.cache_creation_input_tokens', Number(cacheWrite) || 0);
  return span;
}

/**
 * 记录一条消息（prompt / completion）。
 * 默认只落长度与指纹；OBS_LOG_PROMPT_CONTENT=1 时附带全文（已做凭据打码）。
 */
export function recordMessage(span, { role = 'user', content, finishReason, index, toolName } = {}) {
  if (!span) return;
  const text = typeof content === 'string' ? content : JSON.stringify(content ?? '');
  const summary = summarizeText(text, { maxLen: 200 });
  const attrs = {
    role,
    'xsolve.content.len': summary.len,
    'xsolve.content.sha256': summary.sha256,
  };
  if (finishReason) attrs.finish_reason = finishReason;
  if (index !== undefined) attrs.index = index;
  if (toolName) attrs['gen_ai.tool.name'] = toolName;
  if (envBool('OBS_LOG_PROMPT_CONTENT', false)) {
    attrs.content = redactValue(text, { maxLen: 4000, maxDepth: 3 });
  }
  const eventName =
    role === 'assistant' ? 'gen_ai.assistant.message' : role === 'tool' ? 'gen_ai.tool.message' : 'gen_ai.user.message';
  span.addEvent(eventName, attrs);
  return span;
}

/**
 * 解析父 span。
 *
 * 关键：MCP 工具 handler、SDK 后台循环、异步落库这些地方，AsyncLocalStorage 的上下文
 * 经常已经断了（它们不在 HTTP 请求的调用链上）。这时必须靠调用方显式传 parent，
 * 否则工具 span / 视觉 span 会各自变成独立的 root trace，在后端里散成一堆孤岛。
 */
export function resolveParent(opts = {}) {
  return opts.parent || opts.parentSpan || ctx().span || null;
}

/**
 * 包一次 LLM 调用。
 * @param {object} opts { system, operation, model, baseUrl, maxTokens, temperature, url, kind, parent }
 * @param {(span) => Promise<any>} fn
 */
export async function withGenAiSpan(opts, fn) {
  const operation = opts.operation || GEN_AI_OPERATION.CHAT;
  const name = opts.name || spanNameFor(operation, opts.model);
  return withSpan(
    name,
    {
      kind: opts.kind ?? SPAN_KIND.CLIENT,
      parent: resolveParent(opts),
      attributes: {
        ...genAiRequestAttrs(opts),
        ...(opts.url ? { 'url.full': redactUrlForAttr(opts.url) } : {}),
        ...(opts.attributes || {}),
      },
    },
    async (span) => {
      note('llm_request', {
        system: opts.system || genAiSystem(opts.baseUrl),
        model: opts.model,
        url: redactUrlForAttr(opts.url),
        max_tokens: opts.maxTokens,
        timeout_ms: opts.timeoutMs,
        tag: opts.tag,
      });
      const started = Date.now();
      try {
        const out = await fn(span);
        note('llm_response', { ok: true, elapsed_ms: Date.now() - started });
        return out;
      } catch (e) {
        note('llm_response', { ok: false, elapsed_ms: Date.now() - started, err: e });
        throw e;
      }
    },
  );
}

/**
 * 包一次工具调用（execute_tool span）。
 * @param {string} toolName
 * @param {object} [meta] { callId, description, input, parent }
 */
export async function withToolSpan(toolName, meta, fn) {
  const name = `${GEN_AI_OPERATION.EXECUTE_TOOL} ${toolName}`;
  return withSpan(
    name,
    {
      kind: SPAN_KIND.INTERNAL,
      parent: resolveParent(meta),
      attributes: {
        'gen_ai.operation.name': GEN_AI_OPERATION.EXECUTE_TOOL,
        'gen_ai.tool.name': toolName,
        ...(meta?.callId ? { 'gen_ai.tool.call.id': String(meta.callId) } : {}),
        ...(meta?.description ? { 'gen_ai.tool.description': String(meta.description).slice(0, 200) } : {}),
      },
    },
    async (span) => {
      note('tool_call', { name: toolName, input: meta?.input });
      const started = Date.now();
      try {
        const out = await fn(span);
        note('tool_result', { name: toolName, ok: true, elapsed_ms: Date.now() - started });
        return out;
      } catch (e) {
        note('tool_result', { name: toolName, ok: false, elapsed_ms: Date.now() - started, err: e });
        throw e;
      }
    },
  );
}

/** 给出站请求注入 traceparent（没有活跃 span 时原样返回） */
export function injectTraceHeaders(headers = {}) {
  const span = currentSpan();
  if (!span) return headers;
  return { ...headers, traceparent: span.traceparent() };
}

function redactUrlForAttr(url) {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(url || '').split('?')[0];
  }
}

/** 手工建一个 LLM span（用于 SDK 长驻会话这种「跨多次请求」的场景，调用方自己 end） */
export function startGenAiSpan(opts = {}) {
  const operation = opts.operation || GEN_AI_OPERATION.CHAT;
  return startSpan(opts.name || spanNameFor(operation, opts.model), {
    kind: opts.kind ?? SPAN_KIND.CLIENT,
    parent: resolveParent(opts),
    attributes: { ...genAiRequestAttrs(opts), ...(opts.attributes || {}) },
  });
}

export { ctx, setContext };
