// 对话 turn controller（SSE 流式响应）
import { sessions, canAccessSession, setTurnObs, sessionSnapshot } from '../session.js';
import { insertChatTurn, updateChatSession, getChatTurns, getProblem, recordAttempt, getAttemptStats, insertScratchRecognition, linkScratchRecognitionsToTurn } from '../db.js';
import { compareAnswer } from '../utils.js';
import { judgeTurn } from '../eval/llm-judge.js';
import { judgeSession } from '../eval/session-judge.js';
import { evalStudent } from '../eval/student-eval.js';
import { consolidateStudent } from '../memory/consolidate.js';
import { maybeCompressSession } from '../memory/compress.js';
import { runVisionHttp } from '../vision.js';
import { formatScratchForPrompt, parseScratchResult, visionModelDisplay, toPublicScratchRecognition } from '../scratch.js';
import {
  MEMORY_CONSOLIDATE_INTERVAL,
  GUEST_MAX_TURNS,
  SCRATCH_VISION_PROMPT,
  SCRATCH_AUTO_RECOGNIZE,
  SCRATCH_OCR_TIMEOUT_MS,
  SCRATCH_OCR_RETRIES,
  TURN_STALL_MS,
  TURN_MAX_MS,
} from '../config.js';
import {
  logger,
  ctx,
  setContext,
  runWithContext,
  getFlight,
  note,
  dumpIncident,
  startGenAiSpan,
  setUsage,
  summarizeText,
  redactValue,
  STATUS_CODE,
} from '../observability/index.js';

// 每 N 个 turn 自动触发一次 session 级评估
const SESSION_EVAL_INTERVAL = 5;

// POST /api/session/:id/turn
export async function handleTurn(req, res) {
  const id = req.params.id;
  const s = sessions.get(id);
  if (!s) {
    logger.warn('turn_rejected', { sessionId: id, reason: 'session_not_found' });
    return res.status(404).json({ error: 'session not found' });
  }
  if (!canAccessSession(req.user, s)) {
    logger.warn('turn_rejected', { sessionId: id, reason: 'forbidden', userId: req.user?.id || null });
    return res.status(403).json({ error: '无权访问该会话' });
  }
  // SDK 查询已经终止（resume 失败 / 鉴权失败 / 子进程崩溃）：此时再入队只会让消息
  // 沉在队列里、SSE 永远不结束，前端表现为「一直分析不出来结果」。明确报错，
  // 让前端能显示失败原因并引导用户新建对话。
  if (s.queryAlive === false) {
    logger.warn('turn_rejected', { sessionId: id, reason: 'SESSION_QUERY_DEAD', userId: req.user?.id || null });
    return res.status(503).json({
      error: '这个会话的 AI 连接已断开，请点「新建对话」或刷新页面后重试。',
      code: 'SESSION_QUERY_DEAD',
      traceId: ctx().traceId || null,
    });
  }

  // 游客试用限额：避免被当作免费 API 长期占用
  if (req.user && req.user.is_guest && GUEST_MAX_TURNS > 0) {
    let used = 0;
    try { used = getChatTurns(s.id).length; } catch { used = 0; }
    if (used >= GUEST_MAX_TURNS) {
      return res.status(403).json({
        error: `试用已用完（${GUEST_MAX_TURNS} 轮），注册账号后可继续`,
        guest_limit: true,
        limit: GUEST_MAX_TURNS,
      });
    }
  }

  // 本轮草稿识别追踪上下文：本轮自动/工具识别写入的 record id 会在 persistTurn 后关联 turn_id
  s._turnRecognitionIds = [];
  s._turnFreshOcr = null;

  const body = req.body || {};
  const userMsg = (body.message || '').trim();
  const imgBody = body.image;
  const audioBody = body.audio;
  const fileIdBody = body.fileId;   // 文档/PDF 选题：已上传解析好的 file_id（DeepSeek Files API）
  if (!userMsg && !imgBody && !audioBody && !fileIdBody) {
    return res.status(400).json({ error: 'empty message' });
  }

  // 同步前端状态到 session
  if (typeof body.currentProblemId === 'string') s.currentProblemId = body.currentProblemId;
  if (typeof body.scratchStrokes === 'number') s.scratchStrokes = body.scratchStrokes;

  // 本轮题目锚点快照：AI 处理期间学生若又切了题，本轮的判答落库仍按“提交时”那道题算。
  // 同时写到 session.turnProblemId，让 MCP 工具层（check_answer / record_history）
  // 在一轮对话进行中也能拿到稳定的锚点。
  const turnProblemId = s.currentProblemId || null;
  s.turnProblemId = turnProblemId;

  // ---------- 可观测性：turn span + 上下文关联 ----------
  // turn 是「一次用户请求」，所以 span 边界 = 一轮对话（不是整个长驻 SDK query）。
  // span 挂在 HTTP server span 之下；工具 / 视觉 / judge 的 span 再挂在它之下。
  const flight = getFlight();
  const chatModel = process.env.CLAUDE_MODEL || 'claude-agent-sdk';
  const turnSpan = startGenAiSpan({
    name: `chat ${chatModel}`,
    system: 'anthropic',
    model: chatModel,
    operation: 'chat',
    attributes: {
      'xsolve.session_id': id,
      'xsolve.mode': s.mode,
      'xsolve.problem_id': turnProblemId || '',
      'xsolve.user_id': req.user?.id || '',
      'xsolve.has_image': !!req.body?.image,
      'xsolve.has_audio': !!req.body?.audio,
      'xsolve.has_file': !!req.body?.fileId,
    },
  });
  setContext({
    sessionId: id,
    userId: req.user?.id || null,
    studentId: s.studentId || null,
    problemId: turnProblemId,
    span: turnSpan,
  });
  setTurnObs(s, { span: turnSpan, flight });

  // ⚠️ SSE 订阅回调、persistTurn、异步落库都运行在 **SDK 后台循环**里，
  // 不在 HTTP 请求的调用链上 —— AsyncLocalStorage 的上下文在那里已经断了。
  // 这里先快照一份，回调里用 inObs() 重建，否则日志/incident 会全部丢掉 traceId。
  const obsCtx = { ...ctx() };
  const inObs = (fn) => runWithContext(obsCtx, fn);

  // SSE 事件计数（结束时的现场汇总用）
  res._obsSse = {};
  const donePayload = () => ({ traceId: obsCtx.traceId || null });

  let turnClosed = false;
  // 看门狗状态：本轮收到过多少事件、上次有进展是什么时候
  let turnEventCount = 0;
  // 本轮模型是否有过实际产出（文本 / 思考 / 工具调用 / result）。
  // 只收到 SDK 的 init/system 消息不算 —— 那种「初始化完就再无声息」正是查询坏掉的典型形态。
  let sawModelOutput = false;
  let lastProgressAt = Date.now();
  let watchdogTimer = null;

  function stopWatchdog() {
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  }

  /** 统一收尾：end span、摘掉 turnObs、汇总日志。幂等。 */
  function closeTurn(outcome, extra = {}) {
    if (turnClosed) return;
    turnClosed = true;
    stopWatchdog();
    try {
      const durationMs = Date.now() - turnStartTime;
      setUsage(turnSpan, { input_tokens: inputTokens, output_tokens: outputTokens });
      turnSpan.setAttribute('xsolve.turn.outcome', outcome);
      turnSpan.setAttribute('xsolve.turn.duration_ms', durationMs);
      turnSpan.setAttribute('xsolve.turn.tool_calls', toolCallIndex.size);
      turnSpan.setAttribute('xsolve.turn.sse_events', JSON.stringify(res._obsSse || {}));
      if (outcome === 'ok') turnSpan.setStatus(STATUS_CODE.OK);
      else turnSpan.setStatus(STATUS_CODE.ERROR, outcome);
      turnSpan.end();
    } catch { /* 观测失败不影响业务 */ }
    s._turnFreshOcr = null;
    setTurnObs(s, null);
    logger.info('turn_finished', {
      outcome,
      duration_ms: Date.now() - turnStartTime,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      tool_calls: [...toolCallIndex.values()].map((t) => t.name),
      sse_events: res._obsSse || {},
      ai_text: summarizeText(aiTextAccumulator || '', { maxLen: 80 }),
      ...extra,
    });
  }

  // 记录 turn 开始时间
  const turnStartTime = Date.now();

  // 累积 AI 输出和工具调用
  let aiTextAccumulator = '';
  // 工具调用按 tool_use.id 归并（stream_event 的 content_block_start 只有空 input，
  // 完整入参由随后的 assistant 消息补齐）
  const toolCallIndex = new Map(); // id -> { name, input }
  let inputTokens = 0;
  let outputTokens = 0;
  let turnError = null;
  let connectionClosed = false;
  // 本轮草稿（自动识别的结果）：既注入给模型，也随 turn 落库供评估层使用
  let turnScratch = { strokes: Number(s.scratchStrokes) || 0, ocr: null, skipped: 'pending' };

  // SSE headers
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  // 发送 user 事件（告知前端消息已接收）
  sendSSE(res, 'user', { message: userMsg, hasImage: !!imgBody, hasAudio: !!audioBody, hasFile: !!fileIdBody });

  // ---- SSE 批量缓冲：content_block_delta 事件高频到达，合并后批量发送以减少交互次数 ----
  let deltaBuffer = [];
  let flushTimer = null;
  const FLUSH_INTERVAL = 16; // ms（对齐 60fps，降低流式延迟）
  const FLUSH_THRESHOLD = 6; // 缓冲区达到此数量时立即 flush，不等定时器

  function flushDeltas() {
    flushTimer = null;
    if (deltaBuffer.length === 0) return;
    // 将多个 delta 合并为一个批量事件
    sendSSE(res, 'sdk_message', { type: 'stream_event', event: { type: 'content_block_deltas_batch', deltas: deltaBuffer } });
    deltaBuffer = [];
  }

  function scheduleFlush() {
    // 缓冲区足够大时立即 flush，减少长文本的流式延迟
    if (deltaBuffer.length >= FLUSH_THRESHOLD) {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      flushDeltas();
      return;
    }
    if (flushTimer === null) {
      flushTimer = setTimeout(flushDeltas, FLUSH_INTERVAL);
    }
  }

  // session 对象使用自定义 subscribe/unsubscribe 模式（非 EventEmitter）
  // 回调由 SDK 后台循环触发，用 inObs() 重建请求上下文（否则日志/incident 丢 traceId）
  const unsubscribe = s.subscribe((event, data) => inObs(() => {
    // 任何事件都算「有进展」，看门狗据此判断是否卡死
    turnEventCount++;
    lastProgressAt = Date.now();

    // 拦截 content_block_delta 事件，批量发送
    if (event === 'sdk_message' &&
        data.type === 'stream_event' &&
        data.event?.type === 'content_block_delta') {

      sawModelOutput = true;

      // thinking_delta 不需要发送到前端（前端不展示思考内容），直接丢弃以节省带宽
      if (data.event.delta?.type === 'thinking_delta') {
        return;
      }

      deltaBuffer.push({ index: data.event.index, delta: data.event.delta });
      scheduleFlush();
      return;
    }

    // 非批量事件先 flush 缓冲区
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushDeltas();
    }

    // 过滤掉不需要发送到前端的系统消息（thinking_tokens 等思考过程元数据）
    if (event === 'sdk_message' &&
        data.type === 'system' &&
        data.subtype === 'thinking_tokens') {
      return;
    }

    sendSSE(res, event, data);

    // 累积 AI 输出和工具调用用于持久化
    if (event === 'sdk_message') {
      if (data.type === 'stream_event' && data.event?.type === 'content_block_start') {
        const block = data.event.content_block;
        if (block?.type === 'tool_use') {
          sawModelOutput = true;
          // 先占位（此时 input 通常为空），完整入参随后由 assistant 消息覆盖
          const key = block.id || ('idx_' + data.event.index);
          toolCallIndex.set(key, { name: block.name, input: block.input || {} });
          note('tool_use', { name: block.name, id: block.id || null });
        }
      } else if (data.type === 'assistant' && Array.isArray(data.message?.content)) {
        // 完整的 assistant 消息：含每个 tool_use 的完整 input
        if (data.message.content.length > 0) sawModelOutput = true;
        for (const block of data.message.content) {
          if (block?.type === 'tool_use') {
            const key = block.id || (block.name + ':' + JSON.stringify(block.input || {}));
            toolCallIndex.set(key, { name: block.name, input: block.input || {} });
            note('tool_use_input', {
              name: block.name,
              id: block.id || null,
              input: redactValue(block.input || {}, { maxLen: 160, maxDepth: 2 }),
            });
          }
        }
      } else if (data.type === 'stream_event' && data.event?.type === 'message_delta') {
        const usage = data.event.usage;
        if (usage) {
          outputTokens = usage.output_tokens || outputTokens;
        }
      } else if (data.type === 'result') {
        // SDK result 消息：result 是字符串（AI 回复文本），usage 在顶层
        sawModelOutput = true;
        if (typeof data.result === 'string') {
          aiTextAccumulator = data.result;
        } else if (data.result?.content) {
          for (const block of data.result.content) {
            if (block.type === 'text') aiTextAccumulator += block.text;
          }
        }
        if (data.usage) {
          inputTokens = data.usage.input_tokens || inputTokens;
          outputTokens = data.usage.output_tokens || outputTokens;
        }
      }
    } else if (event === 'error') {
      turnError = data.message || 'unknown error';
    } else if (event === 'aborted') {
      turnError = 'user_cancelled';
    }

    // 收到最终结果或错误后，发送 done 并关闭连接
    if (connectionClosed) return;

    if (event === 'sdk_message' && data.type === 'result') {
      connectionClosed = true;
      persistTurn();
      sendSSE(res, 'done', donePayload());
      closeTurn('ok');
      setImmediate(() => { try { res.end(); } catch { /* ignore */ } });
    } else if (event === 'error') {
      connectionClosed = true;
      note('turn_error', { message: turnError });
      persistTurn();
      sendSSE(res, 'done', donePayload());
      closeTurn('error', { error: turnError });
      dumpIncident('turn_error', {
        flight,
        session: sessionSnapshot(s),
        summary: `turn 失败：${turnError}`,
      });
      setImmediate(() => { try { res.end(); } catch { /* ignore */ } });
    } else if (event === 'aborted') {
      connectionClosed = true;
      note('turn_aborted', { reason: 'user_cancelled' });
      persistTurn();
      sendSSE(res, 'aborted', { reason: 'user_cancelled' });
      sendSSE(res, 'done', donePayload());
      closeTurn('aborted');
      setImmediate(() => { try { res.end(); } catch { /* ignore */ } });
    } else if (event === 'done') {
      // 安全网：SDK 正常结束但未发 result 消息（session.js for await 循环结束后 emit done）
      connectionClosed = true;
      persistTurn();
      sendSSE(res, 'done', donePayload());
      closeTurn('done_without_result');
      setImmediate(() => { try { res.end(); } catch { /* ignore */ } });
    }
  }));

  // ---------- turn 看门狗 ----------
  // SDK 零消息时会**静默挂死**（既不 error 也不 done），SSE 永远不结束 —— 前端表现就是
  // 「一直分析不出来结果」。这里兜底：静默超时 / 整轮超时都强制收尾并落 incident，
  // 保证「出问题一定能还原现场」，而不是让请求悄悄消失。
  function handleStall(kind) {
    if (turnClosed || connectionClosed || clientGone) return;
    connectionClosed = true;
    const silentMs = Date.now() - lastProgressAt;
    const totalMs = Date.now() - turnStartTime;
    const message = kind === 'turn_timeout'
      ? `本轮对话超过 ${Math.round(TURN_MAX_MS / 1000)} 秒仍未结束，已中止。`
      : `AI 已 ${Math.round(TURN_STALL_MS / 1000)} 秒没有任何响应，已中止。`;

    logger.warn('turn_stall', {
      sessionId: s.id,
      kind,
      silent_ms: silentMs,
      total_ms: totalMs,
      events: turnEventCount,
      model_output: sawModelOutput,
      query_alive: s.queryAlive !== false,
    });
    note('turn_stall', { kind, silent_ms: silentMs, total_ms: totalMs, events: turnEventCount, model_output: sawModelOutput });

    sendSSE(res, 'error', { message, code: 'TURN_STALL', traceId: obsCtx.traceId || null });
    sendSSE(res, 'done', donePayload());

    // 本轮模型零产出（只收到 init/system 之类）= 底层 SDK 查询基本已经坏了：标记 dead，
    // 下一轮直接 503 明确报错，而不是让孩子再白等一次超时。
    // 有产出后才静默的（多半是某个长工具调用）不判死，避免误杀健康会话。
    if (!sawModelOutput) {
      try { s.queryAlive = false; } catch { /* ignore */ }
    }

    persistTurn();
    closeTurn(kind, { silent_ms: silentMs, total_ms: totalMs, events: turnEventCount, model_output: sawModelOutput });
    inObs(() => {
      dumpIncident(kind, {
        flight,
        session: sessionSnapshot(s),
        summary: `${message}（本轮收到 ${turnEventCount} 个事件，模型产出=${sawModelOutput}，静默 ${silentMs}ms）`,
      });
    });
    try { unsubscribe(); } catch { /* ignore */ }
    setImmediate(() => { try { res.end(); } catch { /* ignore */ } });
  }

  function startWatchdog() {
    stopWatchdog();
    lastProgressAt = Date.now();
    const tick = Math.min(5000, Math.max(1000, Math.floor(TURN_STALL_MS / 4)));
    watchdogTimer = setInterval(() => {
      if (turnClosed || connectionClosed || clientGone) {
        stopWatchdog();
        return;
      }
      const now = Date.now();
      if (now - turnStartTime > TURN_MAX_MS) return handleStall('turn_timeout');
      if (now - lastProgressAt > TURN_STALL_MS) return handleStall('turn_stall');
    }, tick);
    if (typeof watchdogTimer.unref === 'function') watchdogTimer.unref();
  }

  // 持久化 turn 到 DB
  function persistTurn() {
    try {
      const duration_ms = Date.now() - turnStartTime;
      const ai_message = aiTextAccumulator || null;
      const tool_calls = [...toolCallIndex.values()]
        .map(tc => anchorToolCallProblemId(tc, turnProblemId));
      const tool_calls_json = JSON.stringify(tool_calls);
      note('persist_start', {
        tool_calls: tool_calls.map((t) => ({ name: t.name, input: redactValue(t.input || {}, { maxLen: 160, maxDepth: 2 }) })),
        ai_text: summarizeText(ai_message || '', { maxLen: 120 }),
        error: turnError,
      });

      const turnId = insertChatTurn({
        session_id: s.id,
        role: s.mode,
        user_message: userMsg || (imgBody ? '[图片消息]' : '[语音消息]'),
        ai_message,
        tool_calls_json,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        duration_ms,
        error: turnError,
        prompt_version_id: s.promptVersionId || null,
        // 草稿纳入评判：把「这轮有没有动笔」和识别出的草稿内容一起落库，
        // 评估层（thinking_quality / engagement）与学习档案页才有据可依。
        scratch_strokes: turnScratch.strokes || 0,
        scratch_ocr: turnScratch.ocr || null,
      });

      // 把本轮自动/手动识别产生的草稿识别记录关联到本 turn
      if (Array.isArray(s._turnRecognitionIds) && s._turnRecognitionIds.length > 0) {
        try {
          linkScratchRecognitionsToTurn(s._turnRecognitionIds, turnId);
        } catch (e) {
          logger.warn('scratch_recognition_link_failed', { sessionId: s.id, turnId, err: e });
        }
        s._turnRecognitionIds = [];
      }

      // 记忆落库：把本轮 check_answer 的结果**确定性**写入 student_attempts（无 LLM）。
      // 即使 AI 忘记调用 record_history 工具，答题流水也不会丢。
      autoLogAttempts(s, turnId, tool_calls, turnProblemId, (turnScratch.strokes || 0) > 0);
      note('persist_done', { turn_id: turnId, duration_ms, input_tokens: inputTokens, output_tokens: outputTokens });
      setContext({ turnId });

      // 如果是第一条 turn，更新 session title
      if (userMsg) {
        updateChatSession(s.id, {
          title: userMsg.slice(0, 20),
          current_problem_id: s.currentProblemId,
        });
      }

      // 异步触发 LLM Judge（不阻塞 SSE 响应）
      if (ai_message && !turnError) {
        judgeTurn({
          id: turnId,
          role: s.mode,
          user_message: userMsg || (imgBody ? '[图片消息]' : '[语音消息]'),
          ai_message,
          tool_calls_json,
          prompt_version_id: s.promptVersionId || null,
          scratch_strokes: turnScratch.strokes || 0,
          scratch_ocr: turnScratch.ocr || null,
        }, s.id, turnProblemId).catch(err => {
          logger.error('turn_judge_failed', { err, turn_id: turnId });
        });

        // 每 SESSION_EVAL_INTERVAL 个 turn 自动触发 session 级评估
        const allTurns = getChatTurns(s.id);
        if (allTurns.length >= 3 && allTurns.length % SESSION_EVAL_INTERVAL === 0) {
          judgeSession(s.id).catch(err => {
            logger.error('session_judge_failed', { err, sessionId: s.id });
          });
          // 同时触发学生能力评估
          evalStudent(s.id).catch(err => {
            logger.error('student_eval_failed', { err, sessionId: s.id });
          });
        }

        // 学生记忆 P1：每 MEMORY_CONSOLIDATE_INTERVAL 轮、且有作答时，LLM 固化语义画像
        try {
          const sid = s.studentId;
          const stats = sid ? getAttemptStats(sid) : { total: 0 };
          if (sid && allTurns.length % MEMORY_CONSOLIDATE_INTERVAL === 0 && stats.total > 0) {
            consolidateStudent(sid).catch(err => {
              logger.error('memory_consolidate_failed', { err, studentId: sid });
            });
          }
        } catch (e) {
          logger.error('memory_consolidate_trigger_error', { err: e });
        }

        // 学生记忆 P1：长会话压缩（turn 数超阈值时把早期轮次滚动摘要，异步不阻塞）
        maybeCompressSession(s.id).catch(err => {
          logger.error('session_compress_failed', { err, sessionId: s.id });
        });
      }
    } catch (e) {
      // 落库失败是「静默丢数据」的高危场景：必须留下现场（turnId 可能已生成也可能没有）
      logger.error('turn_persist_error', { err: e, sessionId: s.id });
      dumpIncident('turn_persist_error', {
        err: e,
        flight,
        session: sessionSnapshot(s),
        summary: 'turn 落库失败（DB 写入或后续触发异常）',
      });
    }
  }

  // 客户端断开时清理订阅
  let clientGone = false;
  res.on('close', () => {
    clientGone = true;
    unsubscribe();
    // SSE 提前断开（用户关页面/网络断）也要收尾，否则 span 永远不 end、turnObs 挂着
    if (!turnClosed) {
      note('client_gone', { sse_events: res._obsSse || {} });
      closeTurn('client_disconnected');
    }
  });

  // 构造消息内容并入队
  try {
    let effectiveText = userMsg || '';
    // 每轮 turn 开始时重置批量出题防重闸门：它只在「本轮识别文档批量出题后」
    // 阻断主代理继续逐题 propose_problem，不能跨轮生效，否则会误伤下一轮正常的单题出题。
    s.batchProposed = false;
    if (imgBody && imgBody.data) {
      s.lastImage = `data:${imgBody.mediaType || 'image/jpeg'};base64,${imgBody.data}`;
      // 只要上传了图片，就确保提示里点名 recognize_problem_image。
      // 旧逻辑在文案含「图片」二字时不再注入（upload.js 的拍题 prompt 恰好含），
      // 只剩系统 prompt 兜着，换模型时容易漏调工具 → 表现为「识别不出结果」。
      if (!/recognize_problem_image/.test(effectiveText)) {
        effectiveText += (effectiveText ? '\n\n' : '') +
          '（学生刚刚上传了一张题目图片。你（主代理）看不到图片内容，必须调用 recognize_problem_image 工具识别；不要凭空猜测题面。）';
      }
    } else if (fileIdBody) {
      // 文档/PDF 选题：file_id 已由客户端预先上传解析好，这里直接交给识别工具引用。
      s.lastFileId = fileIdBody;
      s.lastImage = null;
      if (!/recognize_problem_image/.test(effectiveText)) {
        effectiveText += (effectiveText ? '\n\n' : '') +
          '（学生刚刚上传了一份题目文档（PDF/Word/PPT）。你（主代理）看不到文件内容，必须调用 recognize_problem_image 工具识别题面；不要凭空猜测。）';
      }
    }

    // 当前题目锚点：SDK 会话是长驻的，模型看不到「网页上换题了」这件事，
    // 不注入的话它会接着用历史里那道题的 id 去判答（表现为「切题后提交答案判的是上一题」）。
    // 每轮显式告知当前题，让它不必也不该去猜。
    if (turnProblemId) {
      const tp = getProblem(turnProblemId);
      effectiveText += (effectiveText ? '\n\n' : '') +
        `[系统注入·当前题目锚点] 网页上正在显示的题目 id = ${turnProblemId}` +
        (tp ? `，主题「${tp.topic}」` : '') +
        '。凡涉及判答 / 记录 / 讲解，都必须针对这道题；' +
        '不要沿用历史对话里出现过的其它题目 id，除非你先调用 set_current_problem 切换。';
    }

    // 草稿纳入评判：自动识别当前草稿并注入本轮上下文。
    // 与「题目锚点」同源的问题——模型在长驻 SDK 会话里看不见「学生刚在草稿板上写了什么」，
    // 不注入就只靠它自觉调 recognize_scratch（实测时调时不调）。
    turnScratch = await ensureTurnScratch(s);
    if (turnScratch.strokes > 0) {
      const head = effectiveText ? '\n\n' : '';
      if (turnScratch.ocr) {
        if (s.mode === 'parent') {
          effectiveText += head +
            '[系统注入·学生草稿内容] 这是孩子草稿板上手写内容的自动识别结果（可能有笔迹误读），' +
            '可用于向家长定位孩子的演算卡点与错因：\n' + turnScratch.ocr + '\n' +
            '答案对错仍以 check_answer 的判定为准，不要逐字复述草稿内容或念出置信度；' +
            '请结合草稿给家长指出孩子的出错步骤与可能误区，并建议家长可以直接向孩子提问的引导话术。';
        } else {
          effectiveText += head +
            '[系统注入·学生草稿内容] 这是学生草稿板上手写内容的自动识别结果（可能有笔迹误读），' +
            '用于判断他的思考过程与演算步骤：\n' + turnScratch.ocr + '\n' +
            '答案对错只以 check_answer 的判定为准，不要因为草稿上写了正确答案就判他答对；' +
            '也不要在回复里逐字复述草稿内容或念出置信度。';
        }
      } else {
        effectiveText += head +
          `[系统注入·学生草稿内容] 草稿板上有 ${turnScratch.strokes} 笔内容，但自动识别失败` +
          (turnScratch.skipped === 'disabled' ? '（本部署关闭了自动识别）' : '') +
          '。需要查看时请调用 recognize_scratch；否则不要提起草稿。';
      }
    }

    // 记录「最终发给模型的到底是什么」—— 出问题时这是最关键的一条现场：
    // 用户原文 + 系统注入（题目锚点 / 草稿 / 图片提示）拼在一起是什么样。
    note('prompt', {
      user_message: summarizeText(userMsg || '', { maxLen: 160 }),
      effective: summarizeText(effectiveText, { maxLen: 200 }),
      has_image: !!imgBody,
      has_audio: !!audioBody,
      has_file: !!fileIdBody,
      problem_id: turnProblemId,
      scratch: {
        strokes: turnScratch.strokes,
        ocr: turnScratch.ocr ? summarizeText(turnScratch.ocr, { maxLen: 120 }) : null,
        skipped: turnScratch.skipped || null,
        cached: !!turnScratch.cached,
        error: turnScratch.error || null,
      },
    });

    // 草稿自动识别是异步的（最长 SCRATCH_OCR_TIMEOUT_MS），期间客户端可能已经离开。
    // 离开后没有订阅者，这一轮即使跑了也无人接收、不会被落库 —— 直接不入队，省掉一次模型调用。
    if (clientGone) {
      logger.warn('turn_skipped_client_gone', { sessionId: s.id, phase: 'scratch_recognition' });
      note('skipped', { reason: 'client_gone_during_scratch' });
      closeTurn('client_gone');
      return;
    }

    const content = [];
    if (audioBody && audioBody.data) {
      content.push({ type: 'audio', source: { type: 'base64', media_type: audioBody.mediaType || 'audio/webm', data: audioBody.data } });
    }
    if (effectiveText) {
      content.push({ type: 'text', text: effectiveText });
    }
    if (content.length === 0) {
      sendSSE(res, 'error', { message: '消息内容为空' });
      sendSSE(res, 'done', donePayload());
      closeTurn('empty_content');
      setImmediate(() => { try { res.end(); } catch { /* ignore */ } });
      return;
    }
    const finalContent = content.length === 1 && content[0].type === 'text' ? content[0].text : content;

    s.queue.push({
      type: 'user',
      message: { role: 'user', content: finalContent },
      parent_tool_use_id: null,
      session_id: s.id,
    });
    note('enqueued', { content_blocks: content.length, queue_pending: typeof s.queue?.size === 'number' ? s.queue.size : undefined });
    // 入队之后才可能卡住，从这里开始盯
    startWatchdog();
  } catch (e) {
    logger.error('turn_enqueue_error', { err: e, sessionId: s.id });
    note('error', { err: e, where: 'enqueue' });
    sendSSE(res, 'error', { message: '消息入队失败: ' + (e.message || String(e)), traceId: obsCtx.traceId || null });
    sendSSE(res, 'done', donePayload());
    closeTurn('enqueue_error');
    dumpIncident('turn_enqueue_error', {
      err: e,
      flight,
      session: sessionSnapshot(s),
      summary: '消息入队失败（构造 prompt / 草稿识别阶段抛错）',
    });
    setImmediate(() => { try { res.end(); } catch { /* ignore */ } });
  }
}

// 判答/记录类工具：其 problem_id 一律锚定到“本轮题目”。
// 模型在长驻 SDK 会话里很容易沿用历史对话里的旧题目 id，会让「切题后再提交答案」
// 判到上一题，并把错题记到错误的题目上。MCP 工具层（mcp-tools.js anchorProblem）
// 做了同样的锚定，这里同步一遍是为了让落库的 tool_calls_json 与实际判答一致。
const PROBLEM_ANCHORED_TOOL = /(check_answer|record_history)$/;
export function anchorToolCallProblemId(tc, turnProblemId) {
  if (!tc || !turnProblemId) return tc;
  if (!PROBLEM_ANCHORED_TOOL.test(tc.name || '')) return tc;
  const input = tc.input || {};
  if (input.problem_id === turnProblemId) return tc;
  return { ...tc, input: { ...input, problem_id: turnProblemId } };
}

// 确定性落库：扫描本轮工具调用，把每个 check_answer 的结果写入 student_attempts。
// 答案对错用 compareAnswer(user_answer, problem.answer) 判定，不依赖 AI 自报的 correct。
// 归属学生取 session.studentId（学生=自己；家长=被辅导的孩子）；无归属时跳过落库。
function autoLogAttempts(session, turnId, toolCalls, turnProblemId, hadScratch) {
  const studentId = session.studentId;
  if (!studentId) return;
  for (const tc of toolCalls || []) {
    if (!/check_answer$/.test(tc.name || '')) continue;
    // 与工具层一致：以本轮题目为准，避免 AI 的旧 id 污染答题流水
    const pid = turnProblemId || tc.input?.problem_id;
    const ans = tc.input?.user_answer;
    if (pid == null || ans == null) continue;
    try {
      const p = getProblem(pid);
      recordAttempt({
        student_id: studentId,
        session_id: session.id,
        turn_id: turnId,
        problem_id: pid,
        topic: p ? p.topic : null,
        user_answer: String(ans),
        correct: p ? compareAnswer(String(ans), p.answer) : false,
        // 作答时草稿板上有笔迹 → 这次作答是「动了笔的」
        had_scratch: !!hadScratch,
      });
    } catch (e) {
      logger.error('auto_attempt_log_failed', { err: e, studentId, problem_id: pid });
    }
  }
}

// ========== 草稿纳入评判 ==========

/**
 * 保证本轮拿到「当前草稿」的识别文本。
 *
 * 目的：让草稿真正进入判答上下文，而不是指望模型自觉去调 recognize_scratch。
 *  - 草稿为空 / 开关关闭 → 不识别
 *  - 草稿图指纹未变 → 命中 session 缓存，复用上次结果，不重复调视觉模型
 *  - 指纹变了 → 调视觉模型识别，成功则更新缓存
 *  - 识别失败 → 降级返回，不抛异常、不阻塞对话，由注入文本告知模型「识别失败」
 *
 * @param {object} session 会话对象
 * @param {{runVision?: Function}} [deps] 可注入的视觉实现（自测用）
 * @returns {Promise<{strokes:number, ocr:string|null, cached?:boolean, error?:string, skipped?:string}>}
 */
export async function ensureTurnScratch(session, deps = {}) {
  const runVision = deps.runVision || runVisionHttp;
  const strokes = Number(session.scratchStrokes) || 0;

  if (!SCRATCH_AUTO_RECOGNIZE) return { strokes, ocr: null, skipped: 'disabled' };
  if (!session.scratchImage || strokes <= 0) return { strokes, ocr: null, skipped: 'empty' };

  // 草稿没变过 → 复用缓存（这是避免每轮都付一次视觉调用的关键）
  if (session.scratchOcr && session.scratchOcrRevision &&
      session.scratchOcrRevision === session.scratchRevision) {
    return { strokes, ocr: session.scratchOcr, cached: true };
  }

  const attempts = Math.max(0, SCRATCH_OCR_RETRIES) + 1;
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    const t0 = Date.now();
    try {
      session.emit('ui_event', { type: 'scratch_recognition_started', auto: true, attempt: i + 1 });
      const raw = await runVision(
        session.scratchImage,
        session.emit.bind(session),
        SCRATCH_VISION_PROMPT,
        { timeoutMs: SCRATCH_OCR_TIMEOUT_MS }
      );
      const parsed = parseScratchResult(raw);
      const ocr = formatScratchForPrompt(parsed);
      if (!ocr) throw new Error('识别结果为空');
      const elapsedMs = Date.now() - t0;
      const model = visionModelDisplay();
      let saved = null;
      let publicRec = null;
      try {
        saved = insertScratchRecognition({
          session_id: session.id,
          problem_id: session.turnProblemId || session.currentProblemId || null,
          user_id: session.userId || null,
          student_id: session.studentId || null,
          source: 'auto',
          model,
          image_dataurl: session.scratchImage,
          strokes,
          raw_text: raw,
          parsed_json: JSON.stringify(parsed),
          formatted_text: ocr,
          confidence: parsed.confidence || 'medium',
          elapsed_ms: elapsedMs,
        });
        if (Array.isArray(session._turnRecognitionIds)) session._turnRecognitionIds.push(saved.id);
        publicRec = toPublicScratchRecognition(saved);
      } catch (e) {
        // 落库失败不阻塞对话主流程（如合成单测无 DB session 行）
        logger.warn('scratch_recognition_persist_failed', { sessionId: session.id, err: e });
      }
      session.scratchOcr = ocr;
      session.scratchOcrRevision = session.scratchRevision;
      session.scratchOcrAt = Date.now();
      if (saved) {
        session._turnFreshOcr = {
          id: saved.id,
          revision: session.scratchRevision,
          parsed,
          raw,
          formatted: ocr,
          model,
          elapsedMs,
          publicRec,
        };
      }
      session.emit('ui_event', {
        type: 'scratch_recognition_done',
        auto: true,
        elapsed_ms: elapsedMs,
        recognition: publicRec,
      });
      return { strokes, ocr };
    } catch (e) {
      lastErr = e;
      logger.warn('scratch_ocr_failed', {
        sessionId: session.id,
        attempt: i + 1,
        attempts,
        elapsed_ms: Date.now() - t0,
        err: e,
      });
      note('scratch_ocr_failed', { attempt: i + 1, attempts, err: e });
    }
  }
  session.emit('ui_event', { type: 'scratch_recognition_done', auto: true, failed: true });
  return { strokes, ocr: null, error: lastErr ? (lastErr.message || String(lastErr)) : 'unknown' };
}

function sendSSE(res, event, data) {
  try {
    // 统计每种事件发了多少条：turn 结束时写进 span / 日志，
    // 「前端说没收到回复」时能立刻看出服务端到底发出去了没有
    if (res._obsSse) res._obsSse[event] = (res._obsSse[event] || 0) + 1;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    /* ignore */
  }
}
