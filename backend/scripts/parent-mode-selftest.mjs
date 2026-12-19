// 家长模式端到端自测：权限归属 / 模式推导 / 提示词分流 / 会话响应契约。
// 全程使用临时 SQLite（DB_PATH 在导入任何后端模块之前设置），结束后自动清理，绝不污染项目根库。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xsolve-parent-mode-'));
process.env.DB_PATH = path.join(TMP_DIR, 'selftest.db');

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) {
    pass++;
    console.log(`  ✔ ${name}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  ✘ ${name}   ${extra}`);
  }
}
function section(t) { console.log(`\n=== ${t} ===`); }

const { getDb, createUser, getUserById, getActivePromptVersion } = await import('../db.js');
const { hashPassword } = await import('../auth.js');
const { deriveSessionScope, resolvePrompt, sessions } = await import('../session.js');
const { SYSTEM_PROMPT_BASE, SYSTEM_PROMPT_PARENT, SYSTEM_PROMPT_STUDENT } = await import('../config.js');
const { createApp } = await import('../app.js');

const app = createApp();
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const PORT = server.address().port;
const BASE = `http://127.0.0.1:${PORT}`;

function makeClient() {
  const jar = new Map();
  const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  function absorb(resp) {
    const list = typeof resp.headers.getSetCookie === 'function'
      ? resp.headers.getSetCookie() : [resp.headers.get('set-cookie')].filter(Boolean);
    for (const c of list) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      if (i < 0) continue;
      const k = pair.slice(0, i).trim();
      const v = pair.slice(i + 1).trim();
      if (!v) jar.delete(k); else jar.set(k, v);
    }
  }
  async function req(method, url, body) {
    const headers = {};
    const ch = cookieHeader();
    if (ch) headers.cookie = ch;
    let payload;
    if (body !== undefined && body !== null) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const resp = await fetch(BASE + url, { method, headers, body: payload });
    absorb(resp);
    const text = await resp.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 200) }; }
    return { status: resp.status, data };
  }
  return {
    get: (u) => req('GET', u),
    post: (u, b) => req('POST', u, b),
  };
}

let exitCode = 0;
try {
  await getDb();
  const tag = Date.now().toString(36);

  section('1. 权限校验：家长 / 普通学生 / 管理员');
  const parentClient = makeClient();
  const parentUsername = `parent_${tag}`;
  const regParent = await parentClient.post('/api/auth/register', {
    role: 'parent',
    username: parentUsername,
    display_name: '家长测试',
    password: 'pass123',
  });
  check('家长注册成功', regParent.status === 200 && regParent.data?.ok === true, JSON.stringify(regParent.data));
  const parentPerms = regParent.data?.user?.permissions || [];
  check('家长注册返回含 tutor.mode.switch', parentPerms.includes('tutor.mode.switch'), JSON.stringify(parentPerms));
  check('家长注册返回含 family.children.view', parentPerms.includes('family.children.view'), JSON.stringify(parentPerms));
  check('家长注册返回含 family.invite', parentPerms.includes('family.invite'), JSON.stringify(parentPerms));
  const parentId = regParent.data?.user?.id;

  const loginParent = await parentClient.post('/api/auth/login', { username: parentUsername, password: 'pass123' });
  check('家长登录成功', loginParent.status === 200, JSON.stringify(loginParent.data));
  check('家长登录返回含 tutor.mode.switch',
    (loginParent.data?.user?.permissions || []).includes('tutor.mode.switch'),
    JSON.stringify(loginParent.data?.user?.permissions));

  const meParent = await parentClient.get('/api/auth/me');
  check('家长 /api/auth/me 含 tutor.mode.switch',
    meParent.status === 200 && (meParent.data?.user?.permissions || []).includes('tutor.mode.switch'),
    JSON.stringify(meParent.data?.user?.permissions));

  const inviteResp = await parentClient.post('/api/auth/invite', {});
  check('家长生成邀请码成功', inviteResp.status === 200 && !!inviteResp.data?.code, JSON.stringify(inviteResp.data));

  const studentClient = makeClient();
  const studentUsername = `stu_${tag}`;
  const regStudent = await studentClient.post('/api/auth/register', {
    role: 'student',
    username: studentUsername,
    display_name: '孩子测试',
    password: 'pass123',
    invite_code: inviteResp.data?.code,
  });
  check('学生凭邀请码注册成功', regStudent.status === 200 && regStudent.data?.ok === true, JSON.stringify(regStudent.data));
  const studentPerms = regStudent.data?.user?.permissions || [];
  check('普通学生不含 tutor.mode.switch', !studentPerms.includes('tutor.mode.switch'), JSON.stringify(studentPerms));
  const studentId = regStudent.data?.user?.id;

  const loginStudent = await studentClient.post('/api/auth/login', { username: studentUsername, password: 'pass123' });
  check('学生登录返回不含 tutor.mode.switch',
    loginStudent.status === 200 && !(loginStudent.data?.user?.permissions || []).includes('tutor.mode.switch'),
    JSON.stringify(loginStudent.data?.user?.permissions));

  const adminStudentRow = createUser({
    role: 'student',
    username: `admin_s_${tag}`,
    display_name: '管理员学生',
    password_hash: hashPassword('pass123'),
    is_admin: 1,
  });
  const adminClient = makeClient();
  const loginAdmin = await adminClient.post('/api/auth/login', { username: adminStudentRow.username, password: 'pass123' });
  check('管理员（is_admin=1）登录含 tutor.mode.switch',
    loginAdmin.status === 200 && (loginAdmin.data?.user?.permissions || []).includes('tutor.mode.switch'),
    JSON.stringify(loginAdmin.data?.user?.permissions));

  section('2. deriveSessionScope 与 resolvePrompt 分流');
  const parentUser = getUserById(parentId);
  const studentUser = getUserById(studentId);
  const adminUser = getUserById(adminStudentRow.id);

  const parentDefaultScope = deriveSessionScope(parentUser, {});
  check('家长默认 mode=parent', parentDefaultScope.mode === 'parent', JSON.stringify(parentDefaultScope));
  check('家长默认 studentId=绑定孩子', parentDefaultScope.studentId === studentId, JSON.stringify(parentDefaultScope));

  const parentStudentScope = deriveSessionScope(parentUser, { mode: 'student' });
  check('家长显式 mode=student 可切换', parentStudentScope.mode === 'student' && parentStudentScope.studentId === studentId,
    JSON.stringify(parentStudentScope));

  const studentParentScope = deriveSessionScope(studentUser, { mode: 'parent' });
  check('普通学生传 mode=parent 仍强制 student', studentParentScope.mode === 'student' && studentParentScope.studentId === studentId,
    JSON.stringify(studentParentScope));

  const adminParentScope = deriveSessionScope(adminUser, { mode: 'parent' });
  check('管理员传 mode=parent 成功', adminParentScope.mode === 'parent', JSON.stringify(adminParentScope));
  const adminStudentScope = deriveSessionScope(adminUser, { mode: 'student' });
  check('管理员传 mode=student 成功', adminStudentScope.mode === 'student' && adminStudentScope.studentId === adminUser.id,
    JSON.stringify(adminStudentScope));
  const adminDefaultScope = deriveSessionScope(adminUser, {});
  check('管理员未传 mode 按账号角色默认 student', adminDefaultScope.mode === 'student', JSON.stringify(adminDefaultScope));

  const adminParentRoleRow = createUser({
    role: 'parent',
    username: `admin_p_${tag}`,
    display_name: '管理员家长',
    password_hash: hashPassword('pass123'),
    is_admin: 1,
  });
  const adminParentRoleUser = getUserById(adminParentRoleRow.id);
  const adminParentDefault = deriveSessionScope(adminParentRoleUser, {});
  check('role=parent 的管理员未传 mode 默认 parent', adminParentDefault.mode === 'parent', JSON.stringify(adminParentDefault));

  let forbidden = false;
  try {
    deriveSessionScope(parentUser, { studentId: adminUser.id });
  } catch (e) {
    forbidden = e && e.status === 403;
  }
  check('家长访问未绑定孩子抛 403', forbidden);

  const parentPrompt = resolvePrompt('parent');
  const activeParent = getActivePromptVersion('parent');
  check('parent 活跃提示词版本正确', !!activeParent && parentPrompt.versionId === activeParent.id,
    JSON.stringify({ versionId: parentPrompt.versionId, activeId: activeParent?.id }));
  check('parent 提示词含「家长版」', parentPrompt.content.includes('家长版'));
  check('parent 提示词含「标准答案」', parentPrompt.content.includes('标准答案'));
  check('parent 提示词不含学生版禁答条款', !parentPrompt.content.includes('绝对不直接给答案'));
  check('parent 提示词保留 JSXGraph 分步作图指引', parentPrompt.content.includes('JSXGraph 分步作图'));
  check('resolvePrompt("parent") 正文等于最新 config 家长提示词',
    parentPrompt.content === SYSTEM_PROMPT_BASE + SYSTEM_PROMPT_PARENT);

  const studentPrompt = resolvePrompt('student');
  const activeStudent = getActivePromptVersion('student');
  check('student 活跃提示词版本正确', !!activeStudent && studentPrompt.versionId === activeStudent.id,
    JSON.stringify({ versionId: studentPrompt.versionId, activeId: activeStudent?.id }));
  check('student 提示词含学生版禁答条款', studentPrompt.content.includes('绝对不直接给答案'));
  check('student 提示词含学生版标识', studentPrompt.content.includes('学生版'));
  check('student 提示词正文等于最新 config 学生提示词',
    studentPrompt.content === SYSTEM_PROMPT_BASE + SYSTEM_PROMPT_STUDENT);

  section('3. 会话响应契约（promptRole / promptVersionId）');
  const fakeSid = `sess_parent_${tag}`;
  sessions.set(fakeSid, {
    id: fakeSid,
    mode: 'parent',
    promptVersionId: activeParent.id,
    userId: parentId,
    studentId,
    currentProblemId: null,
    createdAt: Date.now(),
    closed: false,
  });
  const sessResp = await parentClient.get(`/api/session/${fakeSid}`);
  check('GET /api/session/:id 返回 200', sessResp.status === 200, JSON.stringify(sessResp.data));
  check('响应保留已有字段',
    sessResp.data?.id === fakeSid && sessResp.data?.mode === 'parent'
    && sessResp.data?.studentId === studentId && 'currentProblemId' in (sessResp.data || {})
    && typeof sessResp.data?.createdAt === 'number',
    JSON.stringify(sessResp.data));
  check('响应带 promptRole=parent', sessResp.data?.promptRole === 'parent', JSON.stringify(sessResp.data));
  check('响应带 promptVersionId=parent 活跃版本', sessResp.data?.promptVersionId === activeParent.id,
    JSON.stringify(sessResp.data));
  sessions.delete(fakeSid);
} catch (e) {
  fail++;
  exitCode = 1;
  console.error('\n[UNCAUGHT]', e);
} finally {
  console.log(`\n==============================\n通过 ${pass} / ${pass + fail}，失败 ${fail}`);
  if (failures.length) console.log('失败项：\n - ' + failures.join('\n - '));
  if (fail > 0) exitCode = 1;
  await new Promise((resolve) => server.close(resolve));
  try { getDb().close(); } catch { /* ignore */ }
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
}
process.exit(exitCode);
