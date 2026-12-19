// MCP 工具集（tutor 工具服务器）
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { getAllProblems, getProblem, insertProblem, updateProblemFigure, updateChatSession, recordAttempt, insertMemoryFact, getMemoryFacts, getTopicMastery, getAttemptsByTopic, getRecentAttempts, getStudentProfile, insertScratchRecognition } from './db.js';
import { runVisionHttp, runVisionDocument, runSplitProblems, countTranscribedProblems } from './vision.js';
import { getFileInfo } from './recent-files.js';
import { SCRATCH_VISION_PROMPT } from './config.js';
import { formatScratchForPrompt, parseScratchResult, visionModelDisplay, toPublicScratchRecognition } from './scratch.js';
import { compareAnswer, safeCalc, mcpOk, mcpErr } from './utils.js';
import { withToolSpan } from './observability/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_PATH = path.resolve(__dirname, 'assets', 'step-diagram-template.html');
const DIAGRAMS_DIR = path.resolve(__dirname, '..', 'diagrams');

// 转义 HTML 文本（用于把模型给的标题安全塞进 <title>/<h2>）
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'
  }[c]));
}

/**
 * 把拆题结果一次性提交为「批量确认」：push 进 proposedProblems、emit 一个批量事件、置防重闸门。
 * 图片路径与文档路径共用，避免两处逻辑漂移（一处改了另一处忘了）。
 */
function submitProblemsAsBatch(session, problems, extra = {}) {
  session.proposedProblems = session.proposedProblems || [];
  const built = problems.map((p) => {
    const id = 'ai_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex');
    const problem = {
      id, topic: p.topic, text: p.text, answer: p.answer,
      hints: p.hints, figure: p.figure, proposed: true, source: 'ai',
      ...(extra.problemExtra || {})
    };
    session.proposedProblems.push(problem);
    return problem;
  });
  session.emit('ui_event', { type: 'problems_proposed_batch', problems: built });
  session.batchProposed = true; // 置位防重闸门，阻断主代理后续逐题 propose_problem 刷屏
  return built;
}

// 难度自适应（P1）：据学生整体水位与该主题掌握度，给 AI 一条出题难度建议。
// studentId = 本会话归属的学生（学生账号=自己；家长=被辅导的孩子）
function difficultyHint(topic, studentId) {
  if (!studentId) return '';
  const parts = [];
  try {
    const profile = getStudentProfile(studentId);
    if (profile?.level) parts.push(`学生整体难度水位「${profile.level}」`);
  } catch { /* ignore */ }
  try {
    const rows = getTopicMastery(studentId);
    const m = topic ? rows.find((r) => r.topic === topic) : null;
    if (m && (m.attempts || 0) >= 2) {
      const pct = Math.round((m.mastery || 0) * 100);
      if (m.mastery < 0.6) parts.push(`主题「${topic}」掌握度较低（约 ${pct}%，${m.attempts} 题），宜偏巩固/基础、多给台阶`);
      else if (m.mastery >= 0.8) parts.push(`主题「${topic}」掌握度较高（约 ${pct}%，${m.attempts} 题），可适度加深或出变式`);
      else parts.push(`主题「${topic}」掌握度中等（约 ${pct}%，${m.attempts} 题），保持同档难度、略作巩固`);
    } else if (topic) {
      parts.push(`主题「${topic}」暂无足够历史，按学生整体水平出题`);
    }
  } catch { /* ignore */ }
  return parts.length ? (`难度自适应建议：${parts.join('；')}。`) : '';
}

/**
 * 构建 tutor MCP 工具服务器
 * @param {object} session - 会话对象
 */
export function buildTutorMcp(session) {
  function findProblem(id) {
    return getProblem(id) || (session.proposedProblems || []).find(x => x.id === id);
  }

  /**
   * 判答/记录的题目锚定。
   *
   * 网页上正在显示的那道题（session.currentProblemId）才是判答对象。
   * 但 SDK 会话是长驻的：学生切换题目后，模型很容易沿用历史对话里的旧 problem_id
   * （或干脆漏传），于是出现「切了题再提交答案，判的却是上一题」。
   * 这里统一以当前题为准，并把纠正事实回给模型，让它下一轮不再犯错。
   *
   * @returns {{id: string|null, problem: object|null, corrected: string|null, reason: string|null}}
   *   corrected —— 被忽略掉的错误 id（非空表示发生了纠正）
   */
  function anchorProblem(rawId) {
    // turnProblemId：本轮对话开始时的题目快照（由 turnController 设置）。
    // 优先用它，这样学生在 AI 处理过程中切了题也不会让本轮的判答跑偏。
    const cur = session.turnProblemId || session.currentProblemId || null;
    const given = (typeof rawId === 'string' && rawId.trim()) ? rawId.trim() : null;

    // 没有“当前题”可选（如题目刚被删）：只能按模型传的来
    if (!cur) {
      const p = given ? findProblem(given) : null;
      return { id: given, problem: p, corrected: null, reason: p ? null : 'no_current_problem' };
    }
    // 模型传的就是当前题（或没传）：正常路径
    if (!given || given === cur) {
      return { id: cur, problem: findProblem(cur), corrected: null, reason: given ? null : 'missing' };
    }
    // 传了别的 id：若当前题不可用则退让，否则以当前题为准
    const curP = findProblem(cur);
    if (!curP) {
      return { id: given, problem: findProblem(given), corrected: null, reason: 'current_problem_missing' };
    }
    return { id: cur, problem: curP, corrected: given, reason: 'stale' };
  }

  const ANCHOR_NOTICE = (corrected, p) =>
    `注意：你传入的 problem_id=${corrected} 不是网页上当前显示的题目，本次已按当前题 ${p.id}（${p.topic}）判答/记录。` +
    `请不要沿用历史对话里出现过的题目 id；需要确认题目时先调用 get_current_problem。`;

  /**
   * tool() 的观测包装：每次工具调用一个 execute_tool span。
   *
   * ⚠️ 工具 handler 由 SDK 子进程回调触发，**不在 HTTP 请求的调用链上** ——
   * AsyncLocalStorage 的上下文在这里已经断了。所以 parent 必须显式从 session.turnObs 取，
   * 否则每个工具 span 都会变成孤立的 root trace，在后端里散成一堆无关联的片段。
   *
   * 同时把当前工具 span 挂到 session._obsToolSpan，供工具内部再调视觉模型时做 parent
   * （视觉 span → 工具 span → turn span，形成完整链路）。
   */
  function obsTool(name, description, schema, handler) {
    return tool(name, description, schema, async (args, extra) => {
      return withToolSpan(
        `mcp__tutor__${name}`,
        {
          input: args,
          parent: session.turnObs?.span || null,
        },
        async (span) => {
          const prev = session._obsToolSpan;
          session._obsToolSpan = span;
          try {
            const out = await handler(args, extra);
            try {
              span.setAttribute('xsolve.tool.result_len', JSON.stringify(out).length);
            } catch { /* ignore */ }
            return out;
          } finally {
            session._obsToolSpan = prev || null;
          }
        },
      );
    });
  }

  /** 工具内部再调 LLM（视觉/拆题）时的 parent：优先当前工具 span，其次 turn span */
  const llmParent = () => session._obsToolSpan || session.turnObs?.span || null;

  return createSdkMcpServer({
    name: 'tutor',
    version: '0.3.0',
    instructions: '小学数学辅导工具集：读取/切换题目、判答、记录、计算、视觉识别、草稿识别、学生长期记忆（答题流水 / 主题掌握度 / 定性事实的写入与检索）等。题目与记忆持久化在 SQLite 数据库中。',
    tools: [
      // ========== 题目相关 ==========
      obsTool('get_current_problem', '读取学生当前正在做的题目（含正确答案）', {}, async () => {
        const p = findProblem(session.currentProblemId);
        if (!p) return mcpErr('current problem missing');
        return mcpOk({
          id: p.id, topic: p.topic, text: p.text, figure: p.figure,
          answer: p.answer, hints: p.hints
        });
      }),

      obsTool('list_problems', '列出题库索引（不含答案）', {}, async () => {
        const all = getAllProblems();
        const proposed = session.proposedProblems || [];
        const allWithPending = [...all, ...proposed.filter(pp => !all.find(a => a.id === pp.id))];
        return mcpOk({
          items: allWithPending.map(p => ({
            id: p.id, topic: p.topic,
            preview: p.text.length > 50 ? p.text.slice(0, 50) + '…' : p.text,
            is_current: p.id === session.currentProblemId,
            source: p.source || (p.proposed ? 'pending' : 'builtin')
          }))
        });
      }),

      obsTool('set_current_problem', '把页面上正在显示的题目切到指定 id', {
        problem_id: z.string().describe('题目 id, 例如 p2')
      }, async (args) => {
        let p = getProblem(args.problem_id);
        if (!p) {
          p = (session.proposedProblems || []).find(x => x.id === args.problem_id);
        }
        if (!p) return mcpErr('problem not found: ' + args.problem_id);
        session.currentProblemId = p.id;
        updateChatSession(session.id, { current_problem_id: p.id });
        session.emit('ui_event', { type: 'set_problem', problem_id: p.id });
        return mcpOk({ ok: true, switched_to: p.id, topic: p.topic });
      }),

      obsTool('delete_problem',
        '向学生请求删除一道题。会在网页弹窗让学生确认是否删除；学生确认后才会真正从题库删除并切换到下一题，学生取消则什么也不发生。不传 problem_id 则默认请求删当前题。',
        {
          problem_id: z.string().optional().describe('要删除的题目 id；不传则请求删当前题')
        },
        async (args) => {
          const id = args.problem_id || session.currentProblemId;
          if (!id) return mcpErr('no problem to delete');
          const p = getProblem(id) || (session.proposedProblems || []).find(x => x.id === id);
          if (!p) return mcpErr('problem not found: ' + id);
          session.pendingDelete = { problem_id: id, topic: p.topic, text: p.text };
          session.emit('ui_event', {
            type: 'delete_proposed',
            problem: { id: p.id, topic: p.topic, text: p.text || '', preview: (p.text || '').slice(0, 60) }
          });
          return mcpOk({
            ok: true,
            problem_id: id,
            note: '已向学生弹窗确认删除。学生确认后会真正删除并切换到下一题；学生取消则不删除。请等待学生操作。'
          });
        }),

      obsTool('propose_problem',
        '向学生提议一道**单题**。仅当学生明确让你「出这一道新题 / 出类似题 / 加深难度」时使用，一次只出一道。学生确认后这道题会保存到 SQLite 题库并被切换显示；学生取消则什么也不发生。注意：学生上传的是文档/试卷（含多道题）时，请改用 recognize_problem_image，系统会自动拆分并批量出题，**不要**用本工具逐题提交。',
        {
          topic: z.string().describe('主题分类，例如 鸡兔同笼 / 行程 / 工程'),
          text: z.string().describe('题面正文，使用中文，公式用 $...$'),
          answer: z.string().describe('标准答案，字符串形式（数字、分数 "11/12"、或带单位描述）'),
          hints: z.array(z.string()).min(1).describe('2-3 条递进式提示'),
          figure: z.object({
            type: z.enum(['rect', 'right-triangle', 'image']),
            width: z.number().optional(),
            height: z.number().optional(),
            unit: z.string().optional(),
            a: z.number().optional(),
            b: z.number().optional()
          }).optional().describe('可选的几何图。rect 用 width/height/unit；right-triangle 用 a/b；image = 直接保留学生刚上传的题目图片中的原图作为插图')
        },
        async (args) => {
          // 防重闸门：本次识别已由拆题 subagent 批量出题，主代理再逐题调本工具会刷屏。
          // 直接静默返回，不 emit 新弹窗、不重复 push，避免「出 N 道题弹 N 次窗」。
          if (session.batchProposed) {
            return mcpOk({ ok: true, skipped: true, note: '本批题目已由识别流程批量提交，无需再逐题提议。' });
          }
          const id = 'ai_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex');
          const problem = {
            id, topic: args.topic, text: args.text, answer: args.answer,
            hints: args.hints, figure: args.figure, proposed: true, source: 'ai'
          };
          let hasFig = false;
          if (args.figure && args.figure.type === 'image' && session.lastImage) {
            problem.figureImage = session.lastImage;
            hasFig = true;
          }
          session.proposedProblems = session.proposedProblems || [];
          session.proposedProblems.push(problem);
          session.emit('ui_event', { type: 'problem_proposed', problem });
          const hint = difficultyHint(args.topic, session.studentId);
          return mcpOk({
            ok: true,
            problem_id: id,
            figure_attached: hasFig,
            ...(hint ? { difficulty_hint: hint } : {}),
            note: hasFig
              ? '已向学生弹窗，并把上传的原图作为插图一并展示。学生若确认会保存到数据库并替换到做题区。'
              : '已向学生弹窗。学生若确认会保存到数据库并替换到做题区。学生若取消，提议作废。'
          });
        }
      ),

      // ========== 视觉识别 ==========
      obsTool('recognize_problem_image',
        '识别学生刚上传的题目图片或文档（PDF/Word/PPT）。**主代理看不到图片/文件内容**，必须调用此工具：会启动一个视觉模型子代理做 OCR。图片/文档里有**多道题**时（整页试卷、练习册照片、PDF 都算），本工具会自动拆分并批量提交确认，你无需再逐题调用 propose_problem；只有一道题时返回识别全文，由你调用 propose_problem 提交。',
        {},
        async () => {
          // 文档/PDF 优先：走 DeepSeek 文件解析的 file_id 引用；否则回退到图片识别
          if (session.lastFileId) {
            const t0 = Date.now();
            try {
              const text = await runVisionDocument(session.lastFileId, session.emit.bind(session), undefined, { parentSpan: llmParent() });
              const docProblems = countTranscribedProblems(text);
              const fileInfo = getFileInfo(session.lastFileId);
              // 诊断：文件不小但转录文本极少 → 解析很可能没覆盖全部页面（扫描件/异常 PDF）。
              // 这时无论 prompt 怎么写都只能得到一两道题，必须明确告诉用户换个方式传，
              // 否则表现成「明明一整份卷子只识别出一道题」且无从排查。
              const looksUnderParsed =
                docProblems <= 1 &&
                (text.length < 400 || (fileInfo?.bytes || 0) > 300 * 1024);
              const parseHint = looksUnderParsed
                ? `注意：这份文档（${fileInfo?.filename || '未知文件'}${fileInfo?.bytes ? `，${Math.round(fileInfo.bytes / 1024)} KB` : ''}）只解析出 ${text.length} 个字符、${docProblems} 道题。如果卷子里还有其它题，说明文件解析没有覆盖全部页面（扫描件/图片型 PDF 常见），请分页或截图后逐页上传。`
                : '';
              if (parseHint) console.warn('[recognize] 疑似解析不全:', parseHint);
              // 多 agent 批量出题：识别全文拿到后，自动交给拆题 subagent 拆成题目数组，
              // 逐题 push 进 proposedProblems，再一次性 emit 批量事件（不赌主代理逐题调工具）。
              try {
                const problems = await runSplitProblems(text, session.emit.bind(session), { parentSpan: llmParent() });
                // 拆出 0 道：别 emit 空批量事件（前端会弹一个空确认框），直接让主代理换图/换文件
                if (!problems.length) {
                  return mcpOk({
                    recognized: text,
                    doc_chars: text.length,
                    doc_problems: docProblems,
                    split_count: 0,
                    elapsed_ms: Date.now() - t0,
                    source: 'document',
                    model: visionModelDisplay(),
                    ...(parseHint ? { warning: parseHint } : {}),
                    note: '文档里没有识别到可用的题目（可能是空白页，或图片型 PDF 解析不到文字），请换一份更清晰的文件，或截图后按图片上传。',
                  });
                }
                const built = submitProblemsAsBatch(session, problems);
                return mcpOk({
                  recognized: text,
                  doc_chars: text.length,
                  doc_problems: docProblems,
                  split_count: built.length,
                  elapsed_ms: Date.now() - t0,
                  source: 'document',
                  model: visionModelDisplay(),
                  ...(parseHint ? { warning: parseHint } : {}),
                  note: `已识别并拆分出 ${built.length} 道题，已提交批量确认列表，等待学生勾选确认。`
                    + (parseHint ? ' ' + parseHint : '')
                });
              } catch (splitErr) {
                // 拆题失败不应让整次识别失败：降级为返回全文，让主代理走旧的逐题 propose_problem 兜底
                console.warn('[recognize] 拆题 subagent 失败，降级返回全文:', splitErr.message);
                return mcpOk({
                  recognized: text,
                  doc_chars: text.length,
                  doc_problems: docProblems,
                  split_failed: splitErr.message,
                  elapsed_ms: Date.now() - t0,
                  source: 'document',
                  model: visionModelDisplay(),
                  ...(parseHint ? { warning: parseHint } : {}),
                  note: '文档识别成功，但自动拆分失败，请按识别结果逐题调用 propose_problem 提交。'
                    + (parseHint ? ' ' + parseHint : '')
                });
              }
            } catch (e) {
              return mcpErr('文档识别失败: ' + (e.message || String(e)));
            }
          }
          if (!session.lastImage) return mcpErr('没有可识别的图片：请让学生先上传一张题目图片或文档');
          const t0 = Date.now();
          try {
            const text = await runVisionHttp(session.lastImage, session.emit.bind(session), undefined, { parentSpan: llmParent(), tag: 'recognize-image' });
            const imageProblems = countTranscribedProblems(text);
            // 模型明确说「没有题目」（空白页/风景照/只有标题）：不要拿它去拆题，
            // 否则会凭空生成一道「图片仅包含标题…」的假题。
            if (imageProblems === 0 && /NO_PROBLEM/i.test(text)) {
              return mcpOk({
                recognized: text,
                image_problems: 0,
                no_problem: true,
                elapsed_ms: Date.now() - t0,
                source: 'image',
                model: visionModelDisplay(),
                note: '这张图片里没有识别到题目。请让学生上传包含完整题面的照片（或换成截图）。',
              });
            }
            // 一张图片里常常是**一整页多道题**（练习册/试卷照片）。识别出多道时直接批量出题：
            // 把多题全文丢回主代理只会得到「只提交一道」或逐题刷屏。
            if (imageProblems > 1) {
              try {
                const problems = await runSplitProblems(text, session.emit.bind(session), { parentSpan: llmParent() });
                if (!problems.length) {
                  return mcpOk({
                    recognized: text,
                    image_problems: imageProblems,
                    split_count: 0,
                    elapsed_ms: Date.now() - t0,
                    source: 'image',
                    model: visionModelDisplay(),
                    note: '图片里识别到了内容但没有可用的题目，请换一张更清晰、包含完整题面的图片。',
                  });
                }
                const built = submitProblemsAsBatch(session, problems);
                return mcpOk({
                  recognized: text,
                  image_problems: imageProblems,
                  split_count: built.length,
                  elapsed_ms: Date.now() - t0,
                  source: 'image',
                  model: visionModelDisplay(),
                  note: `图片里有 ${imageProblems} 道题，已拆分成 ${built.length} 道并提交批量确认列表，等待学生勾选。`,
                });
              } catch (splitErr) {
                // 拆题失败不吞掉识别结果：回退成全文，让主代理按旧方式逐题 propose_problem
                console.warn('[recognize] 图片拆题失败，降级返回全文:', splitErr.message);
                return mcpOk({
                  recognized: text,
                  image_problems: imageProblems,
                  split_failed: splitErr.message,
                  elapsed_ms: Date.now() - t0,
                  source: 'image',
                  model: visionModelDisplay(),
                  note: '图片识别成功（含多道题），但自动拆分失败，请按识别结果逐题调用 propose_problem 提交。',
                });
              }
            }
            return mcpOk({
              recognized: text,
              image_problems: imageProblems,
              elapsed_ms: Date.now() - t0,
              source: 'image',
              model: visionModelDisplay(),
            });
          } catch (e) {
            return mcpErr('视觉子代理失败: ' + (e.message || String(e)));
          }
        }
      ),

      // ========== 答题与历史 ==========
      obsTool('check_answer',
        '判断学生答案是否正确（容错比较）。判答对象固定为**网页上正在显示的那道题**：可省略 problem_id，省略即按当前题判答；若传入的不是当前题的 id，系统会以当前题为准并在返回值里告知。',
        {
          problem_id: z.string().optional().describe('题目 id（可省略，省略 = 按网页当前显示的题目判答）。不要传历史对话里的旧题目 id。'),
          user_answer: z.string()
        }, async (args) => {
          const a = anchorProblem(args.problem_id);
          if (!a.problem) {
            return mcpErr(a.reason === 'no_current_problem'
              ? '当前没有正在显示的题目：请先调用 get_current_problem 确认，或让学生确认题目'
              : ('problem not found: ' + a.id));
          }
          const p = a.problem;
          const out = {
            correct: compareAnswer(args.user_answer, p.answer),
            expected: p.answer,
            problem_id: p.id,
            topic: p.topic,
          };
          if (a.corrected) out.notice = ANCHOR_NOTICE(a.corrected, p);
          return mcpOk(out);
        }),

      obsTool('record_history',
        '把一次提交结果记入学生长期记忆（答题流水 + 主题掌握度）。判答后调用。即使不调用，系统也会根据 check_answer 自动记录；显式调用可补充 error_type / hint_count。记录对象固定为**网页上正在显示的那道题**。',
        {
          problem_id: z.string().optional().describe('题目 id（可省略，省略 = 按网页当前显示的题目记录）。不要传历史对话里的旧题目 id。'),
          user_answer: z.string(),
          correct: z.boolean().optional().describe('学生答案是否正确；不传则由系统按标准答案判定'),
          hint_count: z.number().int().min(0).optional().describe('本题用了几次提示'),
          error_type: z.string().optional().describe('错因分类，如 计算 / 概念 / 审题 / 方法')
        },
        async (args) => {
          // 与 check_answer 同一套锚定：绝不让历史里的旧 problem_id 污染答题流水
          const a = anchorProblem(args.problem_id);
          const p = a.problem;
          const pid = p ? p.id : (a.id || null);
          // 对错以系统判答为准（客观事实），不依赖 AI 自报
          const correct = p ? compareAnswer(args.user_answer, p.answer) : !!args.correct;
          const topic = p ? p.topic : '其他';
          // 兼容旧能力：仍写入会话内历史（ability_report 读它）
          session.history.push({
            problemId: pid,
            topic,
            finalAnswer: args.user_answer,
            correctAnswer: p ? p.answer : '?',
            correct,
            time: new Date().toISOString()
          });
          session.history = session.history.slice(-50);
          session.emit('ui_event', { type: 'history_updated', count: session.history.length });

          // 真落库（与 persistTurn 自动落库共用去重键，重复触发不会双记）
          // 归属学生取会话的 studentId（学生=自己；家长=被辅导的孩子）；无归属则跳过落库
          let persisted = false;
          try {
            if (session.studentId && pid) {
              const r = recordAttempt({
                student_id: session.studentId,
                session_id: session.id,
                turn_id: null,
                problem_id: pid,
                topic,
                user_answer: args.user_answer,
                correct,
                hint_count: args.hint_count || 0,
                error_type: args.error_type || null,
              });
              persisted = r.inserted;
            }
          } catch { /* 落库失败不应影响对话 */ }

          const out = { ok: true, persisted, correct, topic, problem_id: pid, total: session.history.length };
          if (a.corrected && p) out.notice = ANCHOR_NOTICE(a.corrected, p);
          return mcpOk(out);
        }),

      obsTool('ability_report', '基于历史输出水平摘要', {}, async () => {
        const total = session.history.length;
        if (!total) return mcpOk({ total: 0, summary: '还没有历史记录' });
        const correct = session.history.filter(h => h.correct).length;
        const byTopic = {};
        for (const h of session.history) {
          const t = h.topic || '其他';
          byTopic[t] = byTopic[t] || { c: 0, t: 0 };
          byTopic[t].t++;
          if (h.correct) byTopic[t].c++;
        }
        return mcpOk({
          total,
          rate: Math.round(correct / total * 100),
          by_topic: Object.fromEntries(Object.entries(byTopic).map(([k, v]) =>
            [k, `${v.c}/${v.t} (${Math.round(v.c / v.t * 100)}%)`]))
        });
      }),

      obsTool('remember',
        '把一条值得长期记住的**定性事实**写入学生记忆（如「对单位换算常出错」「喜欢先画线段图」「这周已连续 3 天练习」）。当观察到学生稳定的习惯/偏好/里程碑时调用。只记定性结论，不要记流水账；答题对错由系统自动落库，无需用本工具重复记录。',
        {
          content: z.string().describe('要记住的事实，一句话中文'),
          kind: z.enum(['observation', 'preference', 'milestone']).optional()
            .describe('类别：observation=观察 / preference=偏好 / milestone=里程碑；默认 observation')
        },
        async (args) => {
          const content = (args.content || '').trim();
          if (!content) return mcpErr('content 不能为空');
          if (!session.studentId) return mcpErr('当前会话没有关联学生，无法写入长期记忆');
          try {
            const id = insertMemoryFact({
              student_id: session.studentId,
              kind: args.kind || 'observation',
              content,
              source_turn: null,
            });
            return mcpOk({ ok: true, id, note: '已记入该学生的长期记忆' });
          } catch (e) {
            return mcpErr('写入记忆失败: ' + (e.message || String(e)));
          }
        }),

      obsTool('recall_memory',
        '按需检索该学生的长期记忆细节。scope=topic 查某主题的掌握度与最近答题；scope=recent 查最近答题流水；scope=facts 查之前用 remember 记下的定性事实。系统提示里已有摘要时，如需更细的历史再用本工具。',
        {
          scope: z.enum(['topic', 'recent', 'facts']).describe('检索范围'),
          topic: z.string().optional().describe('scope=topic 时的主题名，例如 行程问题'),
          limit: z.number().int().min(1).max(30).optional().describe('返回条数上限，默认 10')
        },
        async (args) => {
          const limit = args.limit || 10;
          const sid = session.studentId;
          if (!sid) return mcpErr('当前会话没有关联学生，无法检索长期记忆');
          try {
            if (args.scope === 'facts') {
              const facts = getMemoryFacts(sid, limit);
              return mcpOk({ scope: 'facts', count: facts.length, facts });
            }
            if (args.scope === 'recent') {
              const attempts = getRecentAttempts(sid, limit);
              return mcpOk({ scope: 'recent', count: attempts.length, attempts });
            }
            // scope === 'topic'
            if (!args.topic) return mcpErr('scope=topic 需要提供 topic');
            const masteryRow = getTopicMastery(sid).find((m) => m.topic === args.topic) || null;
            const attempts = getAttemptsByTopic(sid, args.topic, limit);
            return mcpOk({
              scope: 'topic',
              topic: args.topic,
              mastery: masteryRow
                ? { level: Math.round((masteryRow.mastery || 0) * 100), attempts: masteryRow.attempts, correct: masteryRow.correct, last_seen: masteryRow.last_seen }
                : null,
              recent_attempts: attempts,
            });
          } catch (e) {
            return mcpErr('检索记忆失败: ' + (e.message || String(e)));
          }
        }),

      // ========== 草稿相关 ==========
      obsTool('read_scratch_state', '查看学生草稿区笔画数', {}, async () => {
        return mcpOk({ strokes: session.scratchStrokes });
      }),

      obsTool('recognize_scratch',
        '手动重新识别学生草稿板上的手写内容（笔迹）。**通常不需要调用**：系统已在每轮自动识别草稿并以「[系统注入·学生草稿内容]」注入给你。仅当你看到注入区标记「识别失败」，或学生刚改了草稿、你要立刻重看时才调用。返回数学公式(LaTeX)、中文文字、最终答案和置信度。',
        {},
        async () => {
          if (!session.scratchImage) return mcpErr('草稿板是空的：请让学生先在草稿区写字，或点击"识别草稿"按钮');

          // 同轮去重：本轮自动识别刚完成且草稿图未变 → 直接复用结果，不再调视觉模型、不重复发卡片
          const fresh = session._turnFreshOcr;
          if (fresh && fresh.revision && fresh.revision === session.scratchRevision) {
            const parsed = fresh.parsed || {};
            const { _fallback, ...clean } = parsed;
            return mcpOk({
              ...clean,
              ...(_fallback ? { raw: fresh.raw } : {}),
              recognition_id: fresh.id,
              elapsed_ms: fresh.elapsedMs,
              model: fresh.model,
              reused_from_auto: true,
            });
          }

          const t0 = Date.now();
          try {
            session.emit('ui_event', { type: 'scratch_recognition_started', model: visionModelDisplay() });
            const rawText = await runVisionHttp(session.scratchImage, session.emit.bind(session), SCRATCH_VISION_PROMPT, { parentSpan: llmParent(), tag: 'scratch-ocr-tool' });
            const parsed = parseScratchResult(rawText);
            const { _fallback, ...clean } = parsed;
            // 与 turnController 的自动识别共用同一份缓存：
            // 手动识别过后，后续轮次不必再重复调视觉模型（直到草稿图变化）
            const formatted = formatScratchForPrompt(parsed);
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
                source: 'tool',
                model,
                image_dataurl: session.scratchImage,
                strokes: Number(session.scratchStrokes) || 0,
                raw_text: rawText,
                parsed_json: JSON.stringify(parsed),
                formatted_text: formatted,
                confidence: parsed.confidence || 'medium',
                elapsed_ms: elapsedMs,
              });
              if (Array.isArray(session._turnRecognitionIds)) session._turnRecognitionIds.push(saved.id);
              publicRec = toPublicScratchRecognition(saved);
            } catch { /* 落库失败不阻塞识别返回 */ }
            if (formatted) {
              session.scratchOcr = formatted;
              session.scratchOcrRevision = session.scratchRevision || null;
              session.scratchOcrAt = Date.now();
            }
            session.emit('ui_event', {
              type: 'scratch_recognition_done',
              auto: false,
              elapsed_ms: elapsedMs,
              recognition: publicRec,
            });
            return mcpOk({
              ...clean,
              ...(_fallback ? { raw: rawText } : {}),
              recognition_id: saved?.id || null,
              elapsed_ms: elapsedMs,
              model,
            });
          } catch (e) {
            return mcpErr('草稿识别失败: ' + (e.message || String(e)));
          }
        }
      ),

      // ========== 计算 ==========
      obsTool('calc', '安全计算数学表达式 (+ - * / 与括号), 例如 "12 - (12/3) - 2"', {
        expression: z.string()
      }, async (args) => {
        try {
          return mcpOk({ expression: args.expression, result: safeCalc(args.expression) });
        } catch (e) {
          return mcpErr('invalid expression: ' + e.message);
        }
      }),

      // ========== JSXGraph 分步作图（家长模式）==========
      obsTool('generate_step_diagram',
        '生成一个 JSXGraph 分步作图网页：把一道题的解题过程拆成若干步，每点「下一步」揭示该步新增的图元（点/线段/圆/函数曲线等）并同步显示中文说明。家长要求"按步骤画出来/分步演示/可视化解题过程"时调用。返回可在聊天中打开的网页 URL。',
        {
          title: z.string().describe('网页标题（中文），例如「用 JSXGraph 按步骤画等边三角形」'),
          boundingbox: z.array(z.number()).length(4)
            .describe('JSXGraph 画板可视范围，顺序必须是 [xmin, ymax, xmax, ymin]（注意第2位是y轴最大值）'),
          steps: z.number().int().min(1).describe('总步数，需与 setup 里 steps 数组长度一致'),
          show_axis: z.boolean().optional()
            .describe('是否显示默认坐标轴。默认 false（不画）——几何作图/尺规作图一般不需要坐标轴；画函数图像/坐标系题目时传 true。'),
          setup: z.string().describe(
            'JSXGraph 预建元素的 JS 代码字符串：用辅助函数 pt/seg/circ/txt/poly/arc/func 预建所有元素（初始 visible:false），' +
            '并定义 const steps = [{ els:[...], text:"第 n 步：说明" }, ...]。' +
            '辅助函数签名：pt(x,y,name,opt?) seg(p1,p2,opt?) circ(c,e,opt?) txt(x,y,s,opt?) poly(pts,opt?) arc(c,p1,p2,opt?) func(f,opt?)。' +
            '关键约束：keepaspectratio 已由模板内置无需写；交点用代数算并 () => A.X() 绑定，不要用 intersection 索引。'
          )
        },
        async (args) => {
          // 轻量校验：setup 必须含 pt(/seg(/circ( 等辅助函数或 board.create，以及 steps 数组定义
          if (!/board\.create\s*\(|\bpt\s*\(|\bseg\s*\(|\bcirc\s*\(|\btxt\s*\(/.test(args.setup)) {
            return mcpErr('setup 里未检测到辅助函数(pt/seg/circ/txt等)或 board.create(...)，请按模板写预建元素。');
          }
          if (!/\bsteps\s*=\s*\[/.test(args.setup)) {
            return mcpErr('setup 里未检测到 steps 数组定义，请定义 const steps = [{ els, text }, ...]。');
          }
          let template;
          try {
            template = fs.readFileSync(TEMPLATE_PATH, 'utf-8');
          } catch (e) {
            return mcpErr('读取模板失败: ' + (e.message || String(e)));
          }
          // 占位符替换（split/join 替换全部出现位置）
          const replacements = {
            __TITLE__: escapeHtml(args.title),
            __BOUNDINGBOX__: JSON.stringify(args.boundingbox),
            __N__: String(args.steps),
            __AXIS__: args.show_axis ? 'true' : 'false',
            __SETUP__: args.setup
          };
          let html = template;
          for (const [k, v] of Object.entries(replacements)) {
            html = html.split(k).join(String(v));
          }
          // 写入 diagrams 目录
          try {
            fs.mkdirSync(DIAGRAMS_DIR, { recursive: true });
            const id = crypto.randomBytes(6).toString('hex');
            const fileName = `diagram_${id}.html`;
            const filePath = path.join(DIAGRAMS_DIR, fileName);
            fs.writeFileSync(filePath, html, 'utf-8');
            const url = `/diagrams/${fileName}`;
            session.emit('ui_event', { type: 'diagram_generated', url, title: args.title });
            return mcpOk({ ok: true, url, title: args.title, steps: args.steps, path: filePath });
          } catch (e) {
            return mcpErr('写入作图文件失败: ' + (e.message || String(e)));
          }
        }
      )
    ]
  });
}
