/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.10 + 《完善与调整 v0.4》：皮套主进程。
// 只做透明窗/布局/连接与重连/协议/光标轮询与穿透状态机/手势落点/窗口位置记忆；
// 不调用模型，不另存聊天或记忆。
"use strict";

const { app, BrowserWindow, ipcMain, screen } = require("electron");
const WebSocket = require("ws");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");

const settingsLib = require("./lib/settings.js");
const geometry = require("./lib/geometry.js");
const { PetStateMachine } = require("./lib/state.js");
const maskLib = require("./lib/mask.js");
const walkLib = require("./lib/walk.js");
const positionLib = require("./lib/position.js");
const { PRIORITY, createTaskGuard } = require("./lib/task-guard.js");
const capabilitiesLib = require("./lib/capabilities.js");
const reactionsLib = require("./lib/reactions.js");
const encounterLib = require("./lib/window-encounter.js");
const lifeLib = require("./lib/life.js");

const PROTOCOL = 1;
const PORT_START = 17893;
const PORT_END = 17900;
const BASE = __dirname;
const PACKS_DIR = path.join(BASE, "assets", "packs");
const DATA_DIR = process.env.DAFEIYU_DATA_DIR
  ? path.resolve(process.env.DAFEIYU_DATA_DIR)
  : path.resolve(BASE, "../whalelife/plugins/dafeiyu/data");
const TOKEN_FILE = path.join(DATA_DIR, "token");
const PORT_FILE = path.join(DATA_DIR, "port");
const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
const LIFE_STATE_FILE = path.join(DATA_DIR, "life-state.json");
const WINDOW_FILE = path.join(BASE, "window.json");
const LOG_DIR = path.join(BASE, "logs");
const LOG_FILE = path.join(LOG_DIR, "desktop.log");
const PROFILE_DIR = process.env.DAFEIYU_PROFILE_DIR || path.join(BASE, ".user-data");
const IDLE_WALK_MS = 3 * 60 * 1000;

// 本机 Chromium 沙箱初始化会崩溃（0x80000003）；独立 profile + no-sandbox 才能稳定运行。
try {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  app.setPath("userData", PROFILE_DIR);
} catch { /* 路径不可写时仍尝试默认 profile */ }
app.commandLine.appendSwitch("no-sandbox");

function rotateLog() {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const info = fs.statSync(LOG_FILE);
    if (info.size > 2 * 1024 * 1024) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
  } catch { /* 日志不存在或不可写 */ }
}
rotateLog();

function log(message, extra) {
  const line = `${new Date().toISOString()} ${message}${extra === undefined ? "" : " " + JSON.stringify(extra)}`;
  try { process.stdout.write(line + "\n"); } catch { /* 忽略 EPIPE */ }
  try { fs.appendFileSync(LOG_FILE, line + "\n"); } catch { /* 不因日志影响桌宠 */ }
}

process.stdout?.on?.("error", () => {});
process.stderr?.on?.("error", () => {});
process.on("uncaughtException", (error) => { log("uncaughtException", { error: error?.stack || String(error) }); });
process.on("unhandledRejection", (reason) => { log("unhandledRejection", { error: String(reason) }); });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clamp = geometry.clamp;

let win = null;
let menuWin = null;
let currentWs = null;
let lastHostBootId = null;
let connected = false;
let quitting = false;
let connecting = false;
let heartbeatTimer = null;
let missedPongs = 0;
let initialPayload = null;
const pendingUsers = new Map();

let settings = settingsLib.normalizeSettings(null);
let packInfo = { id: "dsh1", name: "", idleAnimationId: null, walkLeft: null, walkRight: null, peekAnimationId: null, speed: 40, actions: [], roles: {} };
let doubleClickWindowMs = 250;
let actionCache = new Map();

// 布局与窗口几何
let anchor = { x: 0, y: 0 }; // 立绘左上角的屏幕坐标（立绘屏幕位置保持不变）
let currentLayout = null;
let layoutSizes = { bubble: null, summary: null };
let dialogOpen = false;
let dialogSize = { w: geometry.DIALOG_DEFAULT_W, h: geometry.DIALOG_DEFAULT_H };
// 用户手动拖过的对话框左上角（屏幕坐标）；null = 自动贴立绘（按方位择优）。
// 拖标题栏或拉右下角时由 renderer 发来，对话框关掉/重开/换包/探头时清掉。
let dialogPin = null;

// 命中与状态机
let currentMask = null; // { actionId, frameIndex, width, height, bits }
let lastIgnore = null;
let lastMode = "hidden";
const machine = new PetStateMachine((ignore, mode) => {
  if (win && !win.isDestroyed() && ignore !== lastIgnore) {
    lastIgnore = ignore;
    try { win.setIgnoreMouseEvents(ignore, { forward: true }); } catch { /* 窗口正在关闭 */ }
  }
  if (mode !== lastMode) {
    lastMode = mode;
    log("mode", { mode, ignore, hit: machine.hit });
  }
});

// 拖动 / 溜达 / 菜单 / 空闲
const flags = { dragging: false, walking: false };
let menuOpen = false;
let dragState = null;
let walkState = null;
// 贴边探头：拖出桌面后只露头部；{ side, along, displayId }
let peek = null;
let idleSince = Date.now();
let lastCursor = null;
let cursorTimer = null;
let pollInterval = 120;
let windowPosTimer = null;
let settingsWatcher = null;
let settingsReloadTimer = null;
let shuttingDown = false;

// 轻互动、能力门控、占用与自主生活（方案 v0.13.0–v0.15.0）
let grantedCapabilities = [];
let capabilityVersion = 0;
const capabilityGate = capabilitiesLib.createGate([]);
const taskGuard = createTaskGuard({
  onRevoke: (id, reason) => {
    if (id === "walk" && flags.walking) stopWalk(false);
    if (id.startsWith("ambient:") && lifeModel) lifeModel.interrupt(Date.now(), `能力/占用撤销：${reason}`);
    sendToRenderer("pet:guard-revoke", { id, reason });
  },
  onIdle: () => { sendToRenderer("pet:guard-idle", {}); },
  onChange: (snap) => { sendToRenderer("pet:guard", snap); },
});
const reactionDetector = reactionsLib.createReactions();
const windowEncounter = encounterLib.createEncounter();
let pointerState = { pressed: false, modifiers: false };
let windowProbeTimer = null;
let lifeModel = null;
let lifeTimer = null;
let lifeToken = null;
let lastLifeTick = 0;
let lastBubbleKind = null;

// ---------- 配置与动作包 ----------

function loadSettingsFromDisk() {
  try {
    return settingsLib.parseSettingsText(fs.readFileSync(SETTINGS_FILE, "utf8"));
  } catch {
    return settingsLib.normalizeSettings(null);
  }
}

function listPackIds() {
  try {
    return fs.readdirSync(PACKS_DIR, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
}

function readPack(preferredId) {
  const ids = listPackIds();
  const packId = ids.includes(preferredId) ? preferredId : (ids[0] || preferredId || "dsh1");
  const dir = path.join(PACKS_DIR, packId);
  const info = {
    id: packId, name: packId, idleAnimationId: null, walkLeft: null, walkRight: null,
    peekAnimationId: null, speed: 40, actions: [], roles: {},
  };
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
    if (typeof manifest.name === "string" && manifest.name) info.name = manifest.name;
    if (typeof manifest.idleAnimationId === "string") info.idleAnimationId = manifest.idleAnimationId;
    const movement = manifest.movement || {};
    info.walkLeft = typeof movement.leftAnimationId === "string" ? movement.leftAnimationId : (movement.rightAnimationId || null);
    info.walkRight = typeof movement.rightAnimationId === "string" ? movement.rightAnimationId : (movement.leftAnimationId || null);
    if (Number.isFinite(Number(movement.speed)) && Number(movement.speed) > 0) info.speed = Number(movement.speed);
  } catch (error) {
    log("读取动作包 manifest 失败", { packId, error: error?.message || String(error) });
  }
  let animations = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, "actions.json"), "utf8"));
    if (Array.isArray(parsed.animations)) animations = parsed.animations;
  } catch { /* 没有 actions.json */ }
  if (!animations.length) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
      if (Array.isArray(manifest.animations)) animations = manifest.animations;
    } catch { /* 忽略 */ }
  }
  const seen = new Set();
  for (const item of animations) {
    if (!item || typeof item.id !== "string" || !item.id || seen.has(item.id)) continue;
    if (!item.sources || typeof item.sources.webp !== "string" || !item.sources.webp) continue;
    seen.add(item.id);
    info.actions.push({
      id: item.id,
      name: typeof item.name === "string" && item.name ? item.name : item.id,
      category: typeof item.category === "string" && item.category ? item.category : "未分类",
    });
  }
  const peekAction = info.actions.find((action) => action.id === "侧身探头" || action.name === "侧身探头");
  if (peekAction) info.peekAnimationId = peekAction.id;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, "roles.json"), "utf8"));
    if (parsed?.roles && typeof parsed.roles === "object" && !Array.isArray(parsed.roles)) {
      for (const [role, id] of Object.entries(parsed.roles)) {
        if (typeof id === "string" && id) info.roles[role] = id;
      }
    }
  } catch { /* 没有 roles.json 时仅用内置角色位 */ }
  return info;
}

function readActionAsset(actionId) {
  const key = `${packInfo.id}:${actionId}`;
  if (actionCache.has(key)) return actionCache.get(key);
  const dir = path.join(PACKS_DIR, packInfo.id);
  let animations = [];
  try {
    animations = JSON.parse(fs.readFileSync(path.join(dir, "actions.json"), "utf8")).animations || [];
  } catch { /* 忽略 */ }
  let action = animations.find((item) => item && item.id === actionId);
  if (!action) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
      action = (manifest.animations || []).find((item) => item && item.id === actionId);
    } catch { /* 忽略 */ }
  }
  if (!action || !action.sources || typeof action.sources.webp !== "string") return null;
  const webp = path.join(dir, action.sources.webp);
  const sheet = action.spritesheet || {};
  const payload = {
    id: action.id,
    name: action.name || action.id,
    category: action.category || "未分类",
    dataUrl: `data:image/webp;base64,${fs.readFileSync(webp).toString("base64")}`,
    spritesheet: {
      frameWidth: Number(sheet.frameWidth) || 0,
      frameHeight: Number(sheet.frameHeight) || 0,
      columns: Number(sheet.columns) || 0,
      rows: Number(sheet.rows) || 0,
      frameCount: Number(sheet.frameCount) || 0,
      fps: Number(sheet.fps) || 12,
    },
  };
  if (actionCache.size >= 4) actionCache.delete(actionCache.keys().next().value);
  actionCache.set(key, payload);
  return payload;
}

// ---------- 轻互动、能力门控与自主生活辅助 ----------

function resolveRoleAction(role) {
  if (!role) return null;
  const override = settings.actionMap && settings.actionMap[role];
  const candidate = override || (packInfo.roles && packInfo.roles[role]);
  if (!candidate) return null;
  return packInfo.actions.some((action) => action.id === candidate) ? candidate : null;
}

function sendEvent(eventType, details) {
  if (!connected || !currentWs || currentWs.readyState !== WebSocket.OPEN) return;
  sendJson({
    type: "pet.event",
    eventType,
    id: `e-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
    at: Date.now(),
    details: details || {},
  });
}

function setGrantedCapabilities(next, version) {
  const clean = capabilitiesLib.normalizeGranted(next);
  const v = Number.isFinite(version) ? version : capabilityVersion + 1;
  const same = clean.length === grantedCapabilities.length && clean.every((id, i) => id === grantedCapabilities[i]);
  if (same && capabilityVersion === v) return;
  const revoked = grantedCapabilities.length > 0 && clean.length < grantedCapabilities.length;
  grantedCapabilities = clean;
  capabilityVersion = v;
  capabilityGate.setGranted(clean);
  log("沙箱能力授权已更新", { granted: clean, version: v });
  if (clean.includes("window.geometry")) startWindowProbe();
  else stopWindowProbe();
  if (revoked) {
    taskGuard.releaseAll("sandbox_revoked");
    reactionDetector.reset();
    windowEncounter.reset();
    sendEvent("activity.interrupted", { reason: "沙箱授权撤销", decision: "停止在途能力" });
  }
  sendToRenderer("pet:capabilities", { granted: clean, version: v });
}

function stopWindowProbe() {
  if (windowProbeTimer) { clearInterval(windowProbeTimer); windowProbeTimer = null; }
  windowEncounter.reset();
}

function probeForegroundRect() {
  return new Promise((resolveRect) => {
    if (process.platform !== "win32") { resolveRect(null); return; }
    // 只读前台窗口矩形与最小化状态；不读标题、正文、文件路径。
    const ps = [
      "Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class W{[DllImport(\"user32.dll\")]public static extern IntPtr GetForegroundWindow();[DllImport(\"user32.dll\")]public static extern bool GetWindowRect(IntPtr h,out RECT r);[DllImport(\"user32.dll\")]public static extern bool IsIconic(IntPtr h);[StructLayout(LayoutKind.Sequential)]public struct RECT{public int Left,Top,Right,Bottom;}}';",
      "$h=[W]::GetForegroundWindow();",
      "if([W]::IsIconic($h)){'null'}else{$r=New-Object W+RECT;[void][W]::GetWindowRect($h,[ref]$r);\"$($r.Left),$($r.Top),$($r.Right-$r.Left),$($r.Bottom-$r.Top)\"}",
    ].join(" ");
    try {
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, timeout: 2000 }, (error, stdout) => {
        if (error) { resolveRect(null); return; }
        const parts = String(stdout || "").trim().split(",");
        if (parts.length !== 4) { resolveRect(null); return; }
        const vals = parts.map(Number);
        if (!vals.every(Number.isFinite)) { resolveRect(null); return; }
        resolveRect({ x: vals[0], y: vals[1], width: vals[2], height: vals[3], pid: 1, serial: 1 });
      });
    } catch { resolveRect(null); }
  });
}

function startWindowProbe() {
  if (windowProbeTimer || !capabilityGate.isGranted("window.geometry")) return;
  let inFlight = false;
  windowProbeTimer = setInterval(async () => {
    if (inFlight || shuttingDown || !settings.interactions.windowPeek || settings.life.quietMode) return;
    inFlight = true;
    try {
      const wnd = await probeForegroundRect();
      if (!wnd || !currentLayout) { windowEncounter.reset(); return; }
      const size = geometry.spriteSize(settings.scale);
      const body = { x: currentLayout.anchor.x, y: currentLayout.anchor.y, width: size.width, height: size.height };
      const blocked = taskGuard.busy || flags.dragging || flags.walking || menuOpen || dialogOpen || !!peek;
      if (windowEncounter.sample({ now: Date.now(), window: wnd, body, blocked })) {
        triggerReaction("window_peek");
      }
    } catch { /* 只读采样失败静默降级 */ }
    finally { inFlight = false; }
  }, 500);
  windowProbeTimer.unref?.();
}

function triggerReaction(scene) {
  if (settings.life.quietMode) return false;
  if (scene === "window_peek" && !capabilityGate.isGranted("window.geometry")) return false;
  const token = `reaction:${scene}`;
  if (!taskGuard.acquire(token, PRIORITY.reaction)) return false;
  const actionId = resolveRoleAction(scene === "hover_greeting" ? "hoverGreeting"
    : scene === "head_pat" ? "headPat" : "windowPeek");
  sendToRenderer("pet:reaction", { scene, actionId });
  sendJson({ type: "pet.reaction", scene });
  // 兜底释放：正常由 renderer 动作结束回执提前释放。
  setTimeout(() => taskGuard.release(token), 4000).unref?.();
  return true;
}

function loadLifeState() {
  try { return JSON.parse(fs.readFileSync(LIFE_STATE_FILE, "utf8")); }
  catch { return {}; }
}

function saveLifeState() {
  if (!lifeModel) return;
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(LIFE_STATE_FILE, JSON.stringify(lifeModel.snapshot(), null, 2) + "\n", "utf8"); }
  catch { /* 状态不可写不影响桌宠 */ }
}

let lastLifeActivity = "quiet";

function interruptLife(reason) {
  if (!lifeModel) return;
  if (lastLifeActivity !== "quiet") {
    sendEvent("activity.interrupted", { activity: lastLifeActivity, reason, decision: "重新安排" });
    lastLifeActivity = "quiet";
  }
  lifeModel.interrupt(Date.now(), reason);
  if (lifeToken) { taskGuard.release(lifeToken); lifeToken = null; }
  saveLifeState();
  sendJson({ type: "pet.life.state", state: lifeModel.snapshot() });
}

function tickLife() {
  if (!lifeModel || !settings.life.enabled || settings.life.quietMode) return;
  const now = Date.now();
  const size = geometry.spriteSize(settings.scale);
  const cursor = lastCursor || getCursor();
  const display = screen.getDisplayNearestPoint(cursor);
  const wa = display.workArea;
  const canStroll = !!(packInfo.walkLeft || packInfo.walkRight) && settings.idleWalk &&
    wa.width >= size.width + 80 && wa.height >= size.height + 40;
  const result = lifeModel.tick({
    now,
    hour: new Date(now).getHours(),
    idle: idleSince ? Math.round((now - idleSince) / 1000) : 0,
    canStroll,
    available: lifeLib.ACTIVITIES.filter((id) => id !== "stroll" || canStroll),
    enabled: settings.life.enabled,
    quietMode: settings.life.quietMode,
    busy: taskGuard.busy,
    interacting: flags.dragging || dialogOpen || menuOpen,
    external: flags.walking || !!peek,
    fullscreen: false,
    suspended: shuttingDown,
  });
  if (result.started) {
    if (lastLifeActivity !== "quiet" && lastLifeActivity !== result.startedActivity) {
      sendEvent("activity.completed", { activity: lastLifeActivity });
    }
    lastLifeActivity = result.startedActivity;
    sendEvent("activity.started", { runId: `r-${now}`, activity: result.startedActivity, source: "local" });
    const actionId = resolveRoleAction(result.startedActivity);
    if (actionId) {
      lifeToken = `ambient:${result.startedActivity}:${now}`;
      if (taskGuard.acquire(lifeToken, PRIORITY.ambient)) {
        sendToRenderer("pet:life-activity", { activity: result.startedActivity, actionId, reason: result.reason });
      }
    }
    saveLifeState();
  }
  sendJson({ type: "pet.life.state", state: lifeModel.snapshot() });
}

// ---------- 连接与协议 ----------

function readToken() {
  try {
    const value = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    return value || null;
  } catch {
    return null;
  }
}

function readPortPreference() {
  try {
    const value = Number(fs.readFileSync(PORT_FILE, "utf8").trim());
    return Number.isInteger(value) && value > 0 && value < 65536 ? value : null;
  } catch {
    return null;
  }
}

function candidatePorts() {
  const ports = [];
  const preferred = readPortPreference();
  if (preferred) ports.push(preferred);
  for (let port = PORT_START; port <= PORT_END; port++) {
    if (!ports.includes(port)) ports.push(port);
  }
  return ports;
}

function sendToRenderer(channel, payload) {
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return;
  try { win.webContents.send(channel, payload); } catch { /* 窗口正在关闭 */ }
}

function sendToMenu(channel, payload) {
  if (!menuWin || menuWin.isDestroyed() || !menuWin.webContents || menuWin.webContents.isDestroyed()) return;
  try { menuWin.webContents.send(channel, payload); } catch { /* 菜单正在关闭 */ }
}

function sendJson(message) {
  if (!currentWs || currentWs.readyState !== WebSocket.OPEN) return false;
  try {
    currentWs.send(JSON.stringify(message));
    return true;
  } catch (error) {
    log("向宿主发送失败", { error: error?.message || String(error) });
    return false;
  }
}

function notifyState() {
  sendToRenderer("pet:state", {
    connected,
    hostBootId: lastHostBootId,
    granted: grantedCapabilities,
    lifeState: lifeModel ? lifeModel.snapshot() : null,
  });
}

function resetRenderer(reason) {
  sendToRenderer("pet:reset", { reason });
}

function clearPendingUsers() {
  for (const entry of pendingUsers.values()) {
    if (entry.timer) clearTimeout(entry.timer);
  }
  pendingUsers.clear();
}

function notifyAck(id, ok, code, replyTo) {
  sendToRenderer("pet:ack", { id, ok, code, replyTo: typeof replyTo === "string" ? replyTo : "" });
}

function failPendingUser(id, code) {
  const entry = pendingUsers.get(id);
  const replyTo = entry?.frame?.payload?.replyTo;
  if (entry) {
    if (entry.timer) clearTimeout(entry.timer);
    pendingUsers.delete(id);
  }
  notifyAck(id, false, code, replyTo);
}

function sendUserAttempt(entry) {
  if (quitting || !currentWs || currentWs.readyState !== WebSocket.OPEN || !sendJson(entry.frame)) {
    failPendingUser(entry.id, "not_connected");
    return;
  }
  entry.attempts++;
  entry.timer = setTimeout(() => {
    if (!pendingUsers.has(entry.id)) return;
    if (entry.attempts >= 4) {
      // 方案 v0.10 §5：初始发送 + 最多 3 次重发，仍无 ack 才提示失败。
      failPendingUser(entry.id, "ack_timeout");
      return;
    }
    sendUserAttempt(entry);
  }, 2000);
}

function handleAck(message) {
  const id = typeof message.id === "string" ? message.id : "";
  const entry = pendingUsers.get(id);
  if (!entry) return; // 超时后到达的 ack 不再改变已经提示的结果
  if (entry.timer) clearTimeout(entry.timer);
  pendingUsers.delete(id);
  const ok = message.ok === true;
  const code = typeof message.code === "string" ? message.code : (ok ? "ok" : "unknown");
  notifyAck(id, ok, code, entry.frame.payload.replyTo);
}

function handleHostMessage(message) {
  if (!message || typeof message !== "object") return;
  if (message.type === "ping") { sendJson({ type: "pong" }); return; }
  if (message.type === "pong") { missedPongs = 0; return; }
  if (message.type === "host.capabilities") {
    setGrantedCapabilities(message.granted, message.version);
    return;
  }
  if (message.type === "host.preview") {
    sendToRenderer("pet:preview", message);
    return;
  }
  if (message.type === "say") {
    const kind = message.payload?.kind;
    if (kind === "final") {
      taskGuard.acquire(`final:${message.payload?.batchId || message.seq}`, PRIORITY.final);
      interruptLife("先把最终回答说完");
    } else if (kind === "reaction") {
      taskGuard.acquire(`bubble:${message.seq}`, PRIORITY.reaction);
      interruptLife("刚回应了轻互动");
    } else {
      interruptLife("先说一句话");
    }
    lastBubbleKind = kind || "interim";
    sendToRenderer("pet:say", message);
    return;
  }
  if (message.type === "user.ack") { handleAck(message); return; }
  if (message.type === "host.history.res") { sendToRenderer("pet:history-res", message); return; }
  // ready 已在握手阶段消费；其它 type 丢弃，不回错。
}

function stopHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  missedPongs = 0;
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (!currentWs || currentWs.readyState !== WebSocket.OPEN) return;
    if (missedPongs >= 3) {
      log("连续 3 次心跳无 pong，断开重连");
      try { currentWs.terminate(); } catch { /* 已断开 */ }
      return;
    }
    missedPongs++;
    sendJson({ type: "ping" });
  }, 30000);
  heartbeatTimer.unref?.();
}

function connectOnce(port, token) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const queued = []; // ready 之后、adopt 之前到达的消息暂存回放，避免握手竞态丢包。
    let closedResolve;
    const closed = new Promise((resolveClose) => { closedResolve = resolveClose; });
    let timer;
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      handshakeTimeout: 1500,
      perMessageDeflate: false,
      maxPayload: 2 * 1024 * 1024,
    });
    const fail = (reason) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { ws.terminate(); } catch { /* 已断开 */ }
      reject(Error(String(reason)));
    };
    timer = setTimeout(() => fail("ready timeout"), 4000);
    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL, token }));
    });
    ws.on("message", (data) => {
      let message;
      try { message = JSON.parse(data.toString("utf8")); } catch { return; }
      if (!settled) {
        if (message?.type === "ready" && message.protocol === PROTOCOL
          && typeof message.hostBootId === "string" && message.hostBootId) {
          settled = true;
          if (timer) clearTimeout(timer);
          resolve({ ws, port, hostBootId: message.hostBootId, closed, queued });
        } else if (queued.length < 20) {
          queued.push(message);
        }
        return;
      }
      handleHostMessage(message);
    });
    ws.on("close", (code) => {
      if (!settled) {
        settled = true;
        if (timer) clearTimeout(timer);
        reject(Error(`closed ${code}`));
      } else {
        closedResolve();
      }
    });
    ws.on("error", (error) => {
      if (!settled) fail(error?.message || String(error));
      else log("连接错误", { error: error?.message || String(error) });
    });
  });
}

function adopt(adopted) {
  currentWs = adopted.ws;
  connected = true;
  if (lastHostBootId !== null && lastHostBootId !== adopted.hostBootId) {
    // §3：hostBootId 变了就清掉气泡、seq、replyTo 绑定和 ack 重试。
    clearPendingUsers();
    setGrantedCapabilities([], 0);
    taskGuard.releaseAll("host_boot_id");
    resetRenderer("host_boot_id");
  }
  lastHostBootId = adopted.hostBootId;
  log("已连接 WhaleLife", { port: adopted.port, hostBootId: adopted.hostBootId });
  notifyState();
  startHeartbeat();
}

async function connectLoop() {
  if (connecting) return;
  connecting = true;
  let backoff = 1000;
  try {
    while (!quitting) {
      const token = readToken();
      if (!token) {
        log("token 文件不可读，稍后重试", { tokenFile: TOKEN_FILE });
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 10000);
        continue;
      }
      const ports = candidatePorts();
      let adopted = null;
      let lastError = "";
      for (const port of ports) {
        if (quitting) break;
        try {
          adopted = await connectOnce(port, token);
          break;
        } catch (error) {
          lastError = error?.message || String(error);
        }
      }
      if (quitting) break;
      if (!adopted) {
        log("还没连上 WhaleLife，稍后重试", { ports: ports.length, backoff, error: lastError });
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 10000);
        continue;
      }
      backoff = 1000;
      adopt(adopted);
      for (const queuedMessage of adopted.queued) handleHostMessage(queuedMessage);
      await adopted.closed;
      if (currentWs === adopted.ws) currentWs = null;
      connected = false;
      stopHeartbeat();
      clearPendingUsers();
      resetRenderer("disconnected");
      notifyState();
      log("与 WhaleLife 断开");
      await sleep(1000);
    }
  } finally {
    connecting = false;
  }
}

function startConnectLoop() {
  if (quitting) return;
  void connectLoop();
}

// ---------- 布局、命中与穿透 ----------

function getCursor() {
  try { return screen.getCursorScreenPoint(); } catch { return { x: 0, y: 0 }; }
}

function pointInRect(point, rect) {
  return !!rect && point.x >= rect.x && point.x < rect.x + rect.width && point.y >= rect.y && point.y < rect.y + rect.height;
}

function screenRect(rect) {
  if (!rect || !currentLayout) return null;
  const origin = currentLayout.window;
  return { x: origin.x + rect.x, y: origin.y + rect.y, width: rect.width, height: rect.height };
}

function hitTest(point) {
  if (!currentLayout) return false;
  if (currentLayout.peek) {
    if (currentMask) {
      const rect = { x: currentLayout.anchor.x, y: currentLayout.anchor.y, width: currentLayout.sprite.width, height: currentLayout.sprite.height };
      if (currentLayout.peek.mirror) {
        // 右侧探头是镜像显示：把屏幕坐标翻回原帧坐标再查 mask。
        const mx = rect.x + rect.width - (point.x - rect.x) - 1;
        if (maskLib.hitSpriteMask(currentMask, rect, mx, point.y)) return true;
      } else if (maskLib.hitSpriteMask(currentMask, rect, point.x, point.y)) return true;
    } else if (pointInRect(point, currentLayout.peek.visible)) {
      return true;
    }
    if (currentLayout.bubble && pointInRect(point, screenRect(currentLayout.bubble))) return true;
    return false;
  }
  const spriteScreen = { x: currentLayout.anchor.x, y: currentLayout.anchor.y, width: currentLayout.sprite.width, height: currentLayout.sprite.height };
  if (currentMask && maskLib.hitSpriteMask(currentMask, spriteScreen, point.x, point.y)) return true;
  if (currentLayout.bubble && pointInRect(point, screenRect(currentLayout.bubble))) return true;
  if (currentLayout.dialog && pointInRect(point, screenRect(currentLayout.dialog))) return true;
  return false;
}

function updateHitAndState(cursor) {
  if (!win || win.isDestroyed()) return;
  const point = cursor || getCursor();
  const hit = hitTest(point);
  machine.update({
    hit,
    flags: { dialog: dialogOpen, menu: menuOpen, dragging: flags.dragging, walking: flags.walking },
  });
}

function displayForAnchor() {
  const size = geometry.spriteSize(settings.scale);
  const center = { x: anchor.x + Math.round(size.width / 2), y: anchor.y + Math.round(size.height / 2) };
  try {
    return screen.getDisplayNearestPoint(center);
  } catch {
    return screen.getPrimaryDisplay();
  }
}

function displayById(id) {
  try {
    return screen.getAllDisplays().find((item) => String(item.id) === String(id)) || screen.getPrimaryDisplay();
  } catch {
    return screen.getPrimaryDisplay();
  }
}

function applyWindowBounds(bounds) {
  if (!win || win.isDestroyed()) return;
  const current = win.getBounds();
  if (current.x === bounds.x && current.y === bounds.y && current.width === bounds.width && current.height === bounds.height) return;
  try { win.setBounds({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }, false); } catch { /* 窗口正在关闭 */ }
}

function relayout() {
  if (!win || win.isDestroyed()) return;
  let layout;
  let layoutWorkArea;
  if (peek) {
    const display = displayById(peek.displayId);
    layoutWorkArea = display.workArea;
    layout = geometry.computePeekLayout({
      side: peek.side,
      along: peek.along,
      workArea: display.workArea,
      scale: settings.scale,
      bubble: layoutSizes.bubble,
      peekAction: !!packInfo.peekAnimationId,
    });
  } else {
    const display = displayForAnchor();
    layoutWorkArea = display.workArea;
    layout = geometry.computeLayout({
      anchor,
      workArea: display.workArea,
      scale: settings.scale,
      bubble: dialogOpen ? null : layoutSizes.bubble,
      summary: dialogOpen ? layoutSizes.summary : null,
      dialog: dialogOpen ? dialogSize : null,
      dialogPin: dialogOpen ? dialogPin : null,
      free: flags.dragging === true,
    });
  }
  anchor = layout.anchor;
  currentLayout = layout;
  applyWindowBounds(layout.window);
  sendToRenderer("pet:layout", {
    window: layout.window,
    workArea: layoutWorkArea,
    sprite: layout.sprite,
    bubble: layout.bubble,
    summary: layout.summary,
    dialog: layout.dialog,
    direction: layout.direction,
    peek: layout.peek ? { side: layout.peek.side, mirror: !!layout.peek.mirror, mode: layout.peek.mode } : null,
  });
  updateHitAndState();
}

function scheduleWindowPositionWrite(delayMs) {
  if (windowPosTimer) clearTimeout(windowPosTimer);
  windowPosTimer = setTimeout(() => {
    windowPosTimer = null;
    writeWindowPosition();
  }, Math.max(0, delayMs));
  windowPosTimer.unref?.();
}

function writeWindowPosition() {
  if (!win || win.isDestroyed()) return;
  if (peek) return; // 探头贴边位置不写盘，保留最近一次桌面内位置
  try {
    const bounds = win.getBounds();
    const display = screen.getDisplayMatching(bounds);
    fs.writeFileSync(WINDOW_FILE, JSON.stringify({
      x: bounds.x, y: bounds.y, displayId: String(display.id),
    }, null, 2) + "\n", "utf8");
  } catch (error) {
    log("窗口位置写入失败", { error: error?.message || String(error) });
  }
}

// ---------- 设置热更新 ----------

function applySettings(next) {
  const prev = settings;
  settings = next;
  const packChanged = prev.pack !== next.pack;
  const scaleChanged = prev.scale !== next.scale;
  if (packChanged) packInfo = readPack(next.pack);
  if (win && !win.isDestroyed()) {
    try { win.setAlwaysOnTop(next.alwaysOnTop); } catch { /* 忽略 */ }
  }
  if (menuWin && !menuWin.isDestroyed()) {
    try { menuWin.setAlwaysOnTop(next.alwaysOnTop); } catch { /* 忽略 */ }
  }
  if (!next.contextMenu && menuOpen) closeMenu();
  if (!next.idleWalk && flags.walking && walkState?.token === "walk") stopWalk(false);
  reactionDetector.setCooldownScale(next.interactions.cooldownScale);
  if (!next.interactions.windowPeek) windowEncounter.reset();
  if (next.life.quietMode || !next.life.enabled) {
    interruptLife(next.life.quietMode ? "开启安静陪伴" : "关闭自主生活");
    reactionDetector.reset();
  }
  if (next.life.enabled && !lifeModel) lifeModel = lifeLib.createLife(loadLifeState());
  if (packChanged || scaleChanged) {
    // 换包/缩放：关闭菜单与对话框、丢弃草稿、清 mask 缓存、重算窗口/贴边/溜达范围。
    closeMenu();
    dialogOpen = false;
    dialogPin = null;
    dialogSize = { w: geometry.DIALOG_DEFAULT_W, h: geometry.DIALOG_DEFAULT_H };
    layoutSizes = { bubble: null, summary: null };
    currentMask = null;
    actionCache = new Map();
    sendToRenderer("pet:settings", next);
    sendToRenderer("pet:rebuild", { packChanged, scaleChanged, pack: packInfo });
    relayout();
    scheduleWindowPositionWrite(300);
  } else {
    sendToRenderer("pet:settings", next);
  }
  log("设置已应用", {
    pack: next.pack, scale: next.scale, alwaysOnTop: next.alwaysOnTop,
    touch: next.touch, contextMenu: next.contextMenu, idleWalk: next.idleWalk,
  });
}

function startSettingsWatch() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    settingsWatcher = fs.watch(DATA_DIR, (_event, filename) => {
      if (filename && String(filename) !== "settings.json") return;
      if (settingsReloadTimer) clearTimeout(settingsReloadTimer);
      settingsReloadTimer = setTimeout(() => {
        settingsReloadTimer = null;
        const next = loadSettingsFromDisk();
        applySettings(next);
      }, 200);
    });
    settingsWatcher.on("error", () => { /* 目录被移除时静默，等下次重试 */ });
  } catch (error) {
    log("settings.json 监听失败", { error: error?.message || String(error) });
  }
}

// ---------- 菜单窗口 ----------

function closeMenu() {
  if (!menuOpen && !menuWin) return;
  const target = menuWin;
  menuWin = null;
  if (target && !target.isDestroyed()) {
    try { target.removeAllListeners("blur"); } catch { /* 忽略 */ }
    try { target.close(); } catch { /* 已关闭 */ }
  }
  finishMenuClose();
}

function finishMenuClose() {
  if (!menuOpen) return;
  menuOpen = false;
  taskGuard.release("user:menu");
  sendToRenderer("pet:menu-closed", { swallow: true });
  updateHitAndState();
}

function openMenu() {
  if (!settings.contextMenu || menuOpen || !win || win.isDestroyed()) return;
  const known = new Map(packInfo.actions.map((action) => [action.id, action]));
  const hasPack = packInfo.actions.length > 0;
  const items = [];
  let message = "";
  if (!hasPack) message = "还没有动作包";
  else {
    for (const id of settings.featuredActions) {
      const action = known.get(id);
      if (action) items.push({ id: action.id, name: action.name, category: action.category });
    }
    if (!items.length) message = "还没有精选动作";
  }
  const width = 212;
  const rowHeight = 34;
  const height = 12 + (items.length ? items.length * rowHeight : 40) + 12;
  const cursor = getCursor();
  const display = screen.getDisplayNearestPoint(cursor);
  const wa = display.workArea;
  const x = clamp(cursor.x, wa.x + 4, Math.max(wa.x + 4, wa.x + wa.width - width - 4));
  const y = clamp(cursor.y, wa.y + 4, Math.max(wa.y + 4, wa.y + wa.height - height - 4));
  menuOpen = true;
  if (!taskGuard.acquire("user:menu", PRIORITY.user)) { menuOpen = false; return; }
  interruptLife("打开了动作菜单");
  machine.setFlag("menu", true);
  const created = new BrowserWindow({
    width, height, x, y,
    transparent: true, frame: false, resizable: false, movable: false,
    minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, alwaysOnTop: settings.alwaysOnTop, hasShadow: false,
    show: false, backgroundColor: "#00000000",
    webPreferences: {
      preload: path.join(BASE, "menu-preload.js"),
      contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false,
    },
  });
  menuWin = created;
  created.setMenu(null);
  created.setAlwaysOnTop(settings.alwaysOnTop);
  created.loadFile(path.join(BASE, "menu.html"));
  created.webContents.once("did-finish-load", () => {
    if (menuWin === created) sendToMenu("menu:data", { items, message });
  });
  created.once("ready-to-show", () => {
    if (menuWin !== created || created.isDestroyed()) return;
    created.show();
    try { created.focus(); } catch { /* 忽略 */ }
  });
  created.on("blur", () => {
    if (menuWin === created) closeMenu();
  });
  created.on("closed", () => {
    if (menuWin === created) {
      menuWin = null;
      finishMenuClose();
    }
  });
  updateHitAndState();
}

// ---------- 拖动与溜达 ----------

function handleDragTick(cursor) {
  if (!dragState) return;
  const dx = cursor.x - dragState.startCursor.x;
  const dy = cursor.y - dragState.startCursor.y;
  const size = geometry.spriteSize(settings.scale);
  // 全屏自由拖移：可跨屏、可拖出桌面，但至少保留 25% 在桌面内，松手后贴边探头。
  const area = geometry.workAreaUnion(screen.getAllDisplays()) || dragState.display?.workArea;
  let nx = Math.round(dragState.startAnchor.x + dx);
  let ny = Math.round(dragState.startAnchor.y + dy);
  if (area) {
    const minX = area.x - Math.round(size.width * 0.75);
    const maxX = area.x + area.width - Math.round(size.width * 0.25);
    const minY = area.y - Math.round(size.height * 0.75);
    const maxY = area.y + area.height - Math.round(size.height * 0.25);
    nx = clamp(nx, Math.min(minX, maxX), Math.max(minX, maxX));
    ny = clamp(ny, Math.min(minY, maxY), Math.max(minY, maxY));
  }
  if (nx !== anchor.x || ny !== anchor.y) {
    anchor = { x: nx, y: ny };
    relayout();
  }
}

function enterPeek(info) {
  peek = {
    side: info.side,
    along: Math.round(info.along),
    displayId: String(info.displayId),
  };
  if (dialogOpen) {
    dialogOpen = false;
    dialogPin = null;
    sendToRenderer("pet:close-dialog", { reason: "peek" });
  }
  if (menuOpen) closeMenu();
  if (flags.walking) stopWalk(false);
  relayout();
  idleSince = Date.now();
  log("进入探头", { side: peek.side });
}

function finishDrag() {
  const size = geometry.spriteSize(settings.scale);
  const rect = { x: anchor.x, y: anchor.y, width: size.width, height: size.height };
  const drop = geometry.classifyDrop(rect, screen.getAllDisplays());
  if (drop.type === "peek") {
    enterPeek(drop);
    return;
  }
  peek = null;
  anchor = { x: drop.x, y: drop.y };
  relayout();
  idleSince = Date.now();
  scheduleWindowPositionWrite(300);
}

function restoreFromPeek() {
  if (!peek) return;
  const display = displayById(peek.displayId);
  const wa = display.workArea;
  const size = geometry.spriteSize(settings.scale);
  let x = clamp(Math.round(peek.along - size.width / 2), wa.x, Math.max(wa.x, wa.x + wa.width - size.width));
  let y = clamp(Math.round(peek.along - size.height / 2), wa.y, Math.max(wa.y, wa.y + wa.height - size.height));
  if (peek.side === "left") x = wa.x;
  else if (peek.side === "right") x = Math.max(wa.x, wa.x + wa.width - size.width);
  else if (peek.side === "top") y = wa.y;
  else if (peek.side === "bottom") y = Math.max(wa.y, wa.y + wa.height - size.height);
  peek = null;
  anchor = { x, y };
  relayout();
  idleSince = Date.now();
  scheduleWindowPositionWrite(300);
  log("从探头恢复", { anchor });
}

function startWalk(now, priority = PRIORITY.idleWalk, token = "walk") {
  if (peek) return;
  if (priority === PRIORITY.idleWalk && !settings.idleWalk) return;
  if (flags.walking || flags.dragging || menuOpen || dialogOpen) return;
  if (layoutSizes.bubble || layoutSizes.summary || layoutSizes.dialog) return;
  if (!packInfo.idleAnimationId || !packInfo.walkLeft || !packInfo.walkRight) return;
  if (!taskGuard.acquire(token, priority)) return;
  const cursor = getCursor();
  const display = screen.getDisplayNearestPoint(cursor);
  const wa = display.workArea;
  const size = geometry.spriteSize(settings.scale);
  // 每次开始按光标所在屏幕重新落位；单次行走不跨屏，只在该屏工作区内走。
  const nx = clamp(anchor.x, wa.x, Math.max(wa.x, wa.x + wa.width - size.width));
  const ny = clamp(anchor.y, wa.y, Math.max(wa.y, wa.y + wa.height - size.height));
  if (nx !== anchor.x || ny !== anchor.y) {
    anchor = { x: nx, y: ny };
    relayout();
  }
  const plan = walkLib.planWalk({
    spriteRect: { x: anchor.x, y: anchor.y, width: size.width, height: size.height },
    workArea: wa,
    speed: packInfo.speed,
  });
  if (!plan) return;
  walkState = { plan, startX: anchor.x, startedAt: now, workArea: wa, token };
  flags.walking = true;
  idleSince = null;
  sendToRenderer("pet:walk-start", { direction: plan.direction });
  updateHitAndState();
  log("开始溜达", { direction: plan.direction, distance: plan.distance });
}

function handleWalkTick(now) {
  if (!walkState) return;
  const cursor = getCursor();
  const elapsed = Math.max(0, now - walkState.startedAt);
  const nx = walkLib.walkPosition(walkState.startX, walkState.plan.targetX, elapsed, walkState.plan.durationMs);
  if (nx !== anchor.x) {
    anchor = { x: nx, y: anchor.y };
    relayout();
  }
  // 光标压到可见立绘立即停步 → hover；移开后回 hidden，不续走。
  if (hitTest(cursor)) {
    stopWalk(true);
    return;
  }
  if (elapsed >= walkState.plan.durationMs) stopWalk(false);
}

function stopWalk(byCursor) {
  if (!flags.walking) return;
  flags.walking = false;
  if (walkState?.token) taskGuard.release(walkState.token);
  walkState = null;
  sendToRenderer("pet:walk-stop", {});
  if (byCursor) idleSince = null;
  else {
    scheduleWindowPositionWrite(0);
    idleSince = Date.now();
  }
  updateHitAndState();
  log("结束溜达", { byCursor: byCursor === true });
}

// ---------- 光标轮询（自适应 60/120ms） ----------

function startCursorPoll() {
  stopCursorPoll();
  pollInterval = 120;
  scheduleCursorPoll();
}

function scheduleCursorPoll() {
  if (cursorTimer) clearTimeout(cursorTimer);
  cursorTimer = setTimeout(cursorTick, pollInterval);
  cursorTimer.unref?.();
}

function stopCursorPoll() {
  if (cursorTimer) clearTimeout(cursorTimer);
  cursorTimer = null;
}

function cursorTick() {
  cursorTimer = null;
  if (shuttingDown) return;
  try {
    if (win && !win.isDestroyed()) {
      const now = Date.now();
      const cursor = getCursor();
      const moved = !lastCursor || cursor.x !== lastCursor.x || cursor.y !== lastCursor.y;
      lastCursor = cursor;
      // 检测到光标移动立刻回 60ms；hidden 降到 120ms。
      if (moved && pollInterval > 60) pollInterval = 60;

      if (flags.dragging) handleDragTick(cursor);
      else if (flags.walking) handleWalkTick(now);

      const bounds = win.getBounds();
      const insideWindow = pointInRect(cursor, bounds);
      if (!flags.dragging && !flags.walking) {
        if (insideWindow) idleSince = null;
        else if (idleSince === null) idleSince = now;
      }

      updateHitAndState(cursor);
      const want = machine.mode === "hidden" ? 120 : 60;
      if (pollInterval !== want) pollInterval = want;

      // 轻互动判定：复用当前光标轮询与 alpha 命中缓存，不安装全局钩子。
      const spriteRect = currentLayout
        ? { x: currentLayout.anchor.x, y: currentLayout.anchor.y, width: currentLayout.sprite.width, height: currentLayout.sprite.height }
        : null;
      const spriteHit = !!(spriteRect && currentMask && maskLib.hitSpriteMask(currentMask, spriteRect, cursor.x, cursor.y));
      if (pointerState.pressed || pointerState.modifiers || !settings.interactions.hoverGreeting || !settings.interactions.headPat) {
        reactionDetector.reset();
      } else if (!taskGuard.busy && !flags.dragging && !flags.walking && !dialogOpen && !menuOpen && !peek && !pointerState.modifiers) {
        const scene = reactionDetector.feed({
          now,
          x: cursor.x,
          y: cursor.y,
          rect: spriteRect,
          hit: spriteHit,
          pressed: pointerState.pressed,
          modifiers: pointerState.modifiers,
          enabled: { hoverGreeting: settings.interactions.hoverGreeting, headPat: settings.interactions.headPat },
        });
        if (scene) triggerReaction(scene);
      }

      if (now - lastLifeTick >= 5000) {
        lastLifeTick = now;
        tickLife();
      }
      if (!flags.walking && idleSince !== null && now - idleSince >= IDLE_WALK_MS) startWalk(now);
    }
  } catch (error) {
    log("光标轮询异常", { error: error?.message || String(error) });
  }
  if (!shuttingDown) scheduleCursorPoll();
}

// ---------- 窗口 ----------

function createWindow() {
  const primary = screen.getPrimaryDisplay();
  const displays = screen.getAllDisplays();
  const size = geometry.spriteSize(settings.scale);
  let saved = null;
  try { saved = positionLib.parseWindowPosition(fs.readFileSync(WINDOW_FILE, "utf8")); } catch { saved = null; }
  const winW = size.width + geometry.PAD * 2;
  const winH = size.height + geometry.PAD * 2;
  const pos = positionLib.resolveStartupPosition(saved, displays, primary, winW, winH);
  anchor = { x: pos.x + geometry.PAD, y: pos.y + geometry.PAD };

  win = new BrowserWindow({
    width: winW,
    height: winH,
    x: pos.x,
    y: pos.y,
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: settings.alwaysOnTop,
    hasShadow: false,
    show: false,
    backgroundColor: "#00000000",
    webPreferences: {
      preload: path.join(BASE, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  win.setMenu(null);
  win.setMenuBarVisibility(false);
  win.setAlwaysOnTop(settings.alwaysOnTop);
  win.setIgnoreMouseEvents(true, { forward: true });
  lastIgnore = true;
  win.loadFile(path.join(BASE, "renderer", "index.html"));
  win.once("ready-to-show", () => {
    if (!win || win.isDestroyed()) return;
    win.showInactive();
    win.setIgnoreMouseEvents(machine.ignore, { forward: true });
    lastIgnore = machine.ignore;
  });
  win.webContents.once("did-finish-load", () => {
    relayout();
    lifeModel = lifeLib.createLife(loadLifeState());
    if (!lifeTimer) {
      lifeTimer = setInterval(saveLifeState, 30000);
      lifeTimer.unref?.();
    }
    startCursorPoll();
    startConnectLoop();
  });
  win.on("closed", () => {
    win = null;
    closeMenu();
  });
}

function readDoubleClickMs() {
  return new Promise((resolve) => {
    try {
      execFile("reg", ["query", "HKCU\\Control Panel\\Mouse", "/v", "DoubleClickSpeed"], { windowsHide: true, timeout: 2000 }, (error, stdout) => {
        if (error) { resolve(500); return; }
        const match = /DoubleClickSpeed\s+REG_SZ\s+(\d+)/i.exec(String(stdout));
        const value = match ? Number(match[1]) : NaN;
        resolve(Number.isFinite(value) && value >= 100 && value <= 2000 ? value : 500);
      });
    } catch {
      resolve(500);
    }
  });
}

// ---------- IPC ----------

ipcMain.handle("pet:initial", () => ({
  ...(initialPayload || { settings, pack: packInfo, connected, hostBootId: lastHostBootId, doubleClickWindowMs }),
  granted: grantedCapabilities,
  guard: taskGuard.snapshot(),
  lifeState: lifeModel ? lifeModel.snapshot() : null,
}));

ipcMain.handle("pet:load-action", (_event, actionId) => {
  try {
    return readActionAsset(String(actionId || ""));
  } catch (error) {
    log("读取动作失败", { actionId: String(actionId || ""), error: error?.message || String(error) });
    return null;
  }
});

ipcMain.handle("pet:get-pack", () => packInfo);

ipcMain.on("pet:measure", (_event, payload) => {
  if (!payload || typeof payload !== "object") return;
  const clean = (value) => {
    if (!value || typeof value !== "object") return null;
    const w = Math.max(1, Math.round(Number(value.w) || 0));
    const h = Math.max(1, Math.round(Number(value.h) || 0));
    return w > 0 && h > 0 ? { w, h } : null;
  };
  layoutSizes.bubble = clean(payload.bubble);
  layoutSizes.summary = clean(payload.summary);
  const dialog = clean(payload.dialog);
  if (dialog) {
    // 失败路径：尺寸夹到立绘所在屏工作区——必须与 relayout() 传给 computeLayout 的 workArea
    // 是同一份，否则 dialogPin 在别的屏时会出现「尺寸按 A 屏夹、位置按 B 屏夹」的错配。
    let area = null;
    try { area = displayForAnchor().workArea; } catch { area = null; }
    const max = geometry.dialogMaxSize(area);
    dialogSize = {
      w: Math.min(Math.max(geometry.DIALOG_MIN_W, dialog.w), max.w),
      h: Math.min(Math.max(geometry.DIALOG_MIN_H, dialog.h), max.h),
    };
  }
  relayout();
});

ipcMain.on("pet:sprite-state", (_event, payload) => {
  if (!payload || typeof payload !== "object") return;
  const width = Math.max(1, Math.round(Number(payload.width) || 0));
  const height = Math.max(1, Math.round(Number(payload.height) || 0));
  if (!width || !height || !payload.bits) return;
  let bits;
  try {
    bits = payload.bits instanceof Uint8Array ? payload.bits : new Uint8Array(payload.bits);
  } catch {
    return;
  }
  currentMask = {
    actionId: String(payload.actionId || ""),
    frameIndex: Number(payload.frameIndex) || 0,
    width, height, bits,
  };
  updateHitAndState();
});

ipcMain.on("pet:dialog-state", (_event, payload) => {
  const nextOpen = !!(payload && payload.open === true);
  // 关闭时、以及每次重新打开时，都丢掉手动位置，回到自动贴立绘。
  if (!nextOpen || !dialogOpen) dialogPin = null;
  if (nextOpen && !dialogOpen) {
    if (!taskGuard.acquire("user:dialog", PRIORITY.user)) return;
    interruptLife("打开了对话框");
  } else if (!nextOpen && dialogOpen) {
    taskGuard.release("user:dialog");
  }
  dialogOpen = nextOpen;
  relayout();
});

// 手动放置对话框（拖标题栏移动 / 拉右下角改尺寸时钉住左上角）。payload 为 null 表示放手回自动布局。
ipcMain.on("pet:dialog-pin", (_event, payload) => {
  if (payload === null || payload === undefined) {
    dialogPin = null;
  } else if (payload && typeof payload === "object") {
    const x = Number(payload.x);
    const y = Number(payload.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return; // 坏数据忽略，沿用原状态
    // 夹到立绘所在屏工作区（与 relayout / pet:measure 同一份）：异常大的数值
    // （1e308 之类）别原样传给 computeLayout，也不跨屏乱钉。
    let pin = null;
    try { pin = geometry.clampPinToWorkArea({ x, y }, displayForAnchor().workArea); } catch { pin = null; }
    if (!pin) return; // 取不到工作区或坏数据：沿用原状态
    dialogPin = pin;
  } else {
    return;
  }
  if (dialogOpen) relayout();
});

ipcMain.on("pet:drag-start", () => {
  if (flags.dragging) return;
  if (!taskGuard.acquire("user:drag", PRIORITY.user)) return;
  interruptLife("你拖动了我");
  if (flags.walking) stopWalk(false);
  const cursor = getCursor();
  flags.dragging = true;
  if (peek) {
    // 从贴边探头拖出：取消探头，立绘居中对齐光标开始拖动。
    const size = geometry.spriteSize(settings.scale);
    peek = null;
    anchor = {
      x: Math.round(cursor.x - size.width / 2),
      y: Math.round(cursor.y - size.height / 2),
    };
  }
  dragState = {
    startCursor: cursor,
    startAnchor: { ...anchor },
    display: displayForAnchor(),
  };
  pollInterval = 60;
  relayout();
  log("开始拖动");
});

ipcMain.on("pet:drag-end", () => {
  if (!flags.dragging) return;
  flags.dragging = false;
  taskGuard.release("user:drag");
  dragState = null;
  finishDrag();
  updateHitAndState();
  log("结束拖动", { anchor, peek: peek ? peek.side : null });
});

ipcMain.on("pet:peek-restore", () => { restoreFromPeek(); });

ipcMain.on("pet:open-menu", () => { openMenu(); });
ipcMain.on("pet:close-menu", () => { closeMenu(); });

ipcMain.on("pet:said", (_event, message) => {
  if (!message || typeof message !== "object" || typeof message.seq !== "string" || !message.seq) return;
  sendJson({
    type: "said",
    seq: message.seq,
    ok: message.ok === true,
    code: typeof message.code === "string" ? message.code : "ok",
  });
});

ipcMain.on("pet:user", (_event, payload) => {
  interruptLife("你发来了一条消息");
  const text = typeof payload?.text === "string" ? payload.text.trim() : "";
  const replyTo = typeof payload?.replyTo === "string" ? payload.replyTo : "";
  if (!text || !replyTo) {
    notifyAck("", false, "bad_payload", replyTo);
    return;
  }
  if (!currentWs || currentWs.readyState !== WebSocket.OPEN) {
    notifyAck("", false, "not_connected", replyTo);
    return;
  }
  const id = `u-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
  const frame = { type: "user", id, payload: { text, replyTo } };
  const entry = { id, frame, attempts: 0, timer: null };
  pendingUsers.set(id, entry);
  sendUserAttempt(entry);
});

ipcMain.on("pet:touch", (_event, payload) => {
  interruptLife("你摸了摸我的头");
  const seq = typeof payload?.seq === "string" && payload.seq ? payload.seq : null;
  sendJson({ type: "pet.touch", seq });
});

ipcMain.on("pet:pointer-state", (_event, payload) => {
  pointerState = {
    pressed: !!(payload && payload.pressed === true),
    modifiers: !!(payload && payload.modifiers === true),
  };
  if (pointerState.pressed || pointerState.modifiers) reactionDetector.reset();
});

ipcMain.handle("pet:guard-acquire", (_event, payload) => {
  const id = typeof payload?.id === "string" ? payload.id : "";
  const priority = Number(payload?.priority);
  return taskGuard.acquire(id, priority);
});

ipcMain.on("pet:guard-release", (_event, id) => {
  if (typeof id === "string" && id) taskGuard.release(id);
});

ipcMain.on("pet:bubble-done", (_event, payload) => {
  const kind = payload?.kind;
  if (kind === "final") {
    const batchId = typeof payload.batchId === "string" && payload.batchId ? payload.batchId : payload.seq;
    taskGuard.release(`final:${batchId}`);
  } else if (kind === "reaction") {
    taskGuard.release(`bubble:${payload.seq}`);
  }
});

ipcMain.on("pet:action-done", (_event, payload) => {
  const token = typeof payload?.token === "string" ? payload.token : "";
  if (token) taskGuard.release(token);
  else if (lifeToken) { taskGuard.release(lifeToken); lifeToken = null; }
});

ipcMain.on("pet:event", (_event, payload) => {
  if (payload && typeof payload.eventType === "string") sendEvent(payload.eventType, payload.details);
});

ipcMain.on("pet:history-req", (_event, payload) => {
  if (!payload || typeof payload !== "object") return;
  if (typeof payload.reqId !== "string" || !payload.reqId) return;
  sendJson({
    type: "pet.history.req",
    reqId: payload.reqId,
    replyTo: typeof payload.replyTo === "string" ? payload.replyTo : "",
    before: typeof payload.before === "string" && payload.before ? payload.before : null,
    limit: Number.isFinite(Number(payload.limit)) ? Number(payload.limit) : undefined,
  });
});

ipcMain.on("pet:renderer-log", (_event, text) => {
  const value = typeof text === "string" ? text.slice(0, 500) : String(text).slice(0, 500);
  log("renderer", { text: value });
});

ipcMain.on("menu:pick", (_event, actionId) => {
  if (!menuOpen) return;
  const id = typeof actionId === "string" ? actionId : "";
  closeMenu();
  if (!id) return;
  const token = `action:${Date.now()}`;
  if (!taskGuard.acquire(token, PRIORITY.action)) return;
  sendToRenderer("pet:play-action", { actionId: id, token });
});

ipcMain.on("menu:close", () => { closeMenu(); });

// ---------- 启动与退出 ----------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => { /* 第二个进程应直接退出，不抢占单实例 */ });
  app.whenReady().then(async () => {
    settings = loadSettingsFromDisk();
    packInfo = readPack(settings.pack);
    try {
      const raw = await readDoubleClickMs();
      doubleClickWindowMs = clamp(Math.round(raw / 2), 200, 350);
    } catch { doubleClickWindowMs = 250; }
    initialPayload = {
      settings, pack: packInfo, connected, hostBootId: lastHostBootId,
      doubleClickWindowMs,
    };
    createWindow();
    startSettingsWatch();
  });
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", () => {
    quitting = true;
    shuttingDown = true;
    stopCursorPoll();
    stopHeartbeat();
    clearPendingUsers();
    if (settingsReloadTimer) clearTimeout(settingsReloadTimer);
    if (windowPosTimer) clearTimeout(windowPosTimer);
    if (lifeTimer) clearInterval(lifeTimer);
    stopWindowProbe();
    saveLifeState();
    try { settingsWatcher?.close(); } catch { /* 忽略 */ }
    closeMenu();
    if (currentWs) {
      try { currentWs.close(1000, "pet_closing"); } catch { /* 已断开 */ }
      currentWs = null;
    }
  });
}
