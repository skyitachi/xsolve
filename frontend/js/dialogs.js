// ========== 弹窗系统 ==========

// ========== AI 出题确认弹窗 ==========
var elProposalDialog = $("#proposal-dialog");
var elProposalText = $("#proposal-text");
var elProposalTopic = $("#proposal-topic");
var elProposalHints = $("#proposal-hints");
var elProposalFigure = $("#proposal-figure");
var pendingProposal = null;

// 单题弹窗关闭（accept / cancel / ESC 都会触发 close 事件）→ 若还有缓冲的题则继续弹
elProposalDialog.addEventListener("close", onDialogClosed);

function showProposalDialog(problem) {
  pendingProposal = problem;
  elProposalTopic.textContent = problem.topic || "新题";
  elProposalText.classList.add("md-content");
  elProposalText.innerHTML = renderMarkdown(problem.text || "", { escape: false });
  renderMathInMsg(elProposalText);
  elProposalFigure.innerHTML = "";
  if (problem.figureImage) {
    renderImageFigure(problem.figureImage, elProposalFigure);
  } else if (problem.figure) {
    renderFigure(problem.figure, elProposalFigure);
  }
  elProposalHints.innerHTML = "";
  (problem.hints || []).forEach((h) => {
    const li = document.createElement("li");
    li.innerHTML = renderMarkdown(h, { escape: false });
    elProposalHints.appendChild(li);
    renderMathInMsg(li);
  });
  elProposalDialog.showModal();
}

$("#proposal-accept").addEventListener("click", async (e) => {
  e.preventDefault();
  if (!pendingProposal) {
    elProposalDialog.close();
    return;
  }
  const p = pendingProposal;
  // 插入到 state.problems 末尾，并切换
  state.problems.push(p);
  state.idx = state.problems.length - 1;
  renderProblem();
  addSystemMsg(`🎯 已替换为 AI 出的新题：${p.topic}`);
  elProposalDialog.close();
  try {
    await fetch(`/api/session/${state.sessionId}/proposal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "accept", problem_id: p.id }),
    });
  } catch {}
  pendingProposal = null;
});

$("#proposal-cancel").addEventListener("click", async (e) => {
  e.preventDefault();
  const id = pendingProposal && pendingProposal.id;
  elProposalDialog.close();
  pendingProposal = null;
  addSystemMsg("已取消 AI 出的新题。");
  if (id) {
    try {
      await fetch(`/api/session/${state.sessionId}/proposal`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "cancel", problem_id: id }),
      });
    } catch {}
  }
});

// ========== 批量出题确认（文档/试卷识别出多道题，一次性勾选确认）==========
var elBatchDialog = $("#batch-proposal-dialog");
var elBatchList = $("#batch-proposal-list");
var elBatchCount = $("#batch-count");

// 批量弹窗关闭 → 若还有缓冲的题则继续弹
elBatchDialog.addEventListener("close", onDialogClosed);
// 缓冲池：SSE 流中连续收到的出题提议先攒在这里，防抖后再一次性弹批量列表
var pendingBatch = [];
var batchFlushTimer = null;
// 防抖延迟：正常由 SSE 流结束的 done 事件统一 flush，这里只作流卡住时的兜底。
// 关键不变量（防刷屏）：同一时刻最多只开一个出题弹窗。新题到达时若已有弹窗在显示，
// 一律累积进缓冲池，不替换、不再弹；等弹窗关闭后再弹剩余缓冲。
var BATCH_FLUSH_DELAY = 15000; // ms
var dialogOpen = false; // 单题弹窗或批量弹窗是否正在显示

// 收到一条 problem_proposed：攒进缓冲池，启动/重置防抖定时器
function bufferProposal(problem) {
  // 去重（同 id 不重复入池）
  if (pendingBatch.some((p) => p.id === problem.id)) return;
  pendingBatch.push(problem);
  if (batchFlushTimer) clearTimeout(batchFlushTimer);
  batchFlushTimer = setTimeout(flushBatch, BATCH_FLUSH_DELAY);
}

// 清空缓冲池（turn 被取消/出错时，未确认的提议作废）
function clearBatch() {
  if (batchFlushTimer) { clearTimeout(batchFlushTimer); batchFlushTimer = null; }
  pendingBatch = [];
}

// 强制弹出批量列表（SSE 流结束时调用，或防抖到点）。
// 若已有弹窗在显示，则只保留缓冲不弹，等弹窗关闭后再触发。
function flushBatch() {
  if (batchFlushTimer) { clearTimeout(batchFlushTimer); batchFlushTimer = null; }
  if (!pendingBatch.length) return;
  // 关键守卫：已有弹窗开着 → 不替换、不重复弹，题目留在缓冲池等关闭后再处理
  if (dialogOpen) return;
  const items = pendingBatch;
  pendingBatch = [];
  dialogOpen = true;
  // 只有一道题时，走原来的单题弹窗（体验一致，避免过度设计）
  if (items.length === 1) {
    showProposalDialog(items[0]);
    return;
  }
  showBatchDialog(items);
}

// 弹窗关闭后：若有缓冲中待弹出的题，继续弹出（递归到缓冲清空或用户再次操作）
function onDialogClosed() {
  dialogOpen = false;
  if (pendingBatch.length) {
    flushBatch();
  }
}

// 渲染并弹出批量确认列表
function showBatchDialog(problems) {
  elBatchCount.textContent = problems.length;
  elBatchList.innerHTML = "";
  problems.forEach((p, i) => {
    const item = document.createElement("label");
    item.className = "batch-proposal-item";
    item.dataset.id = p.id;

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = true;
    cb.dataset.id = p.id;

    const body = document.createElement("div");
    body.className = "batch-proposal-body";

    const head = document.createElement("div");
    head.className = "batch-proposal-head";
    const idx = document.createElement("span");
    idx.className = "batch-proposal-idx";
    idx.textContent = `第 ${i + 1} 题`;
    const tag = document.createElement("span");
    tag.className = "tag";
    tag.textContent = p.topic || "新题";
    head.appendChild(idx);
    head.appendChild(tag);

    const text = document.createElement("div");
    text.className = "batch-proposal-text md-content";
    text.innerHTML = renderMarkdown(p.text || "", { escape: false });

    body.appendChild(head);
    body.appendChild(text);

    const figure = document.createElement("div");
    figure.className = "batch-proposal-figure";
    if (p.figureImage) {
      renderImageFigure(p.figureImage, figure);
    } else if (p.figure) {
      renderFigure(p.figure, figure);
    }

    item.appendChild(cb);
    item.appendChild(body);
    item.appendChild(figure);
    elBatchList.appendChild(item);

    // 点整行切换勾选
    item.addEventListener("click", (e) => {
      if (e.target === cb) return;
      cb.checked = !cb.checked;
      item.classList.toggle("unchecked", !cb.checked);
    });
    cb.addEventListener("change", () => {
      item.classList.toggle("unchecked", !cb.checked);
    });
  });
  // 逐个渲染数学公式
  elBatchList.querySelectorAll(".batch-proposal-text").forEach((el) => renderMathInMsg(el));
  elBatchDialog.showModal();
}

$("#batch-proposal-accept").addEventListener("click", async (e) => {
  e.preventDefault();
  const checkedIds = [];
  elBatchList.querySelectorAll(".batch-proposal-item").forEach((item) => {
    const cb = item.querySelector('input[type="checkbox"]');
    if (cb && cb.checked) checkedIds.push(cb.dataset.id);
  });
  elBatchDialog.close();
  if (!checkedIds.length) {
    addSystemMsg("未勾选任何题目，已取消。");
    return;
  }
  // 从当前会话已收到的提议里取对应题目（pendingBatch 已清空，需从 state 或事件缓存找）
  // 说明：勾选的题目数据在 showBatchDialog 渲染时已挂在 item 上，这里用全局缓存恢复
  try {
    const resp = await fetch(`/api/session/${state.sessionId}/proposal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "accept", problem_ids: checkedIds }),
    });
    const data = await resp.json().catch(() => ({}));
    const n = data.accepted || checkedIds.length;
    addSystemMsg(`✅ 已批量加入 ${n} 道题到题库。`);
    // 刷新题库列表并定位到最后一道
    await refreshProblemsAfterChange(checkedIds[checkedIds.length - 1], null);
  } catch {
    addErrorMsg("批量加入题库失败，请重试。");
  }
});

$("#batch-proposal-cancel").addEventListener("click", (e) => {
  e.preventDefault();
  elBatchDialog.close();
  addSystemMsg("已取消批量出题。");
});

// ========== 统一删除确认弹窗（手动删除 + AI请求删除共用）==========
var elDeleteDialog = $("#delete-dialog");
var elDeleteTopic = $("#delete-topic");
var elDeleteText = $("#delete-text");
var elDeleteMsg = $("#delete-msg");
var pendingDelete = null; // { id, topic, preview, source: 'manual'|'ai' }

function showDeleteDialog(problem, source) {
  pendingDelete = {
    id: problem.id,
    topic: problem.topic || "题目",
    preview: problem.preview || (problem.text || "").slice(0, 200),
    source: source || "manual",
  };
  elDeleteTopic.textContent = pendingDelete.topic;
  // 正确渲染markdown和公式
  elDeleteText.classList.add("md-content");
  elDeleteText.innerHTML = renderMarkdown(problem.text || pendingDelete.preview, { escape: false });
  renderMathInMsg(elDeleteText);
  elDeleteMsg.textContent =
    source === "ai"
      ? "AI 助教请求删除这道题，删除后无法恢复。"
      : "删除后无法恢复，确定要删除这道题吗？";
  elDeleteDialog.showModal();
}

async function executeDelete(id) {
  try {
    const resp = await fetch("/api/problem/" + encodeURIComponent(id), { method: "DELETE" });
    if (!resp.ok) {
      // 后端会给出人话理由（如「预置题目只有管理员可以删除」），别再直接抛 "HTTP 403"
      const data = await resp.json().catch(() => ({}));
      throw new Error(data.error || "HTTP " + resp.status);
    }
    const data = await resp.json().catch(() => ({}));
    await loadProblems();
    addSystemMsg(`🗑️ 已删除题目。`);
    if (!state.problems.length) {
      addSystemMsg("题库已空。可以让 AI 出一道新题。");
      state.idx = 0;
    } else {
      const wantId = data.current_problem_id || (state.problems[0] && state.problems[0].id);
      const found = state.problems.findIndex((pp) => pp.id === wantId);
      state.idx = found >= 0 ? found : 0;
    }
    renderProblem();
    return true;
  } catch (err) {
    addErrorMsg("删除失败: " + err.message);
    return false;
  }
}

$("#delete-accept").addEventListener("click", async (e) => {
  e.preventDefault();
  if (!pendingDelete) {
    elDeleteDialog.close();
    return;
  }
  const del = pendingDelete;
  elDeleteDialog.close();
  pendingDelete = null;
  const ok = await executeDelete(del.id);
  // 通知后端学生的决定（AI请求删除的场景需要）
  if (del.source === "ai" && state.sessionId) {
    try {
      await fetch(`/api/session/${state.sessionId}/delete-confirm`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: ok ? "accept" : "cancel", problem_id: del.id }),
      });
    } catch {}
  }
});

$("#delete-cancel").addEventListener("click", async (e) => {
  e.preventDefault();
  const del = pendingDelete;
  elDeleteDialog.close();
  pendingDelete = null;
  if (del && del.source === "ai") {
    addSystemMsg("已取消删除操作。");
    if (state.sessionId) {
      try {
        await fetch(`/api/session/${state.sessionId}/delete-confirm`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "cancel", problem_id: del.id }),
        });
      } catch {}
    }
  }
});

// ========== 手动输入题目弹窗 ==========
var elManualInputDialog = $("#manual-input-dialog");
var elManualInputText = $("#manual-input-text");

function openManualInputDialog() {
  elManualInputText.value = "";
  elManualInputDialog.showModal();
  setTimeout(() => elManualInputText.focus(), 100);
}
$("#manual-input-btn").addEventListener("click", openManualInputDialog);
document.querySelectorAll("[data-open-manual]").forEach((btn) => {
  btn.addEventListener("click", openManualInputDialog);
});

$("#manual-input-cancel").addEventListener("click", (e) => {
  e.preventDefault();
  elManualInputDialog.close();
});

$("#manual-input-submit").addEventListener("click", async (e) => {
  e.preventDefault();
  if (isRecording) {
    showVoiceStatus("⏹️ 正在停止录音...");
    await stopRecording();
  }
  const text = elManualInputText.value.trim();
  if (!text && !recordedAudioBase64) {
    alert("请输入题目内容或先录音");
    return;
  }
  elManualInputDialog.close();
  const hasAudio = !!recordedAudioBase64;
  let prompt;
  if (hasAudio) {
    prompt = `这是我语音输入的一道数学题，${text ? "同时附上了语音转文字的参考文本：\n\n" + text + "\n\n" : ""}请你仔细听录音，准确理解题面内容（如果参考文本有误，以录音为准；公式用 $...$ 表示），判断主题类型，然后调用 propose_problem 工具向我提议这道新题。注意：你只需识别题目并出题，不要在对话里解答题目或给出答案/解题步骤；答案和提示作为 propose_problem 的参数提交即可。你不必自己切换题目；propose_problem 会弹窗让我确认是否替换当前题。`;
    addUserMsg("（语音输入题目）\n" + (text || "（见录音）"));
  } else {
    prompt = `这是我手动输入的一道题，请仔细理解题面（公式用 $...$ 表示），判断主题类型，然后调用 propose_problem 工具向我提议这道新题。题面如下：\n\n${text}\n\n注意：你只需识别题目并出题，不要在对话里解答题目或给出答案/解题步骤；答案和提示作为 propose_problem 的参数提交即可。你不必自己切换题目；propose_problem 会弹窗让我确认是否替换当前题。`;
    addUserMsg("（手动输入题目）\n" + text);
  }
  const opts = {};
  if (hasAudio) {
    opts.audio = {
      mediaType: recordedAudioMimeType,
      data: recordedAudioBase64,
    };
  }
  runTurn(prompt, opts);
  clearRecordedAudio();
});

elManualInputText.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    $("#manual-input-submit").click();
  }
});

// ========== 设置弹窗 ==========
var elSettingsDialog = $("#settings-dialog");
var elToggleToolCalls = $("#toggle-tool-calls");

function syncToolCallsToggle() {
  if (elToggleToolCalls) elToggleToolCalls.checked = showToolCallsEnabled();
}

if (elToggleToolCalls) {
  syncToolCallsToggle();
  elToggleToolCalls.addEventListener("change", () => {
    setShowToolCallsEnabled(elToggleToolCalls.checked);
  });
}

$("#settings-btn").addEventListener("click", () => {
  syncToolCallsToggle();
  elSettingsDialog.showModal();
});
