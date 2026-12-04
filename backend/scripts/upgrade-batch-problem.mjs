// 升级脚本：把「批量出题（文档/试卷）」写进 DB 的活跃提示词。
//
// 背景：db.js 的 seedPromptVersions() 仅在 prompt_versions 表为空时执行。
// 现网 DB 已有数据，单纯改 config.js 不会生效；需主动 insertPromptVersion + activatePromptVersion。
//
// 本次升级：student / parent 两个角色的系统提示词（来自 config.js），
// 新增「批量出题（文档/试卷，重要）」小节，要求主代理在识别文档/试卷时逐题调用 propose_problem。
//
// 运行：node backend/scripts/upgrade-batch-problem.mjs
// 可重复运行：每次为每个角色新建更高版本号并激活，旧版本保留以便回滚。
// 注意：需用 Node 26 运行（better-sqlite3 按 ABI 147 编译）。
import { getDb, insertPromptVersion, activatePromptVersion } from '../db.js';
import { SYSTEM_PROMPT_BASE, SYSTEM_PROMPT_STUDENT, SYSTEM_PROMPT_PARENT } from '../config.js';

const db = getDb(); // 触发 schema 初始化与 seed（如需）

const MARKER = '批量出题（文档/试卷，重要）';

const roles = [
  ['student', SYSTEM_PROMPT_BASE + SYSTEM_PROMPT_STUDENT],
  ['parent', SYSTEM_PROMPT_BASE + SYSTEM_PROMPT_PARENT],
];

for (const [role, content] of roles) {
  if (!content.includes(MARKER)) {
    console.error(`[upgrade] ✗ ${role}: config.js 内容里没有批量出题小节，跳过（请检查 config.js）`);
    continue;
  }
  const active = db.prepare(
    'SELECT version, content FROM prompt_versions WHERE role = ? AND is_active = 1'
  ).get(role);
  if (active && active.content.includes(MARKER)) {
    console.log(`[upgrade] ${role}: 活跃 v${active.version} 已含批量出题小节，跳过`);
    continue;
  }
  const result = insertPromptVersion({
    role,
    content,
    description: '批量出题：识别文档/试卷（PDF/Word/PPT）含多道题时，逐题调用 propose_problem，前端合并为一次性勾选确认',
  });
  activatePromptVersion(result.id);
  console.log(`[upgrade] ${role} prompt → v${result.version}（id=${result.id}）已激活，长度 ${content.length} 字符`);
}

console.log('\n完成。回滚方法：在 /prompts.html 激活旧版本即可。');
