/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.10 + 《完善与调整 v0.4》皮套渲染层：
// 立绘/动作播放与 alpha mask 预烘焙、气泡队列与折叠摘要、对话框与历史、手势识别、设置应用。
// 不碰模型和记忆；所有会话内容来自宿主。
"use strict";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const MAX_ORDINARY_QUEUE = 5;
const HISTORY_PAGE_SIZE = 20;
const HISTORY_TIMEOUT_MS = 2000;
const TOUCH_COOLDOWN_MS = 8000;
const DIALOG_MIN_W = 420;
const DIALOG_MIN_H = 260;
const el = {};

let settings = window.PetSettings.normalizeSettings(null);
let packInfo = null;
let doubleClickWindowMs = 250;
let connected = false;
let stateKnown = false;

// 动作与渲染
let idleActionId = null;
let walkLeftId = null;
let walkRightId = null;
const actionImages = new Map();
let currentAction = null; // { id, name, category, image, sheet, loop, temp, startedAt, onDone }
let actionRaf = null;
let lastDrawnKey = "";
const maskCache = new Map();
const sentMaskKeys = new Set();
let bakeCanvas = null;
let bakeCtx = null;

// 气泡
let current = null;
let ordinaryQueue = [];
let finalBatches = [];
let latestReplySeq = null;
let timerId = null;
let timerStartedAt = 0;
let remainingMs = 0;
let guardSnapshot = { busy: false, size: 0, highest: 0, priorities: {} };

// 对话框
let dialogOpen = false;
let dialogTarget = null;
let emptyBindArmed = false;
let fatalDisabled = false;
let dialogW = DIALOG_MIN_W;
let dialogH = DIALOG_MIN_H;
let draft = "";
let inputFocused = false;
let statusTimer = null;
let resizing = null;
let moving = null; // 拖标题栏移动对话框：{ startX, startY, x, y }（屏幕坐标）
let windowOrigin = { x: 0, y: 0 }; // 最近一次 layout.window 的屏幕坐标（算对话框屏幕坐标用）
let dialogWorkArea = null; // 主进程下发的当前屏工作区（拉伸上限与 computeLayout 用同一份）

// 菜单 / 手势 / 溜达
let menuOpen = false;
let suppressClickUntil = 0;
let dragging = false;
let lastTouchAt = -Infinity;
let recognizer = null;
let gestureTimer = null;
let walking = false;
let peeking = false;
let peekSide = null;

// 历史
const history = {
  items: [],
  hasMore: false,
  nextBefore: null,
  loading: false,
  inFlight: null, // { reqId, mode, timer }
  reqCounter: 0,
  loadedFor: null,
};

function graphemes(text) {
  const list = [];
  for (const part of segmenter.segment(String(text || ""))) list.push(part.segment);
  return list;
}

function graphemeCount(text) {
  let count = 0;
  for (const _part of segmenter.segment(String(text || ""))) count++;
  return count;
}

function log(text) {
  try { window.pet.log(text); } catch { /* 主进程已关闭 */ }
}

function sendSaid(seq, ok, code) {
  if (!seq) return;
  try { window.pet.said({ seq, ok, code }); } catch { /* 忽略 */ }
}

function setStatus(text, tone = "info", hideAfter = 0) {
  if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
  el.status.textContent = text || "";
  el.status.dataset.tone = tone || "info";
  if (hideAfter > 0) {
    statusTimer = setTimeout(() => {
      if (el.status.textContent === (text || "")) el.status.textContent = "";
      statusTimer = null;
    }, hideAfter);
  }
}

// ---------- 布局与测量 ----------

function applyLayout(layout) {
  if (!layout) return;
  if (layout.window) {
    windowOrigin = { x: Math.round(Number(layout.window.x) || 0), y: Math.round(Number(layout.window.y) || 0) };
  }
  if (layout.workArea) dialogWorkArea = layout.workArea;
  const wasPeeking = peeking;
  peeking = !!(layout.peek && layout.peek.side);
  peekSide = peeking ? layout.peek.side : null;
  if (layout.sprite) {
    el.pet.style.left = `${layout.sprite.x}px`;
    el.pet.style.top = `${layout.sprite.y}px`;
    el.pet.style.width = `${layout.sprite.width}px`;
    el.pet.style.height = `${layout.sprite.height}px`;
  }
  el.pet.style.transform = peeking && layout.peek.mirror ? "scaleX(-1)" : "";
  if (peeking) {
    const want = peekActionFor(peekSide);
    if (want) {
      if (currentAction?.id !== want) void playAction(want, { loop: true });
    } else if (wasPeeking) {
      playIdle();
    }
  } else if (wasPeeking) {
    playIdle();
  }
  if (layout.bubble) {
    el.bubble.style.left = `${layout.bubble.x}px`;
    el.bubble.style.top = `${layout.bubble.y}px`;
  }
  if (layout.summary) {
    el.summary.style.left = `${layout.summary.x}px`;
    el.summary.style.top = `${layout.summary.y}px`;
  }
  if (layout.dialog) {
    el.dialog.style.left = `${layout.dialog.x}px`;
    el.dialog.style.top = `${layout.dialog.y}px`;
    el.dialog.style.width = `${layout.dialog.width}px`;
    el.dialog.style.height = `${layout.dialog.height}px`;
    // 主进程夹回后的真实尺寸同步回本地，避免拉伸到边界后 dialogW/H 仍是旧值、下次拖动跳变。
    dialogW = Math.round(Number(layout.dialog.width) || dialogW);
    dialogH = Math.round(Number(layout.dialog.height) || dialogH);
    scheduleHistoryOverflow();
  }
}

function measureAndSend() {
  let bubble = null;
  let summary = null;
  if (!el.bubble.hidden) {
    const rect = el.bubble.getBoundingClientRect();
    bubble = { w: Math.max(1, Math.ceil(rect.width)), h: Math.max(1, Math.ceil(rect.height)) };
  }
  if (!el.summary.hidden) {
    const rect = el.summary.getBoundingClientRect();
    summary = { w: Math.max(1, Math.ceil(rect.width)), h: Math.max(1, Math.ceil(rect.height)) };
  }
  try {
    window.pet.measure({
      bubble,
      summary,
      dialog: dialogOpen ? { w: dialogW, h: dialogH } : null,
    });
  } catch { /* 主进程已关闭 */ }
}

function summaryText(text) {
  const chars = graphemes(text);
  return chars.slice(0, 20).join("") + "…";
}

function renderBubbleState() {
  const showBubble = !!current && !dialogOpen;
  const showSummary = !!current && dialogOpen;
  if (showBubble) {
    el.bubbleText.textContent = current.payload?.text || "";
    el.bubble.hidden = false;
    el.summary.hidden = true;
  } else if (showSummary) {
    el.summary.textContent = summaryText(current.payload?.text || "");
    el.summary.hidden = false;
    el.bubble.hidden = true;
  } else {
    el.bubble.hidden = true;
    el.summary.hidden = true;
  }
}

// ---------- 气泡队列与计时 ----------

function dwellMsFor(message) {
  const payload = message?.payload || {};
  if (typeof payload.dwellMs === "number" && Number.isFinite(payload.dwellMs) && payload.dwellMs > 0) {
    return payload.dwellMs;
  }
  const chars = graphemeCount(payload.text || "");
  const factor = typeof settings.dwellMultiplier === "number" ? settings.dwellMultiplier : 1;
  const seconds = Math.min(12, Math.max(2.5, (1 + chars * 0.12) * factor));
  return seconds * 1000;
}

function shouldPauseTimer() {
  return inputFocused || draft.trim().length > 0;
}

function startTimer() {
  if (!current || timerId || remainingMs <= 0 || shouldPauseTimer()) return;
  timerStartedAt = performance.now();
  timerId = setTimeout(onTimer, Math.max(1, remainingMs));
}

function pauseTimer() {
  if (!timerId) return;
  clearTimeout(timerId);
  timerId = null;
  remainingMs -= performance.now() - timerStartedAt;
  if (remainingMs < 0) remainingMs = 0;
  timerStartedAt = 0;
}

function clearTimer() {
  if (timerId) clearTimeout(timerId);
  timerId = null;
  timerStartedAt = 0;
  remainingMs = 0;
}

function onTimer() {
  timerId = null;
  if (!current) return;
  if (shouldPauseTimer()) return;
  finishCurrent();
}

function syncTimer() {
  if (!current) return;
  if (shouldPauseTimer()) pauseTimer();
  else startTimer();
}

function resetTimerForCurrent() {
  if (timerId) clearTimeout(timerId);
  timerId = null;
  timerStartedAt = 0;
  remainingMs = current ? dwellMsFor(current) : 0;
  if (current && !shouldPauseTimer()) startTimer();
}

function showBubble(message) {
  current = message;
  const isReaction = message.payload?.kind === "reaction";
  // 反应气泡不参与回话链路，不写会话历史、不作为对话框的回复目标。
  if (!isReaction) latestReplySeq = message.seq;
  // 空绑定例外：对话框打开时锁定为空，允许被第一个到达的有效气泡自动绑定一次。
  if (!isReaction && dialogOpen && dialogTarget === null && emptyBindArmed) {
    dialogTarget = message.seq;
    emptyBindArmed = false;
    fatalDisabled = false;
    resetHistory();
    loadHistoryFirst();
    updateInputState();
    focusInput();
  }
  setStatus("", "info", 0);
  renderBubbleState();
  measureAndSend();
  resetTimerForCurrent();
  sendSaid(message.seq, true, "ok");
}

function finishCurrent() {
  if (!current) return;
  const done = current;
  current = null;
  clearTimer();
  renderBubbleState();
  measureAndSend();
  const kind = done.payload?.kind;
  if (kind === "reaction" || kind === "final") {
    // final 批次可能分段：直到同批次不再有待播分段才释放占用。
    const batchId = done.payload?.batchId;
    const pendingBatch = kind === "final" && batchId
      && finalBatches.some((batch) => batch.batchId === batchId);
    if (!pendingBatch) {
      try { window.pet.bubbleDone({ seq: done.seq, kind, batchId }); } catch { /* 主进程已关闭 */ }
    }
  }
  tryShowNext();
}

function addFinalSegment(message) {
  const payload = message.payload || {};
  const batchId = typeof payload.batchId === "string" ? payload.batchId : "";
  const total = Number(payload.total);
  const index = Number(payload.index);
  if (!batchId || !Number.isInteger(total) || total < 1 || !Number.isInteger(index) || index < 1 || index > total) return false;
  let batch = finalBatches.find((item) => item.batchId === batchId);
  if (!batch) {
    batch = { batchId, total, nextIndex: 1, segments: new Map() };
    finalBatches.push(batch);
  }
  if (batch.total !== total) return false;
  if (!batch.segments.has(index)) batch.segments.set(index, message);
  return true;
}

function dropOrdinaryPending() {
  if (!ordinaryQueue.length) return;
  const dropped = ordinaryQueue;
  ordinaryQueue = [];
  for (const item of dropped) sendSaid(item.seq, false, "queue_full");
}

function tryShowNext() {
  if (current) return;
  while (finalBatches.length) {
    const batch = finalBatches[0];
    if (batch.nextIndex > batch.total) { finalBatches.shift(); continue; }
    const message = batch.segments.get(batch.nextIndex);
    if (!message) return; // 最终回答优先；等这一条到达前不弹普通气泡
    batch.segments.delete(batch.nextIndex);
    batch.nextIndex++;
    const finished = batch.nextIndex > batch.total;
    showBubble(message);
    if (finished) {
      const index = finalBatches.indexOf(batch);
      if (index >= 0) finalBatches.splice(index, 1);
    }
    return;
  }
  if (ordinaryQueue.length) {
    showBubble(ordinaryQueue.shift());
  }
}

function onSay(message) {
  if (!message || message.type !== "say" || typeof message.seq !== "string" || !message.seq) return;
  const payload = message.payload || {};
  if (payload.kind === "final") {
    if (addFinalSegment(message)) dropOrdinaryPending();
    tryShowNext();
    return;
  }
  if (payload.kind === "reaction" && guardSnapshot.highest >= window.PetTaskGuard.PRIORITY.final) {
    sendSaid(message.seq, false, "busy");
    return;
  }
  ordinaryQueue.push(message);
  while (ordinaryQueue.length > MAX_ORDINARY_QUEUE) {
    const dropped = ordinaryQueue.shift();
    if (dropped) sendSaid(dropped.seq, false, "queue_full");
  }
  tryShowNext();
}

// ---------- 动作播放与 alpha mask ----------

function setupPack(info) {
  packInfo = info || { id: "dsh1", actions: [] };
  idleActionId = packInfo.idleAnimationId || packInfo.actions?.[0]?.id || null;
  walkLeftId = packInfo.walkLeft || packInfo.walkRight || null;
  walkRightId = packInfo.walkRight || packInfo.walkLeft || null;
}

async function loadActionImage(actionId) {
  if (!actionId) return null;
  if (actionImages.has(actionId)) return actionImages.get(actionId);
  let payload = null;
  try { payload = await window.pet.loadAction(actionId); } catch { payload = null; }
  if (!payload || !payload.dataUrl) return null;
  const image = new Image();
  await new Promise((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(Error("动作图片加载失败"));
    image.src = payload.dataUrl;
  }).catch(() => null);
  if (!image.complete || !image.naturalWidth) return null;
  const sheet = payload.spritesheet;
  if (!sheet || !sheet.frameWidth || !sheet.frameHeight || !sheet.columns || !sheet.frameCount) return null;
  const asset = { id: payload.id, name: payload.name, category: payload.category, image, sheet };
  if (actionImages.size >= 6) actionImages.delete(actionImages.keys().next().value);
  actionImages.set(actionId, asset);
  return asset;
}

function ensureActionLoop() {
  if (actionRaf) return;
  actionRaf = requestAnimationFrame(actionTick);
}

function actionTick(now) {
  actionRaf = null;
  const action = currentAction;
  if (!action) return;
  const sheet = action.sheet;
  const frameDuration = 1000 / (sheet.fps || 12);
  // rAF 时间戳可能略早于 playAction 里的 performance.now()，必须夹到 0，避免 -1 帧画出空帧与错误 mask。
  let index = Math.max(0, Math.floor((now - action.startedAt) / frameDuration));
  if (!action.loop) {
    if (index >= sheet.frameCount) {
      index = sheet.frameCount - 1;
      drawFrame(action, index);
      const done = action.onDone;
      if (done && currentAction === action) done(action);
      if (currentAction) ensureActionLoop();
      return;
    }
  } else {
    index = index % sheet.frameCount;
  }
  drawFrame(action, index);
  actionRaf = requestAnimationFrame(actionTick);
}

function drawFrame(action, frameIndex) {
  const sheet = action.sheet;
  const canvas = el.sprite;
  if (canvas.width !== sheet.frameWidth || canvas.height !== sheet.frameHeight) {
    canvas.width = sheet.frameWidth;
    canvas.height = sheet.frameHeight;
  }
  const column = frameIndex % sheet.columns;
  const row = Math.floor(frameIndex / sheet.columns);
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, sheet.frameWidth, sheet.frameHeight);
  ctx.drawImage(
    action.image,
    column * sheet.frameWidth, row * sheet.frameHeight,
    sheet.frameWidth, sheet.frameHeight,
    0, 0, sheet.frameWidth, sheet.frameHeight,
  );
  if (el.sprite.hidden) {
    el.sprite.hidden = false;
    el.avatar.hidden = true;
  }
  const key = `${action.id}:${frameIndex}`;
  if (key === lastDrawnKey) return;
  lastDrawnKey = key;
  if (sentMaskKeys.has(key)) {
    // 同一帧的 mask 之前已发送；重发一次当前帧状态即可（主进程只保留当前帧）。
  }
  const bits = bakeMask(action, frameIndex);
  if (!bits) return;
  sentMaskKeys.add(key);
  try {
    window.pet.spriteState({
      actionId: action.id, frameIndex,
      width: sheet.frameWidth, height: sheet.frameHeight, bits,
    });
  } catch { /* 主进程已关闭 */ }
}

function bakeMask(action, frameIndex) {
  const key = `${action.id}:${frameIndex}`;
  const cached = maskCache.get(key);
  if (cached) return cached;
  try {
    const sheet = action.sheet;
    if (!Number.isInteger(frameIndex) || frameIndex < 0 || frameIndex >= sheet.frameCount) return null;
    if (!bakeCanvas) {
      bakeCanvas = document.createElement("canvas");
      bakeCtx = bakeCanvas.getContext("2d", { willReadFrequently: true });
    }
    if (bakeCanvas.width !== sheet.frameWidth || bakeCanvas.height !== sheet.frameHeight) {
      bakeCanvas.width = sheet.frameWidth;
      bakeCanvas.height = sheet.frameHeight;
    }
    const column = frameIndex % sheet.columns;
    const row = Math.floor(frameIndex / sheet.columns);
    bakeCtx.clearRect(0, 0, sheet.frameWidth, sheet.frameHeight);
    bakeCtx.drawImage(
      action.image,
      column * sheet.frameWidth, row * sheet.frameHeight,
      sheet.frameWidth, sheet.frameHeight,
      0, 0, sheet.frameWidth, sheet.frameHeight,
    );
    const data = bakeCtx.getImageData(0, 0, sheet.frameWidth, sheet.frameHeight).data;
    const bits = window.PetMask.packAlphaMask(data, sheet.frameWidth, sheet.frameHeight);
    if (maskCache.size >= 800) maskCache.delete(maskCache.keys().next().value);
    maskCache.set(key, bits);
    return bits;
  } catch (error) {
    log(`烘焙 mask 失败：${error?.message || error}`);
    return null;
  }
}

let playSeq = 0;

async function playAction(actionId, options = {}) {
  if (!actionId) return false;
  const seq = ++playSeq;
  const asset = await loadActionImage(actionId);
  if (seq !== playSeq) return false; // 期间已切换新动作（如缩放/探头切换），丢弃过期加载结果
  if (!asset) {
    log(`动作加载失败：${actionId}`);
    return false;
  }
  currentAction = {
    ...asset,
    loop: options.loop === true,
    temp: options.temp === true,
    startedAt: performance.now(),
    onDone: typeof options.onDone === "function" ? options.onDone : null,
  };
  lastDrawnKey = "";
  ensureActionLoop();
  return true;
}

function playIdle() {
  if (!idleActionId) return;
  void playAction(idleActionId, { loop: true });
}

function resumeBaseAction() {
  if (peeking) playPeekAction(peekSide);
  else playIdle();
}

function playTempAction(actionId, token) {
  void playAction(actionId, {
    loop: false,
    temp: true,
    onDone: (played) => {
      if (currentAction === played) resumeBaseAction();
      if (token) { try { window.pet.actionDone({ token }); } catch { /* 主进程已关闭 */ } }
    },
  });
}

function onReaction(payload) {
  if (payload?.actionId) playTempAction(payload.actionId, `reaction:${payload.scene}`);
}

function onLifeActivity(payload) {
  if (payload?.actionId) playTempAction(payload.actionId);
}

function onPreview(payload) {
  if (payload?.actionId) playTempAction(payload.actionId);
  const line = typeof payload?.line === "string" ? payload.line.trim().slice(0, 40) : "";
  if (!line) return;
  const message = {
    type: "say",
    seq: `preview-${Date.now()}`,
    payload: { text: line, kind: "reaction", replyTo: null, dwellMs: 2100 },
  };
  if (current) ordinaryQueue.push(message);
  else showBubble(message);
}

function onGuard(snapshot) {
  if (snapshot && typeof snapshot === "object") guardSnapshot = snapshot;
}

function findPeekActionId() {
  const actions = packInfo?.actions || [];
  const nameOf = (item) => item.name || item.id || "";
  const pick = actions.find((item) => nameOf(item) === "侧身探头")
    || actions.find((item) => /偷看|探头/.test(nameOf(item)))
    || actions.find((item) => /侧身/.test(nameOf(item)));
  return pick ? pick.id : null;
}

function peekActionFor(side) {
  if (side !== "left" && side !== "right") return null;
  return packInfo?.peekAnimationId || findPeekActionId();
}

function playPeekAction(side) {
  // 左右边优先用动作包里的「侧身探头」；没有专用动作时退回待机（下边探头也走待机）。
  const actionId = peekActionFor(side);
  if (actionId) void playAction(actionId, { loop: true });
  else playIdle();
}

function onWalkStart(payload) {
  walking = true;
  const direction = payload?.direction === "left" ? "left" : "right";
  const actionId = direction === "left" ? walkLeftId : walkRightId;
  if (actionId) void playAction(actionId, { loop: true });
}

function onWalkStop() {
  walking = false;
  playIdle();
}

// ---------- 对话框与历史 ----------

function updateInputState() {
  const enabled = dialogOpen && connected && !!dialogTarget && !fatalDisabled;
  el.input.disabled = !enabled;
  el.send.disabled = !enabled || !draft.trim();
  if (dialogTarget) {
    el.replyTarget.textContent = `回复 #${dialogTarget}`;
    el.input.placeholder = enabled ? "说点什么…" : "现在不能发送…";
  } else if (!connected) {
    el.replyTarget.textContent = "还没连上 WhaleLife";
    el.input.placeholder = "还没连上 WhaleLife…";
  } else if (fatalDisabled) {
    el.replyTarget.textContent = "这条气泡已失效";
    el.input.placeholder = "等冬冬再说一句…";
  } else {
    el.replyTarget.textContent = "等冬冬先说一句";
    el.input.placeholder = "等冬冬先说一句…";
  }
  if (!enabled && document.activeElement === el.input) el.input.blur();
}

function focusInput() {
  if (dialogOpen && !el.input.disabled) {
    try { el.input.focus(); } catch { /* 忽略 */ }
  }
}

// 对话框左上角的屏幕坐标（用来把「拖标题栏 / 拉右下角」的起点钉住）。
function dialogScreenRect() {
  const rect = el.dialog.getBoundingClientRect();
  return {
    x: Math.round(windowOrigin.x + rect.left),
    y: Math.round(windowOrigin.y + rect.top),
    w: Math.max(1, Math.round(rect.width)),
    h: Math.max(1, Math.round(rect.height)),
  };
}

function pinDialog(x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  try { window.pet.dialogPin({ x: Math.round(x), y: Math.round(y) }); } catch { /* 主进程已关闭 */ }
}

function applyDialogSize() {
  el.dialog.style.width = `${dialogW}px`;
  el.dialog.style.height = `${dialogH}px`;
}

function openDialog() {
  if (dialogOpen) {
    focusInput();
    return;
  }
  dialogOpen = true;
  dialogTarget = latestReplySeq;
  emptyBindArmed = dialogTarget === null;
  fatalDisabled = false;
  draft = "";
  el.input.value = "";
  setStatus("", "info", 0);
  applyDialogSize();
  el.dialog.hidden = false;
  renderBubbleState();
  updateInputState();
  try { window.pet.dialogState({ open: true }); } catch { /* 忽略 */ }
  measureAndSend();
  resetHistory();
  if (dialogTarget) {
    loadHistoryFirst();
    focusInput();
  } else {
    setStatus(connected ? "等冬冬先说一句，才能回话" : "还没连上 WhaleLife", "info", 0);
  }
}

function closeDialog(reason) {
  if (!dialogOpen) return;
  dialogOpen = false;
  dialogTarget = null;
  emptyBindArmed = false;
  fatalDisabled = false;
  draft = "";
  el.input.value = "";
  inputFocused = false;
  moving = null;
  resizing = null;
  el.dialog.hidden = true;
  cancelHistory();
  setStatus("", "info", 0);
  renderBubbleState();
  updateInputState();
  try { window.pet.dialogState({ open: false }); } catch { /* 忽略 */ }
  measureAndSend();
  syncTimer();
  log(`关闭对话框：${reason || ""}`);
}

function showHistoryStatus(text) {
  el.historyStatus.textContent = text || "";
}

function cancelHistory() {
  if (history.inFlight?.timer) clearTimeout(history.inFlight.timer);
  history.inFlight = null;
  history.loading = false;
}

function resetHistory() {
  cancelHistory();
  history.items = [];
  history.hasMore = false;
  history.nextBefore = null;
  history.loadedFor = dialogTarget;
  renderHistory(false);
  showHistoryStatus("");
}

function loadHistoryFirst() {
  if (!dialogOpen || !dialogTarget) return;
  resetHistory();
  history.loadedFor = dialogTarget;
  requestHistory(null, settings.historyFirstPage || 4, "first");
}

function requestHistory(before, limit, mode) {
  if (!dialogOpen || !dialogTarget) return;
  if (history.inFlight?.timer) clearTimeout(history.inFlight.timer);
  const reqId = `h-${++history.reqCounter}`;
  const timer = setTimeout(() => {
    if (history.inFlight && history.inFlight.reqId === reqId) {
      history.inFlight = null;
      history.loading = false;
      showHistoryStatus("加载失败");
      renderHistory(false);
    }
  }, HISTORY_TIMEOUT_MS);
  history.inFlight = { reqId, mode, timer };
  history.loading = true;
  if (mode === "more") showHistoryStatus("加载中…");
  try {
    window.pet.historyReq({ reqId, replyTo: dialogTarget, before: before ?? null, limit });
  } catch { /* 忽略 */ }
}

function mergeHistoryItems(items) {
  const groups = [];
  for (const item of items) {
    if (!item || (item.role !== "user" && item.role !== "assistant")) continue;
    const text = typeof item.text === "string" ? item.text : "";
    if (!text.trim()) continue;
    const last = groups[groups.length - 1];
    if (last && last.role === item.role) {
      last.text += "\n" + text;
      if (item.truncated === true) last.truncated = true;
    } else {
      groups.push({ role: item.role, text, truncated: item.truncated === true });
    }
  }
  return groups;
}

function renderHistory(scrollToBottom) {
  el.historyList.textContent = "";
  const groups = mergeHistoryItems(history.items);
  if (!groups.length) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = history.loading ? "加载中…" : "还没有历史消息";
    el.historyList.append(empty);
  }
  for (const group of groups) {
    const item = document.createElement("div");
    item.className = `history-item role-${group.role}`;
    const role = document.createElement("div");
    role.className = "history-role";
    role.textContent = group.role === "user" ? "我" : "你";
    const text = document.createElement("div");
    text.className = "history-text";
    text.textContent = group.text;
    text.addEventListener("click", () => {
      text.classList.toggle("expanded");
      syncHistoryOverflow();
    });
    const more = document.createElement("button");
    more.type = "button";
    more.className = "history-more";
    more.hidden = true;
    more.textContent = "展开全文";
    more.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      text.classList.toggle("expanded");
      syncHistoryOverflow();
    });
    item.append(role, text, more);
    if (group.truncated) {
      const note = document.createElement("div");
      note.className = "history-note";
      note.textContent = "过长，去 WhaleLife 看";
      item.append(note);
    }
    el.historyList.append(item);
  }
  if (scrollToBottom) {
    el.history.scrollTop = el.history.scrollHeight;
  }
  scheduleHistoryOverflow();
}

let overflowRaf = 0;

function scheduleHistoryOverflow() {
  if (overflowRaf) return;
  overflowRaf = requestAnimationFrame(() => {
    overflowRaf = 0;
    syncHistoryOverflow();
  });
}

// 超过四行的历史消息被 line-clamp 截住，本来只有点一下才展开；没提示看着就像字丢了。
// 这里给真被截过的条目亮出「展开全文 / 收起」开关（没被截的不显示）。
function syncHistoryOverflow() {
  if (!dialogOpen) return;
  for (const item of el.historyList.children) {
    const text = item.querySelector(".history-text");
    const more = item.querySelector(".history-more");
    if (!text || !more) continue;
    const expanded = text.classList.contains("expanded");
    if (!expanded) {
      if (text.scrollHeight > text.clientHeight + 1) item.dataset.clipped = "1";
      else delete item.dataset.clipped;
    }
    const clipped = item.dataset.clipped === "1";
    more.hidden = !clipped;
    more.textContent = expanded ? "收起" : "展开全文";
  }
}

function onHistoryRes(message) {
  if (!message || typeof message !== "object") return;
  if (!dialogOpen || !history.inFlight || message.reqId !== history.inFlight.reqId) return;
  const mode = history.inFlight.mode;
  if (history.inFlight.timer) clearTimeout(history.inFlight.timer);
  history.inFlight = null;
  history.loading = false;
  const items = Array.isArray(message.items) ? message.items : [];
  const hasMore = message.hasMore === true;
  const nextBefore = typeof message.nextBefore === "string" && message.nextBefore ? message.nextBefore : null;
  if (mode === "first") {
    history.items = items;
    history.hasMore = hasMore;
    history.nextBefore = nextBefore;
    renderHistory(true);
    showHistoryStatus(items.length ? "" : "还没有历史消息");
  } else {
    const oldHeight = el.history.scrollHeight;
    const oldTop = el.history.scrollTop;
    history.items = items.concat(history.items);
    history.hasMore = hasMore;
    history.nextBefore = nextBefore;
    renderHistory(false);
    el.history.scrollTop = oldTop + (el.history.scrollHeight - oldHeight);
    showHistoryStatus("");
  }
}

// ---------- 发送与回执 ----------

function handleSend() {
  const text = draft.trim();
  if (!dialogOpen || !dialogTarget || el.input.disabled || !text) return;
  const replyTo = dialogTarget;
  el.input.value = "";
  draft = "";
  updateInputState();
  syncTimer();
  try { window.pet.sendUser({ text, replyTo }); } catch { /* 忽略 */ }
  setStatus("已发送，等确认", "info", 0);
}

function handleAck(ack) {
  if (!ack || typeof ack !== "object") return;
  const code = typeof ack.code === "string" ? ack.code : (ack.ok === true ? "ok" : "unknown");
  if (ack.ok === true) {
    if (dialogOpen) {
      setStatus("已收到", "ok", 800);
      closeDialog("sent");
    }
    return;
  }
  const messages = {
    unknown_reply_to: "这条气泡已失效，等冬冬再说一句。",
    no_session: "原来的会话不在了，先等一颗新气泡。",
    not_allowed: "现在不能回复这条气泡。",
    bad_payload: "这条回复没有发出去。",
    not_connected: "还没连上 WhaleLife。",
    queue_full: "桌面气泡队列满了。",
    ack_timeout: "发送失败：没收到确认。",
  };
  const fatal = ["unknown_reply_to", "no_session", "not_allowed"].includes(code);
  if (dialogOpen && (!ack.replyTo || ack.replyTo === dialogTarget)) {
    if (fatal) {
      if (latestReplySeq === dialogTarget) latestReplySeq = null;
      dialogTarget = null;
      fatalDisabled = true;
      updateInputState();
    }
    setStatus(messages[code] || `回复失败（${code}）`, "error", code === "ack_timeout" ? 6000 : 4000);
  } else {
    log(`忽略不匹配的回执：${code}`);
  }
}

// ---------- 连接状态与重置 ----------

function onReset() {
  clearTimer();
  current = null;
  ordinaryQueue = [];
  finalBatches = [];
  latestReplySeq = null;
  connected = false;
  walking = false;
  renderBubbleState();
  if (dialogOpen) {
    // 断线：保留对话框和草稿，禁用输入并提示；清历史与在途请求。
    dialogTarget = null;
    emptyBindArmed = false;
    fatalDisabled = true;
    cancelHistory();
    history.items = [];
    history.hasMore = false;
    history.nextBefore = null;
    renderHistory(false);
    showHistoryStatus("");
    setStatus("连接断开，草稿已保留", "error", 0);
    updateInputState();
  } else {
    setStatus("", "info", 0);
    updateInputState();
  }
  measureAndSend();
}

function onState(state) {
  if (!state || typeof state !== "object") return;
  stateKnown = true;
  connected = state.connected === true;
  if (dialogOpen) {
    if (connected && !dialogTarget) {
      setStatus("请关掉对话框，等新气泡后点立绘重开", "info", 0);
    }
    updateInputState();
  } else {
    updateInputState();
  }
}

function onSettings(next) {
  settings = window.PetSettings.normalizeSettings(next);
  if (dialogOpen) updateInputState();
  if (menuOpen && !settings.contextMenu) {
    menuOpen = false;
    try { window.pet.closeMenu(); } catch { /* 忽略 */ }
  }
}

function onRebuild(payload) {
  if (dialogOpen) closeDialog("rebuild");
  if (menuOpen) {
    menuOpen = false;
    try { window.pet.closeMenu(); } catch { /* 忽略 */ }
  }
  if (dragging) {
    dragging = false;
    try { window.pet.dragEnd(); } catch { /* 忽略 */ }
  }
  maskCache.clear();
  sentMaskKeys.clear();
  lastDrawnKey = "";
  if (payload?.packChanged && payload.pack) {
    actionImages.clear();
    setupPack(payload.pack);
  }
  currentAction = null;
  // 探头中改缩放/换包时保持探头动作，不回站立待机；待 pet:layout 到达后也会校准一次。
  resumeBaseAction();
  renderBubbleState();
  measureAndSend();
}

// ---------- 手势与输入 ----------

function restorePeekAndOpenDialog() {
  // 只发恢复请求，不提前改本地 peeking；主进程随后下发的 pet:layout（peek=null）
  // 会把立绘切回正常尺寸/朝向并恢复待机动作，接着打开对话框弹出输入框。
  try { window.pet.restorePeek(); } catch { /* 忽略 */ }
  openDialog();
}

function onSpriteSingle() {
  if (peeking) {
    restorePeekAndOpenDialog();
    return;
  }
  if (dialogOpen) {
    focusInput();
    return;
  }
  openDialog();
}

async function onSpriteDouble() {
  if (peeking) {
    restorePeekAndOpenDialog();
    return;
  }
  if (!settings.touch) return;
  if (!packInfo || !packInfo.actions?.length) return;
  const exclude = new Set([walkLeftId, walkRightId, idleActionId].filter(Boolean));
  const pool = packInfo.actions.filter((action) => !exclude.has(action.id));
  if (!pool.length) return;
  const pick = pool[Math.floor(Math.random() * pool.length)];
  const token = `action:touch-${Date.now()}`;
  let granted = true;
  try {
    granted = await window.pet.guardAcquire({ id: token, priority: window.PetTaskGuard.PRIORITY.action });
  } catch { granted = false; }
  if (!granted) return;
  playTempAction(pick.id, token);
  const now = performance.now();
  if (now - lastTouchAt >= TOUCH_COOLDOWN_MS) {
    lastTouchAt = now;
    try { window.pet.touch({ seq: current ? current.seq : null }); } catch { /* 忽略 */ }
  }
}

function onSpriteRightClick() {
  if (!settings.contextMenu) return;
  if (dialogOpen) {
    if (draft.trim()) return; // 有草稿时不弹菜单，避免丢草稿
    closeDialog("menu");
  }
  if (menuOpen) return;
  menuOpen = true;
  try { window.pet.openMenu(); } catch { menuOpen = false; }
}

function onMenuClosed(payload) {
  menuOpen = false;
  if (payload?.swallow !== false) suppressClickUntil = performance.now() + 450;
}

function scheduleGestureAdvance() {
  if (gestureTimer) return;
  gestureTimer = setInterval(() => {
    if (recognizer) recognizer.advance(performance.now());
  }, 25);
}

function setupGestures() {
  recognizer = new window.PetGesture.GestureRecognizer({
    doubleClickWindowMs,
    onSingle: () => { if (menuOpen || performance.now() < suppressClickUntil) return; onSpriteSingle(); },
    onDouble: () => { if (menuOpen || performance.now() < suppressClickUntil) return; onSpriteDouble(); },
    onDragStart: () => {
      if (menuOpen || performance.now() < suppressClickUntil) return;
      dragging = true;
      try { window.pet.dragStart(); } catch { dragging = false; }
    },
    onDragEnd: () => {
      if (!dragging) return;
      dragging = false;
      try { window.pet.dragEnd(); } catch { /* 忽略 */ }
    },
    onRightClick: () => { if (menuOpen || performance.now() < suppressClickUntil) return; onSpriteRightClick(); },
  });

  // 把皮套自身窗口收到的按键/修饰键状态同步给主进程判定器，不安装全局钩子。
  const syncPointerState = (event, pressed) => {
    try {
      window.pet.pointerState({
        pressed: pressed === true,
        modifiers: !!(event.ctrlKey || event.shiftKey || event.altKey || event.metaKey),
      });
    } catch { /* 主进程已关闭 */ }
  };

  el.pet.addEventListener("mousedown", (event) => {
    if (event.button !== 0) return;
    if (menuOpen) return;
    syncPointerState(event, true);
    recognizer.pointerDown({ button: 0, x: event.screenX, y: event.screenY, now: performance.now() });
  });
  window.addEventListener("mousemove", (event) => {
    syncPointerState(event, (event.buttons & 1) === 1);
    if (!recognizer || !recognizer.pressed) return;
    recognizer.pointerMove({ x: event.screenX, y: event.screenY, now: performance.now() });
  });
  window.addEventListener("mouseup", (event) => {
    syncPointerState(event, false);
    if (!recognizer) return;
    if (event.button === 0) recognizer.pointerUp({ x: event.screenX, y: event.screenY, now: performance.now() });
  });
  el.pet.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    if (!recognizer) return;
    recognizer.contextMenu({ x: event.screenX, y: event.screenY, now: performance.now() });
  });

  // 菜单开着时，主窗口内任何按下都只关菜单，不连带触发跳过/开框/摸头。
  window.addEventListener("mousedown", (event) => {
    if (!menuOpen) return;
    event.preventDefault();
    event.stopPropagation();
    try { window.pet.closeMenu(); } catch { /* 忽略 */ }
  }, true);
  window.addEventListener("click", (event) => {
    if (menuOpen || performance.now() < suppressClickUntil) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);
}

function bindDialogEvents() {
  el.input.addEventListener("input", () => {
    draft = el.input.value;
    updateInputState();
    syncTimer();
  });
  el.input.addEventListener("focus", () => {
    inputFocused = true;
    syncTimer();
  });
  el.input.addEventListener("blur", () => {
    inputFocused = false;
    syncTimer();
  });
  el.input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      handleSend();
    }
  });
  el.send.addEventListener("click", (event) => {
    event.preventDefault();
    handleSend();
  });
  el.dialogClose.addEventListener("click", (event) => {
    event.preventDefault();
    closeDialog("button");
  });
  el.bubble.addEventListener("click", (event) => {
    if (dialogOpen || !current) return;
    if (draft.trim()) return; // 有草稿时不跳过
    event.preventDefault();
    finishCurrent();
  });
  el.history.addEventListener("scroll", () => {
    if (!dialogOpen) return;
    if (el.history.scrollTop <= 8 && history.hasMore && history.nextBefore && !history.loading && !history.inFlight) {
      requestHistory(history.nextBefore, HISTORY_PAGE_SIZE, "more");
    }
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (dialogOpen) {
        event.preventDefault();
        closeDialog("esc");
      } else if (menuOpen) {
        menuOpen = false;
        try { window.pet.closeMenu(); } catch { /* 忽略 */ }
      }
    }
  });
  window.addEventListener("blur", () => {
    // 有草稿时不会关闭对话框，但失焦意味着拖动/拉伸已中断，仍要清态避免指针回窗后瞬移。
    moving = null;
    resizing = null;
    if (dialogOpen && !draft.trim()) closeDialog("blur");
  });

  // 用 pointer capture 接管拖动/拉伸：指针跑出小窗口后仍能收到 move/up，
  // 避免 mouseup 丢失导致 moving/resizing 卡住、下次移动对话框瞬移。
  const clearDialogDrag = () => {
    moving = null;
    resizing = null;
  };
  const capturePointer = (target, event) => {
    try { target.setPointerCapture(event.pointerId); } catch { /* 忽略 */ }
  };

  // 拖标题栏移动对话框：把左上角钉在屏幕坐标上，主进程按它算对话框位置。
  el.dialogHeader.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    if (event.target === el.dialogClose || el.dialogClose.contains(event.target)) return;
    event.preventDefault();
    capturePointer(el.dialogHeader, event);
    const rect = dialogScreenRect();
    moving = { startX: event.screenX, startY: event.screenY, x: rect.x, y: rect.y };
  });

  // 对话框拉大小：先钉住左上角——拉右下角时只有右下角跟着指针走，
  // 不再每帧按立绘中心重新居中、也不再看「下方放不下」就换方位。
  el.resizeHandle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    capturePointer(el.resizeHandle, event);
    const rect = dialogScreenRect();
    pinDialog(rect.x, rect.y);
    resizing = { x: event.screenX, y: event.screenY, w: dialogW, h: dialogH };
  });
  window.addEventListener("pointermove", (event) => {
    if (moving) {
      pinDialog(moving.x + (event.screenX - moving.startX), moving.y + (event.screenY - moving.startY));
      return;
    }
    if (!resizing) return;
    // 拉伸上限取主进程下发的当前屏 workArea，与主进程 pet:measure / computeLayout 的夹取一致。
    const maxW = dialogWorkArea
      ? Math.max(DIALOG_MIN_W, dialogWorkArea.width)
      : Math.max(DIALOG_MIN_W, (window.screen.availWidth || 1280) - 20);
    const maxH = dialogWorkArea
      ? Math.max(DIALOG_MIN_H, dialogWorkArea.height)
      : Math.max(DIALOG_MIN_H, (window.screen.availHeight || 720) - 20);
    const nextW = Math.min(maxW, Math.max(DIALOG_MIN_W, resizing.w + (event.screenX - resizing.x)));
    const nextH = Math.min(maxH, Math.max(DIALOG_MIN_H, resizing.h + (event.screenY - resizing.y)));
    if (nextW !== dialogW || nextH !== dialogH) {
      dialogW = Math.round(nextW);
      dialogH = Math.round(nextH);
      applyDialogSize();
      measureAndSend();
    }
  });
  window.addEventListener("pointerup", clearDialogDrag);
  window.addEventListener("pointercancel", clearDialogDrag);
  el.dialogHeader.addEventListener("lostpointercapture", clearDialogDrag);
  el.resizeHandle.addEventListener("lostpointercapture", clearDialogDrag);
}

async function init() {
  try {
    const info = await window.pet.getInitial();
    if (info) {
      settings = window.PetSettings.normalizeSettings(info.settings);
      doubleClickWindowMs = typeof info.doubleClickWindowMs === "number" ? info.doubleClickWindowMs : 250;
      if (recognizer) recognizer.doubleClickWindowMs = Math.min(350, Math.max(200, doubleClickWindowMs));
      if (typeof info.connected === "boolean") {
        connected = info.connected;
        stateKnown = true;
      }
      setupPack(info.pack);
    }
    updateInputState();
    playIdle();
  } catch (error) {
    log(`初始化失败：${error?.message || String(error)}`);
  }
}

document.addEventListener("DOMContentLoaded", () => {
  for (const id of [
    "stage", "bubble", "bubbleText", "summary", "dialog", "dialogHeader", "dialogClose",
    "historyWrap", "historyStatus", "history", "historyList", "dialogFooter", "dialogMeta",
    "replyTarget", "status", "inputRow", "input", "send", "resizeHandle", "pet", "sprite", "avatar",
  ]) el[id] = document.getElementById(id);
  bindDialogEvents();
  setupGestures();
  scheduleGestureAdvance();
  window.pet.onSay(onSay);
  window.pet.onReset(onReset);
  window.pet.onState(onState);
  window.pet.onAck(handleAck);
  window.pet.onHistoryRes(onHistoryRes);
  window.pet.onLayout(applyLayout);
  window.pet.onSettings(onSettings);
  window.pet.onMenuClosed(onMenuClosed);
  window.pet.onPlayAction((payload) => { if (payload?.actionId) playTempAction(payload.actionId, payload.token); });
  window.pet.onGuard(onGuard);
  window.pet.onReaction(onReaction);
  window.pet.onLifeActivity(onLifeActivity);
  window.pet.onPreview(onPreview);
  window.pet.onWalkStart(onWalkStart);
  window.pet.onWalkStop(onWalkStop);
  window.pet.onRebuild(onRebuild);
  window.pet.onCloseDialog((payload) => {
    if (dialogOpen) closeDialog(payload?.reason || "peek");
  });
  void init();
});
