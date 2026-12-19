// ========== Canvas 手写草稿板 ==========
//
// 笔画数据结构：[{ t: "pen" | "eraser", c: 颜色, p: [{x, y, w}] }]
// w = 该采样点的线宽（CSS 像素，来自数位笔压感）；手指/鼠标书写时没有该字段。
// 坐标一律是 **CSS 像素**（相对画布左上角），不是设备像素。
//
// 为什么要留全量笔画、而不是只留一张位图：
// 画布尺寸会随「切 Tab / 软键盘弹收 / 旋屏 / 地址栏收起」变化，而**只要改动
// canvas.width 或 canvas.height，浏览器就会把位图整个清空**。移动端这些事件
// 触发得非常频繁（每次从「题目」切回「做题」都会重设尺寸），所以必须能把笔画
// 重放回去，否则孩子写到一半的手写内容会凭空消失。
var elCanvas = $("#scratch");
var ctx = elCanvas.getContext("2d");

var drawing = false,
  tool = "pen",
  inkColor = "#111827";

// 「清空」不是不可逆操作：清空时把整份笔画留一张快照，撤销走空之后能整张恢复。
// 误点清空 = 一道题的演算全没了，对孩子来说是不可接受的损失，所以宁可多留一份。
var clearedSnapshot = null;

// 重做栈：撤销下去的每一步都记在这里，栈顶是「最近一次被撤销的操作」。
// 条目两种：
//   { kind: "stroke", stroke }  放回一笔
//   { kind: "clear" }           重做「清空」（于是把当前整张草稿再清一次）
// 语义与原生端 ScratchModel.redo() 一致。任何新动作（落笔 / 清空 / 换题）都要清空它，
// 否则会出现「撤销两笔后再画一笔，重做又把旧笔画补回来」这种时间线错乱。
var redoStack = [];

// ---- 线宽 ----
// 数位笔（XP-Pen / Wacom / Apple Pencil）走 Pointer Events 的 pressure：
// 轻写细、重写粗。手指与鼠标没有压力值，用固定线宽。
var PEN_WIDTH = 2.6; // 无压感设备（手指 / 鼠标）
var PEN_MIN_WIDTH = 1.1; // 笔压最轻
var PEN_MAX_WIDTH = 4.0; // 笔压最重
var PEN_WIDTH_GAMMA = 0.65; // <1：轻按不至于细到看不清
var ERASER_WIDTH = 18;

function pointWidth(p) {
  return p && p.w > 0 ? p.w : PEN_WIDTH;
}

// 画一个点：点一下（tap）也应该留下痕迹，否则重放时点按会「消失」
function drawDot(point, erase, color, targetCtx) {
  const c = targetCtx || ctx;
  c.save();
  c.globalCompositeOperation = erase ? "destination-out" : "source-over";
  c.fillStyle = color || "#111827";
  const w = erase ? (point && point.w > 0 ? point.w : ERASER_WIDTH) : pointWidth(point);
  const r = Math.max(0.5, w / 2);
  c.beginPath();
  c.arc(point.x, point.y, r, 0, Math.PI * 2);
  c.fill();
  c.restore();
}

function midOf(a, b) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

// 增量绘制墨迹：从 st.ctrl 起把新采样点补画上去。
// 实时书写、尺寸变化重放与离屏导出共用这一个函数 —— 保证导出/重放出来的笔迹
// 跟写字时看到的一模一样（否则画布 resize 后笔画会突然变细/变直）。
// st = { head: false, ctrl: 0 }；done=true 表示这一笔已结束，要补收尾段。
function paintInk(stroke, st, done, targetCtx) {
  const pts = stroke.p;
  if (!pts || !pts.length) return;
  const c = targetCtx || ctx;
  const erase = stroke.t === "eraser";
  const color = stroke.c || "#111827";
  const n = pts.length;
  // 笔压只作用于画笔；橡皮保留录制/缩放后的线宽（默认 18px），避免进出放大态时粗细失调
  const wOf = (p) => (erase ? (p && p.w > 0 ? p.w : ERASER_WIDTH) : pointWidth(p));

  if (n === 1) {
    if (!st.head) drawDot(pts[0], erase, color, c);
    return;
  }

  c.save();
  c.globalCompositeOperation = erase ? "destination-out" : "source-over";
  c.strokeStyle = erase ? "rgba(0,0,0,1)" : color;
  c.lineCap = "round";
  c.lineJoin = "round";

  // 起笔段：真实起点 → 前两点的中点
  if (!st.head) {
    c.lineWidth = (wOf(pts[0]) + wOf(pts[1])) / 2;
    const m = midOf(pts[0], pts[1]);
    c.beginPath();
    c.moveTo(pts[0].x, pts[0].y);
    c.lineTo(m.x, m.y);
    c.stroke();
    st.head = true;
  }

  // 中段：上一中点 → 以当前采样点为控制点的二次贝塞尔 → 下一中点。
  // 比直接 lineTo 折线更顺，快速运笔不会出现棱角。
  for (let i = Math.max(1, st.ctrl); i <= n - 2; i++) {
    const a = midOf(pts[i - 1], pts[i]);
    const b = midOf(pts[i], pts[i + 1]);
    c.lineWidth = (wOf(pts[i - 1]) + 2 * wOf(pts[i]) + wOf(pts[i + 1])) / 4;
    c.beginPath();
    c.moveTo(a.x, a.y);
    c.quadraticCurveTo(pts[i].x, pts[i].y, b.x, b.y);
    c.stroke();
  }
  if (n - 2 > st.ctrl) st.ctrl = n - 2;

  // 收尾段：最后一个中点 → 真实终点，否则抬笔处会缺一小截
  if (done) {
    const a = midOf(pts[n - 2], pts[n - 1]);
    c.lineWidth = wOf(pts[n - 1]);
    c.beginPath();
    c.moveTo(a.x, a.y);
    c.lineTo(pts[n - 1].x, pts[n - 1].y);
    c.stroke();
  }
  c.restore();
}

// 整笔重放（画布尺寸变化、撤销后恢复画面、离屏导出）
function drawStroke(stroke, targetCtx) {
  paintInk(stroke, { head: false, ctrl: 0 }, true, targetCtx);
}

// 按 state.scratchStrokes 重放全部笔画（尺寸变化后恢复画面）
function redrawScratch() {
  ctx.clearRect(0, 0, elCanvas.width, elCanvas.height);
  for (const s of state.scratchStrokes) drawStroke(s);
}

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const rect = elCanvas.getBoundingClientRect();
  const w = Math.round(rect.width);
  const h = Math.round(rect.height);
  // 面板处于 display:none 时量到的是 0×0。此时若照样去设 width/height，
  // 会把画布清成一个 0×0 的空位图（内容永久丢失），所以直接跳过。
  if (w < 2 || h < 2) return;
  const pxW = Math.round(w * dpr);
  const pxH = Math.round(h * dpr);
  // 尺寸没变就别动 —— 避免无谓的重绘，也避免打断正在写的笔画
  if (elCanvas.width === pxW && elCanvas.height === pxH) return;
  elCanvas.width = pxW;
  elCanvas.height = pxH;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  redrawScratch();
}

// 清空草稿纸。
// remember=false 用于「换题」这类场景：换题后按撤销不应该把上一题的草稿拉回来。
function clearCanvas(opts) {
  const remember = !opts || opts.remember !== false;
  const had = state.scratchStrokes.length;
  redoStack.length = 0; // 新的动作，旧的重做历史作废
  if (had > 0 && remember) clearedSnapshot = state.scratchStrokes.slice();
  ctx.clearRect(0, 0, elCanvas.width, elCanvas.height);
  state.scratchStrokes = [];
  if (had > 0 && remember) {
    addSystemMsg("🧹 草稿已清空。点错了就按「撤销」恢复。");
    // 立刻告诉服务端草稿没了，否则 AI 调 recognize_scratch 还会看到旧内容
    syncScratchToServer();
  }
}

function undoScratch() {
  if (state.scratchStrokes.length) {
    const stroke = state.scratchStrokes.pop();
    redoStack.push({ kind: "stroke", stroke: stroke });
    redrawScratch();
    return;
  }
  // 笔画都撤完了，再撤一步就是「撤销清空」
  if (clearedSnapshot && clearedSnapshot.length) {
    state.scratchStrokes = clearedSnapshot;
    clearedSnapshot = null;
    redoStack.push({ kind: "clear" }); // 这一步的重做 = 再清空一次
    redrawScratch();
    addSystemMsg("↩️ 已恢复清空前的草稿。");
    syncScratchToServer();
    return;
  }
  addSystemMsg("↩️ 没有可以撤销的笔画了。");
}

// 重做：把最近一次撤销的操作做回去（数位板的「重做」键会走到这里）
function redoScratch() {
  const step = redoStack.pop();
  if (!step) {
    addSystemMsg("↪️ 没有可以重做的操作了。");
    return;
  }
  if (step.kind === "stroke") {
    state.scratchStrokes.push(step.stroke);
  } else {
    // 重做「清空」：再清一次，但仍然留快照 —— 撤销依旧能把整张草稿救回来
    if (state.scratchStrokes.length) clearedSnapshot = state.scratchStrokes.slice();
    state.scratchStrokes = [];
    redrawScratch();
    syncScratchToServer(); // 画布空了，服务端那份草稿图也要跟着清掉
    return;
  }
  redrawScratch();
}

// ============ 输入：Pointer Events ============
// 数位笔（XP-Pen Deco mini / Wacom / Apple Pencil）在浏览器里是 pointerType="pen"，
// 带 pressure。踩过的坑：
//  1) 原来的实现每次 move 都 getBoundingClientRect() → 强制同步布局，笔一快就掉帧；
//     现在改成「起笔量一次，整笔复用」，只读一次布局。
//  2) 采样点按 rAF 合帧再画，不会一个事件画一次（数位笔能到 200+Hz）。
//  3) 掌托：笔刚用过 1.5s 内的触摸一律忽略；两指同时按 → 整笔作废（不留乱线）。
var PEN_TOUCH_GUARD_MS = 1500;
var penSeenAt = 0; // 最近一次数位笔事件时间（performance.now）
var activePointerId = null;
var activePointerType = "";
var activeStroke = null;
var inkState = { head: false, ctrl: 0 };
var rectCache = null; // 画布在视口中的位置，起笔时刷新
var rafId = 0;
// 当前按在屏幕上的手指（按 pointerId 记，不是计数器）：
// 计数器的加减一旦丢掉一个 pointerup（浏览器会发 pointercancel）就会永久
// drift 到 >1，手指书写从此失效；用集合 + 主触点重置才自愈。
var touchIds = new Set();

function invalidateRect() {
  rectCache = null;
}

function canvasPoint(e) {
  if (!rectCache) rectCache = elCanvas.getBoundingClientRect();
  return { x: e.clientX - rectCache.left, y: e.clientY - rectCache.top };
}

// 笔压 → 线宽。有些板子在浏览器里拿不到真实压力（恒定 0.5），此时宽度
// ≈ 2.95px，和手指书写一致，不会细到看不清、也不会突然变粗。
function widthFromEvent(e) {
  if (e.pointerType !== "pen") return PEN_WIDTH;
  let raw = typeof e.pressure === "number" ? e.pressure : 0.5;
  if (!(raw > 0) || raw > 1) raw = 0.5;
  return PEN_MIN_WIDTH + (PEN_MAX_WIDTH - PEN_MIN_WIDTH) * Math.pow(raw, PEN_WIDTH_GAMMA);
}

function beginStroke(e, kind) {
  invalidateRect(); // 起笔时重新量一次（面板可能刚切过 Tab）
  redoStack.length = 0; // 落了新笔，重做历史作废
  const p = canvasPoint(e);
  p.w = kind === "eraser" ? ERASER_WIDTH : widthFromEvent(e);
  const stroke = { t: kind, c: inkColor, p: [p] };
  state.scratchStrokes.push(stroke);
  activeStroke = stroke;
  activePointerId = e.pointerId;
  activePointerType = e.pointerType || "";
  inkState = { head: false, ctrl: 0 };
  drawing = true;
  paintInk(stroke, inkState, false); // 点按立刻留痕
  try {
    elCanvas.setPointerCapture(e.pointerId);
  } catch (_) {
    /* 老浏览器没有指针捕获，忽略 */
  }
}

function appendPoint(e) {
  if (!activeStroke) return;
  const p = canvasPoint(e);
  p.w = activeStroke.t === "eraser" ? ERASER_WIDTH : widthFromEvent(e);
  activeStroke.p.push(p);
  if (!rafId) rafId = requestAnimationFrame(flushInk);
}

function flushInk() {
  rafId = 0;
  if (!activeStroke) return;
  paintInk(activeStroke, inkState, false);
}

function endStroke() {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
  if (activeStroke) paintInk(activeStroke, inkState, true); // 补收尾段
  activeStroke = null;
  activePointerId = null;
  activePointerType = "";
  inkState = { head: false, ctrl: 0 };
  drawing = false;
  scheduleResize(); // 书写期间被跳过的尺寸变化，在这里补上
}

// 掌托 / 双指：这一笔整个作废，画面上不留半截乱线
function abortStroke() {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
  const s = activeStroke;
  if (s && state.scratchStrokes[state.scratchStrokes.length - 1] === s) state.scratchStrokes.pop();
  activeStroke = null;
  activePointerId = null;
  activePointerType = "";
  inkState = { head: false, ctrl: 0 };
  drawing = false;
  redrawScratch();
}

function penRecentlyUsed() {
  return penSeenAt > 0 && performance.now() - penSeenAt < PEN_TOUCH_GUARD_MS;
}

// 裸键（驱动没给修饰键的板子键）的放行窗口，比 penRecentlyUsed 宽得多。
// 为什么要宽：放下笔再去按板子上的键，中间常常隔了好几秒，1.5s 的窗口会让它「时灵时不灵」。
// 为什么放宽也安全：输入框里打字时 onScratchKey 会先把裸键还给输入框（isPadOnlyCombo 对
// 裸键返回 false），所以长窗口不会抢走正常输入 —— 它只决定「刚用过笔的人按这颗键算不算板子键」。
var PAD_BARE_WINDOW_MS = 10000;
function padBareKeyAllowed() {
  if (pointerOverCanvas() || penRecentlyUsed()) return true;
  return penSeenAt > 0 && performance.now() - penSeenAt < PAD_BARE_WINDOW_MS;
}

function onPointerDown(e) {
  if (e.pointerType === "pen") penSeenAt = performance.now();

  if (e.pointerType === "touch") {
    // 新的主触点落下 = 之前的手都抬了：顺手清掉可能残留的 id
    if (e.isPrimary) touchIds.clear();
    touchIds.add(e.pointerId);
    // 两指及以上 = 缩放/翻页/掌托，不是写字；若已有手指笔画在写，直接作废
    if (touchIds.size > 1) {
      if (activeStroke && activePointerType === "touch") abortStroke();
      return;
    }
    // 数位笔刚用过：手托压在屏幕上不算书写
    if (penRecentlyUsed()) return;
  }

  if (activeStroke) return; // 已有一笔在写，忽略第二个输入源

  // 笔尾橡皮：Wacom / XP-Pen 的翻转笔尖在浏览器里上报 button 5
  const eraserTip = e.pointerType === "pen" && (e.button === 5 || e.buttons === 32);
  if (!eraserTip && e.button > 0) return; // 笔侧键（右键）/ 中键不画

  e.preventDefault();
  beginStroke(e, eraserTip ? "eraser" : tool);
}

function onPointerMove(e) {
  if (e.pointerType === "pen") penSeenAt = performance.now();
  if (!activeStroke || e.pointerId !== activePointerId) return;
  // 悬停（笔尖没落）不采样：pressure 为 0 且没有按键
  if (e.pointerType === "pen" && e.pressure === 0 && e.buttons === 0) return;
  e.preventDefault();
  appendPoint(e);
}

function onPointerUp(e) {
  if (e.pointerType === "touch") touchIds.delete(e.pointerId);
  if (e.pointerId !== activePointerId) return; // 抬起的不是正在写的那个笔/手指
  endStroke();
}

if (window.PointerEvent) {
  elCanvas.addEventListener("pointerdown", onPointerDown);
  elCanvas.addEventListener("pointermove", onPointerMove);
  elCanvas.addEventListener("pointerup", onPointerUp);
  elCanvas.addEventListener("pointercancel", onPointerUp);
  // 指针捕获被系统收走（切窗口、休眠唤醒）时也要收笔，否则 drawing 卡住会让 resize 永久跳过
  elCanvas.addEventListener("lostpointercapture", onPointerUp);
  window.addEventListener("blur", () => {
    if (activeStroke) endStroke();
  });
  // 笔侧键默认会弹右键菜单，画布上屏蔽掉
  elCanvas.addEventListener("contextmenu", (e) => e.preventDefault());
} else {
  // 极老浏览器兜底：仍然鼠标 + 触摸
  elCanvas.addEventListener("mousedown", (e) => {
    if (e.button > 0) return;
    e.preventDefault();
    beginStroke(e, tool);
  });
  elCanvas.addEventListener("mousemove", (e) => {
    if (activeStroke) appendPoint(e);
  });
  window.addEventListener("mouseup", () => {
    if (activeStroke) endStroke();
  });
  elCanvas.addEventListener(
    "touchstart",
    (e) => {
      if (activeStroke || e.touches.length > 1) return;
      e.preventDefault();
      beginStroke(e.touches[0], tool);
    },
    { passive: false }
  );
  elCanvas.addEventListener(
    "touchmove",
    (e) => {
      if (!activeStroke) return;
      if (e.touches.length > 1) {
        abortStroke();
        return;
      }
      e.preventDefault();
      appendPoint(e.touches[0]);
    },
    { passive: false }
  );
  elCanvas.addEventListener("touchend", () => {
    if (activeStroke) endStroke();
  });
  elCanvas.addEventListener("touchcancel", () => {
    if (activeStroke) endStroke();
  });
}

// ---- 尺寸变化：防抖，且不打断正在写的笔画 ----
var _resizeTimer = null;
function scheduleResize() {
  if (drawing) return;
  invalidateRect();
  clearTimeout(_resizeTimer);
  _resizeTimer = setTimeout(resizeCanvas, 120);
}
window.addEventListener("resize", scheduleResize);
window.addEventListener("orientationchange", scheduleResize);
// 面板滚动 / 页面滚动后画布在视口里的位置会变，缓存的 rect 必须失效
window.addEventListener("scroll", invalidateRect, true);
// 监听画布容器自身尺寸变化（拖拽面板分割条、展开/收起工具栏等不触发 window.resize）
if (typeof ResizeObserver === "function" && elCanvas) {
  new ResizeObserver(() => scheduleResize()).observe(elCanvas.parentElement || elCanvas);
}

document.querySelectorAll(".tool").forEach((btn) => {
  if (!btn.dataset.tool) return;
  btn.addEventListener("click", () => {
    const t = btn.dataset.tool;
    if (t === "clear") {
      clearCanvas();
      return;
    }
    if (t === "undo") {
      undoScratch();
      return;
    }
    setScratchTool(t);
  });
});

// 选中画笔 / 橡皮。按钮点击与数位板快捷键共用这一个入口，
// 否则键盘切工具后底部 Dock 的高亮会停在旧按钮上。
function setScratchTool(t) {
  if (t !== "pen" && t !== "eraser") return;
  tool = t;
  document
    .querySelectorAll(".tool[data-tool]")
    .forEach((b) => b.classList.toggle("active", b.dataset.tool === t));
}

// 选墨色。色点点击与数位板快捷键共用这一个入口，
// 否则按板子键换色后，底部色点的高亮会停在旧颜色上。
function setInkColor(hex) {
  inkColor = hex || "#111827";
  document
    .querySelectorAll(".ink-dot[data-ink]")
    .forEach((d) => d.classList.toggle("active", d.dataset.ink === inkColor));
  if (tool !== "pen") setScratchTool("pen"); // 换色即回到画笔，橡皮状态下换色没意义
}

// 依次切换三色（板子第 5 颗键就是它）：墨黑 → 钴蓝 → 朱红 → 回墨黑。
// 三个色点在 Dock 上是一组，用一颗键循环比占三颗键更省 —— 也让板子剩下的键能留原功能。
function cycleInk() {
  const i = SCRATCH_INK.indexOf(inkColor);
  setInkColor(SCRATCH_INK[(i + 1) % SCRATCH_INK.length]);
}

// 护眼墨水三色切换（选中色点时若正在橡皮模式，自动切回画笔）
document.querySelectorAll(".ink-dot[data-ink]").forEach((dot) => {
  dot.addEventListener("click", () => setInkColor(dot.dataset.ink));
});

// ========== 数位板快捷键（XP-Pen / 绘王 ExpressKeys + 笔侧键）==========
//
// 板子在浏览器里是「隐形」的：ExpressKey、笔侧键、拨轮都是驱动把按键翻译成一条
// 普通键盘快捷键再送进页面，所以「认出板子的按键」= 认出键盘上的快捷键组合。
// 各家驱动 / 各个 App 配置档的默认值并不统一（Ctrl+Z / ⌘Z / ⌥⌘Z / Ctrl+Alt+Z
// 都见过），下面按「动作 → 若干等价组合」建表，多写几条别名，用户不用去驱动
// 里改映射也能用。
//
// 两条必须处理的细节，否则就是「按了没反应」或「按了乱动」：
//  1) preventDefault：不拦的话 Ctrl+Z 会被浏览器拿去撤销整个页面的 DOM，
//     草稿一笔不动；Ctrl+Y 还可能跳浏览器历史。
//  2) 别抢「改文字」的快捷键：焦点在输入框里、笔又不在画布上时整段放行
//     （那是撤销刚打的字）。反过来笔悬在画布上时即使焦点还留在输入框也接住 ——
//     写完字直接按板子上的键，是最常见的真实动作。
//
// 裸字母（B / E）只在「指针正悬在画布上 / 刚用过笔」时才生效：绘图软件里 B=画笔、
// E=橡皮 是老习惯，但离开画布按 B 不该有任何副作用。
//
// 键位表分两部分：
//  A. 动作别名 —— 不依赖驱动配置，撤销/重做这些「驱动默认档千奇百怪」的组合多写几条，
//     用户把板子键配成哪个都能用。
//  B. 板子顺序位 —— 板子前 6 颗键依次对应 Dock 上的 6 个动作（画笔、橡皮、撤销、清空、
//     切换墨色、识别草稿），用 ⌃⌥1..6 或 F13..F18 表达。三个色点算一个动作（循环），
//     所以只占一颗键，板子剩下的键才能留住原来的功能。浏览器拿不到物理键号，
//     所以顺序是「驱动配出来的」：在 XP-Pen 驱动里按顺序把这 6 颗键配成这套组合即可，
//     其余按键不在这张表里，保持驱动原有映射。
var SCRATCH_KEYMAP = {
  // 撤销
  "ctrl+z": "undo",
  "meta+z": "undo",
  "ctrl+alt+z": "undo", // XP-Pen 部分默认档 / Windows 驱动常见
  "meta+alt+z": "undo", // macOS 原生端历史约定 ⌥⌘Z
  // 重做
  "ctrl+shift+z": "redo",
  "meta+shift+z": "redo",
  "ctrl+y": "redo",
  "meta+y": "redo",
  // 画笔 / 橡皮（外加与原生端一致的 ⌘1 / ⌘2）
  b: "pen",
  e: "eraser",
  "ctrl+1": "pen",
  "meta+1": "pen",
  "ctrl+2": "eraser",
  "meta+2": "eraser",
  // 清空：⇧⌘K 与原生端一致。故意不接 Delete / Backspace —— 误触代价太大
  "ctrl+shift+k": "clear",
  "meta+shift+k": "clear",
  // 识别草稿：不要裸 Enter（那是聊天发送），所以只认带修饰键的
  "ctrl+enter": "recognize",
  "meta+enter": "recognize",

  // ---- 板子顺序位（XP-Pen ExpressKey 前 6 颗键，与 Dock 从左到右一一对应）----
  // 1 画笔 · 2 橡皮 · 3 撤销 · 4 清空 · 5 切换墨色（三色循环）· 6 识别草稿。
  // 三个色点在 Dock 上是一组，所以只占一颗键：按一次换下一个颜色，转一圈回到墨黑。
  // 板子按键在浏览器里只是「一条普通快捷键」，认不出物理键号，所以顺序靠驱动给：
  // 驱动里把前 6 颗键依次配成 ⌃⌥1..6（Win 的 Ctrl+Alt+1..6）即可；驱动支持功能键
  // 映射的，也可以直接用 F13..F18（真实键盘上没有这些键，永远不会误触）。
  // 两条都认，用户不用记自己配的是哪一种。
  // 板子上剩下的键保持驱动原有映射，这里不接管（按下去会弹「该键未分配」提示，不会做事）。
  "ctrl+alt+1": "pen",
  "meta+alt+1": "pen",
  f13: "pen",
  "ctrl+alt+2": "eraser",
  "meta+alt+2": "eraser",
  f14: "eraser",
  "ctrl+alt+3": "undo",
  "meta+alt+3": "undo",
  f15: "undo",
  "ctrl+alt+4": "clear",
  "meta+alt+4": "clear",
  f16: "clear",
  "ctrl+alt+5": "cycleInk",
  "meta+alt+5": "cycleInk",
  f17: "cycleInk",
  "ctrl+alt+6": "recognize",
  "meta+alt+6": "recognize",
  f18: "recognize",
};

// 三色墨水调色板（顺序 = 板子第 5 颗键的循环顺序）：与 index.html 里
// .ink-dot 的 data-ink 保持同一份字面值，必须是小写
var SCRATCH_INK = ["#111827", "#2563eb", "#dc2626"];

var SCRATCH_ACTION_LABEL = {
  undo: "撤销",
  redo: "重做",
  pen: "画笔",
  eraser: "橡皮",
  clear: "清空",
  recognize: "识别草稿",
  cycleInk: "切换墨色",
};

// 浏览器自带的「危险快捷键」：这些组合在草稿区里不对应任何动作，但浏览器会直接做出
// 系统级反应。典型的就是 Ctrl/⌘+O —— 弹系统的「打开文件」对话框。
//
// 为什么非处理不可：数位板驱动最爱的默认映射里就有 Ctrl+O（XP-Pen 的 ExpressKey
// 常把某颗键配成「打开」），而撤销键正上方那颗键正好碰上了。用户按一下就得先关掉
// 一个系统对话框才能继续做题，纯属意外伤害。这台设备上也没有「打开文件」可做
// （传题目走的是 App 内的上传入口），所以直接吞掉，不给浏览器。
//
// 作用域：只在**本应用的窗口拿到键盘焦点**时生效 —— 页面自己 preventDefault，
// 没有去驱动里改全局映射，系统里别的应用、浏览器别的标签页完全不受影响。
// 这是「暂时屏蔽」：将来想恢复浏览器的原生 Ctrl+O，把下面 o 这一行删掉即可。
//
// 只静音带 Ctrl/⌘ 的组合：裸 o 就是正常打字母，绝不能拦。
var SCRATCH_SILENCED = {
  o: "打开文件",
};

// 命中则返回 { combo, why }：这条组合不该映射成动作，但必须被拦下来
function silencedKeyOf(e) {
  if (e.isComposing) return null;
  if (!e.ctrlKey && !e.metaKey) return null;
  for (const t of keyTokensOf(e)) {
    const combo = comboOf(e).concat(t).join("+");
    // 用户自己录制过的键优先：他明确把这颗键指给了某个功能，就不该被静音规则吃掉
    if (padBindingByCombo(combo)) continue;
    const why = SCRATCH_SILENCED[t];
    if (why) return { combo: combo, why: why };
  }
  return null;
}

function isTextEntryTarget(el) {
  if (!el || el === document || el === window) return false;
  const tag = String(el.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  return !!el.isContentEditable;
}

// 纯修饰键本身（Ctrl/Shift/Alt/⌘）不能当作「键」：驱动按下 Ctrl+3 时会先单独送一条
// Ctrl 的 keydown，如果把它当主键存下来，录制就会记成 "ctrl+control" 这种废组合。
var PAD_MODIFIER_NAMES = { control: 1, shift: 1, alt: 1, meta: 1, altgraph: 1, os: 1 };
var PAD_MODIFIER_CODES = { 16: 1, 17: 1, 18: 1, 91: 1, 92: 1, 93: 1, 224: 1 };

function isModifierPress(e) {
  if (PAD_MODIFIER_NAMES[String(e.key || "").toLowerCase()]) return true;
  return !!PAD_MODIFIER_CODES[e.keyCode];
}

// 同一条按键可能有好几种写法：驱动送来的 key 可能是 "Unidentified"（只有虚拟键码），
// 非拉丁键盘布局下 key 也不是 "z"。所以把能拿到的写法都列出来逐个查表。
function keyTokensOf(e) {
  const out = [];
  const k = String(e.key || "").toLowerCase();
  // 空格键的 e.key 就是一个空格字符。直接用它当 token 会在面板上显示成一片空白
  // （"Ctrl+ " 看起来像没录上），统一归一成 "space"。
  if (k && k !== " " && k !== "unidentified" && k !== "process" && k !== "dead" && !PAD_MODIFIER_NAMES[k]) {
    out.push(k);
  }
  const code = String(e.code || "");
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) out.push(letter[1].toLowerCase());
  const digit = /^Digit([0-9])$/.exec(code);
  if (digit) out.push(digit[1]);
  if (code === "Enter" || code === "NumpadEnter") out.push("enter");
  if (code === "Space" || k === " ") out.push("space");
  // F13..F20：板子顺序位常用的「虚拟功能键」。Windows / macOS 的虚拟键码都是
  // 124..131 = F13..F20，但 macOS 的 key 是私有区字符（U+F70D…）命中不了表，
  // 所以这里不依赖 out 是否为空，一律补一条 f13..f20 的写法。
  if (e.keyCode >= 124 && e.keyCode <= 131) {
    out.push("f" + (e.keyCode - 111));
  }
  if (!out.length && e.keyCode > 0) {
    const ch = String.fromCharCode(e.keyCode).toLowerCase();
    if (/^[a-z0-9]$/.test(ch)) out.push(ch);
  }
  return out;
}

function comboOf(e) {
  const parts = [];
  if (e.ctrlKey) parts.push("ctrl");
  if (e.metaKey) parts.push("meta");
  if (e.altKey) parts.push("alt");
  if (e.shiftKey) parts.push("shift");
  return parts;
}

// 组合的可读写法。箭头/空格/编辑键必须有名字 —— 否则 "Ctrl+ARROWLEFT" 这种没人看得懂，
// 而空格会直接显示成一片空白，看起来像「没录上」。
var PAD_COMBO_NAMES = {
  ctrl: "Ctrl", meta: "⌘", alt: "Alt", shift: "Shift",
  enter: "Enter", space: "空格", tab: "Tab", escape: "Esc", esc: "Esc",
  arrowleft: "←", arrowright: "→", arrowup: "↑", arrowdown: "↓",
  backspace: "Backspace", delete: "Del", insert: "Ins",
  home: "Home", end: "End", pageup: "PgUp", pagedown: "PgDn",
  minus: "-", equal: "=", comma: ",", period: ".", slash: "/",
  backquote: "`", bracketleft: "[", bracketright: "]", backslash: "\\",
  semicolon: ";", quote: "'",
};

function prettyCombo(combo) {
  return combo
    .split("+")
    .map((p) => PAD_COMBO_NAMES[p] || p.toUpperCase())
    .join("+");
}

// 旧版本把空格存成了单个空格字符（" " / "ctrl+ "），读回来时统一迁移成 "space"。
function normalizeComboToken(combo) {
  if (typeof combo !== "string" || combo.indexOf(" ") < 0) return combo;
  return combo
    .split("+")
    .map((p) => (p.trim() === "" ? "space" : p))
    .join("+");
}

// 这条组合是不是「裸键」（没有 Ctrl/⌘/Alt，也不是 F 键）：面板上要标出来，
// 因为它的生效条件更窄（只在刚用过笔时响应），用户得知道自己录到的是这种。
function isBarePadCombo(combo) {
  if (!combo) return false;
  const parts = combo.split("+");
  if (parts.some((p) => p === "ctrl" || p === "meta" || p === "alt")) return false;
  return !/^f\d{1,2}$/.test(parts[parts.length - 1]);
}

// 笔是否正停在画布上（PointerEvents 下 :hover 对笔同样有效）
function pointerOverCanvas() {
  try {
    return elCanvas.matches(":hover");
  } catch (_) {
    return false;
  }
}

// 板子顺序位用的虚拟功能键（F13..F20）：真实键盘上不存在，误触概率为零，
// 按识别草稿时笔往往也已离开画布，所以不受「笔要在画布上」的限制。
function isVirtualPadKey(t) {
  return /^f(1[3-9]|20)$/.test(t);
}

// 「焦点在输入框里也照样接管」的判定：带 Alt(⌥) 的组合、F13..F20，或用户自己录制过的键。
// 这些在文本框里没有任何原生含义（⌥⌃5 不是输入法、不是文本编辑、也不是浏览器快捷键），
// 抢过来不会伤到打字。而 Ctrl+Z / ⌘K / Ctrl+Enter 这些必须留给输入框，所以不在此列。
//
// 注意「录制过的键」要排除裸键：驱动若把这颗键配成了裸数字 3，录下来之后如果不加这条，
// 用户在输入框里打 3 就会被抢走（切画笔）。裸键录制后只在笔停/靠近草稿时响应。
function isPadOnlyCombo(e) {
  if (e.altKey) return true;
  const t = keyTokensOf(e)[0];
  if (!t) return false;
  if (isVirtualPadKey(t)) return true;
  if (!e.ctrlKey && !e.metaKey) return false;
  return !!padBindingByCombo(comboOf(e).concat(t).join("+"));
}

// ========== 板子键「录制」：先把真实按键搞清楚，再谈映射 ==========
//
// 为什么必须有这一步：ExpressKey 在页面里只是驱动翻译出来的一条普通快捷键。应用
// 既拿不到「这是第几颗键」，也不知道驱动把它配成了什么 —— 不同驱动版本、不同应用
// 配置档给的组合都不一样（⌘Z / Ctrl+Z / ⌥⌘Z / Ctrl+O 都见过）。所以对应关系只能实测：
// 用户点某一行「录制」，按一下板子上那颗键，这里记下它**实际发来**的组合，再绑到功能。
//
// 存 localStorage：刷新页面、关掉重开都还在。内置的 ⌃⌥1..6 / F13..F18 只是「没录制时的
// 默认约定」，一旦录制过，实测结果优先 —— 它才是权威。
var PAD_BINDINGS_KEY = "xsolve.padKeys.v1";
// 8 个按键位的默认动作（第 7、8 颗默认「不映射」，保持驱动原有功能）
var PAD_SLOT_DEFAULT = ["pen", "eraser", "undo", "clear", "cycleInk", "recognize", "none", "none"];
var PAD_ACTION_LABEL = {
  pen: "画笔",
  eraser: "橡皮",
  undo: "撤销",
  clear: "清空",
  cycleInk: "切换墨色",
  recognize: "识别草稿",
  none: "不映射",
};

// 这些组合在键盘上有通用含义。页面分不清「按的是板子还是键盘」，所以把它绑到板子键上，
// 键盘上同一个组合也会跟着改（典型：把 Ctrl+Z 绑给「识别草稿」，键盘 Ctrl+Z 就再也撤销不了）。
// 不拦着录 —— 用户可能就是想要这样；但代价必须写在反馈里，不能悄悄发生。
var PAD_RISKY_COMBOS = {
  "ctrl+z": "Ctrl+Z（撤销）",
  "meta+z": "⌘Z（撤销）",
  "ctrl+y": "Ctrl+Y（重做）",
  "ctrl+shift+z": "Ctrl+Shift+Z（重做）",
  "meta+shift+z": "⌘⇧Z（重做）",
  "ctrl+c": "Ctrl+C（复制）",
  "ctrl+x": "Ctrl+X（剪切）",
  "ctrl+v": "Ctrl+V（粘贴）",
  "ctrl+a": "Ctrl+A（全选）",
  "ctrl+s": "Ctrl+S（保存网页）",
  "ctrl+p": "Ctrl+P（打印）",
  "ctrl+f": "Ctrl+F（查找）",
  "ctrl+n": "Ctrl+N（新窗口）",
  "ctrl+w": "Ctrl+W（关闭标签页）",
  "ctrl+t": "Ctrl+T（新标签页）",
};

// slot → { combo, action }。combo 为空串 = 「动作定了但还没录制按键」。
var padBindings = readPadBindings();

function readPadBindings() {
  try {
    const raw = localStorage.getItem(PAD_BINDINGS_KEY);
    if (!raw) return {};
    const data = JSON.parse(raw);
    const out = {};
    if (!data || typeof data !== "object") return out;
    Object.keys(data).forEach((k) => {
      const slot = Number(k);
      const item = data[k];
      if (!(slot >= 1 && slot <= 8) || !item) return;
      out[slot] = {
        combo: normalizeComboToken(typeof item.combo === "string" ? item.combo : ""),
        action: normalizePadAction(item.action, slot),
        raw: item.raw && typeof item.raw === "object" ? item.raw : null,
      };
    });
    return out;
  } catch (_) {
    return {}; // 隐私模式 / 坏数据：当作没配过，退回内置默认
  }
}

function writePadBindings() {
  try {
    localStorage.setItem(PAD_BINDINGS_KEY, JSON.stringify(padBindings));
  } catch (_) {
    /* 没有 localStorage 时本次会话内依然生效 */
  }
}

function normalizePadAction(action, slot) {
  if (action === "none") return "none";
  if (action && PAD_ACTION_LABEL[action]) return action;
  return PAD_SLOT_DEFAULT[slot - 1] || "none";
}

// 这条组合绑到了哪个动作？录制结果优先于内置键位表。
function padBindingByCombo(combo) {
  if (!combo) return null;
  const slots = Object.keys(padBindings);
  for (let i = 0; i < slots.length; i++) {
    const slot = Number(slots[i]);
    const b = padBindings[slot];
    if (b && b.combo === combo && b.action !== "none") {
      return { action: b.action, combo: combo, slot: slot };
    }
  }
  return null;
}

// 「这颗键单独发的是一个修饰键」的识别。XP-Pen 驱动允许把 ExpressKey 映射成单个修饰键
// （按下只发 Ctrl / Shift，不带主键），这种配置下 keydown 只来一条修饰键事件，
// 光等主键会永远等不到。所以这种情况要单独认定，并把「是否孤立按下」交给 keyup 判断。
var LONE_MOD_KEY = { ctrl: "control", meta: "meta", alt: "alt", shift: "shift" };

function loneModifierComboOf(e) {
  const mods = comboOf(e);
  if (mods.length !== 1) return "";
  const m = mods[0];
  const key = String(e.key || "").toLowerCase();
  if (key === LONE_MOD_KEY[m]) return m;
  // macOS 的 ⌘ 有时只送 keyCode 91/93/224，key 不是 "Meta"
  if (m === "meta" && (e.keyCode === 91 || e.keyCode === 93 || e.keyCode === 224)) return m;
  return "";
}

// ========== 区分「板子按的」和「键盘按的」==========
//
// 先说清楚能做到什么程度：KeyboardEvent 上没有任何设备标识（没有 deviceId，pointerType 只
// 存在于指针事件），所以「这一下是数位板还是键盘」在 API 层面**无法直接得知**。能用的信号：
//
// ① 带修饰键的组合 —— 靠「修饰键与主键的到达间隔」区分（本段实现）。
//    驱动/固件合成一次按键时，修饰键和主键是同一个数据包里发出来的，内核到页面几乎同一毫秒；
//    人用手按键盘，物理上不可能 12ms 内按完两个键。所以间隔 ≤ 12ms 判为板子，> 12ms 判为键盘。
//    误判方向是安全的：判成键盘 → 落回内置键位表（Ctrl+Z 仍是撤销），不会毁掉原有习惯。
//
// ② 裸键（B / E / 空格）—— 物理上无法区分，只能靠「笔刚动过」的时间相关性（padBareKeyAllowed）。
//    这类键本来就是应用里的键盘别名，人手按同样该生效，所以歧义无害。
//
// ③ 想让 ① 变成 100% 可靠 —— 让驱动把这颗键配成键盘上根本不存在的键（F13~F24 等），
//    那就不是「猜」了，是「物理上只有板子发得出来」。
var PAD_SYNTH_MS = 12; // 修饰键→主键的间隔在这个范围内，判为同一次合成
var padModDownAt = -1e9;

// 这一下像不像「驱动合成」的一整套按键（而不是人手在键盘上分两次按）
function looksSynthesized(e) {
  // 没有可用时间戳就按「键盘」处理：宁可落回内置语义，也不要误抢键盘的 Ctrl+Z
  if (typeof e.timeStamp !== "number") return false;
  return e.timeStamp - padModDownAt <= PAD_SYNTH_MS;
}

// 命中则返回 { action, combo, slot }，否则 null
function scratchActionOf(e) {
  if (e.isComposing) return null; // 输入法组合中的按键不认
  // 只发修饰键的板子键：没有 keyTokensOf 结果，得单独查表（combo 就是 "ctrl" 这种）
  const lone = loneModifierComboOf(e);
  if (lone) {
    const b = padBindingByCombo(lone);
    if (b) return { action: b.action, combo: lone, slot: b.slot, loneModifier: true };
    return null; // 没录制过就完全交回系统，绝不碰 Ctrl/Shift 的原生用途
  }
  const mods = comboOf(e);
  const tokens = keyTokensOf(e);
  for (const t of tokens) {
    const combo = mods.concat(t).join("+");
    // 录制过的板子键优先：实测出来的组合就是权威，也不再要求「笔必须停在画布上」——
    // 按识别草稿、按清空时笔通常已经离开纸面。
    let bound = padBindingByCombo(combo);
    // 带修饰键的组合：只有「修饰键与主键几乎同时到达」才算板子。人手按键盘必然隔几十毫秒，
    // 这时把它当作没绑定，落回下面的内置键位表 —— 键盘 Ctrl+Z 依旧是撤销，
    // 板子第 6 键才是识别草稿。
    if (bound && mods.length && !looksSynthesized(e)) bound = null;
    if (bound) {
      // 例外：录制到的是裸键（驱动把这颗键配成了裸数字/字母）。这种情况必须沿用「无修饰键
      // 要人在草稿区」的规则，否则在对话输入框里打这个字符就会顺手切画笔/清空草稿。
      if (!mods.length && !isVirtualPadKey(t) && !padBareKeyAllowed()) {
        continue;
      }
      return { action: bound.action, combo: combo, slot: bound.slot };
    }
    const action = SCRATCH_KEYMAP[combo];
    if (action) {
      // 无修饰键的键（裸 B / E / F13…）要判断「人是不是正在草稿区操作」
      if (!mods.length && !isVirtualPadKey(t) && !(pointerOverCanvas() || penRecentlyUsed())) {
        return null;
      }
      return { action: action, combo: combo };
    }
  }
  return null;
}

function runScratchAction(action) {
  switch (action) {
    case "undo":
      undoScratch();
      break;
    case "redo":
      redoScratch();
      break;
    case "pen":
    case "eraser":
      setScratchTool(action);
      break;
    case "clear":
      clearCanvas();
      break;
    case "recognize":
      recognizeScratch();
      break;
    case "cycleInk":
      cycleInk();
      break;
  }
}

// 单修饰键板子键：按下时先不动手，记下待执行的动作，等 keyup 再决定。
// 为什么要等松开：Ctrl 是所有组合键的前缀。如果一按下就执行撤销，那 Ctrl+C / Ctrl+V
// 每次都会先撤销一笔。只有「按下→松开之间没有夹带任何别的键」，才算板子键孤立按下。
var padLonePending = null;

function armLoneModifier(action) {
  if (!elCanvas || !elCanvas.getClientRects().length) return;
  padLonePending = { action: action, dirty: false };
}

window.addEventListener(
  "keyup",
  (e) => {
    const p = padLonePending;
    if (!p) return;
    if (!isModifierPress(e)) return; // 松的是别的键，继续等这次的修饰键起来
    padLonePending = null;
    if (!p.dirty) runScratchAction(p.action);
  },
  true
);

function onScratchKey(e) {
  // 记下修饰键按下的时刻。后面用它区分「驱动一次合成的板子键」和「人手分两次按的键盘组合」，
  // 这条也必须在录制分支之前记，否则录完一颗带修饰键的键之后状态就错位了。
  if (isModifierPress(e)) padModDownAt = typeof e.timeStamp === "number" ? e.timeStamp : -1e9;

  // 录制中：这一下按键只用来「告诉应用板子发的是什么」，不进任何正常分支
  if (padRecordingSlot && consumePadRecordKey(e)) return;

  // 单修饰键待执行期间夹带了别的键 → 这是一条组合键（Ctrl+C 之类），不能当板子键
  if (padLonePending && !isModifierPress(e)) padLonePending.dirty = true;

  // 设置面板开着时不执行草稿动作：配键时按错一下就把草稿清空了，代价太大
  if (elPadDlg && elPadDlg.open) return;

  // 再处理「必须吞掉」的浏览器快捷键：无论焦点在哪、草稿面板是否可见，按到它们都不该
  // 弹出系统的打开文件对话框（那是驱动默认档，用户并没有这个意图）。
  const muted = silencedKeyOf(e);
  if (muted) {
    e.preventDefault();
    e.stopPropagation();
    // 只在「在草稿区操作」时给回显：按了没反应最容易让人以为键坏了，弹一句说明它被认到了
    if (elCanvas && elCanvas.getClientRects().length && !isTextEntryTarget(e.target)) {
      showKeyHintText("该键未分配 · " + prettyCombo(muted.combo));
    }
    return;
  }

  const hit = scratchActionOf(e);
  if (!hit) {
    // 诊断回显：笔正在草稿上（或刚用过笔）时，把「带了修饰键却没映射到动作」的组合
    // 显示出来。作用是让人能读出板子键到底发的是哪条快捷键 —— 配驱动时不用猜，
    // 直接把胶囊上的组合告我就能加进表。只显示，不拦事件（Ctrl+C 这类照常给浏览器）。
    // 板子顺序位的组合（带 ⌥ / F13..F20）即使笔不在画布上、焦点在输入框里也回显：
    // 配驱动时人是拿笔点板子上的键，不一定会先悬到纸上。
    const t = keyTokensOf(e)[0];
    const padLike = isPadOnlyCombo(e) || (t && isVirtualPadKey(t));
    const hasMod = e.ctrlKey || e.metaKey || e.altKey;
    if (padLike ? (hasMod || t) : (hasMod && (pointerOverCanvas() || penRecentlyUsed()))) {
      const canShow =
        elCanvas && elCanvas.getClientRects().length &&
        (!isTextEntryTarget(e.target) || padLike);
      if (t && canShow) {
        showKeyHintText("该键未分配 · " + prettyCombo(comboOf(e).concat(t).join("+")));
      }
    }
    return;
  }
  // 单修饰键（驱动把某颗键配成了单独的 Ctrl/Shift/Alt/⌘）：按下时既不拦事件也不动手 ——
  // 拦了就会毁掉 Ctrl+C 这类组合键。只挂个「待执行」，等 keyup 确认它是孤立按下的。
  if (hit.loneModifier) {
    armLoneModifier(hit.action);
    return;
  }
  // 焦点在输入框、而笔又不在画布上：这就是在改文字，快捷键还给输入框。
  // 反过来（笔正悬在画布上，只是焦点碰巧还留在输入框里）要接住 —— 这正是数位板
  // 用户的真实场景：写完字直接按板子上的键，不该因为焦点没挪走就失效。
  //
  // 例外是「输入框里绝不会有原生含义」的组合：带 Alt(⌥) 的顺序位（⌃⌥5）和 F13..F20。
  // 上课时焦点大概率还停在对话输入框里（发完消息不退焦点），不认这个例外，
  // 板子键就会整排失灵 —— 而它们本来也不可能是「改文字」的意图。
  if (isTextEntryTarget(e.target) && !pointerOverCanvas() && !isPadOnlyCombo(e)) return;
  // 草稿面板不可见时别抢：在别的 Tab 上按快捷键不该偷偷改草稿
  if (!elCanvas || !elCanvas.getClientRects().length) return;

  e.preventDefault();
  e.stopPropagation();
  runScratchAction(hit.action);
  showKeyHint(hit.action, hit.combo);
}

// ========== 录制：按一下板子上的键，记下它到底发了什么 ==========
var padRecordingSlot = null;
var padRecordNote = "";
var padRecordSeq = []; // 本次录制里按住的修饰键（驱动若只发修饰键，就靠它兜底）
var padRecordTimer = 0;

// 只发修饰键的键要等这么久才认定：驱动一次发送 Ctrl+3 的两个事件间隔只有几毫秒，
// 而人手动按修饰键再按主键通常在几百毫秒内 —— 900ms 足够区分「还没按主键」和「这键只有修饰键」。
var PAD_LONE_MOD_DELAY_MS = 900;

function beginPadRecord(slot) {
  padRecordingSlot = slot;
  padRecordSeq = [];
  clearTimeout(padRecordTimer);
  padRecordTimer = 0;
  padRecordNote = "现在按一下板子上的第 " + slot + " 键（Esc 取消）";
  renderPadKeys();
}

function cancelPadRecord(note) {
  padRecordingSlot = null;
  padRecordSeq = [];
  clearTimeout(padRecordTimer);
  padRecordTimer = 0;
  padRecordNote = note || "已取消录制";
  renderPadKeys();
}

// 把组合写进当前这颗键位（同一条组合只能属于一颗键，撞了就把别的键退回「未录制」）
function applyPadBinding(combo, raw, noteSuffix) {
  const slot = padRecordingSlot;
  if (!slot || !combo) return;
  Object.keys(padBindings).forEach((s) => {
    const other = Number(s);
    if (other !== slot && padBindings[other] && padBindings[other].combo === combo) {
      padBindings[other] = { combo: "", action: padBindings[other].action };
    }
  });
  const prevAction = padBindings[slot] ? padBindings[slot].action : undefined;
  padBindings[slot] = { combo: combo, action: normalizePadAction(prevAction, slot), raw: raw };
  writePadBindings();
  padRecordingSlot = null;
  padRecordSeq = [];
  clearTimeout(padRecordTimer);
  padRecordTimer = 0;
  padRecordNote =
    "第 " + slot + " 键 = " + prettyCombo(combo) + " → " + PAD_ACTION_LABEL[padBindings[slot].action] +
    (noteSuffix || "") +
    (PAD_RISKY_COMBOS[combo]
      ? "（注意：键盘上 " + PAD_RISKY_COMBOS[combo] + " 的原有行为也会跟着改掉）"
      : "");
  renderPadKeys();
}

// 超时结算：这颗键按下后只来了修饰键，一直没等到主键 → 它本身就是一个修饰键。
// 不这么做，XP-Pen 里把 ExpressKey 配成「单个 Ctrl」的档位永远录不上（面板会一直卡在
// 「收到修饰键了」）。生效侧由 keyup 的孤立判定兜着，所以绑 Ctrl 不会毁掉 Ctrl+C。
function settleLoneModifier() {
  padRecordTimer = 0;
  if (!padRecordingSlot) return;
  const mod = padRecordSeq[padRecordSeq.length - 1];
  if (!mod) return;
  applyPadBinding(
    mod,
    { key: mod, code: "", keyCode: 0, loneModifier: true },
    "（这颗键单独发的是 " + prettyCombo(mod) + "：只在孤立按下时触发，Ctrl+C 之类照常）"
  );
}

// 返回 true = 这次 keydown 已被录制流程消费
function consumePadRecordKey(e) {
  e.preventDefault();
  e.stopPropagation();

  // Esc 取消。板子键不会映射成 Esc，所以用它当出口是安全的。
  if (String(e.key || "") === "Escape") {
    cancelPadRecord("已取消录制");
    return true;
  }

  // 修饰键按下：先别急着当成结果（Ctrl+3 会先送一条 Ctrl），记下来等主键。
  // 等不到主键就由 settleLoneModifier 认定「这颗键就是修饰键」。
  if (isModifierPress(e)) {
    padRecordSeq = comboOf(e).slice();
    clearTimeout(padRecordTimer);
    padRecordTimer = setTimeout(settleLoneModifier, PAD_LONE_MOD_DELAY_MS);
    padRecordNote =
      "收到 " + padRecordSeq.map((m) => prettyCombo(m)).join(" + ") +
      "，再按板子上的那颗键（若这颗键只发修饰键，" +
      PAD_LONE_MOD_DELAY_MS / 1000 +
      " 秒后自动采用；Esc 取消）";
    renderPadKeys();
    return true;
  }

  const t = keyTokensOf(e)[0];
  const combo = t ? comboOf(e).concat(t).join("+") : "";
  if (!combo) {
    // 认不出就别假装成功：把原始字段摊出来，用户照着回一句就能把映射补进内置表
    padRecordNote =
      "没认出这个键：key=" + (e.key || "-") +
      " code=" + (e.code || "-") +
      " keyCode=" + e.keyCode +
      "，再按一次或换一颗键（Esc 取消）";
    renderPadKeys();
    return true;
  }

  // 裸键（驱动没给修饰键）也照录 —— 录下来的目的是「先知道它是什么」，能不能用由生效阶段
  // 限流决定：裸键只在刚用过笔的那段时间响应，所以不会跟日常打字撞车。
  const bare = !e.ctrlKey && !e.metaKey && !e.altKey && !/^f\d{1,2}$/.test(t);
  applyPadBinding(
    combo,
    { key: String(e.key || ""), code: String(e.code || ""), keyCode: e.keyCode },
    bare ? "（驱动没给修饰键：只在刚用过笔时响应，日常打字不受影响）" : ""
  );
  return true;
}

// 画布上的瞬时提示：让人看得见「哪条快捷键被认成了什么动作」。
// 既是操作反馈，也是排查驱动映射的窗口 —— 按下去没弹字，就说明这个键没被认出来。
var elKeyHint = $("#scratch-keyhint");
var keyHintTimer = 0;
function showKeyHint(action, combo) {
  showKeyHintText((SCRATCH_ACTION_LABEL[action] || action) + " · " + prettyCombo(combo));
}

function showKeyHintText(text) {
  if (!elKeyHint) return;
  elKeyHint.textContent = text;
  elKeyHint.hidden = false;
  void elKeyHint.offsetWidth; // 强制回流，保证每次都能从 opacity:0 重新淡入
  elKeyHint.classList.add("show");
  clearTimeout(keyHintTimer);
  keyHintTimer = setTimeout(() => {
    elKeyHint.classList.remove("show");
    keyHintTimer = setTimeout(() => {
      elKeyHint.hidden = true;
    }, 200);
  }, 1200);
}

// 捕获阶段监听：抢在页面其它 keydown 处理之前拿到，避免被输入框 / 快捷键先吃掉
window.addEventListener("keydown", onScratchKey, true);

// ========== 数位板按键面板：录制 / 选功能 / 清除 ==========
var elPadDlg = $("#pad-keys-dialog");
var elPadBtn = $("#pad-keys-btn");
var elPadList = $("#pad-keys-list");
var elPadNote = $("#pad-keys-note");

function renderPadKeys() {
  if (!elPadList) return;
  elPadList.textContent = "";
  for (let slot = 1; slot <= 8; slot++) {
    const bound = padBindings[slot];
    const action = bound ? bound.action : PAD_SLOT_DEFAULT[slot - 1];
    const combo = bound ? bound.combo : "";

    const row = document.createElement("div");
    row.className = "pad-key-row";
    if (padRecordingSlot === slot) row.classList.add("recording");

    const name = document.createElement("span");
    name.className = "pad-key-slot";
    name.textContent = "第 " + slot + " 键";

    const sel = document.createElement("select");
    sel.className = "pad-key-action";
    sel.setAttribute("aria-label", "第 " + slot + " 键的功能");
    Object.keys(PAD_ACTION_LABEL).forEach((key) => {
      const opt = document.createElement("option");
      opt.value = key;
      opt.textContent = PAD_ACTION_LABEL[key];
      opt.selected = key === action;
      sel.appendChild(opt);
    });
    sel.addEventListener("change", () => {
      const next = normalizePadAction(sel.value, slot);
      if (next === "none") {
        // 不映射 = 这颗键交回驱动，本应用不再接管
        delete padBindings[slot];
      } else {
        // 改功能不该把录制到的原始值弄丢（它还标着「裸键 / 松开触发」）
        padBindings[slot] = { combo: combo, action: next, raw: (bound && bound.raw) || null };
      }
      writePadBindings();
      renderPadKeys();
    });

    const comboEl = document.createElement("span");
    comboEl.className = "pad-key-combo" + (combo ? " bound" : "");
    // 标出录到的组合属于哪种「弱形态」：只有修饰键、或裸字母/裸数字 —— 这两种的生效条件更窄，
    // 用户一眼就该看出自己录的是它们，而不是以为配错了。
    const loneMod = /^(ctrl|meta|alt|shift)$/.test(combo);
    comboEl.textContent = combo
      ? prettyCombo(combo) + (loneMod ? " · 松开触发" : isBarePadCombo(combo) ? " · 裸键" : "")
      : "未录制";
    const raw = bound && bound.raw;
    if (!combo) {
      comboEl.title = "点「录制」再按一下板子上的这颗键";
    } else {
      let tip = combo;
      if (raw) {
        tip += "\n原始值 key=" + (raw.key || "-") + " code=" + (raw.code || "-") + " keyCode=" + (raw.keyCode || "-");
      }
      if (loneMod) {
        tip += "\n驱动把这颗键配成了单个修饰键：按下不触发，松开时才触发（Ctrl+C 这类组合键照常）";
      }
      if (isBarePadCombo(combo)) {
        tip += "\n裸键：只在刚用过笔的 10 秒内响应，日常打字不受影响";
      }
      if (PAD_RISKY_COMBOS[combo]) {
        tip += "\n注意：键盘上 " + PAD_RISKY_COMBOS[combo] + " 的原有行为也会跟着改掉";
      }
      comboEl.title = tip;
    }

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pad-key-btn";
    const recording = padRecordingSlot === slot;
    btn.textContent = recording ? "按键中…" : combo ? "重录" : "录制";
    btn.title = recording ? "再点一下 = 取消这次录制" : "点这里，然后按一下板子上第 " + slot + " 键";
    btn.addEventListener("click", () => {
      if (padRecordingSlot === slot) {
        cancelPadRecord("已取消录制");
      } else {
        beginPadRecord(slot);
      }
    });

    row.append(name, sel, comboEl, btn);
    elPadList.appendChild(row);
  }
  if (elPadNote) elPadNote.textContent = padRecordNote;
}

// 录制中的兜底诊断：有些驱动 / 系统把 ExpressKey 配成了鼠标侧键，这种情况压根不会有
// keydown，面板会一直停在「按键中…」，看起来就像「录制不了」。收到鼠标键就当场说明白，
// 免得当成功能坏了。
window.addEventListener(
  "mousedown",
  (e) => {
    if (!padRecordingSlot || e.button < 3) return;
    padRecordNote =
      "这颗键发的是鼠标键 " + e.button + "（不是键盘事件），需要单独支持 —— 把这个数字告我就行";
    renderPadKeys();
  },
  true
);

if (elPadBtn && elPadDlg) {
  elPadBtn.addEventListener("click", () => {
    padRecordNote = "";
    renderPadKeys();
    if (typeof elPadDlg.showModal === "function") elPadDlg.showModal();
    else elPadDlg.setAttribute("open", "");
  });
  // 录制中按 Esc 是「取消这次录制」，不该顺手把面板关掉
  elPadDlg.addEventListener("cancel", (e) => {
    if (!padRecordingSlot) return;
    e.preventDefault();
    cancelPadRecord("已取消录制");
  });
  elPadDlg.addEventListener("close", () => {
    // 面板一关，录制态和「单修饰键待执行」都得清干净：不然关掉之后再按一次 Ctrl，
    // 900ms 后的结算会往一个已经不存在的录制里写东西。
    padRecordingSlot = null;
    padRecordSeq = [];
    clearTimeout(padRecordTimer);
    padRecordTimer = 0;
    padLonePending = null;
  });
}

var elPadReset = $("#pad-keys-reset");
if (elPadReset) {
  elPadReset.addEventListener("click", () => {
    padBindings = {};
    writePadBindings();
    cancelPadRecord("已清除全部录制，按键回到内置默认");
  });
}

// ========== 草稿同步到服务器 ==========
async function syncScratchToServer() {
  if (!state.sessionId) return;
  try {
    const strokeCount = state.scratchStrokes.length;
    // 先同步笔画数
    await fetch(`/api/session/${state.sessionId}/scratch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ strokes: strokeCount }),
    });
    if (strokeCount > 0) {
      // 有笔迹：同步草稿图片（白底黑字JPEG），让AI可以随时调用recognize_scratch查看
      const dataUrl = exportScratchImage();
      if (!dataUrl) return;
      await fetch(`/api/session/${state.sessionId}/scratch-image`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          image: dataUrl,
          strokes: strokeCount,
        }),
      });
    } else {
      // 画布被清空：清除服务器上的草稿图片
      await fetch(`/api/session/${state.sessionId}/scratch-image`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ image: null, strokes: 0 }),
      });
    }
  } catch {}
}

// ========== 导出草稿图片 / 上传 ==========
// 直接从矢量笔画（state.scratchStrokes）离屏重放导出白底黑字 JPEG：
//
// 为什么绝不再用 drawImage(elCanvas, ...) 从屏幕位图裁切：
//   1) 全屏放大态点「识别草稿」时，capture 阶段会先退出放大并把 state.scratchStrokes
//      缩回小窗坐标，而 elCanvas 位图要等 60ms 后的 refit() 才重绘 —— 用新包围盒去裁旧位图，
//      会把右下大半张草稿直接裁掉（线上实测 1188×526 只剩左上角四分之一）。
//   2) 拖拽面板分割条、切 Tab 隐藏、多屏切换 dpr 或全屏边缘写字时，屏幕位图可能滞后或裁边；
//      直接从 state.scratchStrokes 算包围盒并在离屏透明画布上重放（再合成白底），
//      数据源与坐标系天然自洽，永不裁切、永不模糊、且橡皮擦 destination-out 语义 100% 一致。
function exportScratchImage() {
  const strokes = state.scratchStrokes;
  if (!Array.isArray(strokes) || strokes.length === 0) return null;

  // ① 统计所有画笔墨迹的完整包围盒（矢量坐标系，不受屏幕画布尺寸或缩放瞬态限制）
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let maxHalfW = PEN_WIDTH / 2;
  for (const s of strokes) {
    if (!s || s.t === "eraser" || !Array.isArray(s.p)) continue;
    for (const p of s.p) {
      if (!p || !isFinite(p.x) || !isFinite(p.y)) continue;
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
      const hw = pointWidth(p) / 2;
      if (hw > maxHalfW) maxHalfW = hw;
    }
  }
  if (!isFinite(minX) || !isFinite(minY)) return null;

  const rawW = Math.max(1, maxX - minX);
  const rawH = Math.max(1, maxY - minY);
  // 按内容尺度留出合理留白，避免起落笔圆头贴边，也不至于全屏缩回后留白过大/过小
  const pad = Math.max(16, Math.min(36, Math.max(rawW, rawH) * 0.04)) + maxHalfW;
  const bx = minX - pad;
  const by = minY - pad;
  const srcW = rawW + pad * 2;
  const srcH = rawH + pad * 2;

  // ② 等比缩放到长边 1200~1600px：大草稿控制 token 开销，小字/缩回后的草稿放大至至少 1200px（上限 3 倍）保持手写笔迹清晰
  const MAX_EDGE = 1600;
  const MIN_EDGE = 1200;
  const long = Math.max(srcW, srcH);
  const scale = long > MAX_EDGE ? MAX_EDGE / long
              : (long < MIN_EDGE ? Math.min(MIN_EDGE / long, 3) : 1);
  const outW = Math.max(2, Math.round(srcW * scale));
  const outH = Math.max(2, Math.round(srcH * scale));

  // 先在透明离屏画布重放全部笔画（含橡皮 destination-out，只擦墨迹不破坏白纸）
  const inkCanvas = document.createElement("canvas");
  inkCanvas.width = outW;
  inkCanvas.height = outH;
  const ictx = inkCanvas.getContext("2d");
  ictx.setTransform(scale, 0, 0, scale, -bx * scale, -by * scale);
  ictx.lineCap = "round";
  ictx.lineJoin = "round";
  for (const s of strokes) drawStroke(s, ictx);

  // 再合成到纯白底，导出高清晰 JPEG
  const off = document.createElement("canvas");
  off.width = outW;
  off.height = outH;
  const octx = off.getContext("2d");
  octx.fillStyle = "#ffffff";
  octx.fillRect(0, 0, outW, outH);
  octx.drawImage(inkCanvas, 0, 0);

  return off.toDataURL("image/jpeg", 0.85);
}

// 上传草稿图片到服务器
async function uploadScratchImage() {
  if (!state.sessionId) return false;
  if (state.scratchStrokes.length === 0) {
    addSystemMsg("📝 草稿板是空的，先写点东西再识别吧。");
    return false;
  }
  const dataUrl = exportScratchImage();
  if (!dataUrl) {
    addSystemMsg("📝 画布还没准备好，请切到「做题」页看一眼再试。");
    return false;
  }
  try {
    await fetch(`/api/session/${state.sessionId}/scratch-image`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        image: dataUrl,
        strokes: state.scratchStrokes.length,
      }),
    });
    return true;
  } catch (e) {
    addErrorMsg("上传草稿图片失败: " + e.message);
    return false;
  }
}

// ========== 识别草稿（按钮 + 数位板快捷键共用）==========
function recognizeScratch() {
  if (state.turnInFlight) {
    addSystemMsg("⏳ AI正在处理中，请稍候...");
    return;
  }
  if (state.scratchStrokes.length === 0) {
    addSystemMsg("📝 草稿板是空的，先在草稿区写点东西再识别吧。");
    return;
  }
  if (state.mode === "parent") {
    addUserMsg("请分析孩子草稿上的演算过程");
    runTurn("请调用 recognize_scratch 工具识别孩子草稿板上的手写内容，告诉我孩子在草稿上写了什么算式和答案，直接分析演算过程和答案对错、定位错因，并建议我如何用提问引导孩子自己发现问题。");
    return;
  }
  addUserMsg("👁️ 请看看我草稿上写了什么");
  runTurn("请调用 recognize_scratch 工具识别我草稿板上的手写内容，告诉我我在草稿上写了什么算式和答案，帮我检查演算过程是否正确。如果发现错误，请用提问的方式引导我自己发现，不要直接告诉我正确答案。");
}

var elRecognizeBtn = $("#recognize-scratch");
if (elRecognizeBtn) {
  elRecognizeBtn.addEventListener("click", recognizeScratch);
}
