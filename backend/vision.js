// 视觉识别子代理：调用视觉模型识别图片（题目OCR + 草稿手写识别）
// 支持 Anthropic Messages API 格式和 OpenAI Chat Completions 格式
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VISION_SUBAGENT_PROMPT, VISION_TIMEOUT_MS, VISION_MAX_TOKENS } from './config.js';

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
  // opts.userPrompt 让调用方（如错题本的拍照解析）能给出与自身任务匹配的用户指令；
  // 不传时保持原有两种默认文案不变。
  const userPrompt = opts.userPrompt
    || (isScratch
      ? '请识别图片中的手写内容，按指定的JSON格式直接输出结果。'
      : '请识别这张小学数学题图片，按指定格式输出。');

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
      max_tokens: VISION_MAX_TOKENS,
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
      max_tokens: VISION_MAX_TOKENS,
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: imageDataUrl } },
          { type: 'text', text: promptText }
        ]
      }]
    };
  }

  async function postOnce(extra) {
    const payload = extra ? { ...basePayload, ...extra } : basePayload;
    let timedOut = false;
    const ac = new AbortController();
    const to = setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs);
    let resp;
    try {
      resp = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: ac.signal });
    } catch (e) {
      if (timedOut || e.name === 'AbortError') {
        console.error(`[vision] timeout after ${timeoutMs}ms (model=${model})`);
        const err = new Error(`视觉 API 超时：${timeoutMs}ms 内未返回（模型 ${model}）`);
        err.code = 'VISION_TIMEOUT';
        throw err;
      }
      console.error('[vision] network error', e.message);
      const err = new Error(`视觉 API 网络错误: ${e.message}\n地址: ${baseUrl}, 模型: ${model}`);
      err.code = 'VISION_NETWORK';
      throw err;
    } finally {
      clearTimeout(to);
    }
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
      if (apiFormat === 'anthropic') {
        for (const block of (j.content || [])) {
          if (block.type === 'text' && block.text) text += block.text;
        }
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

  console.log(`[vision] POST ${url} model=${model} format=${apiFormat} timeout=${timeoutMs}ms max_tokens=${VISION_MAX_TOKENS}`);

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

  const text = out.text;
  if (!text) {
    const hint = looksLikeReasoningStarved
      ? '\n诊断：模型的推理内容占满了 max_tokens，导致正文为空。已自动尝试关闭 reasoning 仍失败。' +
        '\n可调大 VISION_MAX_TOKENS（当前 ' + VISION_MAX_TOKENS + '）或更换视觉模型。'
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
  return { file_id: fileId, filename: j.filename || filename, purpose: j.purpose || purpose, media_type: mediaType };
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
export async function runVisionDocument(fileId, emit, customPrompt) {
  const { baseUrl, apiKey } = getVisionApiConfig();
  if (!apiKey) throw new Error('未找到 API Key。');
  if (!supportsDocumentInput(baseUrl)) {
    throw new Error('当前视觉 API 地址不支持文件输入（需要 DeepSeek 官方 API）。');
  }
  const apiFormat = resolveApiFormat(baseUrl);
  const model = resolveVisionModel(apiFormat, baseUrl);
  if (!model) throw new Error('未指定视觉模型，请设置 VISION_MODEL 或 CLAUDE_MODEL。');

  const sysPrompt = customPrompt || VISION_SUBAGENT_PROMPT;
  const userPrompt = customPrompt
    ? '请按指定格式输出识别结果。'
    : '请识别这份文档中的小学数学题，按指定格式输出。';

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
      model, max_tokens: VISION_MAX_TOKENS, system: sysPrompt,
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
      model, max_tokens: VISION_MAX_TOKENS,
      messages: [{
        role: 'user',
        content: [
          { type: 'file', file_id: fileId },
          { type: 'text', text: promptText },
        ],
      }],
    };
  }

  console.log(`[vision] POST ${url} model=${model} format=${apiFormat} file=${fileId}`);

  // 关闭推理的补充参数（OpenAI 网关常见 thinking / reasoning_effort 两种写法）。
  // 端点不认时回退普通请求，别因为一个优化参数把功能弄挂。
  const noReasoning = { thinking: { type: 'disabled' }, reasoning_effort: 'none' };

  async function postOnce(extra) {
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const body2 = extra ? { ...payload, ...extra } : payload;
      const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body2), signal: ac.signal });
      const txt = await r.text();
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

  let first;
  try {
    first = await postOnce(null);
  } catch (e) {
    throw e;
  }
  if (!first.resp.ok) {
    let detail = first.body.slice(0, 1500);
    try { const jj = JSON.parse(first.body); detail = jj.error?.message || jj.message || detail; } catch { /* ignore */ }
    console.error('[vision] document HTTP', first.resp.status, detail.slice(0, 300));
    throw new Error(`视觉 API HTTP ${first.resp.status}: ${detail}`);
  }

  let out = extract(first.body);

  // 失败模式：推理模型把 max_tokens 全花在 reasoning 上，content 返回空串
  // （指纹：finish_reason=length、reasoning_content 很长、content 为空）。
  // 自动关推理重试一次 —— 与 runVisionHttp 行为对齐。
  const looksLikeReasoningStarved =
    !out.text && out.parsed && out.finishReason === 'length' && out.reasoningChars > 0;

  if (!out.text && looksLikeReasoningStarved) {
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

  const text = out.text;
  if (!text) {
    const hint = looksLikeReasoningStarved
      ? '\n诊断：模型的推理内容占满了 max_tokens，导致正文为空。已自动尝试关闭 reasoning 仍失败。'
      : '';
    throw new Error(`视觉模型没有返回文本内容（model=${model}, file=${fileId}）${hint}`);
  }
  console.log(`[vision] document recognized ${text.length} chars in ${Date.now() - t0}ms via ${model}`);
  if (emit) emit('ui_event', { type: 'vision_subagent_done', length: text.length, elapsed_ms: Date.now() - t0 });
  return text;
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
 * 把识别全文拆成结构化题目数组（批量出题的多 agent 核心）。
 * 复用视觉模型的 API 配置（同一套模型能理解数学题），但输入是纯文本。
 *
 * @param {string} recognizedText  recognize_problem_image 拿到的识别全文
 * @param {Function} emit  UI 事件推送
 * @returns {Promise<Array<{topic,text,answer,hints,figure?}>>}
 */
export async function runSplitProblems(recognizedText, emit) {
  const { baseUrl, apiKey } = getVisionApiConfig();
  if (!apiKey) throw new Error('未找到 API Key。');
  const apiFormat = resolveApiFormat(baseUrl);
  const model = resolveVisionModel(apiFormat, baseUrl);
  if (!model) throw new Error('未指定视觉模型，请设置 VISION_MODEL 或 CLAUDE_MODEL。');

  const { SPLIT_PROBLEMS_PROMPT } = await import('./config.js');
  const sysPrompt = SPLIT_PROBLEMS_PROMPT;
  const userPrompt = '下面是识别全文，请拆分成题目数组：\n\n' + recognizedText;

  if (emit) emit('ui_event', { type: 'split_problems_started', model, format: apiFormat });
  const t0 = Date.now();
  const timeoutMs = VISION_TIMEOUT_MS;

  let url, headers, payload;
  if (apiFormat === 'anthropic') {
    url = `${baseUrl}/v1/messages`;
    headers = {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    };
    payload = {
      model,
      max_tokens: VISION_MAX_TOKENS,
      system: sysPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    };
  } else {
    url = /\/v\d+\//.test(baseUrl) ? `${baseUrl}/chat/completions` : `${baseUrl}/v1/chat/completions`;
    headers = { 'content-type': 'application/json', 'authorization': `Bearer ${apiKey}` };
    payload = {
      model,
      max_tokens: VISION_MAX_TOKENS,
      messages: [{ role: 'user', content: sysPrompt + '\n\n' + userPrompt }],
    };
  }

  const noReasoning = apiFormat === 'anthropic'
    ? { thinking: { type: 'disabled' } }
    : { thinking: { type: 'disabled' }, reasoning_effort: 'none' };

  async function postOnce(extra) {
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const b = extra ? { ...payload, ...extra } : payload;
      const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(b), signal: ac.signal });
      const txt = await r.text();
      return { resp: r, body: txt };
    } catch (e) {
      const timedOut = ac.signal.aborted;
      throw new Error(timedOut ? `拆题 API 超时：${timeoutMs}ms 内未返回` : `拆题 API 网络错误: ${e.message}`);
    } finally { clearTimeout(to); }
  }

  console.log(`[split] POST ${url} model=${model} format=${apiFormat} chars=${recognizedText.length}`);
  const first = await postOnce(null);
  if (!first.resp.ok) {
    let detail = first.body.slice(0, 1500);
    try { const jj = JSON.parse(first.body); detail = jj.error?.message || jj.message || detail; } catch { /* ignore */ }
    throw new Error(`拆题 API HTTP ${first.resp.status}: ${detail}`);
  }

  let out = extractSplitProblems(first.body, apiFormat);

  // 失败模式：推理模型把 max_tokens 全花在 reasoning 上，content 返回空串。
  // 自动关 reasoning 重试一次（与 runVisionHttp / runVisionDocument 行为对齐）。
  const looksLikeReasoningStarved =
    !out.text && out.parsed && out.finishReason === 'length' && out.reasoningChars > 0;

  if (!out.text && looksLikeReasoningStarved) {
    console.warn('[split] content 为空且推理占满额度，关闭 reasoning 重试…');
    try {
      const retry = await postOnce(noReasoning);
      if (retry.resp.ok) {
        const out2 = extractSplitProblems(retry.body, apiFormat);
        if (out2.text) out = out2;
      }
    } catch (e) {
      console.error('[split] 关闭 reasoning 重试失败:', e.message);
    }
  }

  const problems = out.text ? parseSplitArray(out.text) : null;
  if (!problems || !problems.length) {
    throw new Error(`拆题 subagent 未返回有效题目数组（model=${model}）`);
  }
  console.log(`[split] 拆出 ${problems.length} 道题 in ${Date.now() - t0}ms`);
  if (emit) emit('ui_event', { type: 'split_problems_done', count: problems.length, elapsed_ms: Date.now() - t0 });
  return problems;
}
