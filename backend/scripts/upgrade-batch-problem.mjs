// 升级脚本：把「批量出题（文档/试卷）」写进 DB 的活跃提示词。
//
// 背景：db.js 的 seedPromptVersions() 仅在 prompt_versions 表为空时执行。
// 现网 DB 已有数据，单纯改 config.js 不会生效；需主动 insertPromptVersion + activatePromptVersion。
//
// 本次升级：批量出题改为「多 agent 模式」——主代理不再逐题调用 propose_problem，
// 而是识别文档后由后端拆题 subagent 自动拆分并一次性弹批量确认列表。
//
// 运行：node backend/scripts/upgrade-batch-problem.mjs
// 可重复运行：每次为每个角色新建更高版本号并激活，旧版本保留以便回滚。
// 注意：需用 Node 26 运行（better-sqlite3 按 ABI 147 编译）。
import { getDb, insertPromptVersion, activatePromptVersion } from '../db.js';
import { SYSTEM_PROMPT_BASE, SYSTEM_PROMPT_STUDENT, SYSTEM_PROMPT_PARENT } from '../config.js';

const db = getDb(); // 触发 schema 初始化与 seed（如需）

// 用新文案里独有的句子做标记，确保「内容变了」也能触发新版本
// 本轮新增：propose_problem 工具说明强调「一次只出一道」，并在批量场景下禁止逐题提交
const MARKER = '那种情况请只调 recognize_problem_image';

const roles = [
  ['student', SYSTEM_PROMPT_BASE + SYSTEM_PROMPT_STUDENT],
  ['parent', SYSTEM_PROMPT_BASE + SYSTEM_PROMPT_PARENT],
];

for (const [role, content] of roles) {
  if (!content.includes(MARKER)) {
    console.error(`[upgrade] ✗ ${role}: config.js 内容里没有「自动拆分」小节，跳过（请检查 config.js）`);
    continue;
  }
  const active = db.prepare(
    'SELECT version, content FROM prompt_versions WHERE role = ? AND is_active = 1'
  ).get(role);
  if (active && active.content.includes(MARKER)) {
    console.log(`[upgrade] ${role}: 活跃 v${active.version} 已含「自动拆分」文案，跳过`);
    continue;
  }
  const result = insertPromptVersion({
    role,
    content,
    description: '批量出题（多 agent）：识别文档/试卷后由后端拆题 subagent 自动拆分并一次性批量确认，主代理无需逐题调用 propose_problem',
  });
  activatePromptVersion(result.id);
  console.log(`[upgrade] ${role} prompt → v${result.version}（id=${result.id}）已激活，长度 ${content.length} 字符`);
}

console.log('\n完成。回滚方法：在 /prompts.html 激活旧版本即可。');
