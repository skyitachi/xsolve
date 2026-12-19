// 草稿识别结果持久化 / 用户反馈 / 图片预览 / 效果追踪 端到端自测。
// 全程使用临时 SQLite 文件（DB_PATH 在导入任何后端模块之前设置），随机端口启动 Express，
// 结束后自动关闭服务并删除临时库文件，绝不污染项目根的 xsolve.db。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xsolve-scratch-rec-'));
process.env.DB_PATH = path.join(TMP_DIR, 'selftest.db');
process.env.SCRATCH_AUTO_RECOGNIZE = 'true';
process.env.VISION_MODEL = 'vision-selftest-model';
// 防止任何未预期的真实视觉请求外发
process.env.VISION_API_KEY = '';
process.env.VISION_BASE_URL = 'http://127.0.0.1:1';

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

const { getDb, createUser, insertChatSession, insertChatTurn, getAllProblems, getScratchRecognition, insertScratchRecognition, linkScratchRecognitionsToTurn, getScratchRecognitionSummary, listScratchRecognitions } = await import('../db.js');
const { hashPassword } = await import('../auth.js');
const { ensureTurnScratch } = await import('../controllers/turnController.js');
const { buildTutorMcp } = await import('../mcp-tools.js');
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
  async function raw(method, url, body) {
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
    return resp;
  }
  async function req(method, url, body) {
    const resp = await raw(method, url, body);
    const text = await resp.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 200) }; }
    return { status: resp.status, data, headers: resp.headers };
  }
  return {
    get: (u) => req('GET', u),
    post: (u, b) => req('POST', u, b),
    raw,
  };
}

let exitCode = 0;
try {
  section('0. 准备账号与会话数据');
  const boot = await makeClient();
  await getDb();
  const probs = getAllProblems();
  const problemId = probs[0]?.id || null;
  const tag = Date.now().toString(36);

  const stu1Row = createUser({
    role: 'student', username: `stu_a_${tag}`, display_name: '学生A',
    password_hash: hashPassword('pass123'),
  });
  const stu2Row = createUser({
    role: 'student', username: `stu_b_${tag}`, display_name: '学生B',
    password_hash: hashPassword('pass123'),
  });
  const adminRow = createUser({
    role: 'admin', username: `admin_${tag}`, display_name: '管理员',
    password_hash: hashPassword('pass123'), is_admin: 1,
  });

  const stu1 = makeClient();
  const stu2 = makeClient();
  const admin = makeClient();
  const l1 = await stu1.post('/api/auth/login', { username: stu1Row.username, password: 'pass123' });
  const l2 = await stu2.post('/api/auth/login', { username: stu2Row.username, password: 'pass123' });
  const la = await admin.post('/api/auth/login', { username: adminRow.username, password: 'pass123' });
  check('学生A 登录成功', l1.status === 200, JSON.stringify(l1.data));
  check('学生B 登录成功', l2.status === 200, JSON.stringify(l2.data));
  check('管理员登录成功', la.status === 200, JSON.stringify(la.data));

  const sessionId = 'sess_' + tag;
  insertChatSession({
    id: sessionId, role: 'student', title: '自测会话',
    current_problem_id: problemId, user_id: stu1Row.id, student_id: stu1Row.id,
  });

  const imageBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const dataUrl = `data:image/jpeg;base64,${imageBytes.toString('base64')}`;

  section('1. ensureTurnScratch 落库与事件');
  const events = [];
  const fakeSession = {
    id: sessionId,
    mode: 'student',
    userId: stu1Row.id,
    studentId: stu1Row.id,
    currentProblemId: problemId,
    turnProblemId: problemId,
    scratchStrokes: 3,
    scratchImage: dataUrl,
    scratchRevision: 'rev-selftest-1',
    scratchOcr: null,
    scratchOcrRevision: null,
    scratchOcrAt: 0,
    proposedProblems: [],
    _turnRecognitionIds: [],
    _turnFreshOcr: null,
    emit(event, data) { events.push({ event, data }); },
    subscribe() { return () => {}; },
  };

  let visionCalls = 0;
  const mockRaw = JSON.stringify({
    summary: '两位数加法演算',
    expressions: ['12 + 8 = 20'],
    text: '草稿上的算式',
    final_answer: '20',
    confidence: 'high',
  });
  const scratchRes = await ensureTurnScratch(fakeSession, {
    runVision: async () => { visionCalls++; return mockRaw; },
  });
  check('ensureTurnScratch 调用视觉模型 1 次', visionCalls === 1, `visionCalls=${visionCalls}`);
  check('ensureTurnScratch 返回识别文本', !!scratchRes.ocr && scratchRes.ocr.includes('12 + 8 = 20'), scratchRes.ocr);

  const doneEvent = events.find((e) => e.event === 'ui_event' && e.data?.type === 'scratch_recognition_done');
  check('已发射 scratch_recognition_done 事件', !!doneEvent && doneEvent.data.auto === true, JSON.stringify(doneEvent));
  const pub = doneEvent?.data?.recognition;
  check('事件 recognition 含核心字段', !!pub && !!pub.id && pub.imageUrl === `/api/scratch-recognitions/${pub.id}/image`
    && Array.isArray(pub.expressions) && pub.expressions[0] === '12 + 8 = 20'
    && pub.finalAnswer === '20' && pub.confidence === 'high' && pub.feedback === null,
    JSON.stringify(pub));
  check('事件 recognition 不含 image_dataurl', pub && !('image_dataurl' in pub) && !JSON.stringify(pub).includes('base64'), JSON.stringify(pub));
  check('耗时与模型名已记录', pub?.elapsedMs >= 0 && pub?.model === 'vision-selftest-model', JSON.stringify({ ms: pub?.elapsedMs, model: pub?.model }));
  check('记录已落入 scratch_recognitions 表', getScratchRecognitionSummary().total === 1);
  const recRow = getScratchRecognition(pub.id);
  check('落库包含完整 image_dataurl 与自动来源', recRow?.image_dataurl === dataUrl && recRow?.source === 'auto' && recRow?.strokes === 3);

  section('2. 同轮 recognize_scratch 复用（不重复生成记录）');
  const mcpServer = buildTutorMcp(fakeSession);
  const toolHandler = mcpServer?.instance?._registeredTools?.recognize_scratch?.handler;
  check('可取得 recognize_scratch 工具处理函数', typeof toolHandler === 'function');
  let toolPayload = null;
  if (typeof toolHandler === 'function') {
    const mcpResult = await toolHandler({}, {});
    try {
      toolPayload = JSON.parse(mcpResult?.content?.[0]?.text || '{}');
    } catch { toolPayload = { raw: mcpResult }; }
  }
  check('复用自动识别结果（reused_from_auto）', toolPayload?.reused_from_auto === true, JSON.stringify(toolPayload));
  check('复用返回原 recognition_id 与解析内容',
    toolPayload?.recognition_id === pub.id && Array.isArray(toolPayload?.expressions) && toolPayload?.final_answer === '20',
    JSON.stringify(toolPayload));
  check('复用后记录总数仍为 1（未重复落库）', getScratchRecognitionSummary().total === 1);
  check('复用不再发射新的 scratch_recognition_done',
    events.filter((e) => e.event === 'ui_event' && e.data?.type === 'scratch_recognition_done').length === 1);

  section('3. 关联 turn 与会话历史回放');
  const turnId = 'turn_' + tag;
  insertChatTurn({
    id: turnId, session_id: sessionId, role: 'student',
    user_message: '帮我看看草稿', ai_message: '好的',
  });
  linkScratchRecognitionsToTurn(fakeSession._turnRecognitionIds, turnId);
  check('turn_id 已回填', getScratchRecognition(pub.id)?.turn_id === turnId);

  const hist = await stu1.get(`/api/session/${sessionId}/history`);
  check('历史接口返回 200', hist.status === 200, JSON.stringify(hist.data));
  const histRecs = hist.data?.turns?.[0]?.scratchRecognitions;
  check('turn 上附加 scratchRecognitions', Array.isArray(histRecs) && histRecs.length === 1 && histRecs[0].id === pub.id,
    JSON.stringify(histRecs));
  check('历史识别记录不含 image 数据', histRecs && !JSON.stringify(histRecs).includes('base64'));
  const histNoAccess = await stu2.get(`/api/session/${sessionId}/history`);
  check('另一学生看历史 403', histNoAccess.status === 403, `got ${histNoAccess.status}`);

  section('4. 图片预览接口');
  const imgResp = await stu1.raw('GET', `/api/scratch-recognitions/${pub.id}/image`);
  const imgBuf = Buffer.from(await imgResp.arrayBuffer());
  check('本人取图 200', imgResp.status === 200, `got ${imgResp.status}`);
  check('Content-Type 为 image/jpeg', (imgResp.headers.get('content-type') || '').includes('image/jpeg'), imgResp.headers.get('content-type'));
  check('Cache-Control 正确', (imgResp.headers.get('cache-control') || '') === 'private, max-age=3600', imgResp.headers.get('cache-control'));
  check('返回二进制字节正确', imgBuf.equals(imageBytes), `${imgBuf.toString('hex')} vs ${imageBytes.toString('hex')}`);

  const imgJson = await stu1.get(`/api/scratch-recognitions/${pub.id}/image?format=json`);
  check('?format=json 返回 dataURL', imgJson.status === 200 && imgJson.data?.image === dataUrl, JSON.stringify(imgJson.data).slice(0, 120));

  const img403 = await stu2.get(`/api/scratch-recognitions/${pub.id}/image?format=json`);
  check('另一学生取图 403', img403.status === 403, `got ${img403.status}`);

  const imgAdmin = await admin.raw('GET', `/api/scratch-recognitions/${pub.id}/image`);
  check('管理员取图 200', imgAdmin.status === 200, `got ${imgAdmin.status}`);

  const imgMissing = await stu1.get(`/api/scratch-recognitions/not-exist-id/image?format=json`);
  check('不存在的记录 404', imgMissing.status === 404, `got ${imgMissing.status}`);

  section('5. 用户反馈接口');
  const fbBad = await stu1.post(`/api/scratch-recognitions/${pub.id}/feedback`, { feedback: 'bad' });
  check('非法反馈值 400', fbBad.status === 400 && fbBad.data?.error === '无效的反馈值，需为 accurate、inaccurate 或 null',
    `got ${fbBad.status} ${JSON.stringify(fbBad.data)}`);

  const fbAcc = await stu1.post(`/api/scratch-recognitions/${pub.id}/feedback`, { feedback: 'accurate', note: '完全正确' });
  check('标记 accurate 成功', fbAcc.status === 200 && fbAcc.data?.ok === true
    && fbAcc.data?.recognition?.feedback === 'accurate'
    && !!fbAcc.data?.recognition?.feedbackAt
    && fbAcc.data?.recognition?.feedbackNote === '完全正确',
    JSON.stringify(fbAcc.data));

  const fbInacc = await stu1.post(`/api/scratch-recognitions/${pub.id}/feedback`, { feedback: 'inaccurate' });
  check('切换 inaccurate 成功', fbInacc.status === 200 && fbInacc.data?.recognition?.feedback === 'inaccurate',
    JSON.stringify(fbInacc.data));

  const fbNull = await stu1.post(`/api/scratch-recognitions/${pub.id}/feedback`, { feedback: null });
  check('取消标注 null 成功', fbNull.status === 200 && fbNull.data?.recognition?.feedback === null
    && fbNull.data?.recognition?.feedbackAt === null && fbNull.data?.recognition?.feedbackNote === null,
    JSON.stringify(fbNull.data));

  const fb403 = await stu2.post(`/api/scratch-recognitions/${pub.id}/feedback`, { feedback: 'accurate' });
  check('另一学生标注 403', fb403.status === 403, `got ${fb403.status}`);

  // 最终把第一条标为 accurate，供后续汇总/筛选断言
  const fbAcc2 = await stu1.post(`/api/scratch-recognitions/${pub.id}/feedback`, { feedback: 'accurate', note: '确认准确' });
  check('重新标记 accurate', fbAcc2.status === 200 && fbAcc2.data?.recognition?.feedback === 'accurate');

  section('6. 评估效果追踪接口');
  // 追加一条不同模型的未标注样本，便于测试 by_model / 过滤 / 分页
  const otherRec = insertScratchRecognition({
    session_id: sessionId, problem_id: problemId, user_id: stu1Row.id, student_id: stu1Row.id,
    source: 'tool', model: 'other-vision-model', image_dataurl: dataUrl, strokes: 1,
    raw_text: '{"summary":"另一模型","expressions":[],"final_answer":null,"confidence":"low"}',
    parsed_json: JSON.stringify({ summary: '另一模型', expressions: [], text: '', final_answer: null, confidence: 'low' }),
    formatted_text: '概述：另一模型', confidence: 'low', elapsed_ms: 800,
  });
  check('第二条样本已写入', !!otherRec?.id);

  const sum403 = await stu1.get('/api/eval/scratch/summary');
  const list403 = await stu1.get('/api/eval/scratch/list');
  check('非管理员 summary 403', sum403.status === 403, `got ${sum403.status}`);
  check('非管理员 list 403', list403.status === 403, `got ${list403.status}`);

  const sum = await admin.get('/api/eval/scratch/summary');
  check('管理员 summary 200', sum.status === 200, JSON.stringify(sum.data));
  check('汇总 counts 正确',
    sum.data?.total === 2 && sum.data?.rated === 1 && sum.data?.accurate === 1
    && sum.data?.inaccurate === 0 && sum.data?.unrated === 1,
    JSON.stringify(sum.data));
  check('accuracy_rate 正确', sum.data?.accuracy_rate === 1, String(sum.data?.accuracy_rate));
  check('avg_elapsed_ms 为整数', Number.isInteger(sum.data?.avg_elapsed_ms));
  check('by_model 含两个模型分组',
    Array.isArray(sum.data?.by_model) && sum.data.by_model.length === 2
    && sum.data.by_model.some((m) => m.model === 'vision-selftest-model' && m.accurate === 1 && m.rated === 1)
    && sum.data.by_model.some((m) => m.model === 'other-vision-model' && m.total === 1 && m.unrated === 1 && m.accuracy_rate === null),
    JSON.stringify(sum.data?.by_model));

  const allList = await admin.get('/api/eval/scratch/list');
  check('管理员 list 200', allList.status === 200, JSON.stringify(allList.data).slice(0, 200));
  check('列表包含 2 条且不含 image_dataurl',
    allList.data?.items?.length === 2 && allList.data?.total === 2
    && allList.data.items.every((it) => !('image_dataurl' in it) && typeof it.imageUrl === 'string'),
    JSON.stringify(allList.data).slice(0, 300));
  check('列表返回 models 去重集合',
    Array.isArray(allList.data?.models) && allList.data.models.includes('vision-selftest-model')
    && allList.data.models.includes('other-vision-model'),
    JSON.stringify(allList.data?.models));
  check('列表含 problemTopic 与正确 imageUrl',
    allList.data?.items?.some((it) => it.problemTopic === probs[0]?.topic && it.imageUrl === `/api/scratch-recognitions/${it.id}/image`),
    JSON.stringify(allList.data?.items?.map((it) => ({ t: it.problemTopic, u: it.imageUrl }))));

  const accList = await admin.get('/api/eval/scratch/list?feedback=accurate');
  check('feedback=accurate 过滤正确',
    accList.status === 200 && accList.data?.total === 1 && accList.data.items[0]?.id === pub.id,
    JSON.stringify(accList.data).slice(0, 200));
  const unratedList = await admin.get('/api/eval/scratch/list?feedback=unrated');
  check('feedback=unrated 过滤正确',
    unratedList.status === 200 && unratedList.data?.total === 1 && unratedList.data.items[0]?.id === otherRec.id,
    JSON.stringify(unratedList.data).slice(0, 200));
  const inaccList = await admin.get('/api/eval/scratch/list?feedback=inaccurate');
  check('feedback=inaccurate 过滤正确（0 条）', inaccList.status === 200 && inaccList.data?.total === 0,
    JSON.stringify(inaccList.data).slice(0, 120));
  const modelList = await admin.get('/api/eval/scratch/list?model=other-vision-model');
  check('model 精确过滤正确',
    modelList.status === 200 && modelList.data?.total === 1 && modelList.data.items[0]?.id === otherRec.id,
    JSON.stringify(modelList.data).slice(0, 200));

  const page1 = await admin.get('/api/eval/scratch/list?page=1&pageSize=1');
  const page2 = await admin.get('/api/eval/scratch/list?page=2&pageSize=1');
  check('分页元信息正确',
    page1.data?.page === 1 && page1.data?.pageSize === 1 && page1.data?.totalPages === 2 && page1.data?.items?.length === 1
    && page2.data?.page === 2 && page2.data?.items?.length === 1 && page1.data.items[0].id !== page2.data.items[0].id,
    JSON.stringify({ p1: page1.data, p2: page2.data }).slice(0, 300));

  // 直接读取 DB 层结果，验证不含 image_dataurl
  const dbList = listScratchRecognitions({ pageSize: 10 });
  check('DB listScratchRecognitions 不含 image_dataurl',
    dbList.items.every((it) => !('image_dataurl' in it) && !('turn_id' in it && false)),
    Object.keys(dbList.items[0] || {}).join(','));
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
