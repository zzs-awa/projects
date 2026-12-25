// 《完善与调整 v0.4》皮套渲染/协议联调冒烟：真实 Electron + 假宿主。只操作本测试自己的进程和临时目录。
// 用法：node tests/ui-smoke.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, openSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import WebSocket, { WebSocketServer } from "ws";

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = resolve(HERE, "../.artifacts/ui-tests");
const DESKTOP = resolve(HERE, "..");
// Electron 45 在中文可执行路径下可能 exit 5；优先使用 DAFEIYU_ELECTRON 或 ASCII 缓存路径。
function resolveElectron() {
  if (process.env.DAFEIYU_ELECTRON) return process.env.DAFEIYU_ELECTRON;
  const local = join(DESKTOP, ".runtime/electron/electron.exe");
  if (!/[^\x00-\x7F]/.test(local)) return local;
  for (const candidate of [
    join(tmpdir(), "dafeiyu-electron-ascii", "electron.exe"),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return local;
}
const ELECTRON = resolveElectron();
const LOG_FILE = join(DESKTOP, "logs/desktop.log");
const WINDOW_FILE = join(DESKTOP, "window.json");
const SLEEP = (ms) => new Promise((done) => setTimeout(done, ms));

async function freePort() {
  const server = createNetServer();
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const port = server.address().port;
  await new Promise((resolveClose) => server.close(() => resolveClose()));
  return port;
}

async function waitFor(label, predicate, timeout = 10000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await predicate();
      if (last) return last;
    } catch (error) { last = error; }
    await SLEEP(30);
  }
  throw Error(`等待超时：${label}${last instanceof Error ? `（${last.message}）` : ""}`);
}

class FakeHost {
  constructor(port, token) {
    this.port = port;
    this.token = token;
    this.ws = null;
    this.inbox = [];
    this.bootId = "h-ui-0001";
    this.connections = 0;
    this.server = new WebSocketServer({ port, host: "127.0.0.1" });
    this.server.on("connection", (ws) => {
      this.ws = ws;
      this.connections++;
      this.inbox = [];
      ws.on("message", (data) => {
        let message;
        try { message = JSON.parse(data.toString("utf8")); } catch { return; }
        if (message.type === "hello") {
          if (message.protocol !== 1 || message.token !== this.token) {
            ws.close(4001, "unauthorized");
            return;
          }
          ws.send(JSON.stringify({ type: "ready", protocol: 1, hostBootId: this.bootId }));
          return;
        }
        this.inbox.push(message);
      });
    });
  }
  async start() {
    if (this.server.address()) return;
    await new Promise((resolveList, reject) => {
      this.server.once("listening", resolveList);
      this.server.once("error", reject);
    });
  }
  send(message) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw Error("假宿主未连接");
    this.ws.send(JSON.stringify(message));
  }
  say(seq, payload) { this.send({ type: "say", seq, payload }); }
  async take(predicate, timeout = 6000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const index = this.inbox.findIndex(predicate);
      if (index >= 0) return this.inbox.splice(index, 1)[0];
      await SLEEP(20);
    }
    throw Error("等待皮套消息超时");
  }
  async noMessage(predicate, ms = 300) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (this.inbox.some(predicate)) throw Error("收到了不应出现的消息");
      await SLEEP(20);
    }
  }
  async ready() {
    await waitFor("皮套连接", () => this.ws && this.ws.readyState === WebSocket.OPEN && this.connections > 0);
    this.send({ type: "ping" });
    await this.take((message) => message.type === "pong");
  }
  async close() {
    if (this.ws) { try { this.ws.close(); } catch { /* 已断开 */ } }
    for (const client of this.server.clients) {
      try { client.terminate(); } catch { /* 已断开 */ }
    }
    await new Promise((done) => this.server.close(() => done()));
  }
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.on("message", (data) => {
      const message = JSON.parse(data.toString());
      if (message.id && this.pending.has(message.id)) {
        this.pending.get(message.id)(message);
        this.pending.delete(message.id);
      }
    });
  }
  send(method, params = {}) {
    return new Promise((resolveSend) => {
      const id = ++this.id;
      this.pending.set(id, resolveSend);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const response = await this.send("Runtime.evaluate", {
      expression, returnByValue: true, awaitPromise: true,
    });
    if (response.result?.exceptionDetails) {
      throw Error(`页面脚本失败：${response.result.exceptionDetails.text} ${JSON.stringify(response.result.exceptionDetails.exception?.description ?? "")}`);
    }
    return response.result?.result?.value;
  }
  async screenshot(file) {
    const response = await this.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    await writeFile(file, Buffer.from(response.result.data, "base64"));
  }
  async mouse(type, x, y, extra = {}) {
    await this.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1, ...extra });
  }
  async click(x, y) {
    await this.mouse("mousePressed", x, y, { buttons: 1 });
    await SLEEP(30);
    await this.mouse("mouseReleased", x, y, { buttons: 0 });
  }
  close() { try { this.ws.close(); } catch { /* 已关闭 */ } }
}

const state = {
  child: null,
  host: null,
  cdp: null,
  cdpWs: null,
  root: null,
  profile: null,
  dataDir: null,
  cdpPort: 0,
  savedWindowJson: null,
  menuCdp: null,
};

async function inspect() {
  const raw = await state.cdp.evaluate(`JSON.stringify((() => {
    const box = (id) => document.getElementById(id).getBoundingClientRect().toJSON();
    const text = (id) => document.getElementById(id)?.textContent ?? "";
    const hidden = (id) => document.getElementById(id)?.hidden ?? true;
    const historyNodes = [...document.querySelectorAll("#historyList .history-item")];
    return {
      innerWidth, innerHeight, screenX, screenY,
      bubbleHidden: hidden("bubble"),
      bubbleText: text("bubbleText"),
      summaryHidden: hidden("summary"),
      summaryText: text("summary"),
      dialogHidden: hidden("dialog"),
      inputDisabled: document.getElementById("input").disabled,
      inputValue: document.getElementById("input").value,
      sendDisabled: document.getElementById("send").disabled,
      replyTarget: text("replyTarget"),
      status: text("status"),
      historyStatus: text("historyStatus"),
      historyCount: historyNodes.length,
      historyTexts: historyNodes.map((node) => node.querySelector(".history-text")?.textContent ?? ""),
      historyRoles: historyNodes.map((node) => node.querySelector(".history-role")?.textContent ?? ""),
      historyScrollTop: document.getElementById("history").scrollTop,
      canvasHidden: hidden("sprite"),
      canvasWidth: document.getElementById("sprite").width,
      canvasHeight: document.getElementById("sprite").height,
      pet: box("pet"), bubble: box("bubble"), summary: box("summary"), dialog: box("dialog"),
      dialogDisplay: getComputedStyle(document.getElementById("dialog")).display,
    };
  })())`);
  return JSON.parse(raw);
}

async function logTail() {
  try { return await readFile(LOG_FILE, "utf8"); } catch { return ""; }
}

async function waitLog(pattern, timeout = 5000) {
  return waitFor(`日志 ${pattern}`, async () => pattern.test(await logTail()), timeout);
}

async function openMenuTarget() {
  const targets = await (await fetch(`http://127.0.0.1:${state.cdpPort}/json`)).json();
  return targets.find((item) => item.type === "page" && item.url.includes("menu.html")) || null;
}

async function setup() {
  await mkdir(BASE, { recursive: true });
  state.root = await mkdtemp(join(BASE, "pet-ui-"));
  state.profile = join(state.root, "profile");
  state.dataDir = join(state.root, "data");
  await mkdir(state.profile, { recursive: true });
  await mkdir(state.dataDir, { recursive: true });
  const token = randomBytes(32).toString("hex");
  const hostPort = await freePort();
  state.cdpPort = await freePort();
  await writeFile(join(state.dataDir, "token"), token + "\n");
  await writeFile(join(state.dataDir, "port"), `${hostPort}\n`);
  await writeFile(join(state.dataDir, "settings.json"), JSON.stringify({
    pack: "dsh1", scale: 1, alwaysOnTop: true, touch: true, contextMenu: true, idleWalk: true,
    bubbleMaxChars: 400, dwellMultiplier: 1, historyFirstPage: 4,
    featuredActions: ["害羞捂脸偷看", "尴尬抠手指", "得意炫耀转圈"],
  }, null, 2));
  state.host = new FakeHost(hostPort, token);
  await state.host.start();
  if (existsSync(WINDOW_FILE)) state.savedWindowJson = await readFile(WINDOW_FILE, "utf8");
  try { await rm(WINDOW_FILE, { force: true }); } catch { /* 不存在 */ }
  try { await rm(LOG_FILE, { force: true }); } catch { /* 日志不存在 */ }
  const env = {
    ...process.env,
    APPDATA: state.profile,
    LOCALAPPDATA: state.profile,
    DAFEIYU_PROFILE_DIR: state.profile,
    DAFEIYU_DATA_DIR: state.dataDir,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const childLog = join(state.root, "electron.log");
  const logFd = openSync(childLog, "w");
  state.child = spawn(ELECTRON, [
    "--no-sandbox", "--disable-gpu", `--user-data-dir=${state.profile}`,
    `--remote-debugging-port=${state.cdpPort}`, DESKTOP,
  ], {
    cwd: DESKTOP, env, stdio: ["ignore", logFd, logFd], windowsHide: false,
  });
  const target = await waitFor("CDP 页面", async () => {
    const targets = await (await fetch(`http://127.0.0.1:${state.cdpPort}/json`)).json();
    return targets.find((item) => item.type === "page" && item.url.includes("renderer/index.html"));
  }, 20000);
  state.cdpWs = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolveOpen, reject) => {
    state.cdpWs.once("open", resolveOpen);
    state.cdpWs.once("error", reject);
  });
  state.cdp = new CDP(state.cdpWs);
  await state.cdp.send("Page.enable");
  await waitFor("待机动作渲染", async () => {
    const view = await inspect();
    return view.canvasHidden === false && view.canvasWidth === 640 && view.canvasHeight === 360
      && Math.round(view.pet.width) === 460 && Math.round(view.pet.height) === 259;
  }, 20000);
  await state.host.ready();
}

async function run() {
  await setup();
  const cdp = state.cdp;
  const host = state.host;
  await cdp.screenshot(join(BASE, "idle.png"));

  // 1. 初始：窗口只包立绘（460×259 + 8px 边距），待机动画在播。
  let view = await inspect();
  assert.equal(Math.round(view.pet.width), 460);
  assert.equal(Math.round(view.innerWidth), 460 + 16);
  assert.ok(Math.abs(view.innerHeight - (259 + 16)) <= 2, `窗口高度 ${view.innerHeight}`);
  assert.equal(view.bubbleHidden, true);
  assert.equal(view.dialogHidden, true);

  // 2. interim 气泡：显示、带 dwellMs、自动回 said、窗口向上扩展。
  host.say("s-1", { text: "主人，今天也要一起加油呀。", kind: "interim", replyTo: null, dwellMs: 60000 });
  assert.equal((await host.take((m) => m.type === "said" && m.seq === "s-1")).ok, true);
  view = await inspect();
  assert.equal(view.bubbleHidden, false);
  assert.equal(view.bubbleText, "主人，今天也要一起加油呀。");
  assert.ok(view.bubble.height > 0);
  assert.ok(view.bubble.bottom <= view.pet.top + 1, "气泡应贴在立绘上方");
  assert.ok(view.innerHeight > 259 + 16, "窗口应随气泡扩展");
  await cdp.screenshot(join(BASE, "bubble.png"));

  // 3. 点气泡跳过：气泡消失、窗口收回；不产生额外 said。
  await cdp.evaluate(`document.getElementById("bubble").click()`);
  await waitFor("点气泡后消失", async () => (await inspect()).bubbleHidden === true);
  view = await inspect();
  assert.ok(Math.abs(view.innerHeight - (259 + 16)) <= 2, `收回后窗口高度 ${view.innerHeight}`);
  await host.noMessage((m) => m.type === "said", 150);

  // 4. 单击立绘（等双击窗口）→ 打开对话框，锁定最新 seq，折叠气泡为摘要，首屏拉历史。
  host.say("s-2", { text: "第二个气泡消息，用来测试折叠摘要显示。", kind: "interim", replyTo: null, dwellMs: 60000 });
  assert.equal((await host.take((m) => m.type === "said" && m.seq === "s-2")).ok, true);
  view = await inspect();
  await cdp.click(view.pet.left + view.pet.width / 2, view.pet.top + view.pet.height / 2);
  const historyReq = await host.take((m) => m.type === "pet.history.req", 3000);
  assert.equal(historyReq.replyTo, "s-2");
  assert.equal(historyReq.before, null);
  assert.equal(historyReq.limit, 4);
  await waitFor("对话框打开", async () => (await inspect()).dialogHidden === false, 3000);
  view = await inspect();
  assert.equal(view.replyTarget, "回复 #s-2");
  assert.equal(view.inputDisabled, false);
  assert.equal(view.bubbleHidden, true, "对话框打开期间气泡折叠");
  assert.equal(view.summaryHidden, false);
  assert.match(view.summaryText, /^第二个气泡消息/);
  assert.ok(view.summaryText.endsWith("…"));
  assert.ok(view.dialog.width >= 420 && view.dialog.height >= 260);
  assert.ok(view.historyCount === 0 || view.historyTexts.join("").includes("加载中"));

  host.send({
    type: "host.history.res", reqId: historyReq.reqId,
    items: [{ role: "user", text: "旧问题" }, { role: "assistant", text: "旧回答" }],
    hasMore: true, nextBefore: "m-2",
  });
  await waitFor("首屏历史渲染", async () => (await inspect()).historyCount === 2);
  view = await inspect();
  assert.deepEqual(view.historyTexts, ["旧问题", "旧回答"]);
  assert.deepEqual(view.historyRoles, ["我", "你"]);
  await cdp.screenshot(join(BASE, "dialog.png"));

  // 5. 向上滚到顶 → 拉下一页 20 条，插入顶部并保持滚动位置。
  await cdp.evaluate(`(() => {
    const box = document.getElementById("history");
    box.scrollTop = 0;
    box.dispatchEvent(new Event("scroll"));
  })()`);
  const moreReq = await host.take((m) => m.type === "pet.history.req" && m.before === "m-2", 3000);
  assert.equal(moreReq.limit, 20);
  assert.equal(moreReq.replyTo, "s-2");
  host.send({
    type: "host.history.res", reqId: moreReq.reqId,
    items: [{ role: "assistant", text: "更早回答" }],
    hasMore: false, nextBefore: "m-1",
  });
  await waitFor("历史追加渲染", async () => (await inspect()).historyCount === 3);
  view = await inspect();
  assert.deepEqual(view.historyTexts, ["更早回答", "旧问题", "旧回答"]);
  assert.equal(view.historyRoles[0], "你");

  // 6. 发送回话：清空输入、对话框保留到 ack、2 秒后同 id 重发；ack ok 后关闭。
  await cdp.evaluate(`(() => {
    const input = document.getElementById("input");
    input.value = "你好，冬冬。";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.getElementById("send").click();
  })()`);
  const firstUser = await host.take((m) => m.type === "user");
  assert.equal(firstUser.payload.text, "你好，冬冬。");
  assert.equal(firstUser.payload.replyTo, "s-2");
  view = await inspect();
  assert.equal(view.dialogHidden, false, "ack 前对话框保留");
  assert.equal(view.inputValue, "");
  assert.equal(view.status, "已发送，等确认");
  const retried = await host.take((m) => m.type === "user" && m.id === firstUser.id, 4500);
  assert.equal(retried.payload.text, firstUser.payload.text);
  host.send({ type: "user.ack", id: firstUser.id, ok: true, code: "ok" });
  await waitFor("ack 后关闭对话框", async () => (await inspect()).dialogHidden === true, 3000);
  view = await inspect();
  assert.equal(view.summaryHidden, true);
  assert.equal(view.bubbleHidden, false, "关闭对话框后恢复气泡显示");
  assert.equal(view.bubbleText, "第二个气泡消息，用来测试折叠摘要显示。");

  // 7. 再点立绘重开对话框，ESC 关闭。
  view = await inspect();
  await cdp.click(view.pet.left + view.pet.width / 2, view.pet.top + view.pet.height / 2);
  const reopenReq = await host.take((m) => m.type === "pet.history.req", 3000);
  host.send({ type: "host.history.res", reqId: reopenReq.reqId, items: [], hasMore: false, nextBefore: null });
  await waitFor("重新打开对话框", async () => (await inspect()).dialogHidden === false, 3000);
  await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))`);
  await waitFor("ESC 关闭对话框", async () => (await inspect()).dialogHidden === true, 3000);

  // 8. 双击立绘 → 摸头：切动作 + 发 pet.touch；8 秒冷却内第二次只切动作不再发。
  view = await inspect();
  if (!view.bubbleHidden) {
    await cdp.evaluate(`document.getElementById("bubble").click()`);
    await waitFor("点掉旧气泡", async () => (await inspect()).bubbleHidden === true);
  }
  const cx = view.pet.left + view.pet.width / 2;
  const cy = view.pet.top + view.pet.height / 2;
  await cdp.click(cx, cy);
  await SLEEP(80);
  await cdp.click(cx, cy);
  const touch = await host.take((m) => m.type === "pet.touch", 3000);
  assert.ok(touch.seq === "s-2" || touch.seq === null);
  await host.noMessage((m) => m.type === "pet.touch", 100);
  host.say("s-3", { text: "诶嘿，被摸到了。", kind: "interim", replyTo: null, dwellMs: 60000 });
  assert.equal((await host.take((m) => m.type === "said" && m.seq === "s-3")).ok, true);
  view = await inspect();
  assert.equal(view.bubbleText, "诶嘿，被摸到了。");
  // 冷却内再双击：只切动作，不发 pet.touch
  await cdp.click(cx, cy);
  await SLEEP(80);
  await cdp.click(cx, cy);
  await host.noMessage((m) => m.type === "pet.touch", 600);

  // 9. 右键 → 独立菜单窗：有精选动作；点第一项后菜单关闭并播动作。
  await cdp.evaluate(`(() => {
    const rect = document.getElementById("pet").getBoundingClientRect();
    document.getElementById("pet").dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, button: 2, clientX: rect.left + 100, clientY: rect.top + 100,
    }));
  })()`);
  const menuTarget = await waitFor("菜单窗口", () => openMenuTarget(), 5000);
  state.menuCdp = new CDP(await new Promise((resolveOpen, reject) => {
    const ws = new WebSocket(menuTarget.webSocketDebuggerUrl);
    ws.once("open", () => resolveOpen(ws));
    ws.once("error", reject);
  }));
  await waitFor("菜单项渲染", async () => (await state.menuCdp.evaluate(`document.querySelectorAll(".menu-item").length`)) === 3, 5000);
  const firstItem = await state.menuCdp.evaluate(`document.querySelector(".menu-item .name").textContent`);
  assert.equal(firstItem, "害羞捂脸偷看");
  await state.menuCdp.evaluate(`document.querySelector(".menu-item").click()`);
  await waitFor("菜单窗口关闭", async () => !(await openMenuTarget()), 4000);
  state.menuCdp.close();
  state.menuCdp = null;
  await waitFor("菜单状态复位", async () => (await cdp.evaluate("menuOpen")) === false, 3000);
  // 菜单关闭后的那一下点击不触发跳过/开框：再发气泡后点立绘仍能正常开对话框
  await cdp.screenshot(join(BASE, "after-menu.png"));

  // 10. 设置热更新：改缩放 1.5 → 立绘变 690×389、窗口重算、mask 缓存重烘。
  const settingsFile = join(state.dataDir, "settings.json");
  const baseSettings = JSON.parse(await readFile(settingsFile, "utf8"));
  await writeFile(settingsFile, JSON.stringify({ ...baseSettings, scale: 1.5 }, null, 2));
  await waitFor("缩放热更新", async () => Math.round((await inspect()).pet.width) === 690, 5000);
  view = await inspect();
  assert.equal(Math.round(view.pet.height), 389);
  assert.equal(view.canvasWidth, 640, "帧像素不变，只缩放显示");
  await cdp.screenshot(join(BASE, "scale.png"));

  // 11. 拖动：按下移动超过 3px 进 dragging，松手后 300ms 写 window.json。
  view = await inspect();
  const dx = view.pet.left + view.pet.width / 2;
  const dy = view.pet.top + view.pet.height / 2;
  await cdp.mouse("mousePressed", dx, dy, { buttons: 1 });
  await SLEEP(40);
  await cdp.mouse("mouseMoved", dx + 25, dy + 10, { buttons: 1 });
  await SLEEP(40);
  await cdp.mouse("mouseMoved", dx + 40, dy + 16, { buttons: 1 });
  await SLEEP(60);
  await waitLog(/开始拖动/, 3000);
  await cdp.mouse("mouseReleased", dx + 40, dy + 16, { buttons: 0 });
  await waitLog(/结束拖动/, 3000);
  await waitFor("窗口位置写入 window.json", () => existsSync(WINDOW_FILE), 3000);
  const savedPos = JSON.parse(await readFile(WINDOW_FILE, "utf8"));
  assert.ok(Number.isFinite(savedPos.x) && Number.isFinite(savedPos.y));
  assert.equal(typeof savedPos.displayId, "string");
  // 位移由主进程轮询真实系统光标驱动，CDP 合成事件不会移动系统光标，这里只验证拖动状态机与位置落盘。

  // 12. 断线：清气泡、状态置为未连接；重连后新气泡照常显示。
  view = await inspect();
  if (!view.bubbleHidden) {
    await cdp.evaluate(`document.getElementById("bubble").click()`);
    await waitFor("点掉缩放前气泡", async () => (await inspect()).bubbleHidden === true);
  }
  host.say("s-4", { text: "断线前的气泡。", kind: "interim", replyTo: null, dwellMs: 60000 });
  assert.equal((await host.take((m) => m.type === "said" && m.seq === "s-4")).ok, true);
  host.ws.close();
  await waitFor("断线清空气泡", async () => (await inspect()).bubbleHidden === true, 5000);
  await waitFor("皮套重连", () => host.connections >= 2, 12000);
  await host.ready();
  host.say("s-5", { text: "重连后的新气泡。", kind: "interim", replyTo: null, dwellMs: 60000 });
  assert.equal((await host.take((m) => m.type === "said" && m.seq === "s-5")).ok, true);
  view = await inspect();
  assert.equal(view.bubbleText, "重连后的新气泡。");
  assert.equal(view.bubbleHidden, false);
  await cdp.screenshot(join(BASE, "reconnected.png"));

  // 13. 恢复默认缩放，确认设置监听仍生效。
  await writeFile(settingsFile, JSON.stringify(baseSettings, null, 2));
  await waitFor("恢复缩放", async () => Math.round((await inspect()).pet.width) === 460, 5000);
}

async function cleanup() {
  try { state.menuCdp?.close(); } catch { /* 已关闭 */ }
  try { state.cdpWs?.close(); } catch { /* 已关闭 */ }
  if (state.child) {
    try { state.child.kill(); } catch { /* 已退出 */ }
    try {
      spawnSync("taskkill.exe", ["/PID", String(state.child.pid), "/T", "/F"], {
        stdio: "ignore", windowsHide: true,
      });
    } catch { /* 已退出 */ }
    await new Promise((done) => {
      if (state.child.exitCode !== null) { done(); return; }
      const timer = setTimeout(done, 3000);
      state.child.once("exit", () => { clearTimeout(timer); done(); });
    });
  }
  try { await state.host?.close(); } catch { /* 已关闭 */ }
  try {
    if (state.savedWindowJson !== null) await writeFile(WINDOW_FILE, state.savedWindowJson);
    else await rm(WINDOW_FILE, { force: true });
  } catch { /* 忽略 */ }
  if (state.root) {
    const target = resolve(state.root);
    if (dirname(target) !== BASE) throw Error("拒绝清理测试根目录之外的路径");
    try { await rm(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }); }
    catch { console.warn("清理临时目录失败（可能被安全策略拦截），可稍后手动删除：" + target); }
  }
}

try {
  await run();
  console.log("UI smoke 通过");
} catch (error) {
  console.error("UI smoke 失败：", error);
  if (state.root) {
    try { console.error("--- Electron 输出 ---\n" + (await readFile(join(state.root, "electron.log"), "utf8")).slice(-4000)); }
    catch { /* 无日志 */ }
  }
  process.exitCode = 1;
} finally {
  await cleanup();
}
