// Express app — 路由定义与中间件配置
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Controllers
import { healthCheck } from './controllers/healthController.js';
import { listProblems, removeProblem } from './controllers/problemController.js';
import {
  createSessionHandler,
  getSession,
  getSessionOrRestore,
  deleteSession,
  deleteSessionWithDb,
  clearSession,
  resetSessionHandler,
  syncScratch,
  syncScratchImage,
  deleteConfirm,
  proposalConfirm,
  listSessions,
  getSessionHistory,
  archiveSession,
  patchSession,
} from './controllers/sessionController.js';
import { handleTurn } from './controllers/turnController.js';
import {
  getScratchRecognitionImage,
  submitScratchRecognitionFeedback,
  evalScratchSummary,
  evalScratchList,
} from './controllers/scratchRecognitionController.js';
import {
  evalDashboard,
  evalTurns,
  getTurnScores,
  getSessionScores,
  triggerJudge,
  getSessionEvalScoresHandler,
  triggerSessionJudge,
  sessionEvalSummary,
  sessionEvalList,
  studentEvalSummary,
  studentEvalList,
  triggerStudentEval,
} from './controllers/evalController.js';
import {
  listPrompts,
  getPrompt,
  createPrompt,
  activatePrompt,
  deletePrompt,
  listRoles,
} from './controllers/promptController.js';
import {
  getSettings,
  updateSettings,
  testSettings,
} from './controllers/settingsController.js';
import {
  memoryOverview,
  memoryAttempts,
  memoryFacts,
  memoryConsolidate,
} from './controllers/memoryController.js';
import {
  wbListBooks,
  wbCreateBook,
  wbRenameBook,
  wbDeleteBook,
  wbListItems,
  wbGetItem,
  wbItemImage,
  wbAddItems,
  wbRemoveItem,
  wbMasterItem,
  wbReviewItem,
  wbMetaItem,
  wbCandidates,
  wbDue,
  wbPhotoParse,
  wbPhotoCommit,
} from './controllers/wrongBookController.js';
import {
  register,
  login,
  logout,
  me,
  invite,
  invites,
  children,
  changePassword,
  guestLogin,
} from './controllers/authController.js';
import {
  familyChildren,
  familyChildSessions,
  createBindCode,
  listBindCodes,
  bindByCode,
  unbindChild,
  myInvites,
} from './controllers/familyController.js';
import {
  adminListUsers,
  adminGetUser,
  adminCreateUser,
  adminResetPassword,
  adminSetStatus,
  adminSetAdmin,
  adminPatchUser,
  adminDeleteUser,
  adminAuditLogs,
  adminPurgeGuests,
} from './controllers/adminController.js';
import {
  requireAuth,
  requireRole,
  requirePermission,
  requireParentOf,
  resolveTargetStudent,
} from './middleware/auth.js';
import { getStartupLogs } from './startup-logs.js';
import { uploadDocumentFile, supportsDocumentInput } from './vision.js';
import { rememberFile } from './recent-files.js';
import {
  requestContextMiddleware,
  errorMiddleware,
  notFoundMiddleware,
  getRecentLogs,
  exporterStats,
  loggerStats,
} from './observability/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.join(__dirname, '..', 'frontend');
const DIAGRAMS_DIR = path.join(__dirname, '..', 'diagrams');

export function createApp() {
  const app = express();

  // 可观测性必须挂在最前面：body 解析失败（超大 body / 非法 JSON）也要有 traceId 和现场。
  app.use(requestContextMiddleware());

  // 中间件
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ extended: true }));

  // 静态文件（含 PWA：manifest 需正确的 MIME 类型）
  app.use(
    express.static(FRONTEND_DIR, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.webmanifest')) {
          res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
        }
        if (filePath.endsWith('sw.js')) {
          res.setHeader('Cache-Control', 'no-cache');
        }
        // 导出给手机安装的本地 CA：给对 MIME，iOS/Android 才会当成证书处理
        if (filePath.endsWith('.crt')) {
          res.setHeader('Content-Type', 'application/x-x509-ca-cert');
        }
      },
    }),
  );

  // JSXGraph 分步作图产物（由 generate_step_diagram 工具写入）
  fs.mkdirSync(DIAGRAMS_DIR, { recursive: true });
  app.use('/diagrams', express.static(DIAGRAMS_DIR));

  // ========== 启动日志（调试用）==========
  // logs 保持旧结构（前端/自检页可能依赖），recent 是结构化日志（带 traceId，能直接定位现场）
  app.get('/api/logs', (req, res) => {
    const limit = Math.min(500, Number(req.query.limit) || 200);
    const traceId = typeof req.query.traceId === 'string' ? req.query.traceId : undefined;
    res.json({
      logs: getStartupLogs(),
      recent: getRecentLogs({ limit, filter: traceId ? { traceId } : undefined }),
      stats: { logger: loggerStats(), traces: exporterStats() },
    });
  });

  // ========== 健康检查 ==========
  app.get('/healthz', healthCheck);
  app.get('/api/health', healthCheck);

  // ========== 认证（登录 / 注册 / 登出 / 当前用户）==========
  // 公开：注册 / 登录 / 游客试用；其余需登录
  app.post('/api/auth/register', register);
  app.post('/api/auth/login', login);
  app.post('/api/auth/guest', guestLogin);
  app.post('/api/auth/logout', requireAuth, logout);
  app.get('/api/auth/me', requireAuth, me);
  app.post('/api/auth/password', requireAuth, changePassword);
  // 家长专属：邀请码与学生绑定
  app.post('/api/auth/invite', requireAuth, requirePermission('family.invite'), invite);
  app.get('/api/auth/invites', requireAuth, requirePermission('family.invite'), invites);
  app.get('/api/children', requireAuth, requireRole('parent'), children);

  // ========== 家长与孩子（P1）==========
  app.get('/api/family/children', requireAuth, requirePermission('family.children.view'), familyChildren);
  app.get('/api/family/children/:studentId/sessions', requireAuth, requirePermission('family.sessions.view'), requireParentOf((req) => req.params.studentId), familyChildSessions);
  app.get('/api/family/bind-codes', requireAuth, requirePermission('family.bind_code'), listBindCodes);
  app.post('/api/family/bind-codes', requireAuth, requirePermission('family.bind_code'), createBindCode);
  app.post('/api/family/bind', requireAuth, requirePermission('family.bind'), bindByCode);
  app.delete('/api/family/children/:studentId', requireAuth, requirePermission('family.unbind'), requireParentOf((req) => req.params.studentId), unbindChild);
  app.get('/api/family/invites', requireAuth, requirePermission('family.invite'), myInvites);

  // ========== 账号管理（P2，管理员）==========
  app.get('/api/admin/users', requireAuth, requirePermission('admin.accounts'), adminListUsers);
  app.post('/api/admin/users', requireAuth, requirePermission('admin.accounts'), adminCreateUser);
  app.get('/api/admin/users/:id', requireAuth, requirePermission('admin.accounts'), adminGetUser);
  app.patch('/api/admin/users/:id', requireAuth, requirePermission('admin.accounts'), adminPatchUser);
  app.post('/api/admin/users/:id/password', requireAuth, requirePermission('admin.accounts'), adminResetPassword);
  app.post('/api/admin/users/:id/status', requireAuth, requirePermission('admin.accounts'), adminSetStatus);
  app.post('/api/admin/users/:id/admin', requireAuth, requirePermission('admin.accounts'), adminSetAdmin);
  app.delete('/api/admin/users/:id', requireAuth, requirePermission('admin.accounts'), adminDeleteUser);
  app.get('/api/admin/audit', requireAuth, requirePermission('admin.accounts'), adminAuditLogs);
  app.post('/api/admin/guests/purge', requireAuth, requirePermission('admin.accounts'), adminPurgeGuests);

  // ========== 题目管理（需登录）==========
  app.get('/api/problems', requireAuth, listProblems);
  app.delete('/api/problem/:id', requireAuth, removeProblem);

  // ========== 文件上传解析（PDF/Word/PPT/图片 → file_id，DeepSeek Files API）==========
  // 客户端把文件以 base64 传上来（与图片 dataURL 同一套模式，不引入 multipart 解析）。
  // 服务端转发给 DeepSeek Files API 解析并返回 file_id，供后续 document block 引用。
  app.post('/api/files/upload', requireAuth, async (req, res) => {
    try {
      const { data, filename, mediaType, purpose } = req.body || {};
      if (!data) return res.status(400).json({ error: '缺少文件内容 data（base64）' });
      if (!filename) return res.status(400).json({ error: '缺少文件名 filename' });

      // 剥掉可能的 dataURL 前缀（客户端可能传 data:application/pdf;base64,xxx 或纯 base64）
      const m = String(data).match(/^data:([^;]+);base64,(.*)$/s);
      const base64 = m ? m[2] : String(data);
      const detectedType = m ? m[1] : mediaType;

      if (!supportsDocumentInput(process.env.VISION_BASE_URL || process.env.ANTHROPIC_BASE_URL || 'https://api.deepseek.com')) {
        return res.status(400).json({
          error: '当前视觉 API 不支持文件输入。请在 .env 里把 VISION_BASE_URL 设为 https://api.deepseek.com 并配置 VISION_API_KEY。',
        });
      }

      const p = purpose === 'text_recognition' ? 'text_recognition' : 'rich_layout_recognition';
      const result = await uploadDocumentFile(base64, filename, p);
      // 记下文件元信息：识别时用来判断「大文件只解析出极少量文本」这类解析不全的情况
      rememberFile(result.file_id, { bytes: result.bytes, filename, purpose: p });
      res.json({ ok: true, ...result });
    } catch (e) {
      console.error('[files] upload error:', e.message);
      res.status(500).json({ error: e.message || '文件上传失败' });
    }
  });


  // ========== 会话列表（需登录）==========
  app.get('/api/sessions', requireAuth, listSessions);

  // ========== 会话管理（需登录 + 归属校验在 controller 内）==========
  app.post('/api/session', requireAuth, createSessionHandler);
  app.get('/api/session/:id/history', requireAuth, getSessionHistory);
  app.get('/api/session/:id', requireAuth, getSessionOrRestore);
  app.delete('/api/session/:id', requireAuth, deleteSessionWithDb);
  app.post('/api/session/:id/clear', requireAuth, clearSession);
  app.post('/api/session/:id/reset', requireAuth, resetSessionHandler);
  app.post('/api/session/:id/archive', requireAuth, archiveSession);
  app.patch('/api/session/:id', requireAuth, patchSession);

  // ========== 草稿同步（需登录）==========
  app.post('/api/session/:id/scratch', requireAuth, syncScratch);
  app.post('/api/session/:id/scratch-image', requireAuth, syncScratchImage);

  // ========== 草稿识别结果（图片预览 / 用户反馈）==========
  app.get('/api/scratch-recognitions/:id/image', requireAuth, getScratchRecognitionImage);
  app.post('/api/scratch-recognitions/:id/feedback', requireAuth, submitScratchRecognitionFeedback);

  // ========== 确认操作（需登录）==========
  app.post('/api/session/:id/delete-confirm', requireAuth, deleteConfirm);
  app.post('/api/session/:id/proposal', requireAuth, proposalConfirm);

  // ========== 对话 turn（SSE 流式，需登录）==========
  app.post('/api/session/:id/turn', requireAuth, handleTurn);

  // ========== 评估（管理员）==========
  app.get('/api/eval/dashboard', requireAuth, requirePermission('admin.eval'), evalDashboard);
  app.get('/api/eval/turns', requireAuth, requirePermission('admin.eval'), evalTurns);
  app.get('/api/eval/scores/turn/:turnId', requireAuth, requirePermission('admin.eval'), getTurnScores);
  app.get('/api/eval/scores/session/:sessionId', requireAuth, requirePermission('admin.eval'), getSessionScores);
  app.post('/api/eval/judge/:turnId', requireAuth, requirePermission('admin.eval'), triggerJudge);

  // session 级评估（管理员）
  app.get('/api/eval/session/:sessionId/scores', requireAuth, requirePermission('admin.eval'), getSessionEvalScoresHandler);
  app.post('/api/eval/session/:sessionId/judge', requireAuth, requirePermission('admin.eval'), triggerSessionJudge);
  app.get('/api/eval/session-summary', requireAuth, requirePermission('admin.eval'), sessionEvalSummary);
  app.get('/api/eval/sessions', requireAuth, requirePermission('admin.eval'), sessionEvalList);
  app.get('/api/eval/scratch/summary', requireAuth, requirePermission('admin.eval'), evalScratchSummary);
  app.get('/api/eval/scratch/list', requireAuth, requirePermission('admin.eval'), evalScratchList);

  // 学生评估（管理员）
  app.get('/api/eval/student/summary', requireAuth, requirePermission('admin.student_eval'), studentEvalSummary);
  app.get('/api/eval/student/sessions', requireAuth, requirePermission('admin.student_eval'), studentEvalList);
  app.post('/api/eval/student/judge/:sessionId', requireAuth, requirePermission('admin.student_eval'), triggerStudentEval);

  // ========== Prompt 版本管理（管理员）==========
  app.get('/api/prompts', requireAuth, requirePermission('admin.prompts'), listPrompts);
  app.get('/api/prompts/roles/list', requireAuth, requirePermission('admin.prompts'), listRoles);
  app.get('/api/prompts/:id', requireAuth, requirePermission('admin.prompts'), getPrompt);
  app.post('/api/prompts', requireAuth, requirePermission('admin.prompts'), createPrompt);
  app.post('/api/prompts/:id/activate', requireAuth, requirePermission('admin.prompts'), activatePrompt);
  app.delete('/api/prompts/:id', requireAuth, requirePermission('admin.prompts'), deletePrompt);

  // ========== 运行时配置管理（管理员）==========
  app.get('/api/settings', requireAuth, requirePermission('admin.settings'), getSettings);
  app.put('/api/settings', requireAuth, requirePermission('admin.settings'), updateSettings);
  app.post('/api/settings/test', requireAuth, requirePermission('admin.settings'), testSettings);

  // ========== 学生记忆（学习档案页数据源）==========
  // 目标学生按账号角色解析：学生=自己；家长=已绑定孩子；管理员=须传 studentId
  const pickStudent = (req) =>
    req.query.studentId || req.query.student_id || req.body?.studentId || req.body?.student_id || null;
  app.get('/api/memory/overview', requireAuth, resolveTargetStudent(pickStudent), memoryOverview);
  app.get('/api/memory/attempts', requireAuth, resolveTargetStudent(pickStudent), memoryAttempts);
  app.get('/api/memory/facts', requireAuth, resolveTargetStudent(pickStudent), memoryFacts);
  app.post('/api/memory/consolidate', requireAuth, resolveTargetStudent(pickStudent), memoryConsolidate);

  // ========== 错题本 ==========
  // 目标学生的解析方式与学习档案一致：学生=自己；家长=已绑定孩子；管理员=须传 studentId。
  // 归属校验统一交给 resolveTargetStudent，controller 里只信 req.targetStudentId，
  // 不自己从 body/query 取学生 id（否则就是越权口子）。
  const wb = (handler) => [requireAuth, resolveTargetStudent(pickStudent), handler];
  app.get('/api/wrong-book/books', ...wb(wbListBooks));
  app.post('/api/wrong-book/books', ...wb(wbCreateBook));
  app.patch('/api/wrong-book/books/:id', ...wb(wbRenameBook));
  app.delete('/api/wrong-book/books/:id', ...wb(wbDeleteBook));
  app.get('/api/wrong-book/items', ...wb(wbListItems));
  app.post('/api/wrong-book/items', ...wb(wbAddItems));
  // 注意：candidates / due 必须排在 items/:id 之前，否则 ':id' 会吞掉它们
  app.get('/api/wrong-book/candidates', ...wb(wbCandidates));
  app.get('/api/wrong-book/due', ...wb(wbDue));
  app.get('/api/wrong-book/items/:id', ...wb(wbGetItem));
  app.get('/api/wrong-book/items/:id/image', ...wb(wbItemImage));
  app.delete('/api/wrong-book/items/:id', ...wb(wbRemoveItem));
  app.post('/api/wrong-book/items/:id/master', ...wb(wbMasterItem));
  app.post('/api/wrong-book/items/:id/review', ...wb(wbReviewItem));
  app.post('/api/wrong-book/items/:id/meta', ...wb(wbMetaItem));
  app.post('/api/wrong-book/photo/parse', ...wb(wbPhotoParse));
  app.post('/api/wrong-book/photo/commit', ...wb(wbPhotoCommit));

  // ========== 404 兜底 ==========
  app.use(notFoundMiddleware());

  // ========== 全局错误处理（落 incident 现场 + 回传 traceId）==========
  app.use(errorMiddleware());

  return app;
}
