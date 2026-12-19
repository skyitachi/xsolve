// ==========================================================================
// ACL：权限目录 + 角色 → 权限映射
//
// 这里的映射严格对齐项目现有鉴权逻辑，不新增业务限制：
//   - 管理员（is_admin）           → 管理页 / 预置题删除 / 全部数据 / 模式切换
//   - 家长（role=parent）          → 绑定孩子、邀请码、孩子档案与会话（只读）、模式切换
//   - 学生（role=student）         → 自己的做题台 / 错题本 / 学习档案（不可切换模式）
//   - 游客（is_guest 的 student）  → 与学生相同的做题能力，但不能改密码
//
// 后端负责：把 permissions 下发给当前用户 + requirePermission 接口校验兜底；
// 前端用 data-acl 声明式裁剪按钮，两层使用同一套权限名。
// ==========================================================================

export const PERMISSIONS = Object.freeze({
  // 做题台 / 会话 / 题目 / 草稿 / 文件上传（所有登录用户）
  WORKSPACE_USE: 'workspace.use',
  // 删除自己产生的题目（非预置题）；预置题删除见 PROBLEM_DELETE_ANY
  PROBLEM_DELETE_OWN: 'problem.delete.own',
  PROBLEM_DELETE_ANY: 'problem.delete.any',
  // 错题本 / 学习档案（学生自己，家长看已绑定孩子，管理员可查任意学生）
  WRONGBOOK_USE: 'wrongbook.use',
  MEMORY_VIEW: 'memory.view',
  // 家庭关系
  FAMILY_CHILDREN_VIEW: 'family.children.view', // 我的孩子列表（家长 / 管理员）
  FAMILY_SESSIONS_VIEW: 'family.sessions.view', // 孩子的对话记录（家长 / 管理员）
  FAMILY_INVITE: 'family.invite',               // 生成本家孩子的注册邀请码（仅家长）
  FAMILY_BIND: 'family.bind',                   // 用绑定码绑定孩子（仅家长）
  FAMILY_BIND_CODE: 'family.bind_code',         // 生成绑定码（学生 / 家长 / 管理员）
  FAMILY_UNBIND: 'family.unbind',               // 解绑孩子（家长 / 管理员）
  // 学生/家长模式切换：家长、管理员（is_admin 或 role=admin）可见；普通学生绝不授予
  TUTOR_MODE_SWITCH: 'tutor.mode.switch',
  // 管理页
  ADMIN_EVAL: 'admin.eval',
  ADMIN_STUDENT_EVAL: 'admin.student_eval',
  ADMIN_PROMPTS: 'admin.prompts',
  ADMIN_SETTINGS: 'admin.settings',
  ADMIN_ACCOUNTS: 'admin.accounts',
  // 账户
  ACCOUNT_PASSWORD_CHANGE: 'account.password.change', // 非游客
  GUEST_UPGRADE: 'guest.upgrade',                     // 游客注册正式账号
});

// 所有登录用户都有的基础能力（游客也是如此）
const BASE_PERMISSIONS = [
  PERMISSIONS.WORKSPACE_USE,
  PERMISSIONS.PROBLEM_DELETE_OWN,
  PERMISSIONS.WRONGBOOK_USE,
  PERMISSIONS.MEMORY_VIEW,
  PERMISSIONS.FAMILY_BIND_CODE,
  PERMISSIONS.ACCOUNT_PASSWORD_CHANGE,
];

// 管理员能力（is_admin）——与 requireAdmin 保持一致
const ADMIN_PERMISSIONS = [
  PERMISSIONS.PROBLEM_DELETE_ANY,
  PERMISSIONS.ADMIN_EVAL,
  PERMISSIONS.ADMIN_STUDENT_EVAL,
  PERMISSIONS.ADMIN_PROMPTS,
  PERMISSIONS.ADMIN_SETTINGS,
  PERMISSIONS.ADMIN_ACCOUNTS,
];

// 家长能力（role=parent）——与 requireRole('parent') / 控制器判断一致
const PARENT_PERMISSIONS = [
  PERMISSIONS.FAMILY_INVITE,
  PERMISSIONS.FAMILY_BIND,
  PERMISSIONS.TUTOR_MODE_SWITCH,
];

// 家长与管理员都能看的家庭数据（与 requireParentOf / 控制器判断一致）
const FAMILY_VIEWER_PERMISSIONS = [
  PERMISSIONS.FAMILY_CHILDREN_VIEW,
  PERMISSIONS.FAMILY_SESSIONS_VIEW,
  PERMISSIONS.FAMILY_UNBIND,
];

export function isAdminUser(user) {
  return !!(user && user.is_admin);
}

/** 当前用户的完整权限列表（去重、稳定排序） */
export function permissionsForUser(user) {
  if (!user) return [];
  const perms = new Set(BASE_PERMISSIONS);

  if (user.role === 'parent') {
    for (const p of PARENT_PERMISSIONS) perms.add(p);
  }
  if (user.role === 'parent' || isAdminUser(user)) {
    for (const p of FAMILY_VIEWER_PERMISSIONS) perms.add(p);
  }
  if (isAdminUser(user)) {
    for (const p of ADMIN_PERMISSIONS) perms.add(p);
  }
  if (isAdminUser(user) || user.role === 'admin') {
    // 管理员（is_admin 或兼容历史 role=admin）可切换学生/家长模式；普通学生不会命中这里
    perms.add(PERMISSIONS.TUTOR_MODE_SWITCH);
  }
  if (user.is_guest) {
    perms.delete(PERMISSIONS.ACCOUNT_PASSWORD_CHANGE);
    perms.add(PERMISSIONS.GUEST_UPGRADE);
  }

  return Array.from(perms).sort();
}

/** 给用户对象追加 permissions（登录 / me 等回包使用） */
export function withPermissions(user) {
  if (!user) return user;
  return { ...user, permissions: permissionsForUser(user) };
}

/** 后端中间件/控制器复用：当前用户是否拥有某权限 */
export function hasPermission(user, permission) {
  if (!user) return false;
  const list = user.permissions || permissionsForUser(user);
  return list.includes(permission) || list.includes('*');
}
