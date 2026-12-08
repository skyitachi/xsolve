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
function drawDot(point, erase, color) {
  ctx.save();
  ctx.globalCompositeOperation = erase ? "destination-out" : "source-over";
  ctx.fillStyle = color || "#111827";
  const r = Math.max(0.5, (erase ? ERASER_WIDTH : pointWidth(point)) / 2);
  ctx.beginPath();
  ctx.arc(point.x, point.y, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function midOf(a, b) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

// 增量绘制墨迹：从 st.ctrl 起把新采样点补画上去。
// 实时书写与「尺寸变化后整笔重放」共用这一个函数 —— 保证重放出来的笔迹
// 跟写字时看到的一模一样（否则画布 resize 后笔画会突然变细/变直）。
// st = { head: false, ctrl: 0 }；done=true 表示这一笔已结束，要补收尾段。
function paintInk(stroke, st, done) {
  const pts = stroke.p;
  if (!pts || !pts.length) return;
  const erase = stroke.t === "eraser";
  const color = stroke.c || "#111827";
  const n = pts.length;
  // 笔压只作用于画笔；橡皮固定 18px，避免压力大时一下擦掉半屏
  const wOf = (p) => (erase ? ERASER_WIDTH : pointWidth(p));

  if (n === 1) {
    if (!st.head) drawDot(pts[0], erase, color);
    return;
  }

  ctx.save();
  ctx.globalCompositeOperation = erase ? "destination-out" : "source-over";
  ctx.strokeStyle = erase ? "rgba(0,0,0,1)" : color;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  // 起笔段：真实起点 → 前两点的中点
  if (!st.head) {
    ctx.lineWidth = (wOf(pts[0]) + wOf(pts[1])) / 2;
    const m = midOf(pts[0], pts[1]);
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    ctx.lineTo(m.x, m.y);
    ctx.stroke();
    st.head = true;
  }

  // 中段：上一中点 → 以当前采样点为控制点的二次贝塞尔 → 下一中点。
  // 比直接 lineTo 折线更顺，快速运笔不会出现棱角。
  for (let i = Math.max(1, st.ctrl); i <= n - 2; i++) {
    const a = midOf(pts[i - 1], pts[i]);
    const b = midOf(pts[i], pts[i + 1]);
    ctx.lineWidth = (wOf(pts[i - 1]) + 2 * wOf(pts[i]) + wOf(pts[i + 1])) / 4;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.quadraticCurveTo(pts[i].x, pts[i].y, b.x, b.y);
    ctx.stroke();
  }
  if (n - 2 > st.ctrl) st.ctrl = n - 2;

  // 收尾段：最后一个中点 → 真实终点，否则抬笔处会缺一小截
  if (done) {
    const a = midOf(pts[n - 2], pts[n - 1]);
    ctx.lineWidth = wOf(pts[n - 1]);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(pts[n - 1].x, pts[n - 1].y);
    ctx.stroke();
  }
  ctx.restore();
}

// 整笔重放（画布尺寸变化、撤销后恢复画面）
function drawStroke(stroke) {
  paintInk(stroke, { head: false, ctrl: 0 }, true);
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
    state.scratchStrokes.pop();
    redrawScratch();
    return;
  }
  // 笔画都撤完了，再撤一步就是「撤销清空」
  if (clearedSnapshot && clearedSnapshot.length) {
    state.scratchStrokes = clearedSnapshot;
    clearedSnapshot = null;
    redrawScratch();
    addSystemMsg("↩️ 已恢复清空前的草稿。");
    syncScratchToServer();
    return;
  }
  addSystemMsg("↩️ 没有可以撤销的笔画了。");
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
    tool = t;
    document
      .querySelectorAll(".tool[data-tool]")
      .forEach((b) => b.classList.toggle("active", b === btn));
  });
});

// 护眼墨水三色切换（选中色点时若正在橡皮模式，自动切回画笔）
document.querySelectorAll(".ink-dot[data-ink]").forEach((dot) => {
  dot.addEventListener("click", () => {
    inkColor = dot.dataset.ink || "#111827";
    document
      .querySelectorAll(".ink-dot[data-ink]")
      .forEach((d) => d.classList.toggle("active", d === dot));
    if (tool !== "pen") {
      tool = "pen";
      const penBtn = document.querySelector('.tool[data-tool="pen"]');
      document
        .querySelectorAll(".tool[data-tool]")
        .forEach((b) => b.classList.toggle("active", b === penBtn));
    }
  });
});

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
// 导出Canvas为白底黑字的清晰图片（JPEG压缩）
function exportScratchImage() {
  // 用**画布像素尺寸**（elCanvas.width/height），不要用 getBoundingClientRect：
  // 移动端在 AI Tab 上点「检查过程」时，「做题」面板是 display:none，
  // rect 会量到 0×0，导出就成了一张空图 —— AI 看到的是空白草稿。
  const w = elCanvas.width;
  const h = elCanvas.height;
  if (w < 2 || h < 2) return null; // 画布还没量过尺寸，宁可不发也别发空图

  // ① 墨迹包围盒：整块画布导出时空白太多，视觉模型降采样后字只剩几个像素
  //    —— 与原生端 exportImage() 的 inkBounds 裁剪同一策略（那边注释里记了
  //    「9 被读成 6」的真凶）。全屏模式下画布更大，这一步比缩放还关键。
  //    只统计画笔笔画；eraser 的点不代表有墨，算进去会把包围盒撑到全屏。
  const dpr = window.devicePixelRatio || 1;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of state.scratchStrokes) {
    if (s.t === "eraser" || !s.p) continue;
    for (const p of s.p) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  let sx = 0, sy = 0, sw = w, sh = h;
  if (isFinite(minX) && maxX > minX && maxY > minY) {
    // 笔画坐标是 CSS 像素，画布是物理像素 —— 用 dpr 换算（与 resizeCanvas 一致）
    const pad = 28 * dpr; // 留半个字高的边，否则起笔/落笔的圆头会被切掉
    const ex = Math.min(w, maxX * dpr + pad);
    const ey = Math.min(h, maxY * dpr + pad);
    const bx = Math.max(0, minX * dpr - pad);
    const by = Math.max(0, minY * dpr - pad);
    if (ex - bx > 8 && ey - by > 8) { sx = bx; sy = by; sw = ex - bx; sh = ey - by; }
  }

  // ② 等比缩放到长边 1600：全屏画布可能是 3840×2160（整屏 × dpr），原尺寸 JPEG
  //    动辄几 MB，白烧 vision token；长边 1600 足够看清手写细节。
  //    ⚠️ 小字草稿要**放大**，不能只缩不放：只写了两三个小字时包围盒可能才 200pt 宽，
  //    按 1:1 导出后长边只有几百像素，模型降采样后字糊成一团 —— 这也是「识别错」的来源之一。
  //    上限放大 3 倍（与原生端 exportImage 的 1.5×scale 同量级），免得一个小点糊成大团。
  const MAX_EDGE = 1600;
  const MIN_EDGE = 900;
  const long = Math.max(sw, sh);
  const scale = long > MAX_EDGE ? MAX_EDGE / long
              : (long < MIN_EDGE ? Math.min(MIN_EDGE / long, 3) : 1);
  const outW = Math.max(2, Math.round(sw * scale));
  const outH = Math.max(2, Math.round(sh * scale));

  const off = document.createElement("canvas");
  off.width = outW;
  off.height = outH;
  const octx = off.getContext("2d");
  octx.fillStyle = "#ffffff";
  octx.fillRect(0, 0, outW, outH);
  // 裁剪 + 等比缩放一步完成（不拉伸）：目标宽高按同一 scale 取整
  octx.drawImage(elCanvas, sx, sy, sw, sh, 0, 0, outW, outH);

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

// ========== 识别草稿按钮 ==========
var elRecognizeBtn = $("#recognize-scratch");
if (elRecognizeBtn) {
  elRecognizeBtn.addEventListener("click", async () => {
    if (state.turnInFlight) {
      addSystemMsg("⏳ AI正在处理中，请稍候...");
      return;
    }
    if (state.scratchStrokes.length === 0) {
      addSystemMsg("📝 草稿板是空的，先在草稿区写点东西再识别吧。");
      return;
    }
    addUserMsg("👁️ 请看看我草稿上写了什么");
    runTurn("请调用 recognize_scratch 工具识别我草稿板上的手写内容，告诉我我在草稿上写了什么算式和答案，帮我检查演算过程是否正确。如果发现错误，请用提问的方式引导我自己发现，不要直接告诉我正确答案。");
  });
}
