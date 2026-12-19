// 草稿识别结果：图片预览、用户反馈与管理员效果追踪
import {
  getScratchRecognition,
  getChatSession,
  updateScratchRecognitionFeedback,
  getScratchRecognitionSummary,
  listScratchRecognitions,
} from '../db.js';
import { canAccessSessionRow } from '../session.js';
import { hasPermission } from '../permissions.js';
import { toPublicScratchRecognition } from '../scratch.js';

/**
 * 识别记录访问权限：
 *   - 管理员（is_admin / role=admin）或具 admin.eval 权限者放行
 *   - 关联会话存在时复用会话归属校验（拥有者 / 家长看已绑定孩子）
 *   - 兜底按记录上的 user_id / student_id（含当前用户的孩子）校验
 */
function canAccessRecognition(user, row) {
  if (!user || !row) return false;
  if (user.is_admin || user.role === 'admin' || hasPermission(user, 'admin.eval')) return true;
  let sessionRow = null;
  try {
    if (row.session_id) sessionRow = getChatSession(row.session_id);
  } catch { /* ignore */ }
  if (sessionRow) return canAccessSessionRow(user, sessionRow);
  const uid = user.id;
  if (row.user_id && row.user_id === uid) return true;
  if (row.student_id && row.student_id === uid) return true;
  if (row.student_id && (user.children || []).some((c) => c.id === row.student_id)) return true;
  return false;
}

// GET /api/scratch-recognitions/:id/image[?format=json]
export function getScratchRecognitionImage(req, res) {
  const row = getScratchRecognition(req.params.id);
  if (!row) return res.status(404).json({ error: '识别记录不存在' });
  if (!canAccessRecognition(req.user, row)) return res.status(403).json({ error: '无权访问该识别记录' });
  const image = row.image_dataurl || '';
  if (req.query.format === 'json') {
    return res.json({ image });
  }
  const m = String(image).match(/^data:([^;]+);base64,([\s\S]*)$/);
  if (!m) return res.status(404).json({ error: '识别图片不存在' });
  const contentType = m[1] || 'image/jpeg';
  const buf = Buffer.from(m[2], 'base64');
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  return res.send(buf);
}

// POST /api/scratch-recognitions/:id/feedback  { feedback: 'accurate'|'inaccurate'|null, note? }
export function submitScratchRecognitionFeedback(req, res) {
  const row = getScratchRecognition(req.params.id);
  if (!row) return res.status(404).json({ error: '识别记录不存在' });
  if (!canAccessRecognition(req.user, row)) return res.status(403).json({ error: '无权修改该识别记录' });

  const body = req.body || {};
  let feedback = body.feedback;
  if (feedback === '') feedback = null;
  if (feedback !== null && feedback !== 'accurate' && feedback !== 'inaccurate') {
    return res.status(400).json({ error: '无效的反馈值，需为 accurate、inaccurate 或 null' });
  }
  let note;
  if (body.note !== undefined && body.note !== null) {
    note = String(body.note).slice(0, 500);
  } else if (body.note === null) {
    note = null;
  }
  const updated = updateScratchRecognitionFeedback(req.params.id, {
    feedback,
    note,
    userId: req.user?.id || null,
  });
  if (!updated) return res.status(404).json({ error: '识别记录不存在' });
  return res.json({ ok: true, recognition: toPublicScratchRecognition(updated) });
}

// GET /api/eval/scratch/summary
export function evalScratchSummary(req, res) {
  res.json(getScratchRecognitionSummary());
}

// GET /api/eval/scratch/list?page=1&pageSize=20&feedback=all&model=
export function evalScratchList(req, res) {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize, 10) || 20));
  const fb = typeof req.query.feedback === 'string' ? req.query.feedback : 'all';
  const feedback = ['all', 'accurate', 'inaccurate', 'unrated'].includes(fb) ? fb : 'all';
  const model = typeof req.query.model === 'string' ? req.query.model : '';
  const result = listScratchRecognitions({ page, pageSize, feedback, model });
  res.json({
    ...result,
    items: result.items.map(toPublicScratchRecognition),
  });
}
