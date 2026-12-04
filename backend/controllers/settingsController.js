// 运行时配置管理 controller（三组独立 API 配置 + 通用 fallback）
import { getEffectiveSettings, applySettings, testConnection } from '../settings.js';
import { getChatApiConfig, getJudgeApiConfig, isOfficialAnthropic } from '../api-config.js';
import { getVisionApiConfig, resolveApiFormat } from '../vision.js';
import { SPLIT_MAX_TOKENS_MIN, SPLIT_MAX_TOKENS_MAX, SPLIT_MAX_TOKENS_DEFAULT,
  VISION_DOC_MAX_TOKENS_MIN, VISION_DOC_MAX_TOKENS_MAX, VISION_DOC_MAX_TOKENS_DEFAULT } from '../config.js';

// GET /api/settings — 当前有效配置（API Key 已脱敏）
export function getSettings(_req, res) {
  res.json(getEffectiveSettings());
}

// PUT /api/settings — 保存配置（空字段 = 回退 .env），立即生效
export function updateSettings(req, res) {
  const {
    commonApiKey, commonBaseUrl,
    chatApiKey, chatBaseUrl, chatModel,
    visionApiKey, visionBaseUrl, visionModel,
    judgeApiKey, judgeBaseUrl, judgeModel,
    splitMaxTokens, visionDocMaxTokens,
  } = req.body || {};

  // 基本校验：所有 Base URL 字段
  for (const [name, val] of [
    ['通用 Base URL', commonBaseUrl],
    ['主对话 Base URL', chatBaseUrl],
    ['视觉 Base URL', visionBaseUrl],
    ['Judge Base URL', judgeBaseUrl],
  ]) {
    if (val !== undefined && String(val).trim() !== '') {
      const raw = String(val).trim();
      if (!/^https?:\/\//i.test(raw)) {
        return res.status(400).json({ error: `${name} 需以 http:// 或 https:// 开头` });
      }
    }
  }

  // 拆题输出上限：只接受整数，避免存进半截值让 parseInt 静默降级
  let splitVal;
  if (splitMaxTokens !== undefined) {
    const raw = String(splitMaxTokens).trim();
    if (raw !== '') {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < SPLIT_MAX_TOKENS_MIN || n > SPLIT_MAX_TOKENS_MAX) {
        return res.status(400).json({
          error: `拆题输出上限需为 ${SPLIT_MAX_TOKENS_MIN}~${SPLIT_MAX_TOKENS_MAX} 之间的整数（默认 ${SPLIT_MAX_TOKENS_DEFAULT}）`,
        });
      }
      splitVal = n;
    } else {
      splitVal = ''; // 清空 = 回退 .env / 默认值
    }
  }

  // 文档识别输出上限：同一套整数校验（太小会截断整份试卷，只能出前几题）
  let visionDocVal;
  if (visionDocMaxTokens !== undefined) {
    const raw = String(visionDocMaxTokens).trim();
    if (raw !== '') {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < VISION_DOC_MAX_TOKENS_MIN || n > VISION_DOC_MAX_TOKENS_MAX) {
        return res.status(400).json({
          error: `文档识别输出上限需为 ${VISION_DOC_MAX_TOKENS_MIN}~${VISION_DOC_MAX_TOKENS_MAX} 之间的整数（默认 ${VISION_DOC_MAX_TOKENS_DEFAULT}）`,
        });
      }
      visionDocVal = n;
    } else {
      visionDocVal = '';
    }
  }

  const effective = applySettings({
    commonApiKey, commonBaseUrl,
    chatApiKey, chatBaseUrl, chatModel,
    visionApiKey, visionBaseUrl, visionModel,
    judgeApiKey, judgeBaseUrl, judgeModel,
    splitMaxTokens: splitVal,
    visionDocMaxTokens: visionDocVal,
  });
  res.json({ ok: true, message: '配置已保存', settings: effective });
}

// POST /api/settings/test — 用表单当前值测试连接（不保存）
// 留空时回退到当前生效的配置（已保存的 DB 值或 .env）
// body: { module: 'chat'|'vision'|'judge', apiKey?, baseUrl?, model? }
export async function testSettings(req, res) {
  const { module: mod = 'chat', apiKey, baseUrl, model } = req.body || {};

  let cfg, effectiveModel, format;

  if (mod === 'vision') {
    cfg = getVisionApiConfig();
    effectiveModel = process.env.VISION_MODEL || process.env.CLAUDE_MODEL || null;
    // 用实际要请求的地址判定协议：表单里填了新地址时以它为准（如 SiliconFlow → openai）
    format = resolveApiFormat((baseUrl && String(baseUrl).trim()) || cfg.baseUrl);
  } else if (mod === 'judge') {
    cfg = getJudgeApiConfig();
    effectiveModel = process.env.JUDGE_MODEL || process.env.CLAUDE_MODEL || 'claude-sonnet-4-20250514';
    // 与 llm-judge.js 保持一致：按实际 baseUrl 判定，别用「非官方 anthropic.com 就降级
    // openai」的粗判 —— 带 /anthropic 路径的网关只吃 Anthropic 协议，降级后必然 404
    format = resolveApiFormat(cfg.baseUrl);
  } else {
    // chat — 主对话代理固定 anthropic 格式
    cfg = getChatApiConfig();
    effectiveModel = process.env.CLAUDE_MODEL || (isOfficialAnthropic(cfg.baseUrl) ? 'claude-sonnet-4-20250514' : null);
    format = 'anthropic';
  }

  const test = {
    apiKey: (apiKey && String(apiKey).trim())
      ? String(apiKey).trim()
      : (cfg.apiKey || ''),
    baseUrl: (baseUrl && String(baseUrl).trim())
      ? String(baseUrl).trim()
      : (cfg.baseUrl || ''),
    model: (model && String(model).trim())
      ? String(model).trim()
      : (effectiveModel || ''),
    format,
  };

  if (!test.apiKey) {
    return res.json({ ok: false, message: 'API Key 为空：请填写要测试的 Key，或先保存配置' });
  }
  if (!test.model) {
    return res.json({ ok: false, message: '模型名为空：请填写模型名，或先保存配置' });
  }

  const result = await testConnection(test);
  res.json(result);
}
