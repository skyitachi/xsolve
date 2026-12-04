// 题目管理 controller
import { sessions } from '../session.js';
import {
  getProblemsForClient,
  getProblem,
  getAllProblems,
  deleteProblem,
} from '../db.js';

// GET /api/problems
export function listProblems(req, res) {
  res.json(getProblemsForClient({ isAdmin: !!(req.user && req.user.is_admin) }));
}

// DELETE /api/problem/:id
// 权限：管理员可删任意题；其他登录用户只能删自己/学生端产生的题（source != 'builtin'）。
// 预置题库是随代码发布的种子数据，只有管理员能删。
export function removeProblem(req, res) {
  const id = decodeURIComponent(req.params.id);
  if (!id) return res.status(400).json({ error: 'missing id' });
  const p = getProblem(id);
  const isAdmin = !!(req.user && req.user.is_admin);
  if (p && !isAdmin && p.source === 'builtin') {
    return res.status(403).json({ error: '预置题目只有管理员可以删除' });
  }
  const removed = deleteProblem(id);
  const remaining = getAllProblems();
  const nextId = remaining.length ? remaining[0].id : null;
  for (const s of sessions.values()) {
    if (s.currentProblemId === id) s.currentProblemId = nextId;
  }
  res.json({
    ok: removed,
    id,
    had: !!p,
    remaining: remaining.length,
    current_problem_id: nextId,
  });
}
