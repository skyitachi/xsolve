// 会话管理：每个浏览器 session 对应一个 SDK query() 实例
import crypto from 'node:crypto';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { getDb, getAllProblems, insertChatSession, getChatSession, getChatTurns, updateChatSession, getActivePromptVersion, isBoundChild, listChildren } from './db.js';
import { buildTutorMcp } from './mcp-tools.js';
import { buildSystemPrompt, ALLOWED_TOOLS } from './config.js';
import { createInputQueue } from './utils.js';
import { buildSdkEnv } from './api-config.js';
import { buildMemoryDigest } from './memory/digest.js';
import {
  logger,
  dumpIncident,
  describeError,
  startGenAiSpan,
  setUsage,
  recordMessage,
  redactValue,
  summarizeText,
  envFingerprint,
} from './observability/index.js';

// 子进程环境：由 api-config.js 的 buildSdkEnv() 统一构建
// - 移除 ANTHROPIC_AUTH_TOKEN 避免 settings.json 鉴权冲突
// - 将 CLAUDE_API_KEY / CLAUDE_BASE_URL 映射为 SDK 需要的 ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL
// 注意：必须每次创建会话时现算（不能模块加载时快照），这样管理页改的 API Key / Base URL 才对新会话生效
function buildChildEnv() {
  return buildSdkEnv();
}

// 会话注册表
export const sessions = new Map();

/**
 * 获取活跃 prompt 内容和版本 ID
 * 优先从 DB 读取，DB 无数据时 fallback 到 config.js 硬编码值
 */
export function resolvePrompt(mode) {
  const active = getActivePromptVersion(mode);
  if (active) {
    return { content: active.content, versionId: active.id, version: active.version };
  }
  // Fallback: 首次启动 DB 尚未 seed 完成时
  return { content: buildSystemPrompt(mode), versionId: null, version: 0 };
}

/**
 * 按登录账号角色派生会话的 mode 与归属 student_id（不信任前端自由值）。
 *   - 普通学生（role=student 且非 is_admin/role=admin）：
 *       强制锁死 student 模式，忽略前端 mode 传参；数据归属自己
 *   - 家长（role=parent 且非管理员）：
 *       默认 parent 模式（家长版提示词）；显式传 mode=student 时允许切到学生模式陪练；
 *       student_id 始终严格校验为「指定且已绑定」的孩子；未指定则回落到第一个绑定的孩子；
 *       无绑定孩子 → student_id=null（该会话不写记忆）
 *   - 管理员（is_admin 或 role=admin）：
 *       支持 student / parent 自由切换；未传 mode 时按账号角色默认（parent 默认 parent，否则 student）
 * 非法/越权（家长指定了非绑定孩子）→ 抛 403 错误。
 * @returns {{ mode: 'student'|'parent', studentId: string|null }}
 */
export function deriveSessionScope(user, body = {}) {
  const wanted = body.studentId || body.student_id || null;

  if (!user) {
    // 未登录（内部调用/测试）：沿用旧行为
    return { mode: body.mode === 'parent' ? 'parent' : 'student', studentId: wanted };
  }

  const isAdmin = !!(user.is_admin || user.role === 'admin');

  if (user.role === 'student' && !isAdmin) {
    // 普通学生：强制锁死学生模式，防止孩子切到家长模式看答案
    return { mode: 'student', studentId: user.id };
  }

  if (user.role === 'parent' && !isAdmin) {
    const mode = body.mode === 'student' ? 'student' : 'parent';
    if (wanted) {
      if (!isBoundChild(user.id, wanted)) {
        const err = new Error('无权访问该孩子的数据');
        err.status = 403;
        throw err;
      }
      return { mode, studentId: wanted };
    }
    const kids = listChildren(user.id);
    return { mode, studentId: kids.length ? kids[0].id : null };
  }

  // 管理员（is_admin 或 role=admin）：支持 student / parent 自由切换
  const mode = (body.mode === 'parent' || body.mode === 'student')
    ? body.mode
    : (user.role === 'parent' ? 'parent' : 'student');

  let studentId = wanted;
  if (!studentId && user.role === 'student') {
    studentId = user.id;
  } else if (!studentId && user.role === 'parent') {
    const kids = listChildren(user.id);
    studentId = kids.length ? kids[0].id : null;
  }
  return { mode, studentId: studentId || null };
}

/**
 * 会话归属校验（DB 行版）。
 *   - 管理员：放行
 *   - 自己是会话拥有者：放行
 *   - 家长：会话数据属于自己已绑定的孩子时放行（只读查看）
 *   - 历史遗留（无 user_id）：退化为按 student_id 匹配
 */
export function canAccessSessionRow(user, row) {
  if (!user || !row) return false;
  if (user.is_admin || user.role === 'admin') return true;
  if (row.user_id && row.user_id === user.id) return true;
  if (row.student_id) {
    if (row.student_id === user.id) return true;
    if ((user.children || []).some((c) => c.id === row.student_id)) return true;
  }
  return false;
}

/** 会话归属校验（内存 session 对象版） */
export function canAccessSession(user, s) {
  if (!user || !s) return false;
  if (user.is_admin || user.role === 'admin') return true;
  if (s.userId && s.userId === user.id) return true;
  if (s.studentId) {
    if (s.studentId === user.id) return true;
    if ((user.children || []).some((c) => c.id === s.studentId)) return true;
  }
  return false;
}

/**
 * 拼装最终 systemPrompt：
 *   活跃 prompt 正文 + （可选）本会话早期对话摘要 + （可选）跨会话学生记忆摘要。
 * 无记忆数据时与原来一致。
 */
function resolveSystemPrompt(mode, sessionId, studentId) {
  const info = resolvePrompt(mode);
  const parts = [info.content];

  // 工作记忆：本会话长会话压缩产物（供衔接前文，不暴露给学生）
  if (sessionId) {
    try {
      const row = getChatSession(sessionId);
      if (row?.context_summary) {
        parts.push(`## 本会话早期对话摘要（系统生成，用于衔接前文；不要向学生暴露）\n${row.context_summary}`);
      }
    } catch { /* ignore */ }
  }

  // 跨会话「学生记忆摘要」（按归属学生注入；无归属则跳过）
  let digest = '';
  try {
    digest = buildMemoryDigest({ studentId });
  } catch (e) {
    console.error('[memory] build digest failed:', e.message);
  }
  if (digest) parts.push(digest);

  return {
    content: parts.join('\n\n'),
    versionId: info.versionId,
    version: info.version,
  };
}

// 从 SDK result 消息中捕获 session_id 并持久化到 DB（供后续 resume 用）
function captureSdkSessionId(session, msg) {
  if (msg.type === 'result' && msg.session_id && !session.sdkSessionId) {
    session.sdkSessionId = msg.session_id;
    try { updateChatSession(session.id, { sdk_session_id: msg.session_id }); } catch { /* ignore */ }
  }
}

// 「resume 指向的本地会话文件不存在」的特征。
// 注意：SDK 此时抛出的异常常常是个空对象（日志里表现为 `[sdk error] {}`），
// 所以不能只靠 e.message，必须同时看子进程的 stderr。
const RESUME_FAILURE_RE = /no conversation found|conversation[^.]*not found|session[^.]*not found/i;

/** SDK 异常 → 面向用户的可读文案 */
function formatSdkError(e) {
  const errMsg = e?.message || String(e || '');
  let detail = errMsg;
  if (e?.status) detail = `[HTTP ${e.status}] ${errMsg}`;
  if (e?.type === 'authentication_error' || /api key|auth/i.test(errMsg)) {
    detail = `鉴权失败：请检查 ANTHROPIC_API_KEY 是否正确设置。\n${errMsg}`;
  } else if (/rate limit|overloaded/i.test(errMsg)) {
    detail = `API 限流/过载，请稍后重试：\n${errMsg}`;
  } else if (/network|fetch|ECONNRESET|ETIMEDOUT/i.test(errMsg)) {
    detail = `网络错误，请检查网络连接：\n${errMsg}`;
  }
  return detail;
}

/** 查询已终止：turn 入口据此拒绝入队，避免前端无限等待 */
function markQueryDead(s) { s.queryAlive = false; }

// ================= 可观测性 =================
// SDK query 是**长驻**的（一个会话可能跨几小时、几十轮），所以不能给 query 本身建一个 span
// —— OTel 的 span 应该对应「一次用户请求」。做法是：
//   · turnController 在每轮开始时挂上 turnObs（span + flight），结束时摘掉；
//   · session 后台循环把 SDK 消息 / stderr / 异常写进 turnObs（没有 turnObs 时写进
//     session.obs 的环形缓冲，保证 turn 之外的消息 —— 比如 query 启动时的 system init —— 也有痕可查）；
//   · 崩溃 / resume 自愈这类生命周期事件进 logger + incident。

const SDK_RING_MAX = 60;
const STDERR_RING_MAX = 40;

function ensureObs(s) {
  if (!s.obs) {
    s.obs = {
      queryStartedAt: Date.now(),
      queryTag: null,
      launchCount: 0,
      resumeUsed: false,
      recoveryTried: false,
      recentSdk: [],
      recentStderr: [],
      lastError: null,
    };
  }
  return s.obs;
}

function ringPush(arr, item, max) {
  arr.push(item);
  if (arr.length > max) arr.shift();
}

/** SDK 消息摘要：只留类型与关键字段，不落正文（正文可能含学生作答内容） */
function summarizeSdkMessage(msg) {
  const out = { type: msg?.type };
  if (msg?.subtype) out.subtype = msg.subtype;
  if (msg?.session_id) out.session_id = msg.session_id;
  try {
    out.size = JSON.stringify(msg).length;
  } catch {
    out.size = -1;
  }
  if (msg?.type === 'assistant' || msg?.type === 'user') {
    const content = msg.message?.content;
    if (Array.isArray(content)) {
      out.blocks = content.map((b) => b?.type).filter(Boolean).slice(0, 8);
      const tools = content.filter((b) => b?.type === 'tool_use').map((b) => b.name);
      if (tools.length) out.tools = tools.slice(0, 8);
      const text = content.filter((b) => b?.type === 'text').map((b) => b.text || '').join('');
      if (text) out.text = summarizeText(text, { maxLen: 120 });
    } else if (typeof content === 'string') {
      out.text = summarizeText(content, { maxLen: 120 });
    }
  }
  if (msg?.type === 'result') {
    if (msg.subtype) out.result_subtype = msg.subtype;
    if (msg.usage) out.usage = msg.usage;
    if (msg.total_cost_usd !== undefined) out.total_cost_usd = msg.total_cost_usd;
    if (msg.num_turns !== undefined) out.num_turns = msg.num_turns;
    if (typeof msg.result === 'string') out.result = summarizeText(msg.result, { maxLen: 160 });
  }
  if (msg?.type === 'stream_event') {
    out.event_type = msg.event?.type;
    if (msg.event?.type === 'content_block_start') {
      out.block_type = msg.event.content_block?.type;
      if (msg.event.content_block?.type === 'tool_use') out.tool_name = msg.event.content_block.name;
    }
  }
  if (msg?.type === 'system') {
    if (msg.model) out.model = msg.model;
    if (msg.tools) out.tool_count = Array.isArray(msg.tools) ? msg.tools.length : undefined;
    if (msg.mcp_servers) out.mcp_servers = Array.isArray(msg.mcp_servers) ? msg.mcp_servers.map((m) => m?.name) : undefined;
  }
  return out;
}

/** 记录一条 SDK 消息（turn 内 → flight + span event；turn 外 → 环形缓冲） */
function recordSdkMessage(s, msg) {
  const summary = summarizeSdkMessage(msg);
  const obs = ensureObs(s);
  ringPush(obs.recentSdk, { t: Date.now(), ...summary }, SDK_RING_MAX);

  const turnObs = s.turnObs;
  if (turnObs?.flight) turnObs.flight.record('sdk_message', summary);

  // span 事件只记关键节点，避免 stream_event 的 delta 把 span 撑爆
  if (turnObs?.span) {
    const span = turnObs.span;
    if (msg?.type === 'assistant' || msg?.type === 'user') {
      const content = msg.message?.content;
      const text = Array.isArray(content)
        ? content.filter((b) => b?.type === 'text').map((b) => b.text || '').join('')
        : typeof content === 'string' ? content : '';
      if (text) recordMessage(span, { role: msg.type === 'assistant' ? 'assistant' : 'user', content: text });
      const tools = Array.isArray(content) ? content.filter((b) => b?.type === 'tool_use') : [];
      for (const t of tools) {
        span.addEvent('gen_ai.tool.call', {
          'gen_ai.tool.name': t.name,
          'gen_ai.tool.call.id': t.id || '',
          input: redactValue(t.input || {}, { maxLen: 200, maxDepth: 2 }),
        });
      }
    } else if (msg?.type === 'result') {
      setUsage(span, msg.usage || {});
      if (msg.total_cost_usd !== undefined) span.setAttribute('gen_ai.usage.cost_usd', Number(msg.total_cost_usd) || 0);
      if (msg.num_turns !== undefined) span.setAttribute('xsolve.sdk.num_turns', Number(msg.num_turns) || 0);
      span.addEvent('gen_ai.choice', {
        finish_reason: msg.subtype || '',
        'xsolve.result.len': typeof msg.result === 'string' ? msg.result.length : 0,
      });
    } else if (msg?.type === 'system' && msg?.subtype !== 'thinking_tokens') {
      span.addEvent('xsolve.sdk.system', { subtype: msg.subtype || '', model: msg.model || '' });
    }
  }
  return summary;
}

function recordStderr(s, text) {
  const obs = ensureObs(s);
  ringPush(obs.recentStderr, { t: Date.now(), text: text.slice(0, 500) }, STDERR_RING_MAX);
  if (s.turnObs?.flight) s.turnObs.flight.record('sdk_stderr', { text: text.slice(0, 500) });
}

/** 会话快照：出错时最关键的「当时这个会话处于什么状态」 */
function sessionSnapshot(s) {
  const obs = ensureObs(s);
  return {
    id: s.id,
    mode: s.mode,
    userId: s.userId,
    studentId: s.studentId,
    sdkSessionId: s.sdkSessionId,
    queryAlive: s.queryAlive,
    closed: s.closed,
    promptVersionId: s.promptVersionId,
    currentProblemId: s.currentProblemId,
    turnProblemId: s.turnProblemId,
    scratch: {
      strokes: s.scratchStrokes,
      hasImage: !!s.scratchImage,
      revision: s.scratchRevision,
      ocrCached: !!s.scratchOcr,
      ocrRevision: s.scratchOcrRevision,
    },
    batchProposed: s.batchProposed,
    lastFileId: s.lastFileId,
    hasLastImage: !!s.lastImage,
    queuePending: typeof s.queue?.size === 'number' ? s.queue.size : undefined,
    sdk: {
      queryTag: obs.queryTag,
      launchCount: obs.launchCount,
      resumeUsed: obs.resumeUsed,
      recoveryTried: obs.recoveryTried,
      queryUptimeMs: Date.now() - obs.queryStartedAt,
      recentSdk: obs.recentSdk.slice(-25),
      recentStderr: obs.recentStderr.slice(-15),
      lastError: obs.lastError,
    },
  };
}

/** 把一轮 turn 的 span / flight 挂到 session 上（turnController 调用） */
export function setTurnObs(s, turnObs) {
  if (!s) return;
  s.turnObs = turnObs;
}

/**
 * 构造并启动一个 SDK query（含后台消息循环与埋点）。
 * 原本 createSession / restoreSession / clearSessionHistory / abortTurn 各自复制了一份
 * query() + for-await 循环，四处都要改埋点、很容易漏 —— 统一收敛到这里。
 *
 * @param {object} s session
 * @param {{useResume?: boolean, tag?: string}} opts
 */
function startQuery(s, { useResume = false, tag = 'create' } = {}) {
  const obs = ensureObs(s);
  obs.queryTag = tag;
  obs.launchCount++;
  obs.resumeUsed = !!(useResume && s.sdkSessionId);
  obs.queryStartedAt = Date.now();

  let stderrSawResumeFailure = false;
  let delivered = 0;

  const tutorMcp = buildTutorMcp(s);
  const promptInfo = resolveSystemPrompt(s.mode, s.id, s.studentId);
  s.promptVersionId = promptInfo.versionId;

  const resumeOpts = useResume && s.sdkSessionId ? { resume: s.sdkSessionId } : {};

  const q = query({
    prompt: s.queue.iterable(),
    options: {
      systemPrompt: promptInfo.content,
      mcpServers: { tutor: tutorMcp },
      tools: [],
      allowedTools: ALLOWED_TOOLS,
      permissionMode: 'bypassPermissions',
      settingSources: ['project'],        // 不读 ~/.claude/settings.json，避免其 ANTHROPIC_AUTH_TOKEN 干扰 .env
      includePartialMessages: true,
      // 捕获 Claude Code 子进程的 stderr，避免真实错误被 SDK 默认吞掉（默认为 "ignore"）
      stderr: (data) => {
        const text = (typeof data === 'string' ? data : data.toString()).trimEnd();
        if (!text) return;
        if (RESUME_FAILURE_RE.test(text)) stderrSawResumeFailure = true;
        recordStderr(s, text);
        logger.error('[claude-code] stderr', { component: 'sdk', sessionId: s.id, text: text.slice(0, 500) });
      },
      ...(process.env.CLAUDE_MODEL ? { model: process.env.CLAUDE_MODEL } : {}),
      ...resumeOpts,
      env: buildChildEnv(),
    },
  });
  s.query = q;
  s.queryAlive = true;
  // 这一代 query 的身份。clear / abort / resume 自愈都会替换 s.query，
  // 旧循环结束时若无条件 markQueryDead(s)，会把刚建好的新一代标记成「已死」，
  // 下一次 turn 直接被 503 拒掉（真实故障：连续清空历史 3 次后发消息必失败）。
  const isCurrentQuery = () => s.query === q;

  logger.info('sdk_query_started', {
    component: 'sdk',
    sessionId: s.id,
    tag,
    resume: !!resumeOpts.resume,
    model: process.env.CLAUDE_MODEL || '(sdk default)',
    prompt_len: promptInfo.content.length,
    prompt_version_id: promptInfo.versionId,
    allowed_tools: ALLOWED_TOOLS.length,
  });
  if (s.turnObs?.flight) {
    s.turnObs.flight.record('sdk_query_started', {
      tag,
      resume: !!resumeOpts.resume,
      prompt: summarizeText(promptInfo.content, { maxLen: 120 }),
    });
  }

  const runPromise = (async () => {
    try {
      for await (const msg of q) {
        // 已被新一代 query 取代：这一代的消息不能再写回会话状态
        // （尤其 sdk_session_id —— 会把旧对话 id 又写回去），直接退出消费。
        if (s.closed || !isCurrentQuery()) break;
        delivered++;
        captureSdkSessionId(s, msg);
        recordSdkMessage(s, msg);
        s.emit('sdk_message', msg);
      }
      if (!isCurrentQuery()) {
        logger.info('sdk_query_ended', { component: 'sdk', sessionId: s.id, tag, delivered, stale: true });
        return;
      }
      markQueryDead(s);
      logger.info('sdk_query_ended', { component: 'sdk', sessionId: s.id, tag, delivered });
      s.emit('done', {});
    } catch (e) {
      if (!isCurrentQuery()) {
        // 旧一代崩了不该影响新会话：记一笔就退，不发 error/done（会污染当前 SSE 流）
        logger.warn('sdk_query_error_stale', { component: 'sdk', sessionId: s.id, tag, delivered, err: describeError(e) });
        return;
      }
      const errMsg = e?.message || String(e || '');
      // resume 指向的本地会话文件被清理时，CLI 在 stderr 报「No conversation found」，
      // 而 SDK 抛出的常常是空对象（[sdk error] {}）—— 两种信号都要认；
      // 「用了 resume 且一条消息都没产出就崩」也按 resume 失败兜底。
      const resumeFailed = stderrSawResumeFailure
        || RESUME_FAILURE_RE.test(errMsg)
        || (useResume && delivered === 0);

      if (useResume && !obs.recoveryTried && resumeFailed && !s.closed) {
        obs.recoveryTried = true;
        logger.warn('sdk_resume_recovery', {
          component: 'sdk',
          sessionId: s.id,
          tag,
          stderr_saw_resume_failure: stderrSawResumeFailure,
          delivered,
          err: describeError(e),
        });
        if (s.turnObs?.flight) s.turnObs.flight.record('sdk_resume_recovery', { delivered, stderr_saw_resume_failure: stderrSawResumeFailure });
        s.sdkSessionId = null;
        try { updateChatSession(s.id, { sdk_session_id: null }); } catch { /* ignore */ }
        // 旧 query 已消费过 queue 的迭代器，换一个新的避免消息送进已死的 Promise
        try { q && q.close && q.close(); } catch { /* ignore */ }
        try { s.queue.close(); } catch { /* ignore */ }
        s.queue = createInputQueue();
        // 不发 error/done：这是内部自愈，订阅者（若有）继续等正常回复
        startQuery(s, { useResume: false, tag: `${tag}:recovery` });
        return;
      }

      markQueryDead(s);
      obs.lastError = { t: Date.now(), ...describeError(e) };
      logger.error('sdk_error', {
        component: 'sdk',
        sessionId: s.id,
        tag,
        delivered,
        stderr_saw_resume_failure: stderrSawResumeFailure,
        err: e,
      });
      if (s.turnObs?.flight) {
        s.turnObs.flight.recordError(e, { where: 'sdk_query_loop', delivered, tag });
      }
      // SDK 崩了是「需要事后还原现场」的头号场景：整段 timeline + 会话快照 + 环境指纹一起落盘
      dumpIncident('sdk_query_error', {
        err: e,
        flight: s.turnObs?.flight || null,
        session: sessionSnapshot(s),
        summary: `SDK query 崩溃（tag=${tag}, delivered=${delivered}）`,
      });
      s.emit('error', { message: formatSdkError(e) });
      s.emit('done', {});
    }
  })();

  s.runPromise = runPromise;
  return runPromise;
}

export { sessionSnapshot, recordSdkMessage, recordStderr, envFingerprint };

/**
 * 创建一个 SDK 驱动的 session
 * @param {object} opts - { user, studentId, mode }
 *   user      = 登录用户（决定 mode 与归属，见 deriveSessionScope）
 *   studentId = 家长指定要辅导的孩子（学生账号忽略）
 *   mode      = 仅未登录/管理场景下沿用
 */
export function createSession(opts = {}) {
  const id = crypto.randomBytes(8).toString('hex');
  const subscribers = new Set();
  const scope = deriveSessionScope(opts.user, opts);
  const mode = scope.mode;

  getDb();
  const allProblems = getAllProblems();
  const firstProblemId = allProblems.length > 0 ? allProblems[0].id : null;

  const session = {
    id,
    mode,
    promptVersionId: null,
    userId: opts.user ? opts.user.id : null,
    studentId: scope.studentId || null,
    createdAt: Date.now(),
    currentProblemId: firstProblemId,
    history: [],
    scratchStrokes: 0,
    scratchImage: null,
    // 草稿纳入评判：revision 是当前草稿图的指纹（图一变就变），
    // scratchOcr 缓存该指纹对应的识别文本，避免每轮都重复调用视觉模型。
    scratchRevision: null,
    scratchOcr: null,
    scratchOcrRevision: null,
    scratchOcrAt: 0,
    pendingDelete: null,
    proposedProblems: [],
    lastImage: null,
    lastFileId: null,
    // 批量出题防重闸门：拆题 subagent 已一次性 emit 批量列表后置位，
    // 主代理若再逐题调 propose_problem 会被静默忽略（不 emit、不 push），
    // 避免「识别出多题后不停弹单题弹窗、最终只剩最后一个有用」。
    batchProposed: false,
    queue: createInputQueue(),
    query: null,
    runPromise: null,
    closed: false,
    sdkSessionId: null,
    queryAlive: false,
    emit(event, data) {
      for (const sub of subscribers) sub(event, data);
    },
    subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); }
  };

  // 启动 SDK query（含后台消息循环、resume 自愈与埋点）
  startQuery(session, { tag: 'create' });

  sessions.set(id, session);

  // 持久化到 DB
  insertChatSession({
    id,
    role: mode,
    current_problem_id: firstProblemId,
    user_id: session.userId,
    student_id: session.studentId,
  });

  return session;
}

/**
 * 从 DB 恢复一个 session（服务重启后用）
 * 使用 SDK 的 resume 机制加载之前的对话上下文，
 * 而非手动注入历史消息（手动注入会导致 SDK 重新生成所有回复）。
 * @param {string} id - session ID
 * @param {object} [user] - 当前登录用户；传入时会校验会话归属（越权返回 null）
 * @returns {object|null} session 对象，或 null（DB 中不存在 / 无权访问）
 */
export function restoreSession(id, user) {
  const dbRow = getChatSession(id);
  if (!dbRow) return null;
  if (user && !canAccessSessionRow(user, dbRow)) return null;

  // 如果内存中已存在（如页面刷新但服务未重启），直接返回
  if (sessions.has(id)) return sessions.get(id);

  const mode = dbRow.role;
  const subscribers = new Set();

  const session = {
    id,
    mode,
    promptVersionId: null,
    userId: dbRow.user_id || (user ? user.id : null),
    studentId: dbRow.student_id || null,
    createdAt: dbRow.created_at * 1000,
    currentProblemId: dbRow.current_problem_id,
    turnProblemId: null,
    sdkSessionId: dbRow.sdk_session_id || null,
    history: [],
    scratchStrokes: 0,
    scratchImage: null,
    // 草稿纳入评判：revision 是当前草稿图的指纹（图一变就变），
    // scratchOcr 缓存该指纹对应的识别文本，避免每轮都重复调用视觉模型。
    scratchRevision: null,
    scratchOcr: null,
    scratchOcrRevision: null,
    scratchOcrAt: 0,
    pendingDelete: null,
    proposedProblems: [],
    lastImage: null,
    lastFileId: null,
    // 批量出题防重闸门（与主会话定义对齐）
    batchProposed: false,
    queue: createInputQueue(),
    query: null,
    runPromise: null,
    closed: false,
    queryAlive: false,
    emit(event, data) {
      for (const sub of subscribers) sub(event, data);
    },
    subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); }
  };

  // 自愈只允许一次（startQuery 内部用 session.obs.recoveryTried 保证）：
  // 配置本身有问题时（如 Key 失效）不能无限重启子进程。
  // useResume=true 时带上 DB 里的 sdkSessionId；resume 失败会自动降级为
  // 「不带历史」重启一次 —— 本地会话文件被清理是常见情况，不该让整个会话静默死掉。
  startQuery(session, { useResume: !!session.sdkSessionId, tag: 'restore' });

  sessions.set(id, session);
  return session;
}

/**
 * 销毁会话
 */
export async function destroySession(s) {
  if (!s || s.closed) return;
  s.closed = true;
  try { s.queue.close(); } catch { /* ignore */ }
  try { s.query && s.query.close && s.query.close(); } catch { /* ignore */ }
  sessions.delete(s.id);
}

/**
 * 清空会话历史（类似 Claude Code 的 /clear）
 * 保留 session ID 和当前题目，但销毁底层 SDK 进程并重新启动一个干净的对话。
 * @param {object} s - session 对象
 * @returns {Promise<object>} 同一个 session（ID 不变，但 SDK 进程已重置）
 */
export async function clearSessionHistory(s) {
  if (!s || s.closed) return s;

  // 1. 停止旧 SDK 进程
  const oldSubscribers = new Set();
  s._swapSubscribers = oldSubscribers;
  try { s.queue.close(); } catch { /* ignore */ }
  try { s.query && s.query.close && s.query.close(); } catch { /* ignore */ }

  // 2. 重置状态
  s.history = [];
  s.scratchStrokes = 0;
  s.scratchImage = null;
  s.scratchRevision = null;
  s.scratchOcr = null;
  s.scratchOcrRevision = null;
  s.scratchOcrAt = 0;
  s.pendingDelete = null;
  s.proposedProblems = [];
  s.lastImage = null;
  s.lastFileId = null;
  s.batchProposed = false;
  s.queue = createInputQueue();
  s.query = null;
  s.closed = false;
  s.sdkSessionId = null;  // 清空历史时重置 SDK session，不 resume 旧对话

  // 3. 重新启动 SDK query（不 resume 旧对话；含后台循环与埋点）
  startQuery(s, { tag: 'clear' });

  return s;
}

/**
 * 中止当前正在进行的 turn（不销毁 session，保留历史）
 * 停止当前 SDK 查询进程，重启一个新的查询进程。
 * @param {object} s - session 对象
 */
export async function abortTurn(s) {
  if (!s || s.closed) return;

  // 1. 通知订阅者：被用户中止
  s.emit('aborted', { reason: 'user_cancelled' });

  // 2. 停止旧 SDK 进程
  try { s.queue.close(); } catch { /* ignore */ }
  try { s.query && s.query.close && s.query.close(); } catch { /* ignore */ }

  // 3. 重建队列和查询（保留历史，不清空；含后台循环与埋点）
  s.queue = createInputQueue();
  s.query = null;

  startQuery(s, { tag: 'abort' });
}

/**
 * 重置会话：销毁旧 session 并创建一个新 session（新 ID）
 * 用于"新建对话覆盖老 session"场景
 * @param {string} oldId - 旧 session ID
 * @param {object} opts - { mode }
 * @returns {Promise<object>} 新 session
 */
export async function resetSession(oldId, opts = {}) {
  const old = sessions.get(oldId);
  if (old) await destroySession(old);
  return createSession(opts);
}
