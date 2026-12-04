// 视觉识别子代理：调用视觉模型识别图片（题目OCR + 草稿手写识别）
// 支持 Anthropic Messages API 格式和 OpenAI Chat Completions 格式
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VISION_SUBAGENT_PROMPT, VISION_DOCUMENT_PROMPT, VISION_TIMEOUT_MS, VISION_MAX_TOKENS, getVisionRecognitionMaxTokens,
  VISION_DOC_MAX_TOKENS_FALLBACK, getVisionDocMaxTokens } from './config.js';
import {
  logger,
  withGenAiSpan,
  withSpan,
  genAiSystem,
  setUsage,
  recordMessage,
  injectTraceHeaders,
  note,
  SPAN_KIND,
} from './observability/index.js';

// API 配置读取（环境变量 + ~/.claude/settings.json）
// 视觉子代理的 API_KEY / BASE_URL 可与主对话模型分开配置：
//   - 单独配置了 VISION_API_KEY / VISION_BASE_URL 时优先使用
//   - 否则继承主对话模型的配置（ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL 等）
export function getVisionApiConfig() {
  let baseUrl = process.env.VISION_BASE_URL
    || process.env.ANTHROPIC_BASE_URL
    || process.env.OPENAI_BASE_URL;
  let apiKey = process.env.VISION_API_KEY
    || process.env.ANTHROPIC_API_KEY
    || process.env.ANTHROPIC_AUTH_TOKEN
    || process.env.OPENAI_API_KEY;

  if (!baseUrl || !apiKey) {
    try {
      const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
      if (fs.existsSync(settingsPath)) {
        const s = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
        const env = s.env || {};
        baseUrl = baseUrl || env.VISION_BASE_URL || env.ANTHROPIC_BASE_URL;
        apiKey = apiKey || env.VISION_API_KEY || env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN;
      }
    } catch { /* ignore */ }
  }
  if (!baseUrl) baseUrl = 'https://api.anthropic.com';
  return { baseUrl: baseUrl.replace(/\/+$/, ''), apiKey };
}

// 已知只提供 OpenAI 兼容协议的平台域名。
// 这些地址上不存在 Anthropic 的 /v1/messages，必须走 /v1/chat/completions。
// 用途：即使漏配 VISION_API_FORMAT，也能按地址自动纠偏 ——
// 历史上踩过这个坑：VISION_API_FORMAT=openai 被注释掉后，推断成 anthropic，
// 请求全打到 SiliconFlow 的 /v1/messages 上，视觉识别整体不可用。
const OPENAI_COMPATIBLE_HOSTS = [
  'api.siliconflow.cn',
  'api.siliconflow.com',
  'api.deepseek.com',
  'dashscope.aliyuncs.com',
  'open.bigmodel.cn',
  'ark.cn-beijing.volces.com',
  'api.moonshot.cn',
  'api.openai.com',
  'api.groq.com',
  'openrouter.ai',
  'api.together.xyz',
];

/** 地址是否属于「只支持 OpenAI 兼容协议」的平台 */
export function isOpenAiCompatibleUrl(baseUrl) {
  if (!baseUrl) return false;
  try {
    const u = new URL(baseUrl);
    // 显式带 /anthropic 路径的一律按 anthropic 处理（如 https://api.deepseek.com/anthropic）
    if (/\/anthropic\b/i.test(u.pathname)) return false;
    const host = u.hostname.toLowerCase();
    return OPENAI_COMPATIBLE_HOSTS.some((d) => host === d || host.endsWith('.' + d));
  } catch {
    return false;
  }
}

/**
 * 判断应该使用哪种 API 格式
 * - 默认使用 Anthropic 格式（因为主 SDK 只支持 Anthropic 格式，代理必须兼容此格式）
 * - 设置 VISION_API_FORMAT=openai / anthropic 可强制指定（最高优先级）
 * - 传入 baseUrl 时，若该地址属于已知的 OpenAI 兼容平台，自动判为 openai
 *   （注意 isOpenAiCompatibleUrl 里有一条硬规则：路径含 /anthropic 一律按 anthropic）
 * - 视觉单独配置了 VISION_BASE_URL 时，默认 anthropic
 * - 未单独配置视觉地址时：只设了 OPENAI_BASE_URL 而没设 ANTHROPIC_BASE_URL，使用 OpenAI 格式
 *
 * ⚠️ 除纯视觉调用点，其它调用点（主对话 / Judge / 记忆 LLM / 管理页自测）也**必须传 baseUrl**：
 *    无参调用时本函数只看 VISION_API_FORMAT / VISION_BASE_URL 这几个变量，会被视觉配置污染。
 *    判错协议的后果不是「降级」而是直接 404 —— 实测 https://api.deepseek.com/anthropic
 *    只吃 Anthropic 协议：POST {base}/v1/messages 返回 200，POST {base}/v1/chat/completions 返回 404。
 *
 * @param {string} [baseUrl] 实际要请求的地址；传入可让判断更准确（所有调用点都应传）
 */
export function resolveApiFormat(baseUrl) {
  const explicit = process.env.VISION_API_FORMAT;
  if (explicit === 'openai') return 'openai';
  if (explicit === 'anthropic') return 'anthropic';
  if (baseUrl && isOpenAiCompatibleUrl(baseUrl)) return 'openai';
  if (process.env.VISION_BASE_URL) return 'anthropic';
  if (process.env.OPENAI_BASE_URL && !process.env.ANTHROPIC_BASE_URL) return 'openai';
  return 'anthropic';
}

/**
 * 解析视觉模型名称
 * 优先级：
 * 1. VISION_MODEL 环境变量（显式指定）
 * 2. Anthropic 格式下：CLAUDE_MODEL（复用主对话模型，Claude 原生支持视觉）
 * 3. Anthropic 官方 API 默认：claude-sonnet-4-20250514
 * 4. 其他情况：返回 null（需报错提示用户设置）
 */
function resolveVisionModel(apiFormat, baseUrl) {
  if (process.env.VISION_MODEL) return process.env.VISION_MODEL;

  const isOfficialAnthropic = /anthropic\.com$/i.test(new URL(baseUrl).hostname);

  if (apiFormat === 'anthropic') {
    if (process.env.CLAUDE_MODEL) return process.env.CLAUDE_MODEL;
    if (isOfficialAnthropic) return 'claude-sonnet-4-20250514';
    return null;
  }
  return null; // OpenAI 格式必须显式指定
}

/**
 * 调用视觉模型识别图片
 * @param {string} imageDataUrl - data:image/...;base64,... 格式
 * @param {Function} emit - UI事件推送函数 (event, data) => void
 * @param {string} [customPrompt] - 自定义Prompt（不传则使用题目识别默认Prompt）
 * @returns {Promise<string>} 识别结果文本
 */
export async function runVisionHttp(imageDataUrl, emit, customPrompt, opts = {}) {
  // 观测包装：真正的实现是 runVisionHttpCore（保持原逻辑不动），
  // 这里只负责建 GenAI span、把响应诊断（usage / finish_reason / response id）挂上去。
  const { baseUrl } = getVisionApiConfig();
  const apiFormat = resolveApiFormat(baseUrl);
  const model = resolveVisionModel(apiFormat, baseUrl) || 'unknown';
  const diag = {};
  const text = await withGenAiSpan(
    {
      system: genAiSystem(baseUrl),
      operation: 'chat',
      model,
      maxTokens: customPrompt ? VISION_MAX_TOKENS : getVisionRecognitionMaxTokens(),
      url: apiFormat === 'anthropic' ? `${baseUrl}/v1/messages` : `${baseUrl}/v1/chat/completions`,
      timeoutMs: opts.timeoutMs,
      tag: opts.tag || (customPrompt ? 'scratch-ocr' : 'recognize-image'),
      parent: opts.parentSpan,
      attributes: {
        'xsolve.vision.api_format': apiFormat,
        'xsolve.vision.has_custom_prompt': !!customPrompt,
        'xsolve.vision.image_bytes': String(imageDataUrl || '').length,
      },
    },
    async (span) => {
      const out = await runVisionHttpCore(imageDataUrl, emit, customPrompt, { ...opts, _obsDiag: diag });
      applyDiag(span, diag, out);
      return out;
    },
  );
  return text;
}

/** 把 core 里采集到的响应诊断挂到 span 上 */
function applyDiag(span, diag, outText) {
  if (!span) return;
  if (diag.usage) setUsage(span, diag.usage);
  if (diag.responseId) span.setAttribute('gen_ai.response.id', String(diag.responseId));
  if (diag.responseModel) span.setAttribute('gen_ai.response.model', String(diag.responseModel));
  if (diag.finishReason) span.setAttribute('gen_ai.response.finish_reasons', [String(diag.finishReason)]);
  if (diag.httpStatus) span.setAttribute('http.response.status_code', Number(diag.httpStatus));
  if (diag.reasoningChars) span.setAttribute('xsolve.vision.reasoning_chars', Number(diag.reasoningChars));
  if (typeof outText === 'string' && outText) recordMessage(span, { role: 'assistant', content: outText, finishReason: diag.finishReason });
}

async function runVisionHttpCore(imageDataUrl, emit, customPrompt, opts = {}) {
  const diag = opts._obsDiag || null;
  const m = String(imageDataUrl).match(/^data:([^;]+);base64,(.*)$/);
  if (!m) throw new Error('invalid image data url');
  const mediaType = m[1], base64Data = m[2];

  const { baseUrl, apiKey } = getVisionApiConfig();
  if (!apiKey) throw new Error('未找到 API Key。请设置 VISION_API_KEY 或 ANTHROPIC_API_KEY 环境变量。');

  const apiFormat = resolveApiFormat(baseUrl);
  const model = resolveVisionModel(apiFormat, baseUrl);

  if (!model) {
    if (apiFormat === 'openai') {
      throw new Error(
        '使用 OpenAI 兼容格式时必须指定视觉模型。\n' +
        '请设置环境变量 VISION_MODEL，例如：\n' +
        '  VISION_MODEL=Pro/Qwen/Qwen2.5-VL-7B-Instruct\n' +
        '（SiliconFlow 等平台可用的视觉模型通常以 VL/VLM 结尾）'
      );
    }
    throw new Error(
      '使用自定义 API 代理时必须指定模型。\n' +
      '请设置 CLAUDE_MODEL（主对话+视觉共用，推荐）或 VISION_MODEL（单独指定视觉模型）：\n' +
      '  CLAUDE_MODEL=claude-sonnet-4-20250514\n' +
      `当前 API 地址: ${baseUrl}`
    );
  }

  const isScratch = !!customPrompt;
  const sysPrompt = customPrompt || VISION_SUBAGENT_PROMPT;
  // 题目识别（默认 prompt）可能是一整页多道题，输出上限必须够；草稿识别等自定义 prompt 保持 2048。
  // 上限只是 cap，单题时并不会多花 token / 多等时间。
  const maxTokens = isScratch ? VISION_MAX_TOKENS : getVisionRecognitionMaxTokens();
  // opts.userPrompt 让调用方（如错题本的拍照解析）能给出与自身任务匹配的用户指令；
  // 不传时保持原有两种默认文案不变。
  const userPrompt = opts.userPrompt
    || (isScratch
      ? '请识别图片中的手写内容，按指定的JSON格式直接输出结果。'
      : '请识别这张图片里的全部小学数学题目，按指定格式逐题输出（只有一道题也输出一个【题目 1】块）。');

  if (emit) emit('ui_event', { type: 'vision_subagent_started', model, format: apiFormat });

  const t0 = Date.now();
  // 视觉平台会长时间不返回；必须带超时，否则调用方
  // （如 turnController 的草稿自动识别）会被永久挂住。
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : VISION_TIMEOUT_MS;

  // 组装请求（额外参数用于「关掉推理」重试）
  let url, headers, basePayload;
  if (apiFormat === 'anthropic') {
    url = `${baseUrl}/v1/messages`;
    headers = {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    };
    basePayload = {
      model,
      max_tokens: maxTokens,
      system: sysPrompt,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64Data } },
          { type: 'text', text: userPrompt }
        ]
      }]
    };
  } else {
    const promptText = sysPrompt + '\n\n' + userPrompt;
    url = /\/v\d+\//.test(baseUrl) ? `${baseUrl}/chat/completions` : `${baseUrl}/v1/chat/completions`;
    headers = {
      'content-type': 'application/json',
      'authorization': `Bearer ${apiKey}`
    };
    basePayload = {
      model,
      max_tokens: maxTokens,
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: imageDataUrl } },
          { type: 'text', text: promptText }
        ]
      }]
    };
  }

  async function postOnce(extra, msgs) {
    const payload = { ...basePayload, ...(msgs ? { messages: msgs } : {}), ...(extra || {}) };
    let timedOut = false;
    const ac = new AbortController();
    const to = setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs);
    let resp;
    try {
      // 注入 W3C traceparent：让网关/上游日志能与我们的 trace 对齐（可用 OBS_INJECT_TRACEPARENT=0 关闭）
      resp = await fetch(url, { method: 'POST', headers: injectTraceHeaders(headers), body: JSON.stringify(payload), signal: ac.signal });
    } catch (e) {
      if (timedOut || e.name === 'AbortError') {
        logger.error('vision_timeout', { component: 'vision', model, timeout_ms: timeoutMs, url });
        const err = new Error(`视觉 API 超时：${timeoutMs}ms 内未返回（模型 ${model}）`);
        err.code = 'VISION_TIMEOUT';
        throw err;
      }
      logger.error('vision_network_error', { component: 'vision', model, url, err: e });
      const err = new Error(`视觉 API 网络错误: ${e.message}\n地址: ${baseUrl}, 模型: ${model}`);
      err.code = 'VISION_NETWORK';
      throw err;
    } finally {
      clearTimeout(to);
    }
    if (diag) diag.httpStatus = resp.status;
    const text = await resp.text();
    return { resp, body: text };
  }

  // 解析响应体 → 文本 + 诊断信息
  function extract(body) {
    let text = '';
    let finishReason = null;
    let reasoningChars = 0;
    let parsed = false;
    try {
      const j = JSON.parse(body);
      parsed = true;
      if (diag) {
        diag.usage = j.usage || null;
        diag.responseId = j.id || null;
        diag.responseModel = j.model || null;
      }
      if (apiFormat === 'anthropic') {
        for (const block of (j.content || [])) {
          if (block.type === 'text' && block.text) text += block.text;
        }
        finishReason = j.stop_reason || null;
      } else {
        const msg = j.choices?.[0]?.message || {};
        const content = msg.content;
        if (Array.isArray(content)) {
          text = content.filter(b => b.type === 'text').map(b => b.text).join('');
        } else {
          text = content || '';
        }
        finishReason = j.choices?.[0]?.finish_reason || null;
        // 推理模型把额度全花在思考上时 content 为空，这里留个指纹用于判断
        reasoningChars = String(msg.reasoning_content || '').length;
      }
    } catch {
      text = body;
    }
    if (diag) {
      diag.finishReason = finishReason;
      diag.reasoningChars = reasoningChars;
    }
    text = (text || '')
      .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .trim();
    return { text, parsed, finishReason, reasoningChars };
  }

  function httpError(resp, body) {
    let detail = body.slice(0, 1500);
    try {
      const j = JSON.parse(body);
      const msg = j.error?.message || j.message || JSON.stringify(j.error || j);
      if (/not a VLM|not.*vision|VLM|not support.*image|does not support/i.test(msg)) {
        detail = `模型 "${model}" 不支持图片识别。\n请确认该模型支持视觉输入，或设置 VISION_MODEL 指定视觉模型。\n如果代理是 Anthropic 兼容的，Claude 模型都支持视觉。\n原始错误：${msg}`;
      } else if (/model.*not found|invalid model|unknown model|model.*exist/i.test(msg)) {
        detail = `模型 "${model}" 在该 API 上不存在。\n请通过 CLAUDE_MODEL 或 VISION_MODEL 设置正确的模型名称。\n原始错误：${msg}`;
      } else if (/invalid api key|auth|unauthorized|forbidden/i.test(msg)) {
        detail = `API Key 鉴权失败，请检查 ANTHROPIC_API_KEY 是否正确。\n原始错误：${msg}`;
      } else {
        detail = msg;
      }
    } catch { /* ignore */ }
    console.error('[vision] HTTP', resp.status, detail.slice(0, 300));
    return new Error(`视觉 API HTTP ${resp.status}: ${detail}`);
  }

  console.log(`[vision] POST ${url} model=${model} format=${apiFormat} timeout=${timeoutMs}ms max_tokens=${maxTokens}`);

  // 不同协议接受的「关闭推理」参数不同：Anthropic 用 thinking，OpenAI 兼容网关
  // 常见 thinking / reasoning_effort 两种写法。按协议给，避免把不认识的参数发给官方端点。
  const noReasoning = apiFormat === 'anthropic'
    ? { thinking: { type: 'disabled' } }
    : { thinking: { type: 'disabled' }, reasoning_effort: 'none' };
  const forceNoReasoning = String(process.env.VISION_DISABLE_REASONING || '').toLowerCase() === 'true';

  let first = await postOnce(forceNoReasoning ? noReasoning : null);
  // 端点不认这些参数时会 4xx：退回普通请求，别因为一个优化参数把功能弄挂
  if (forceNoReasoning && !first.resp.ok && first.resp.status >= 400 && first.resp.status < 500) {
    console.warn(`[vision] 端点不接受关闭推理参数（HTTP ${first.resp.status}），退回普通请求`);
    first = await postOnce(null);
  }
  const { resp, body } = first;
  if (!resp.ok) throw httpError(resp, body);
  let out = extract(body);

  // 失败模式：推理模型把 max_tokens 全用在 reasoning 上，content 返回空串
  // （指纹：finish_reason=length、reasoning_content 很长、content 为空）。
  // 未显式配置 VISION_DISABLE_REASONING 时，这里自动关推理重试一次 ——
  // 实测 deepseek 系模型由此从「永远拿不到输出」变成秒级返回正确 JSON。
  const looksLikeReasoningStarved =
    !out.text && out.parsed && out.finishReason === 'length' && out.reasoningChars > 0;

  if (!out.text && looksLikeReasoningStarved && !forceNoReasoning) {
    console.warn('[vision] content 为空且推理占满额度，关闭 reasoning 重试…');
    try {
      const retry = await postOnce(noReasoning);
      if (retry.resp.ok) {
        const out2 = extract(retry.body);
        if (out2.text) out = out2;
      } else {
        console.error('[vision] 关闭 reasoning 重试被拒: HTTP', retry.resp.status, retry.body.slice(0, 200));
      }
    } catch (e) {
      console.error('[vision] 关闭 reasoning 重试失败:', e.message);
    }
  }

  // 长度截断续写：一张图里也可能是一整页十几道题，max_tokens 不够会在半道断掉。
  // 断掉的结果「看起来成功」（前几题完整），静默当成全部是最坏的失败模式 → 续写补齐。
  let fullText = out.text;
  let continuations = 0;
  const MAX_CONTINUATIONS = isScratch ? 0 : 2;
  while (fullText && out.finishReason === 'length' && continuations < MAX_CONTINUATIONS) {
    continuations++;
    console.warn(`[vision] 识别被长度截断（续写第 ${continuations} 轮），已转录 ${fullText.length} 字符`);
    const msgs = [
      ...basePayload.messages,
      { role: 'assistant', content: fullText },
      { role: 'user', content: '继续：从上一道题之后接着转录剩下的题目，不要重复已经输出过的内容，格式与前文一致。' },
    ];
    let next;
    try {
      next = await postOnce(forceNoReasoning ? noReasoning : null, msgs);
    } catch (e) {
      console.error('[vision] 续写失败:', e.message);
      break;
    }
    if (!next.resp.ok) {
      console.error('[vision] 续写被拒: HTTP', next.resp.status, next.body.slice(0, 200));
      break;
    }
    const out2 = extract(next.body);
    if (!out2.text) break;
    fullText = fullText + '\n' + out2.text;
    out = out2;
  }

  const text = fullText;
  if (!text) {
    const hint = looksLikeReasoningStarved
      ? '\n诊断：模型的推理内容占满了 max_tokens，导致正文为空。已自动尝试关闭 reasoning 仍失败。' +
        '\n可调大视觉输出上限（当前 ' + maxTokens + '，配置项 VISION_DOC_MAX_TOKENS）或更换视觉模型。'
      : '';
    throw new Error(`视觉模型没有返回文本内容（model=${model}, format=${apiFormat}）${hint}`);
  }

  console.log(`[vision] recognized ${text.length} chars in ${Date.now() - t0}ms via ${model}`);
  if (emit) emit('ui_event', { type: 'vision_subagent_done', length: text.length, elapsed_ms: Date.now() - t0 });
  return text;
}

// 兼容旧接口名
export function runVisionSubagent(imageDataUrl, emit) {
  return runVisionHttp(imageDataUrl, emit);
}

// ==========================================================================
// 文件输入（DeepSeek Files API）：PDF / Word / PPT 上传解析后拿 file_id，
// 再用 document block 引用给视觉模型识别题面。仅 DeepSeek 官方 API 支持。
// ==========================================================================

const DOCUMENT_PURPOSES = ['text_recognition', 'rich_layout_recognition'];

/** 文件扩展名 → mediaType（上传 multipart 与 document block 都要用） */
const DOC_MIME = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff',
};

/** 判断给定的视觉 API 是否支持文件输入（目前只有 DeepSeek 官方 API 支持 document block + Files API） */
export function supportsDocumentInput(baseUrl) {
  try { return /deepseek\.com$/i.test(new URL(baseUrl || '').hostname); } catch { return false; }
}

/**
 * 上传一个文档（PDF/Word/PPT/图片）到 DeepSeek Files API 解析，返回 file_id。
 * 解析在服务端完成，返回前会阻塞（文档大时可能几十秒，超时由调用方控制）。
 *
 * @param {string} base64Data  文件内容（不含 dataURL 前缀）的 base64
 * @param {string} filename    原始文件名（用于推断 mediaType）
 * @param {string} purpose     'text_recognition'（纯文本，丢图）| 'rich_layout_recognition'（图文混排，保留图表）
 * @returns {Promise<{file_id:string, filename:string, purpose:string, media_type:string}>}
 */
export async function uploadDocumentFile(base64Data, filename, purpose = 'rich_layout_recognition') {
  const { baseUrl } = getVisionApiConfig();
  // 文件上传不是 LLM 调用，但属于「一次外部依赖请求」，给个 CLIENT span 便于定位耗时与失败
  return withSpan(
    `files.upload ${purpose}`,
    {
      kind: SPAN_KIND.CLIENT,
      attributes: {
        'http.request.method': 'POST',
        'url.full': `${baseUrl}/files`,
        'xsolve.file.name': String(filename || '').slice(0, 120),
        'xsolve.file.purpose': purpose,
        'xsolve.file.base64_len': String(base64Data || '').length,
      },
    },
    async (span) => {
      const out = await uploadDocumentFileCore(base64Data, filename, purpose);
      span.setAttribute('xsolve.file.id', String(out?.file_id || '').slice(0, 40));
      return out;
    },
  );
}

async function uploadDocumentFileCore(base64Data, filename, purpose = 'rich_layout_recognition') {
  const { baseUrl, apiKey } = getVisionApiConfig();
  if (!apiKey) throw new Error('未找到 API Key，无法上传文档。');

  if (!supportsDocumentInput(baseUrl)) {
    throw new Error('当前视觉 API 地址不支持文件输入（需要 DeepSeek 官方 API）。请把 VISION_BASE_URL 设为 https://api.deepseek.com');
  }
  if (!DOCUMENT_PURPOSES.includes(purpose)) {
    throw new Error(`purpose 必须是 ${DOCUMENT_PURPOSES.join(' / ')}`);
  }

  const ext = (filename.split('.').pop() || '').toLowerCase();
  const mediaType = DOC_MIME[ext] || 'application/octet-stream';
  const buf = Buffer.from(base64Data, 'base64');
  if (buf.length === 0) throw new Error('文件内容为空');

  // 用原生 FormData + Blob 组 multipart（purpose 字段必须放在 file 字段之前）
  const form = new FormData();
  form.append('purpose', purpose);
  form.append('file', new Blob([buf], { type: mediaType }), filename);

  const url = `${baseUrl}/files`;
  console.log(`[files] POST ${url} name=${filename} size=${buf.length} purpose=${purpose}`);

  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}` },
    body: form,
  });
  const text = await resp.text();
  if (!resp.ok) {
    let detail = text.slice(0, 800);
    try { const j = JSON.parse(text); detail = j.error?.message || j.message || detail; } catch { /* ignore */ }
    console.error('[files] upload failed', resp.status, detail.slice(0, 300));
    throw new Error(`文档上传失败 HTTP ${resp.status}: ${detail}`);
  }
  let j;
  try { j = JSON.parse(text); } catch { throw new Error('文档上传返回非 JSON：' + text.slice(0, 300)); }
  const fileId = j.id;
  if (!fileId) throw new Error('文档上传未返回 file_id：' + text.slice(0, 300));
  console.log(`[files] parsed file_id=${fileId} bytes=${j.bytes}`);
  return { file_id: fileId, filename: j.filename || filename, purpose: j.purpose || purpose, media_type: mediaType, bytes: j.bytes || buf.length };
}

/**
 * 用 file_id 引用一个已解析的文档，调用视觉模型识别题面。
 * 与 runVisionHttp 同构，只是 content 里用 document block 而非 image block。
 *
 * @param {string} fileId  uploadDocumentFile 返回的 file_id
 * @param {Function} emit  UI 事件推送
 * @param {string} [customPrompt]  自定义 prompt（默认用题目识别 prompt）
 * @returns {Promise<string>}  识别文本
 */
export async function runVisionDocument(fileId, emit, customPrompt, opts = {}) {
  const { baseUrl } = getVisionApiConfig();
  const apiFormat = resolveApiFormat(baseUrl);
  const model = resolveVisionModel(apiFormat, baseUrl) || 'unknown';
  const diag = {};
  return withGenAiSpan(
    {
      system: genAiSystem(baseUrl),
      operation: 'chat',
      model,
      maxTokens: getVisionDocMaxTokens(),
      url: apiFormat === 'anthropic' ? `${baseUrl}/v1/messages` : `${baseUrl}/v1/chat/completions`,
      timeoutMs: VISION_TIMEOUT_MS,
      tag: 'recognize-document',
      parent: opts.parentSpan,
      attributes: {
        'xsolve.vision.api_format': apiFormat,
        'xsolve.vision.file_id': String(fileId || '').slice(0, 40),
      },
    },
    async (span) => {
      const out = await runVisionDocumentCore(fileId, emit, customPrompt, diag);
      applyDiag(span, diag, out);
      return out;
    },
  );
}

async function runVisionDocumentCore(fileId, emit, customPrompt, diag) {
  const { baseUrl, apiKey } = getVisionApiConfig();
  if (!apiKey) throw new Error('未找到 API Key。');
  if (!supportsDocumentInput(baseUrl)) {
    throw new Error('当前视觉 API 地址不支持文件输入（需要 DeepSeek 官方 API）。');
  }
  const apiFormat = resolveApiFormat(baseUrl);
  const model = resolveVisionModel(apiFormat, baseUrl);
  if (!model) throw new Error('未指定视觉模型，请设置 VISION_MODEL 或 CLAUDE_MODEL。');

  // 文档是「整份试卷（多题）」，必须用全文逐题转录 prompt。
  // 单图 prompt 的输出格式只有一个 TOPIC/TEXT 字段，结构上装不下多题 ——
  // 直接复用它时模型只能挑一道题塞进去（真实故障：15 题的随堂测试卷只认出第 14 题，
  // 下游拆题 subagent 拿到 121 字符自然只拆出 1 道）。
  const sysPrompt = customPrompt || VISION_DOCUMENT_PROMPT;
  const userPrompt = customPrompt
    ? '请按指定格式输出识别结果。'
    : '请把这份试卷的全部题目逐题完整转录出来，按指定格式输出。一道题都不能漏。';
  // 输出上限独立于单图识别（2048 装不下整份试卷），且惰性读取以便管理页调整。
  const maxTokens = getVisionDocMaxTokens();

  if (emit) emit('ui_event', { type: 'vision_subagent_started', model, format: apiFormat, file: fileId });
  const t0 = Date.now();
  const timeoutMs = VISION_TIMEOUT_MS;

  let url, headers, payload;
  if (apiFormat === 'anthropic') {
    url = `${baseUrl}/v1/messages`;
    headers = {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      // Messages API 引用 file 需要此 beta 头
      'anthropic-beta': 'files-api-2025-04-14',
    };
    payload = {
      model, max_tokens: maxTokens, system: sysPrompt,
      messages: [{
        role: 'user',
        content: [
          { type: 'document', source: { type: 'file', file_id: fileId } },
          { type: 'text', text: userPrompt },
        ],
      }],
      thinking: { type: 'disabled' },
    };
  } else {
    // OpenAI 兼容（DeepSeek 的 Chat Completions）：引用已解析文件用 type=file + file_id
    // （实测 DeepSeek 期望的变体是 `file` 而非 `document`，`document` 会 422）
    url = /\/v\d+\//.test(baseUrl) ? `${baseUrl}/chat/completions` : `${baseUrl}/v1/chat/completions`;
    headers = { 'content-type': 'application/json', 'authorization': `Bearer ${apiKey}` };
    const promptText = sysPrompt + '\n\n' + userPrompt;
    payload = {
      model, max_tokens: maxTokens,
      messages: [{
        role: 'user',
        content: [
          { type: 'file', file_id: fileId },
          { type: 'text', text: promptText },
        ],
      }],
    };
  }

  console.log(`[vision] POST ${url} model=${model} format=${apiFormat} file=${fileId} max_tokens=${maxTokens}`);

  // 关闭推理的补充参数（OpenAI 网关常见 thinking / reasoning_effort 两种写法）。
  // 文档转录是机械抄写，没有推理必要；开推理只会把输出额度烧在 reasoning 上
  // （NAS 实测：2048 全给 reasoning、正文空、白等 12s 再重试）。
  // 因此文档路径**默认关**，显式 VISION_DISABLE_REASONING=false 才打开。
  const forceNoReasoning = String(process.env.VISION_DISABLE_REASONING ?? 'true').toLowerCase() !== 'false';
  const noReasoning = { thinking: { type: 'disabled' }, reasoning_effort: 'none' };
  const baseExtra = forceNoReasoning ? noReasoning : null;

  async function postOnce(extra, msgs) {
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), timeoutMs);
    try {
      let body2 = payload;
      if (msgs) body2 = { ...body2, messages: msgs };
      if (extra) body2 = { ...body2, ...extra };
      const r = await fetch(url, { method: 'POST', headers: injectTraceHeaders(headers), body: JSON.stringify(body2), signal: ac.signal });
      const txt = await r.text();
      if (diag) diag.httpStatus = r.status;
      return { resp: r, body: txt };
    } catch (e) {
      const timedOut = ac.signal.aborted;
      throw new Error(timedOut
        ? `视觉 API 超时：${timeoutMs}ms 内未返回`
        : `视觉 API 网络错误: ${e.message}`);
    } finally { clearTimeout(to); }
  }

  // 解析响应 → 文本 + 诊断指纹（与 runVisionHttp 对齐）
  function extract(body) {
    let text = '';
    let finishReason = null;
    let reasoningChars = 0;
    let parsed = false;
    try {
      const j = JSON.parse(body);
      parsed = true;
      if (diag) {
        diag.usage = j.usage || null;
        diag.responseId = j.id || null;
        diag.responseModel = j.model || null;
      }
      if (apiFormat === 'anthropic') {
        for (const block of (j.content || [])) if (block.type === 'text' && block.text) text += block.text;
        finishReason = j.stop_reason || null;
      } else {
        const msg = j.choices?.[0]?.message || {};
        const c = msg.content;
        text = Array.isArray(c) ? c.filter(b => b.type === 'text').map(b => b.text).join('') : (c || '');
        finishReason = j.choices?.[0]?.finish_reason || null;
        reasoningChars = String(msg.reasoning_content || '').length;
      }
    } catch { text = body; }
    if (diag) {
      diag.finishReason = finishReason;
      diag.reasoningChars = reasoningChars;
    }
    text = (text || '')
      .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .trim();
    return { text, parsed, finishReason, reasoningChars };
  }

  let first;
  try {
    first = await postOnce(baseExtra);
  } catch (e) {
    throw e;
  }
  if (!first.resp.ok) {
    let detail = first.body.slice(0, 1500);
    try { const jj = JSON.parse(first.body); detail = jj.error?.message || jj.message || detail; } catch { /* ignore */ }
    // 「配置值合法但目标模型吃不下」：deepseek-chat 这类模型输出上限只有 8k，
    // 传 16384 会被 400 拒绝。降档重试一次，别让整份试卷识别报废。
    const tooLarge = first.resp.status === 400
      && maxTokens > VISION_DOC_MAX_TOKENS_FALLBACK
      && /max[_\s-]?tokens|max[_\s-]?output|too large|exceed|maximum/i.test(detail);
    if (tooLarge) {
      console.warn(`[vision] 模型 ${model} 不接受 max_tokens=${maxTokens}（${detail.slice(0, 120)}），自动降到 ${VISION_DOC_MAX_TOKENS_FALLBACK} 重试`);
      payload = { ...payload, max_tokens: VISION_DOC_MAX_TOKENS_FALLBACK };
      first = await postOnce(baseExtra);
      if (!first.resp.ok) {
        detail = first.body.slice(0, 1500);
        try { const jj = JSON.parse(first.body); detail = jj.error?.message || jj.message || detail; } catch { /* ignore */ }
      }
    }
    if (!first.resp.ok) {
      console.error('[vision] document HTTP', first.resp.status, detail.slice(0, 300));
      throw new Error(`视觉 API HTTP ${first.resp.status}: ${detail}`);
    }
  }

  let out = extract(first.body);

  // 兜底失败模式：模型不认 thinking:disabled 时，推理仍会吃掉全部额度，
  // content 返回空串（指纹：finish_reason=length、reasoning_content 很长、content 为空）。
  // 这时再重试一次关推理 —— 与 runVisionHttp 行为对齐。
  const looksLikeReasoningStarved =
    !out.text && out.parsed && out.finishReason === 'length' && out.reasoningChars > 0;

  if (!out.text && looksLikeReasoningStarved && !baseExtra) {
    console.warn('[vision] document content 为空且推理占满额度，关闭 reasoning 重试…');
    try {
      const retry = await postOnce(noReasoning);
      if (retry.resp.ok) {
        const out2 = extract(retry.body);
        if (out2.text) out = out2;
      } else {
        console.error('[vision] document 关闭 reasoning 重试被拒: HTTP', retry.resp.status, retry.body.slice(0, 200));
      }
    } catch (e) {
      console.error('[vision] document 关闭 reasoning 重试失败:', e.message);
    }
  }

  // 长度截断续写：试卷长、max_tokens 不够时会在半道断掉。
  // 断掉的结果「看起来是成功的」（前几题完整），静默当成全部是最坏的失败模式 ——
  // 所以按 finish_reason=length 续写，最多 3 轮，把剩余题目接回来。
  let fullText = out.text;
  let continuations = 0;
  const MAX_CONTINUATIONS = 3;
  while (fullText && out.finishReason === 'length' && continuations < MAX_CONTINUATIONS) {
    continuations++;
    console.warn(`[vision] document 被长度截断（续写第 ${continuations} 轮），已转录 ${fullText.length} 字符`);
    const msgs = [
      ...payload.messages,
      { role: 'assistant', content: fullText },
      { role: 'user', content: '继续：从上一道题之后接着转录剩下的题目，不要重复已经输出过的内容，格式与前文一致。' },
    ];
    let next;
    try {
      next = await postOnce(baseExtra, msgs);
    } catch (e) {
      console.error('[vision] document 续写失败:', e.message);
      break;
    }
    if (!next.resp.ok) {
      console.error('[vision] document 续写被拒: HTTP', next.resp.status, next.body.slice(0, 200));
      break;
    }
    const out2 = extract(next.body);
    if (!out2.text) { console.error('[vision] document 续写返回空文本，停止'); break; }
    fullText = fullText.replace(/\s+$/, '') + '\n\n' + out2.text.trim();
    out = out2;
  }
  if (diag) diag.continuations = continuations;

  // 缺号补录：模型转录长卷时可能跳过中间某几题（实测 40 题漏 4 道），
  // 而漏掉的题在结果里毫无痕迹 —— 学生以为出全了，做题时才发现少了。
  // 这里按题号找缺号再补录一次；分大题各自编号（题号重复）时判断不了，直接跳过。
  const numbers = extractProblemNumbers(fullText);
  const missing = missingProblemNumbers(numbers);
  if (missing.length && missing.length <= 12) {
    console.warn(`[vision] 转录漏题（缺 ${missing.join('、')}），追加补录…`);
    const msgs = [
      ...payload.messages,
      { role: 'assistant', content: fullText },
      { role: 'user', content: `你刚才漏掉了第 ${missing.join('、')} 题。请只输出这几道题的块，格式与前文完全一致，不要重复其它题，不要任何解释。` },
    ];
    try {
      const r = await postOnce(baseExtra, msgs);
      if (r.resp.ok) {
        const o3 = extract(r.body);
        if (o3.text) {
          fullText = fullText.replace(/\s+$/, '') + '\n\n' + o3.text.trim();
          const left = missingProblemNumbers(extractProblemNumbers(fullText));
          console.log(`[vision] 补录完成，剩余缺号 ${left.length ? left.join('、') : '无'}`);
        }
      } else {
        console.error('[vision] 补录被拒: HTTP', r.resp.status, r.body.slice(0, 200));
      }
    } catch (e) {
      console.error('[vision] 补录失败:', e.message);
    }
  }

  const text = fullText;
  if (!text) {
    const hint = looksLikeReasoningStarved
      ? '\n诊断：模型的推理内容占满了 max_tokens，导致正文为空。已自动尝试关闭 reasoning 仍失败。'
      : '';
    throw new Error(`视觉模型没有返回文本内容（model=${model}, file=${fileId}）${hint}`);
  }
  const docProblems = countTranscribedProblems(text);
  console.log(`[vision] document recognized ${text.length} chars / ${docProblems} 题 in ${Date.now() - t0}ms via ${model}`
    + (continuations ? `（含 ${continuations} 轮续写）` : ''));
  if (emit) {
    emit('ui_event', {
      type: 'vision_subagent_done', length: text.length, problems: docProblems,
      elapsed_ms: Date.now() - t0,
    });
  }
  return text;
}

/**
 * 数一下文档转录结果里有几个题目块（【题目 N】/【题 N】/第 N 题）。
 * 只用于诊断：识别出的题数是否与试卷实际题数对得上。
 */
export function countTranscribedProblems(text) {
  const nums = extractProblemNumbers(text);
  if (nums.length) return nums.length;
  const s = String(text || '');
  return (s.match(/(?:^|\n)\s*(?:第\s*)?\d{1,3}\s*[.、．]/g) || []).length;
}

/** 提取转录结果里的题号序列（按出现顺序，可能重复） */
export function extractProblemNumbers(text) {
  const s = String(text || '');
  let nums = [...s.matchAll(/【题目\s*(\d{1,3})】/g)].map((m) => Number(m[1]));
  if (nums.length) return nums;
  nums = [...s.matchAll(/【题\s*(\d{1,3})】/g)].map((m) => Number(m[1]));
  if (nums.length) return nums;
  // 兜底：单图格式的「TEXT: 12. 题面」（真实故障现场就是这种形态），再退到行首「12.」
  const out = [];
  for (const m of s.matchAll(/(?:^|\n)\s*(?:TEXT|题面)\s*[:：]\s*(?:第\s*)?(\d{1,3})\s*[.、．]/g)) out.push(Number(m[1]));
  if (out.length) return out;
  for (const m of s.matchAll(/(?:^|\n)\s*(?:第\s*)?(\d{1,3})\s*[.、．]\s/g)) out.push(Number(m[1]));
  return out;
}

/**
 * 找出 1..max 之间缺失的题号。
 * 题号重复 = 分大题各自编号（一、填空 1-6 / 二、选择 1-5），无法判断，返回空数组跳过补录。
 */
export function missingProblemNumbers(nums) {
  const list = Array.isArray(nums) ? nums.filter((n) => Number.isFinite(n) && n > 0) : [];
  if (list.length < 2) return [];
  const uniq = [...new Set(list)];
  if (uniq.length !== list.length) return [];      // 有重复编号 → 不做缺号推断
  uniq.sort((a, b) => a - b);
  const max = uniq[uniq.length - 1];
  if (max > 200) return [];                        // 题号异常大（如年份/页码误匹配）→ 放弃推断
  const set = new Set(uniq);
  const missing = [];
  for (let i = 1; i <= max; i++) if (!set.has(i)) missing.push(i);
  return missing;
}

// ==========================================================================
// 拆题 subagent：把识别全文拆成结构化题目数组（批量出题的多 agent 核心）。
// 输入是纯文本（recognize_problem_image 拿到的 OCR 全文），不是图片/文件，
// 所以这里单独写一个纯文本调用点，但复用同一套 API 配置、格式判断、
// 关 reasoning 重试、指纹判断机制（与 runVisionHttp / runVisionDocument 对齐）。
// ==========================================================================

/** 从识别全文拆出题目数组；单题时返回长度为 1 的数组 */
function extractSplitProblems(body, apiFormat) {
  let text = '';
  let finishReason = null;
  let reasoningChars = 0;
  let parsed = false;
  try {
    const j = JSON.parse(body);
    parsed = true;
    if (apiFormat === 'anthropic') {
      for (const block of (j.content || [])) if (block.type === 'text' && block.text) text += block.text;
    } else {
      const msg = j.choices?.[0]?.message || {};
      const c = msg.content;
      text = Array.isArray(c) ? c.filter(b => b.type === 'text').map(b => b.text).join('') : (c || '');
      finishReason = j.choices?.[0]?.finish_reason || null;
      reasoningChars = String(msg.reasoning_content || '').length;
    }
  } catch { text = body; }
  text = (text || '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
  return { text, parsed, finishReason, reasoningChars };
}

/** 把模型返回的 JSON 数组文本解析成题目数组（容错：剥离可能的代码块围栏 / 前缀） */
function parseSplitArray(text) {
  let t = text.trim();
  // 剥离 markdown 代码块围栏
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  // 找到第一个 '[' 和最后一个 ']' 之间的内容（容错模型加了前后缀）
  const start = t.indexOf('[');
  const end = t.lastIndexOf(']');
  if (start < 0 || end <= start) return null;
  t = t.slice(start, end + 1);
  try {
    const arr = JSON.parse(t);
    if (!Array.isArray(arr)) return null;
    // 规范化：过滤掉缺 topic/text 的残缺项，补默认字段
    return arr
      .filter((p) => p && typeof p === 'object' && p.topic && p.text)
      .map((p) => ({
        topic: String(p.topic),
        text: String(p.text),
        answer: String(p.answer ?? ''),
        hints: Array.isArray(p.hints) ? p.hints.map(String) : [],
        figure: p.figure && typeof p.figure === 'object' ? p.figure : undefined,
      }));
  } catch {
    return null;
  }
}

/**
 * 截断兜底：输出被 max_tokens 截断时，Array 尾部残缺导致 JSON.parse 整体失败。
 * 这里按大括号配平扫出**已完整**的题目对象，能救几道算几道，总比整份报废好。
 * 只有救出的数量占「看起来该有的数量」多数时才采用（否则说明模型输出本身有问题）。
 */
function salvageSplitArray(text) {
  const open = text.indexOf('[');
  if (open < 0) return null;
  const items = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = open + 1; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') { if (depth === 0) start = i; depth++; }
    else if (ch === '}') {
      depth--;
      if (depth === 0 && start >= 0) {
        try {
          const obj = JSON.parse(text.slice(start, i + 1));
          if (obj && typeof obj === 'object' && obj.topic && obj.text) {
            items.push({
              topic: String(obj.topic),
              text: String(obj.text),
              answer: String(obj.answer ?? ''),
              hints: Array.isArray(obj.hints) ? obj.hints.map(String) : [],
              figure: obj.figure && typeof obj.figure === 'object' ? obj.figure : undefined,
            });
          }
        } catch { /* 单个对象残缺，跳过 */ }
        start = -1;
      }
    }
  }
  return items.length ? items : null;
}

/**
 * 估算「这份识别全文里应该有多少道题」，用于校验拆题是否拆全。
 * 文档 OCR 的结构是每题一段 `TOPIC: … / TEXT: … / HAS_FIGURE: …`，直接数 TEXT: 最准；
 * 没有该结构时退化为数「行首题号」。
 */
function estimateProblemCount(text) {
  const byField = (String(text).match(/^[ \t]*TEXT[ \t]*[:：]/gmi) || []).length;
  if (byField >= 1) return byField;
  const byNumber = (String(text).match(/(?:^|\n)\s*\d{1,3}\s*[.、．]\s/g) || []).length;
  return byNumber >= 1 ? byNumber : 0;
}

/**
 * 把识别全文切成若干块，供整份拆题失败时降级使用。
 * 切分依据是「题数」而不是字符数：拆题失败的真实原因是**输出 token 超限**
 * （每道题要输出题面+答案+提示），所以每块控制在 maxProblems 道题以内才有意义。
 * 优先按 OCR 的 `TOPIC:` 块切（最贴近一题一边界），其次按行首题号，最后按字符硬切。
 */
function splitTextIntoChunks(text, maxProblems = 6, maxChars = 6000) {
  const expected = estimateProblemCount(text);
  if (expected > 0 && expected <= maxProblems) return [text];

  let parts = String(text).split(/(?=^[ \t]*TOPIC[ \t]*[:：])/mi).filter((s) => s.trim());
  if (parts.length < 2) parts = String(text).split(/(?=\n\s*\d{1,3}\s*[.、．]\s)/).filter((s) => s.trim());

  const chunks = [];
  if (parts.length >= 2) {
    // 有清晰的一题一边界：按题数装箱
    let cur = '';
    let curCount = 0;
    for (const p of parts) {
      const isProblemStart = /^[ \t]*(TOPIC[ \t]*[:：]|\d{1,3}\s*[.、．])/im.test(p);
      if (cur && (curCount >= maxProblems || cur.length + p.length > maxChars)) {
        chunks.push(cur); cur = ''; curCount = 0;
      }
      cur += p;
      if (isProblemStart) curCount++;
    }
    if (cur.trim()) chunks.push(cur);
  }
  if (!chunks.length) {
    // 连题边界都找不到：按字符硬切（保证单次输入不过长）
    for (let i = 0; i < text.length; i += maxChars) chunks.push(text.slice(i, i + maxChars));
  }
  // 单块仍过长再硬切，避免输入爆掉
  return chunks.flatMap((c) => (c.length <= maxChars * 2 ? [c] : c.match(new RegExp(`[\\s\\S]{1,${maxChars}}`, 'g'))));
}

/**
 * 把识别全文拆成结构化题目数组（批量出题的多 agent 核心）。
 * 复用视觉模型的 API 配置（同一套模型能理解数学题），但输入是纯文本。
 *
 * @param {string} recognizedText  recognize_problem_image 拿到的识别全文
 * @param {Function} emit  UI 事件推送
 * @returns {Promise<Array<{topic,text,answer,hints,figure?}>>}
 */
export async function runSplitProblems(recognizedText, emit, opts = {}) {
  const obsParent = opts.parentSpan || null;
  const { baseUrl, apiKey } = getVisionApiConfig();
  if (!apiKey) throw new Error('未找到 API Key。');
  const apiFormat = resolveApiFormat(baseUrl);
  const model = resolveVisionModel(apiFormat, baseUrl);
  if (!model) throw new Error('未指定视觉模型，请设置 VISION_MODEL 或 CLAUDE_MODEL。');

  const {
    SPLIT_PROBLEMS_PROMPT,
    getSplitMaxTokens,
    SPLIT_MAX_TOKENS_FALLBACK,
    SPLIT_TIMEOUT_MS,
  } = await import('./config.js');
  const sysPrompt = SPLIT_PROBLEMS_PROMPT;
  // 运行时读取（管理页可改），不要在这里缓存到模块作用域
  const splitMaxTokens = getSplitMaxTokens();
  // 拆题是「机械抽取」任务，推理只会把 max_tokens 吃光（NAS 实测：开推理时 8192 tokens
  // 全花在 reasoning 上，content 返回空串、finish_reason=length）。因此**默认关推理**，
  // 需要时用 SPLIT_REASONING=true 显式打开。
  const forceNoReasoning = String(process.env.SPLIT_REASONING || '').toLowerCase() !== 'true';
  const noReasoning = apiFormat === 'anthropic'
    ? { thinking: { type: 'disabled' } }
    : { thinking: { type: 'disabled' }, reasoning_effort: 'none' };

  if (emit) emit('ui_event', { type: 'split_problems_started', model, format: apiFormat });
  const t0 = Date.now();

  /**
   * 单次拆题请求。
   * @param {string} text 待拆分文本
   * @param {{maxTokens:number, compact?:boolean}} opts compact=要求精简输出（提示更短、最多 2 条）
   * @returns {Promise<{problems:Array|null, finishReason:string|null, contentLen:number, tail:string}>}
   */
  async function callOnce(text, { maxTokens, compact = false }) {
    const userPrompt = (compact
      ? '下面是识别全文，请拆分成题目数组。**输出务必精简**：hints 最多 2 条、每条不超过 25 字，answer 直接给结果。\n\n'
      : '下面是识别全文，请拆分成题目数组：\n\n') + text;

    let url, headers, basePayload;
    if (apiFormat === 'anthropic') {
      url = `${baseUrl}/v1/messages`;
      headers = {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      };
      basePayload = {
        model,
        max_tokens: maxTokens,
        system: sysPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      };
    } else {
      url = /\/v\d+\//.test(baseUrl) ? `${baseUrl}/chat/completions` : `${baseUrl}/v1/chat/completions`;
      headers = { 'content-type': 'application/json', 'authorization': `Bearer ${apiKey}` };
      basePayload = {
        model,
        max_tokens: maxTokens,
        messages: [{ role: 'user', content: sysPrompt + '\n\n' + userPrompt }],
      };
    }

    /** 真正发一次请求并解析结果（每次请求一个 GenAI span） */
    async function post(extra) {
      const payload = extra ? { ...basePayload, ...extra } : basePayload;
      return withGenAiSpan(
        {
          system: genAiSystem(baseUrl),
          operation: 'chat',
          model,
          maxTokens: payload.max_tokens,
          url,
          timeoutMs: SPLIT_TIMEOUT_MS,
          tag: compact ? 'split-compact' : 'split',
          parent: obsParent,
          attributes: {
            'xsolve.split.compact': compact,
            'xsolve.split.input_chars': text.length,
            'xsolve.split.no_reasoning': !!extra,
          },
        },
        async (span) => {
          /** 用指定输出上限发一次并解析 */
          const send = async (lim) => {
            const ac = new AbortController();
            const to = setTimeout(() => ac.abort(), SPLIT_TIMEOUT_MS);
            try {
              const bodyPayload = lim === payload.max_tokens ? payload : { ...payload, max_tokens: lim };
              const r = await fetch(url, { method: 'POST', headers: injectTraceHeaders(headers), body: JSON.stringify(bodyPayload), signal: ac.signal });
              const body = await r.text();
              span.setAttribute('http.response.status_code', r.status);
              if (!r.ok) {
                let detail = body.slice(0, 800);
                try { const jj = JSON.parse(body); detail = jj.error?.message || jj.message || detail; } catch { /* ignore */ }
                const err = new Error(`拆题 API HTTP ${r.status}: ${detail}`);
                err.httpStatus = r.status;
                err.detail = detail;
                throw err;
              }
              const out = extractSplitProblems(body, apiFormat);
              let problems = out.text ? parseSplitArray(out.text) : null;
              // 被 max_tokens 截断 → 整体 parse 失败 → 救出已完整的对象
              // （能救几道算几道；是否「拆全」由外层按期望题数校验，不会拿部分当全部）
              if (!problems && out.text) {
                const saved = salvageSplitArray(out.text);
                if (saved && saved.length) {
                  console.warn(`[split] JSON 不完整（疑似截断），抢救出 ${saved.length} 道题`);
                  problems = saved;
                  span.setAttribute('xsolve.split.salvaged', true);
                }
              }
              span.setAttribute('gen_ai.response.finish_reasons', [String(out.finishReason || 'unknown')]);
              span.setAttribute('xsolve.split.problems', problems ? problems.length : 0);
              span.setAttribute('xsolve.split.content_len', (out.text || '').length);
              return {
                problems,
                finishReason: out.finishReason,
                contentLen: (out.text || '').length,
                tail: (out.text || '').slice(-100).replace(/\s+/g, ' '),
              };
            } catch (e) {
              if (ac.signal.aborted) throw new Error(`拆题 API 超时：${SPLIT_TIMEOUT_MS}ms 内未返回`);
              throw e;
            } finally { clearTimeout(to); }
          };

          try {
            return await send(payload.max_tokens);
          } catch (e) {
            // 「配置值合法但目标模型吃不下」：deepseek-chat 这类模型输出上限只有 8k，
            // 传 max_tokens=32k 会被 400 拒绝。降档重试一次，别让整份拆题报废。
            const tooLarge = e.httpStatus === 400
              && payload.max_tokens > SPLIT_MAX_TOKENS_FALLBACK
              && /max[_\s-]?tokens|max[_\s-]?output|too large|exceed|maximum/i.test(e.detail || e.message || '');
            if (!tooLarge) throw new Error(`拆题失败: ${e.message}`);
            console.warn(`[split] 模型 ${model} 不接受 max_tokens=${payload.max_tokens}（${e.detail || e.message}），自动降到 ${SPLIT_MAX_TOKENS_FALLBACK} 重试`);
            span.setAttribute('xsolve.split.max_tokens_downgraded', SPLIT_MAX_TOKENS_FALLBACK);
            return await send(SPLIT_MAX_TOKENS_FALLBACK);
          }
        },
      );
    }

    const res = await post(forceNoReasoning ? noReasoning : null);
    // 兜底：显式开了推理时，推理可能把额度吃光 → content 空 + finish=length，关推理再试一次
    if (!res.problems && res.contentLen === 0 && res.finishReason === 'length' && !forceNoReasoning) {
      console.warn('[split] 推理占满额度（content 为空），关闭 reasoning 重试…');
      return await post(noReasoning);
    }
    return res;
  }

  const dedupe = (arr) => {
    const seen = new Set();
    return arr.filter((p) => {
      const k = String(p.text || '').replace(/\s+/g, '').slice(0, 80) || String(p.topic || '');
      if (!k || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };

  const done = (problems, route) => {
    const list = dedupe(problems);
    console.log(`[split] 拆出 ${list.length} 道题 in ${Date.now() - t0}ms（${route}）`);
    if (emit) emit('ui_event', { type: 'split_problems_done', count: list.length, elapsed_ms: Date.now() - t0 });
    return list;
  };

  const expected = estimateProblemCount(recognizedText);
  console.log(`[split] model=${model} format=${apiFormat} chars=${recognizedText.length} max_tokens=${splitMaxTokens} 期望题数≈${expected || '未知'}`);

  // 完整性判定：拆到的题数达到期望值才算「拆全」。
  // 期望值未知（非标准 OCR 结构）时，只要拿到题就认。
  const isComplete = (n) => (expected ? n >= expected : n > 0);

  let last = null;
  let best = [];   // 各轮里拿到最多的那一份，用作最终兜底
  const keepBest = (list) => { if (list && list.length > best.length) best = list; };

  // 第 1 轮：足量 token 整份拆；第 2 轮：token 翻倍 + 要求精简输出（应对超长试卷）
  const rounds = [
    { label: 'full', maxTokens: splitMaxTokens, compact: false },
    { label: 'compact', maxTokens: Math.min(splitMaxTokens * 2, 65536), compact: true },
  ];
  for (const r of rounds) {
    try {
      const res = await callOnce(recognizedText, { maxTokens: r.maxTokens, compact: r.compact });
      last = res;
      if (res.problems?.length) {
        // 关键：只拿到一部分时**不当成功**（否则会静默丢题），继续下一轮/分块补齐
        if (isComplete(res.problems.length)) return done(res.problems, r.label);
        keepBest(res.problems);
        console.warn(`[split] ${r.label} 只拆出 ${res.problems.length}/${expected || '?'} 道，继续尝试补全…` +
          ` (finish=${res.finishReason ?? '?'} contentLen=${res.contentLen})`);
        continue;
      }
      console.warn(`[split] ${r.label} 未得到题目：finish=${res.finishReason ?? '?'} contentLen=${res.contentLen} tail=…${res.tail}`);
    } catch (e) {
      last = { finishReason: 'error', contentLen: 0, tail: e.message };
      console.error(`[split] ${r.label} 异常：${e.message}`);
    }
  }

  // 第 3 轮：整份怎么也拆不动（试卷太长/输出反复超限）→ 按题号切块，逐块拆再合并
  const chunks = splitTextIntoChunks(recognizedText);
  if (chunks.length > 1) {
    console.warn(`[split] 整份未拆全，降级为 ${chunks.length} 块分批拆题…`);
    const merged = [];
    for (let i = 0; i < chunks.length; i++) {
      try {
        const res = await callOnce(chunks[i], { maxTokens: splitMaxTokens, compact: true });
        if (res.problems?.length) merged.push(...res.problems);
        else console.warn(`[split] 块 ${i + 1}/${chunks.length} 无结果（finish=${res.finishReason ?? '?'}）`);
      } catch (e) {
        console.error(`[split] 块 ${i + 1}/${chunks.length} 失败：${e.message}`);
      }
    }
    if (merged.length) {
      keepBest(merged);
      if (isComplete(dedupe(merged).length)) return done(merged, `chunked×${chunks.length}`);
    }
  }

  // 全轮失败但抢救到一部分：带告警返回（比整份报废有用，且前端能看到缺题提示）
  if (best.length) {
    const list = dedupe(best);
    console.warn(`[split] ⚠️ 只拆出 ${list.length}/${expected || '?'} 道题，按部分结果返回`);
    if (emit) {
      emit('ui_event', {
        type: 'split_problems_partial',
        count: list.length,
        expected: expected || null,
        message: expected ? `只识别出 ${list.length}/${expected} 道题，可能有题目遗漏` : `只识别出 ${list.length} 道题`,
      });
    }
    return list;
  }

  throw new Error(
    `拆题 subagent 未返回有效题目数组（model=${model}；` +
    `finish=${last?.finishReason ?? '?'}，输出 ${last?.contentLen ?? 0} 字符，末段「${last?.tail ?? ''}」）`
  );
}

/** 仅供测试的内部工具导出（不要在业务代码里依赖） */
export const __visionTestables = { estimateProblemCount, splitTextIntoChunks, salvageSplitArray, parseSplitArray };
