// PR#2 真机交互冒烟：真实 Electron + 假宿主 + CDP，验证对话框拖动、右下角拉伸、超 4 行历史展开开关。
// 用法：node tests/pr2-dialog-smoke.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket, { WebSocketServer } from "ws";

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = resolve(HERE, "../.artifacts/ui-tests");
const DESKTOP = resolve(HERE, "..");
const ELECTRON = process.env.DAFEIYU_ELECTRON || join(DESKTOP, ".runtime/electron/electron.exe");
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
    try { last = await predicate(); if (last) return last; } catch (error) { last = error; }
    await SLEEP(30);
  }
  throw Error(`等待超时：${label}${last instanceof Error ? `（${last.message}）` : ""}`);
}

class FakeHost {
  constructor(port, token) {
    this.port = port; this.token = token; this.ws = null; this.inbox = [];
    this.bootId = "h-pr2-0001"; this.connections = 0;
    this.server = new WebSocketServer({ port, host: "127.0.0.1" });
    this.server.on("connection", (ws) => {
      this.ws = ws; this.connections++; this.inbox = [];
      ws.on("message", (data) => {
        let message;
        try { message = JSON.parse(data.toString("utf8")); } catch { return; }
        if (message.type === "hello") {
          if (message.protocol !== 1 || message.token !== this.token) { ws.close(4001, "unauthorized"); return; }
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
      this.server.once("listening", resolveList); this.server.once("error", reject);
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
  async ready() {
    await waitFor("皮套连接", () => this.ws && this.ws.readyState === WebSocket.OPEN && this.connections > 0);
    this.send({ type: "ping" });
    await this.take((m) => m.type === "pong");
  }
  async close() {
    if (this.ws) { try { this.ws.close(); } catch { /* 已断开 */ } }
    for (const client of this.server.clients) { try { client.terminate(); } catch { /* 已断开 */ } }
    await new Promise((done) => this.server.close(() => done()));
  }
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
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
    const response = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (response.result?.exceptionDetails) {
      throw Error(`页面脚本失败：${response.result.exceptionDetails.text}`);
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

const state = { child: null, host: null, cdp: null, cdpWs: null, root: null, cdpPort: 0, savedWindowJson: null };

// 用真实系统鼠标拖拽（CDP 合成事件用窗口相对坐标，screenX 会随窗口移动重算，无法正确验证 pin）
function realMouseDrag(x1, y1, x2, y2, steps = 8) {
  const code = `
import ctypes, sys, time
u = ctypes.windll.user32
x1,y1,x2,y2,steps = map(int, sys.argv[1:6])
u.SetCursorPos(x1,y1); time.sleep(0.06)
u.mouse_event(0x0002,0,0,0,0)
time.sleep(0.06)
for i in range(1, steps+1):
    u.SetCursorPos(x1+(x2-x1)*i//steps, y1+(y2-y1)*i//steps)
    time.sleep(0.03)
time.sleep(0.12)
u.mouse_event(0x0004,0,0,0,0)
`;
  const result = spawnSync("python", ["-c", code,
    String(Math.round(x1)), String(Math.round(y1)),
    String(Math.round(x2)), String(Math.round(y2)), String(steps)],
  { encoding: "utf8" });
  if (result.status !== 0) throw Error("真实鼠标拖拽失败：" + result.stderr);
}

async function inspect() {
  const raw = await state.cdp.evaluate(`JSON.stringify((() => {
    const box = (id) => document.getElementById(id).getBoundingClientRect().toJSON();
    const hidden = (id) => document.getElementById(id)?.hidden ?? true;
    const items = [...document.querySelectorAll("#historyList .history-item")].map((item) => ({
      text: item.querySelector(".history-text")?.textContent ?? "",
      expanded: item.querySelector(".history-text")?.classList.contains("expanded") ?? false,
      clipped: item.dataset.clipped === "1",
      moreHidden: item.querySelector(".history-more")?.hidden ?? true,
      moreText: item.querySelector(".history-more")?.textContent ?? "",
    }));
    return {
      screenX, screenY, innerWidth, innerHeight,
      dialogHidden: hidden("dialog"), dialog: box("dialog"),
      header: box("dialogHeader"), resizeHandle: box("resizeHandle"),
      pet: box("pet"), items,
    };
  })())`);
  return JSON.parse(raw);
}

async function setup() {
  await mkdir(BASE, { recursive: true });
  state.root = await mkdtemp(join(BASE, "pr2-ui-"));
  const profile = join(state.root, "profile");
  const dataDir = join(state.root, "data");
  await mkdir(profile, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const token = randomBytes(32).toString("hex");
  const hostPort = await freePort();
  state.cdpPort = await freePort();
  await writeFile(join(dataDir, "token"), token + "\n");
  await writeFile(join(dataDir, "port"), `${hostPort}\n`);
  await writeFile(join(dataDir, "settings.json"), JSON.stringify({
    pack: "dsh1", scale: 1, alwaysOnTop: true, touch: true, contextMenu: true, idleWalk: false,
    bubbleMaxChars: 400, dwellMultiplier: 1, historyFirstPage: 4,
  }, null, 2));
  state.host = new FakeHost(hostPort, token);
  await state.host.start();
  if (existsSync(WINDOW_FILE)) state.savedWindowJson = await readFile(WINDOW_FILE, "utf8");
  try { await rm(WINDOW_FILE, { force: true }); } catch { /* 不存在 */ }
  try { await rm(LOG_FILE, { force: true }); } catch { /* 不存在 */ }
  const env = {
    ...process.env,
    APPDATA: profile, LOCALAPPDATA: profile,
    DAFEIYU_PROFILE_DIR: profile, DAFEIYU_DATA_DIR: dataDir,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  state.child = spawn(ELECTRON, [
    "--no-sandbox", `--user-data-dir=${profile}`,
    `--remote-debugging-port=${state.cdpPort}`, DESKTOP,
  ], { cwd: DESKTOP, env, stdio: "ignore", windowsHide: false });
  const target = await waitFor("CDP 页面", async () => {
    const targets = await (await fetch(`http://127.0.0.1:${state.cdpPort}/json`)).json();
    return targets.find((item) => item.type === "page" && item.url.includes("renderer/index.html"));
  }, 20000);
  state.cdpWs = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolveOpen, reject) => {
    state.cdpWs.once("open", resolveOpen); state.cdpWs.once("error", reject);
  });
  state.cdp = new CDP(state.cdpWs);
  await state.cdp.send("Page.enable");
  await waitFor("待机动作渲染", async () => {
    const view = await inspect();
    return view.pet.width === 460 && view.pet.height === 259;
  }, 20000);
  await state.host.ready();
}

async function run() {
  await setup();
  const cdp = state.cdp;
  const host = state.host;

  // 打开对话框：先发一条消息锁定 replyTo，再点立绘
  host.say("p-1", { text: "PR2 真机测试用气泡。", kind: "interim", replyTo: null, dwellMs: 60000 });
  assert.equal((await host.take((m) => m.type === "said" && m.seq === "p-1")).ok, true);
  let view = await inspect();
  await cdp.click(view.pet.left + view.pet.width / 2, view.pet.top + view.pet.height / 2);
  const historyReq = await host.take((m) => m.type === "pet.history.req", 3000);

  const longText = "这是一条超过四行的很长很长的历史消息，".repeat(12) + "结尾标记END";
  host.send({
    type: "host.history.res", reqId: historyReq.reqId,
    items: [
      { role: "user", text: "短问题" },
      { role: "assistant", text: longText },
    ],
    hasMore: false, nextBefore: null,
  });
  await waitFor("历史渲染", async () => (await inspect()).items.length === 2);
  await SLEEP(150);
  view = await inspect();
  await cdp.screenshot(join(BASE, "pr2-dialog.png"));

  // 功能 #4：超 4 行条目出现「展开全文」开关，短消息不显示；点开关能展开/收起
  const shortItem = view.items[0];
  const longItem = view.items[1];
  assert.equal(shortItem.moreHidden, true, "短消息不应有展开按钮");
  assert.equal(longItem.moreHidden, false, "超 4 行消息应显示展开按钮");
  assert.equal(longItem.moreText, "展开全文");
  await cdp.evaluate(`document.querySelectorAll("#historyList .history-more")[1].click()`);
  await SLEEP(100);
  view = await inspect();
  assert.equal(view.items[1].expanded, true, "点开关后应展开");
  assert.equal(view.items[1].moreText, "收起");
  await cdp.evaluate(`document.querySelectorAll("#historyList .history-more")[1].click()`);
  await SLEEP(100);
  view = await inspect();
  assert.equal(view.items[1].expanded, false, "再点应收起");
  console.log("  [OK] #4 超 4 行展开全文/收起开关");

  // 功能 #3：拖标题栏移动对话框（避开右上关闭按钮），左上角随真实指针移动
  // 实测本机 SetCursorPos 与 event.screenX 为 1:1（无需 DPR 换算）。
  // 先拖到左上角，给后续「向右下拖动/拉伸」留足空间。
  let cur = await inspect();
  realMouseDrag(cur.screenX + cur.header.left + 60, cur.screenY + cur.header.top + 15, 40, 40, 10);
  await SLEEP(300);
  cur = await inspect();
  assert.ok(cur.screenX + cur.dialog.left <= 60, "应能拖到左上角附近");

  const beforeDrag = await inspect();
  const hx = beforeDrag.screenX + beforeDrag.header.left + 60;
  const hy = beforeDrag.screenY + beforeDrag.header.top + beforeDrag.header.height / 2;
  realMouseDrag(hx, hy, hx + 140, hy + 80);
  await SLEEP(300);
  const afterDrag = await inspect();
  const dx = Math.round((afterDrag.screenX + afterDrag.dialog.left) - (beforeDrag.screenX + beforeDrag.dialog.left));
  const dy = Math.round((afterDrag.screenY + afterDrag.dialog.top) - (beforeDrag.screenY + beforeDrag.dialog.top));
  assert.ok(dx >= 80 && dx <= 200, `拖动水平位移异常：${dx}`);
  assert.ok(dy >= 40 && dy <= 140, `拖动垂直位移异常：${dy}`);
  console.log(`  [OK] #3 标题栏拖动：屏幕位移 (${dx}, ${dy})，pin 生效`);
  await cdp.screenshot(join(BASE, "pr2-dragged.png"));

  // 功能 #5：拉右下角，左上角不动、宽高增大（不再乱飘）
  const beforeResize = await inspect();
  const rx = beforeResize.screenX + beforeResize.resizeHandle.left + beforeResize.resizeHandle.width / 2;
  const ry = beforeResize.screenY + beforeResize.resizeHandle.top + beforeResize.resizeHandle.height / 2;
  realMouseDrag(rx, ry, rx + 150, ry + 120);
  await SLEEP(300);
  const afterResize = await inspect();
  const ax0 = beforeResize.screenX + beforeResize.dialog.left;
  const ay0 = beforeResize.screenY + beforeResize.dialog.top;
  const ax1 = afterResize.screenX + afterResize.dialog.left;
  const ay1 = afterResize.screenY + afterResize.dialog.top;
  assert.ok(Math.abs(ax1 - ax0) <= 3, `拉伸时左上角 X 漂移：${ax1 - ax0}`);
  assert.ok(Math.abs(ay1 - ay0) <= 3, `拉伸时左上角 Y 漂移：${ay1 - ay0}`);
  assert.ok(afterResize.dialog.width >= beforeResize.dialog.width + 100, "宽度应增大");
  assert.ok(afterResize.dialog.height >= beforeResize.dialog.height + 80, "高度应增大");
  console.log(`  [OK] #5 右下角拉伸：左上角不动，尺寸 ${beforeResize.dialog.width}x${beforeResize.dialog.height} -> ${afterResize.dialog.width}x${afterResize.dialog.height}`);
  await cdp.screenshot(join(BASE, "pr2-resized.png"));

  // 边界夹取：往右下超界拖，对话框不越出工作区
  const bound = await inspect();
  const bx = bound.screenX + bound.header.left + 60;
  const by = bound.screenY + bound.header.top + 15;
  realMouseDrag(bx, by, bx + 2000, by + 1500, 12);
  await SLEEP(300);
  const afterBound = await inspect();
  const availW = await cdp.evaluate(`window.screen.availWidth`);
  const availH = await cdp.evaluate(`window.screen.availHeight`);
  assert.ok(afterBound.screenX + afterBound.dialog.left + afterBound.dialog.width <= availW + 2, "对话框右边越界");
  assert.ok(afterBound.screenY + afterBound.dialog.top + afterBound.dialog.height <= availH + 2, "对话框下边越界");
  console.log("  [OK] 越界夹回工作区");

  // ESC 关闭后清除 pin：重开对话框回到自动布局
  await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))`);
  await waitFor("ESC 关闭", async () => (await inspect()).dialogHidden === true, 3000);
  await cdp.click((await inspect()).pet.left + 230, (await inspect()).pet.top + 130);
  await host.take((m) => m.type === "pet.history.req", 3000);
  await waitFor("重开对话框", async () => (await inspect()).dialogHidden === false, 3000);
  console.log("  [OK] ESC 关闭 / 重开正常");
}

async function cleanup() {
  try { state.cdpWs?.close(); } catch { /* 已关闭 */ }
  if (state.child) {
    try { state.child.kill(); } catch { /* 已退出 */ }
    try { spawnSync("taskkill.exe", ["/PID", String(state.child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch { /* 已退出 */ }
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
    try { await rm(state.root, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 }); }
    catch { console.warn("清理临时目录失败：" + state.root); }
  }
}

try {
  await run();
  console.log("PR2 dialog smoke 通过");
} catch (error) {
  console.error("PR2 dialog smoke 失败：", error);
  process.exitCode = 1;
} finally {
  await cleanup();
}
