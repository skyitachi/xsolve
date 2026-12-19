// ========== 入口文件 ==========
// 共享 DOM 元素引用
var elChatInput = $("#chat-input");
var elFinalAnswer = $("#final-answer");

// ========== 模式切换（学生版 / 家长版）==========
// 统一的快捷按钮配置：学生模式 3 个，家长模式 4 个（全部使用线性 SVG 图标）
var QUICK_ACTIONS = {
  student: [
    { action: "hint", label: "给个提示", icon: "#i-bulb", prompt: "给我一个提示，但不要直接告诉我答案" },
    { action: "scratch", label: "检查草稿", icon: "#i-scan" },
    { action: "level", label: "水平测评", icon: "#i-chart", prompt: "请评估我的解题水平，并指出我哪里需要加强" },
  ],
  parent: [
    {
      action: "explain",
      label: "讲解思路",
      icon: "#i-bulb",
      prompt: "请面向家长详细讲解这道题的考查知识点、完整解题思路和标准答案，并告诉我孩子容易卡在哪里、怎么用提问一步步启发他。",
    },
    { action: "scratch", label: "分析草稿", icon: "#i-scan" },
    {
      action: "diagram",
      label: "分步画图",
      icon: "#i-pencil-ruler",
      prompt: "请调用 generate_step_diagram 工具把这道题的解题过程按步骤画出来，方便我一步步讲给孩子听。",
    },
    {
      action: "level",
      label: "孩子学情",
      icon: "#i-chart",
      prompt: "请结合孩子的历史做题记录和学习档案，评估他近期的知识掌握情况和薄弱环节，并给我具体的家庭辅导建议。",
    },
  ],
};

function renderQuickActions(mode) {
  var host = document.querySelector("#chat-quick-actions");
  if (!host) return;
  var items = QUICK_ACTIONS[mode === "parent" ? "parent" : "student"] || QUICK_ACTIONS.student;
  host.innerHTML = "";
  items.forEach(function (item) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "quick";
    btn.dataset.action = item.action;
    if (item.prompt) btn.dataset.prompt = item.prompt;
    var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "ic ic-sm");
    svg.setAttribute("viewBox", "0 0 24 24");
    var use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", item.icon);
    svg.appendChild(use);
    btn.appendChild(svg);
    btn.appendChild(document.createTextNode(item.label));
    host.appendChild(btn);
  });
}

function setModeUI(mode, opts) {
  if (mode !== "parent" && mode !== "student") mode = "student";
  state.mode = mode;
  if (!opts || opts.persist !== false) {
    if (typeof saveModeForUser === "function") saveModeForUser(mode);
    try { localStorage.setItem("ai_mode", mode); } catch (e) { /* ignore */ }
  }
  document.querySelectorAll(".mode-btn").forEach((b) => {
    const active = b.dataset.mode === mode;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", active ? "true" : "false");
  });
  const aiPanel = document.querySelector(".panel-ai");
  if (aiPanel) aiPanel.classList.toggle("mode-parent", mode === "parent");
  renderQuickActions(mode);
  const input = elChatInput || document.querySelector("#chat-input");
  if (input) {
    input.placeholder = mode === "parent"
      ? "输入想了解的解题思路、辅导话术，或直接粘贴题目截图…"
      : "问 AI 助教任何问题，或直接粘贴截图…";
  }
}

// ========== 软键盘遮挡修复 ==========
// iOS Safari 弹出软键盘时，`100dvh` 不会变（dvh 只跟随浏览器地址栏，不跟随键盘），
// 于是底部固定的 Tab 栏和聊天输入框会被键盘盖住 —— 「AI 对话」在手机上最恼人的一点。
// 用 visualViewport 算出键盘实际占了多高，写进 --kb 变量，布局据此收缩。
function setupKeyboardInset() {
  const vv = window.visualViewport;
  if (!vv) return;
  const apply = () => {
    const inset = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    document.documentElement.style.setProperty("--kb", Math.round(inset) + "px");
    // 键盘收起后帮助滚回可视区（iOS 有时会留下偏移）
    if (inset < 40) window.scrollTo(0, 0);
  };
  vv.addEventListener("resize", apply);
  vv.addEventListener("scroll", apply);
  apply();
}

// ========== 应用初始化（所有模块加载完成后调用）==========
function initApp() {
  // Canvas 尺寸初始化
  // （resize / orientationchange 的监听已在 scratch.js 注册：那边做了防抖，
  //   并且会在书写过程中跳过，避免把正在写的笔画清掉）
  resizeCanvas();
  setupKeyboardInset();

  // Markdown 初始化
  initMarked();

  // 模式 UI 初始化（真实初始模式在 boot() 拿到登录态后按账号决定）
  setModeUI(state.mode, { persist: false });

  // 模式切换按钮
  document.querySelectorAll(".mode-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const mode = btn.dataset.mode;
      if (mode === state.mode || state.turnInFlight) return;
      setModeUI(mode);
      // 切换角色：不销毁旧 session，而是加载/创建目标角色的 session
      elChatLog.innerHTML = "";
      try {
        // 先尝试恢复该角色的已有 session
        const savedSid = getSavedSessionId(mode);
        if (savedSid) {
          const restored = await restoreSession(savedSid);
          if (restored) {
            // 用 session 中记录的 currentProblemId 恢复到用户上次查看的题目
            if (restored.currentProblemId) {
              const idx = state.problems.findIndex((p) => p.id === restored.currentProblemId);
              if (idx >= 0) {
                state.idx = idx;
                renderProblem();
              }
            }
            await loadSessionHistory(restored.id);
            addSystemMsg(
              mode === "parent"
                ? "🔁 已切换到「家长版」，已恢复历史对话。"
                : "🔁 已切换到「学生版」，已恢复历史对话。",
            );
            return;
          }
        }
        // 该角色没有 session，新建
        await createSession(mode);
        addSystemMsg(
          mode === "parent"
            ? "🔁 已切换到「家长版」。你可以让我识别题目、给辅导思路、分析孩子错因；我会更主动地讲解。"
            : "🔁 已切换到「学生版」。我不会主动分析题目或给思路，只有你提问时才回答——自己先想想看吧。",
        );
      } catch (e) {
        addErrorMsg("切换角色失败: " + e.message);
      }
    });
  });

  // 发送按钮
  elChatSend.addEventListener("click", () => {
    const text = elChatInput.value.trim();
    if (!text) return;
    addUserMsg(text);
    elChatInput.value = "";
    runTurn(text);
  });

  // 停止按钮
  var elChatCancel = $("#chat-cancel");
  elChatCancel.addEventListener("click", () => {
    cancelTurn();
  });

  // Enter 发送消息；Shift+Enter 换行
  elChatInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      elChatSend.click();
    }
  });

  // 提交答案按钮
  document.querySelector("#check-answer").addEventListener("click", submitAnswer);

  // 快捷按钮（事件委托挂一次，模式切换只重渲染内部按钮，避免重复绑定）
  var elChatQuickActions = document.querySelector("#chat-quick-actions");
  if (elChatQuickActions) {
    elChatQuickActions.addEventListener("click", async (e) => {
      const btn = e.target && e.target.closest ? e.target.closest(".quick") : null;
      if (!btn || !elChatQuickActions.contains(btn)) return;
      // 移动端：点击快捷按钮后自动切到 AI Tab
      if (typeof isMobile === "function" && isMobile()) {
        switchTab("ai");
      }
      const action = btn.dataset.action;
      const prompt = btn.dataset.prompt || "";
      // 「检查草稿 / 分析草稿」：按当前模式分流触发提示词
      if (action === "scratch" || (!action && prompt.includes("检查我刚才写在草稿区"))) {
        if (state.scratchStrokes.length === 0) {
          addSystemMsg(
            state.mode === "parent"
              ? "📝 草稿板是空的，请先在草稿区写下孩子的演算过程再分析。"
              : "📝 草稿板是空的，先写点演算过程再检查吧。",
          );
          return;
        }
        if (state.turnInFlight) {
          addSystemMsg("⏳ AI正在处理中，请稍候...");
          return;
        }
        if (state.mode === "parent") {
          addUserMsg("请分析孩子草稿上的演算过程");
          runTurn("请调用 recognize_scratch 工具识别孩子草稿板上的手写内容，帮我逐步骤分析孩子的演算过程和答案是否正确、错因在哪里，并给出我可以怎么提问引导孩子订正的建议。");
        } else {
          addUserMsg("🔍 请检查我的草稿过程");
          runTurn("请调用 recognize_scratch 工具识别我草稿板上的手写内容，仔细检查我的演算过程和答案是否正确。如果有错误，请用提问的方式引导我发现问题，不要直接告诉我正确答案。");
        }
        return;
      }
      addUserMsg(prompt);
      runTurn(prompt);
    });
  }

  // 清空对话历史（保留 session ID，类似 /clear）
  document.querySelector("#btn-clear-history").addEventListener("click", async () => {
    // 连点保护：每次 clear 都会销毁并重启一个 SDK 进程，连发多次会互相踩，
    // 用户看到「已清空」后立刻发消息就可能撞上 SESSION_QUERY_DEAD。
    if (state._clearing) return;
    if (state.turnInFlight) {
      addSystemMsg("⏳ AI正在处理中，请稍候再清空。");
      return;
    }
    if (!state.sessionId) {
      addSystemMsg("⚠️ 当前没有活跃会话。");
      return;
    }
    state._clearing = true;
    try {
      AiStatus.begin("正在清空历史…");
      await clearChatHistory();
      elChatLog.innerHTML = "";
      addSystemMsg("🧹 对话历史已清空（会话保留，可继续对话）。");
      AiStatus.done();
    } catch (e) {
      addErrorMsg("清空历史失败: " + e.message);
      AiStatus.error(e.message);
    } finally {
      state._clearing = false;
    }
  });

  // 新建对话（覆盖老 session，创建新 session）
  document.querySelector("#btn-new-chat").addEventListener("click", async () => {
    if (state.turnInFlight) {
      addSystemMsg("⏳ AI正在处理中，请稍候再新建对话。");
      return;
    }
    if (!state.sessionId) {
      addSystemMsg("⚠️ 当前没有活跃会话。");
      return;
    }
    try {
      AiStatus.begin("正在新建对话…");
      await newChatOverride();
      elChatLog.innerHTML = "";
      addSystemMsg("✨ 新对话已开启（旧会话已覆盖）。");
      AiStatus.done();
    } catch (e) {
      addErrorMsg("新建对话失败: " + e.message);
      AiStatus.error(e.message);
    }
  });

  // ========== 移动端交互逻辑 ==========
  // 判断是否为移动端
  function isMobile() {
    return window.matchMedia("(max-width: 768px)").matches;
  }

  // 移动端 Tab 切换
  var mobileTabs = document.querySelectorAll(".mobile-tab");
  var tabPanels = document.querySelectorAll("[data-tab-panel]");
  var currentTab = "problem";
  var aiUnreadCount = 0;
  var aiBadge = document.querySelector("#ai-tab-badge");

  function switchTab(tabName) {
    if (!isMobile()) return;
    // 做题区隐藏时「做题」Tab 也被收起，别把用户送进一个空白面板
    if (tabName === "work" && document.documentElement.classList.contains("work-hidden")) {
      tabName = "problem";
    }
    currentTab = tabName;
    mobileTabs.forEach(function (t) {
      t.classList.toggle("active", t.dataset.tab === tabName);
    });
    tabPanels.forEach(function (p) {
      p.classList.toggle("mobile-active", p.dataset.tabPanel === tabName);
    });
    // 切换到 AI Tab 时清除未读 badge
    if (tabName === "ai") {
      aiUnreadCount = 0;
      if (aiBadge) aiBadge.hidden = true;
    }
    // 切换到做题 Tab 时重置 Canvas 尺寸（因为 display:none 的 canvas 无法正确计算尺寸）
    if (tabName === "work") {
      setTimeout(resizeCanvas, 50);
    }
  }

  mobileTabs.forEach(function (tab) {
    tab.addEventListener("click", function () {
      switchTab(tab.dataset.tab);
    });
  });

  // ========== 做题区显隐 ==========
  // 两个入口各管一头：「隐藏」在做题区标题栏，「显示」在做题区消失后才出现在
  // 题目区标题栏。首屏状态由 <head> 内联脚本提前应用，这里只负责持久化，
  // 以及恢复时重放草稿笔画（display:none 会清掉画布位图）。
  var WORK_HIDDEN_KEY = "xsolve_work_panel_hidden";
  var workRestoreBtn = document.querySelector("#show-work-panel");

  function isWorkPanelHidden() {
    return document.documentElement.classList.contains("work-hidden");
  }

  function syncWorkPanelUI(hidden) {
    document.documentElement.classList.toggle("work-hidden", hidden);
  }

  function setWorkPanelHidden(hidden) {
    var changed = isWorkPanelHidden() !== hidden;
    syncWorkPanelUI(hidden);
    try { localStorage.setItem(WORK_HIDDEN_KEY, hidden ? "1" : "0"); } catch {}
    if (!changed) return;
    if (hidden && isMobile() && currentTab === "work") {
      switchTab("problem");   // 该 Tab 会被 CSS 收起，别留在空白面板
    }
    if (!hidden) {
      // display:none → 显示后画布容器高度变了，按 state.scratchStrokes 重放位图
      setTimeout(function () { if (typeof resizeCanvas === "function") resizeCanvas(); }, 60);
      if (isMobile()) setTimeout(function () { switchTab("work"); }, 0);
    }
  }

  syncWorkPanelUI(isWorkPanelHidden());
  var collapseWorkBtn = document.querySelector("#collapse-work-panel");
  if (collapseWorkBtn) collapseWorkBtn.addEventListener("click", function () { setWorkPanelHidden(true); });
  if (workRestoreBtn) workRestoreBtn.addEventListener("click", function () { setWorkPanelHidden(false); });

  // ========== 草稿全屏专注模式 ==========
  // 无屏数位板的驱动映射只能固定到屏幕上一块矩形。把草稿区做成 fixed 全屏覆盖层，
  // 驱动工作区设成「本屏全屏」后笔尖 = 屏幕坐标，永久对齐，窗口怎么挪都不影响。
  var FOCUS_BTN = document.querySelector("#btn-focus-work");

  function isWorkFocus() {
    return document.documentElement.classList.contains("work-focus");
  }

  // 专注模式的**累积正向映射**（基准坐标 → 当前坐标，CSS 像素单位）。
  // ⚠️ 为什么不「退出时按当时尺寸重算一次等比」：等比 + 居中是**不可逆**映射
  //    （纵横比一变就有留白，回程只能按短边缩），反复进出全屏内容会越来越小、越偏。
  //    这里记住正向变换，退出时套它的**精确逆**，来回多少次都回到原位。
  // ⚠️ 也不能 x/y 各缩各的：草稿区和整屏纵横比不同，非等比会把字拉扁/抽长，
  //    视觉模型看到变形字直接读成别的（0→O、9→6 这类误读都是这么来的）。
  var focusMap = null;

  /// 用累积映射的精确逆把笔迹搬回基准坐标（退出全屏时调，必须在画布缩小之前）
  function applyInverseFocusMap() {
    if (!focusMap) return;
    var m = focusMap;
    focusMap = null;
    if (!(m.k > 0.01)) return;
    for (var i = 0; i < state.scratchStrokes.length; i++) {
      var pts = state.scratchStrokes[i].p;
      for (var j = 0; j < pts.length; j++) {
        pts[j].x = (pts[j].x - m.dx) / m.k;
        pts[j].y = (pts[j].y - m.dy) / m.k;
        if (pts[j].w) pts[j].w /= m.k;
      }
    }
  }

  function setWorkFocus(on) {
    if (isWorkFocus() === on) return;
    // 进入前必须先显示做题区，否则 fixed 覆盖层盖不住被 work-hidden 隐藏的面板
    if (on) setWorkPanelHidden(false);
    // 记录切换前的画布物理尺寸：画布一变，已有笔画存的绝对坐标就不对了
    // （小窗 600×400 → 全屏 1920×1080，不重映射的话笔迹会全挤到左上角）
    var prevW = elCanvas.width, prevH = elCanvas.height;
    if (on && !focusMap) focusMap = { k: 1, dx: 0, dy: 0 };
    document.documentElement.classList.toggle("work-focus", on);
    // 退出：先把笔迹按精确逆搬回基准坐标，并立即同步重绘缩回后的画布（避免等待 60ms 时画布与笔画错位）
    if (!on) {
      applyInverseFocusMap();
      if (typeof resizeCanvas === "function") resizeCanvas();
      if (typeof redrawScratch === "function") redrawScratch();
    }
    if (FOCUS_BTN) {
      FOCUS_BTN.title = on ? "退出放大（Esc）" : "放大草稿区（铺满窗口，按 Esc 恢复）";
      FOCUS_BTN.setAttribute("aria-label", on ? "退出放大" : "放大草稿区");
      var icon = FOCUS_BTN.querySelector("use");
      if (icon) icon.setAttribute("href", on ? "#i-collapse" : "#i-expand");
      var label = FOCUS_BTN.querySelector(".focus-work-label");
      if (label) label.textContent = on ? "退出" : "放大";
    }
    // 画布尺寸从「窗口内」变成「整屏」：先重算并重放笔画，再把坐标按比例映射到新尺寸。
    // 两次调用是为了兜住布局/字体生效的时机差异（尺寸没变时直接 return，不会重复缩放）。
    function refit() {
      if (typeof resizeCanvas === "function") resizeCanvas();
      var nw = elCanvas.width, nh = elCanvas.height;
      if (prevW < 3 || prevH < 3 || nw < 3 || nh < 3) return;
      if (nw === prevW && nh === prevH) return;
      // 只有专注期间（focusMap 存在）才搬笔迹；退出时的缩小只是画布回到原尺寸
      if (!focusMap) { prevW = nw; prevH = nh; return; }
      // 笔画坐标是 CSS 像素、画布是物理像素：比例用物理尺寸算（无量纲），
      // 偏移量除以 dpr 换回 CSS 像素再加到坐标上。
      var dpr = window.devicePixelRatio || 1;
      var k = Math.min(nw / prevW, nh / prevH);
      var ox = ((nw - prevW * k) / 2) / dpr;
      var oy = ((nh - prevH * k) / 2) / dpr;
      // ⚠️ 累积映射必须**无条件**复合（哪怕此刻还没有笔迹）：先进全屏再写字时，
      //    canvasSize 那一步已经过去了，映射没记下来，退出时的逆变换就是 k=1，
      //    全屏坐标的笔迹会留在缩小的画布外面。
      var m0 = focusMap;
      focusMap = { k: m0.k * k, dx: m0.dx * k + ox, dy: m0.dy * k + oy };
      for (var i = 0; i < state.scratchStrokes.length; i++) {
        var pts = state.scratchStrokes[i].p;
        for (var j = 0; j < pts.length; j++) {
          pts[j].x = pts[j].x * k + ox;
          pts[j].y = pts[j].y * k + oy;
          if (pts[j].w) pts[j].w *= k;
        }
      }
      prevW = nw;
      prevH = nh;
      if (typeof redrawScratch === "function") redrawScratch();
    }
    setTimeout(refit, 60);
    setTimeout(refit, 320);
  }

  if (FOCUS_BTN) FOCUS_BTN.addEventListener("click", function () { setWorkFocus(!isWorkFocus()); });

  // 工具坞里的「退出」：全屏时标题栏整条隐藏，触屏设备没有 Esc，必须留这个入口
  var EXIT_FOCUS_BTN = document.querySelector("#exit-focus-work");
  if (EXIT_FOCUS_BTN) EXIT_FOCUS_BTN.addEventListener("click", function () { setWorkFocus(false); });

  // 全屏下点「识别草稿」先退出全屏：识别结果和 AI 讲解都在右侧对话区，
  // 留在全屏里只会看见纸背，等于识别完什么都没发生。capture 阶段先跑，
  // 后面 scratch.js 自己的 bubble 处理照旧发请求，不用两边改。
  var RECOGNIZE_BTN = document.querySelector("#recognize-scratch");
  if (RECOGNIZE_BTN) {
    RECOGNIZE_BTN.addEventListener("click", function () {
      if (isWorkFocus()) setWorkFocus(false);
    }, true);
  }

  // 全屏时草稿层盖住题目层，滚轮会被画布吃掉 → 手动转发给题目滚动区。
  // 不转发的话长题目在全屏里根本滚不动（只能退出全屏去看后半段）。
  var scratchStageEl = document.querySelector(".scratch-stage");
  if (scratchStageEl) {
    scratchStageEl.addEventListener("wheel", function (e) {
      if (!isWorkFocus()) return;
      var sc = document.querySelector(".panel-problem .problem-body-scroll");
      if (!sc) return;
      // 题目已滚到两端就让浏览器处理，避免"吞掉滚轮"变成僵手感
      var atTop = sc.scrollTop <= 0 && e.deltaY < 0;
      var atBottom = sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 1 && e.deltaY > 0;
      if (atTop || atBottom) return;
      sc.scrollTop += e.deltaY;
      e.preventDefault();
    }, { passive: false });
  }


  // Esc 退出（输入框里按 Esc 不拦）
  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape" || !isWorkFocus()) return;
    var t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    e.preventDefault();
    setWorkFocus(false);
  });

  // 题目面板的上下题导航按钮（移动端专用）
  var prevBtnMobile = document.querySelector("#prev-problem-mobile");
  var nextBtnMobile = document.querySelector("#next-problem-mobile");
  if (prevBtnMobile) prevBtnMobile.addEventListener("click", function () { document.querySelector("#prev-problem").click(); });
  if (nextBtnMobile) nextBtnMobile.addEventListener("click", function () { document.querySelector("#next-problem").click(); });

  // AI 收到新消息时，如果不在 AI Tab，显示未读 badge
  // 通过 MutationObserver 监听 chat-log 的变化
  var chatLogEl = document.querySelector("#chat-log");
  if (chatLogEl) {
    var observer = new MutationObserver(function (mutations) {
      if (!isMobile()) return;
      if (currentTab !== "ai") {
        // 检查新增的消息是否是 AI 回复（msg-ai）
        for (var i = 0; i < mutations.length; i++) {
          var added = mutations[i].addedNodes;
          for (var j = 0; j < added.length; j++) {
            var node = added[j];
            if (node.classList && (node.classList.contains("msg-ai") ||
                (node.classList.contains("tool-card") && showToolCallsEnabled()))) {
              aiUnreadCount++;
              if (aiBadge) aiBadge.hidden = false;
              break;
            }
          }
        }
      }
    });
    observer.observe(chatLogEl, { childList: true });
  }

  // 初始化：如果是移动端，默认显示题目面板
  if (isMobile()) {
    switchTab("problem");
  }

  // 窗口尺寸变化时处理布局切换
  var resizeTimer;
  window.addEventListener("resize", function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      if (isMobile()) {
        switchTab(currentTab);
      } else {
        // 桌面端：清除所有 mobile-active，恢复 grid 布局
        tabPanels.forEach(function (p) { p.classList.remove("mobile-active"); });
      }
    }, 150);
  });

  // 启动：加载题库、恢复或创建会话
  (async function boot() {
    // 鉴权守卫：未登录会被重定向到 /login.html，这里直接结束初始化
    if (window.XsolveAuth) {
      const user = await XsolveAuth.ready;
      if (!user) return;
      // 按账号角色/偏好确定初始模式（家长首次登录默认进入家长模式）
      const initialMode = typeof getInitialModeForUser === "function"
        ? getInitialModeForUser(user)
        : (user.role === "parent" ? "parent" : "student");
      setModeUI(initialMode, { persist: false });
    }
    try {
      await loadProblems();
    } catch (e) {
      addErrorMsg("加载题库失败: " + e.message);
      return;
    }
    const params = new URLSearchParams(location.search);
    const startIdx = parseInt(params.get("p") || "0", 10);
    if (!isNaN(startIdx) && startIdx >= 0 && startIdx < state.problems.length) {
      state.idx = startIdx;
    }
    renderProblem();

    // 来自错题本的深链：/index.html?problemId=xxx&from=wrongbook
    // 除了把题目切过去，还必须**同步 session 的 currentProblemId** ——
    // 后端每轮注入给模型的「当前题目锚点」取自 session，不同步就会出现
    // 「学生看着新题、模型判的是旧题」。这是项目里踩过的老坑。
    async function applyProblemDeepLink() {
      const pid = params.get("problemId");
      if (!pid) return;
      const isRedo = params.get("from") === "wrongbook";
      const idx = state.problems.findIndex((p) => p.id === pid);
      if (idx < 0) {
        addSystemMsg("⚠️ 要重做的这道题已经不在题库里了。");
        return;
      }
      state.idx = idx;
      renderProblem();
      if (state.sessionId) {
        try {
          await fetch(`/api/session/${state.sessionId}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            // review 这个标记是**回流**的关键：它让后端知道这次作答发生在
            // 「主动重做错题」的语境里，因而结果可以用来推进记忆等级；
            // 没有它，重做答对只会被当成日常作答，等级永远不涨。
            body: JSON.stringify({ currentProblemId: pid, review: isRedo }),
          });
        } catch {
          /* 同步失败不阻塞做题，只是模型锚点可能滞后、本次重做不计入复习 */
        }
      }
      if (isRedo) {
        addSystemMsg("📕 来自错题本：把这道题再做一遍。先自己写，别急着看答案。");
      }
    }

    // 尝试恢复当前角色的 session（刷新页面场景）
    const modeBeforeRestore = state.mode;
    const savedSid = getSavedSessionId(state.mode);
    if (savedSid) {
      try {
        const restored = await restoreSession(savedSid);
        if (restored) {
          if (restored.mode && restored.mode !== modeBeforeRestore) {
            setModeUI(restored.mode, { persist: false });
          }
          // 用 session 中记录的 currentProblemId 恢复到用户上次查看的题目
          if (restored.currentProblemId) {
            const idx = state.problems.findIndex((p) => p.id === restored.currentProblemId);
            if (idx >= 0) {
              state.idx = idx;
              renderProblem();
            }
          }
          // 加载历史对话
          await loadSessionHistory(restored.id);
          addSystemMsg("🔄 已恢复上次对话（session 保留中）。");
          await applyProblemDeepLink();
          return;
        }
      } catch {
        // session 已失效，清除旧 ID 并新建
        saveSessionId(null, state.mode);
      }
    }

    // 新建 session
    try {
      await createSession(state.mode);
      // 以服务端返回的 data.mode 为准同步模式与 UI
      setModeUI(state.mode, { persist: false });
      addSystemMsg(
        state.mode === "parent"
          ? `👋 欢迎（家长版）！已进入「家长模式」，Claude Code session 已创建。我可以为你提供标准答案、完整解析与启发式辅导话术。`
          : `👋 欢迎（学生版）！已进入「学生模式」，Claude Code session 已创建。我不会主动给你思路，自己先想；有问题再问我。`,
      );
    } catch (e) {
      addErrorMsg("创建会话失败: " + e.message);
      return;
    }
    await applyProblemDeepLink();
  })();
}

// ========== 启动 ==========
// 使用 DOMContentLoaded 确保 <head> 中 defer 的 CDN 脚本（marked、katex）已加载完成
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initApp);
} else {
  initApp();
}
