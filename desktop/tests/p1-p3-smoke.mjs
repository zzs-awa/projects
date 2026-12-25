// 方案 v0.14.0 P1–P3 皮套端联调冒烟：真实 Electron + 假宿主 + 真实系统光标。
// 验证轻互动、动作角色位、TaskGuard 抢占、能力门控、生活状态与预览链路。
// 用法：node tests/p1-p3-smoke.mjs（中文工作区可设 DAFEIYU_ELECTRON 指向 ASCII 路径的 Electron）
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, openSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket, { WebSocketServer } from "ws";

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = resolve(HERE, "../.artifacts/ui-tests");
const DESKTOP = resolve(HERE, "..");
const LOG_FILE = join(DESKTOP, "logs/desktop.log");
const WINDOW_FILE = join(DESKTOP, "window.json");
const SLEEP = (ms) => new Promise((done) => setTimeout(done, ms));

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
          ws.send(JSON.stringify({ type: "ready", protocol: 1, hostBootId: "h-p13-0001" }));
          ws.send(JSON.stringify({ type: "host.capabilities", granted: [], version: 1 }));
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
    await this.take((message) => message.type === "pong").catch((error) => {
      console.error("握手收件箱：", this.connections, JSON.stringify(this.inbox.map((m) => m.type)));
      throw error;
    });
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

const PS_TYPE = "using System;using System.Runtime.InteropServices;public class C{[DllImport(\"user32.dll\")]public static extern bool GetCursorPos(out POINT p);[DllImport(\"user32.dll\")]public static extern bool SetCursorPos(int X,int Y);[StructLayout(LayoutKind.Sequential)]public struct POINT{public int X,Y;}}";
function ps(command) {
  return new Promise((resolvePs, reject) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command],
      { windowsHide: true, timeout: 6000 }, (error, stdout) => error ? reject(error) : resolvePs(String(stdout).trim()));
  });
}
async function getCursor() {
  const raw = await ps(`Add-Type -TypeDefinition '${PS_TYPE}';$p=New-Object C+POINT;[void][C]::GetCursorPos([ref]$p);"$($p.X),$($p.Y)"`);
  const [x, y] = raw.split(",").map(Number);
  return { x, y };
}
async function setCursor(x, y) {
  await ps(`Add-Type -TypeDefinition '${PS_TYPE}';[void][C]::SetCursorPos(${Math.round(x)},${Math.round(y)})`);
}
async function sweepCursor(x0, x1, y, cycles) {
  await ps(`Add-Type -TypeDefinition '${PS_TYPE}';for($i=0;$i -lt ${cycles};$i++){[void][C]::SetCursorPos(${Math.round(x0)},${Math.round(y)});Start-Sleep -Milliseconds 70;[void][C]::SetCursorPos(${Math.round(x1)},${Math.round(y)});Start-Sleep -Milliseconds 70}`);
}

const state = { child: null, host: null, cdp: null, cdpWs: null, root: null, cdpPort: 0, originalCursor: null, savedWindowJson: null };

async function inspect() {
  const raw = await state.cdp.evaluate(`JSON.stringify((() => {
    const box = (id) => document.getElementById(id).getBoundingClientRect().toJSON();
    return {
      screenX, screenY,
      bubbleHidden: document.getElementById("bubble").hidden,
      bubbleText: document.getElementById("bubbleText").textContent,
      dialogHidden: document.getElementById("dialog").hidden,
      pet: box("pet"),
      smoke: window.__smoke || null,
    };
  })())`);
  return JSON.parse(raw);
}

async function setup() {
  await mkdir(BASE, { recursive: true });
  state.root = await mkdtemp(join(BASE, "pet-p13-"));
  const profile = join(state.root, "profile");
  const dataDir = join(state.root, "data");
  await mkdir(profile, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const token = randomBytes(32).toString("hex");
  const hostPort = await freePort();
  state.cdpPort = await freePort();
  await writeFile(join(dataDir, "token"), token + "\n");
  await writeFile(join(dataDir, "port"), `${hostPort}\n`);
  const settings = {
    pack: "dsh1", scale: 1, alwaysOnTop: true, touch: true, contextMenu: true, idleWalk: false,
    bubbleMaxChars: 400, dwellMultiplier: 1, historyFirstPage: 4,
    featuredActions: ["害羞捂脸偷看", "得意炫耀转圈"],
    interactions: { hoverGreeting: true, headPat: true, windowPeek: true, speech: true, cooldownScale: 0.5 },
    life: { enabled: true, quietMode: false, localModel: true, aiPlan: false },
    lines: { hoverGreeting: "挥挥手～", headPat: "别摸头啦", windowPeek: "偷偷看你" },
    actionMap: { hoverGreeting: "挥手打招呼", headPat: "摸头害羞笑", windowPeek: "歪头探看" },
  };
  await writeFile(join(dataDir, "settings.json"), JSON.stringify(settings, null, 2));
  state.host = new FakeHost(hostPort, token);
  await state.host.start();
  state.originalCursor = await getCursor();
  if (existsSync(WINDOW_FILE)) state.savedWindowJson = await readFile(WINDOW_FILE, "utf8");
  try { await rm(WINDOW_FILE, { force: true }); } catch { /* 不存在 */ }
  try { await rm(LOG_FILE, { force: true }); } catch { /* 不存在 */ }
  const env = {
    ...process.env,
    APPDATA: profile, LOCALAPPDATA: profile,
    DAFEIYU_PROFILE_DIR: profile, DAFEIYU_DATA_DIR: dataDir,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const logFd = openSync(join(state.root, "electron.log"), "w");
  state.child = spawn(ELECTRON, [
    "--no-sandbox", "--disable-gpu", `--user-data-dir=${profile}`,
    `--remote-debugging-port=${state.cdpPort}`, DESKTOP,
  ], { cwd: DESKTOP, env, stdio: ["ignore", logFd, logFd], windowsHide: false });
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
    return view.bubbleHidden === true && Math.round(view.pet.width) === 460;
  }, 20000);
  await state.host.ready();
  const initialGranted = await state.cdp.evaluate(`(async () => (await window.pet.getInitial()).granted)()`);
  await state.cdp.evaluate(`(() => {
    window.__smoke = { capabilities: { granted: ${JSON.stringify(initialGranted)} }, guard: null, reactions: [], lifeActivities: [], revokes: [] };
    window.pet.onCapabilities((p) => { window.__smoke.capabilities = p; });
    window.pet.onGuard((p) => { window.__smoke.guard = p; });
    window.pet.onReaction((p) => { window.__smoke.reactions.push(p); });
    window.pet.onLifeActivity((p) => { window.__smoke.lifeActivities.push(p); });
    window.pet.onGuardRevoke((p) => { window.__smoke.revokes.push(p); });
  })()`);
}

async function run() {
  await setup();
  const cdp = state.cdp;
  const host = state.host;

  // 1. 默认能力与生活状态快照
  const initial = await cdp.evaluate(`window.pet.getInitial()`);
  assert.deepEqual(initial.granted, [], "默认沙箱能力应为空");
  assert.equal(initial.guard.busy, false);
  assert.ok(initial.lifeState && typeof initial.lifeState.energy === "number");
  const lifeState = await host.take((m) => m.type === "pet.life.state", 12000).catch((error) => {
    console.error("宿主收件箱：", JSON.stringify(host.inbox.map((m) => m.type)));
    throw error;
  });
  assert.ok(["energy", "sleepiness", "mood", "curiosity"].every((k) => typeof lifeState.state[k] === "number"));

  // 2. 6 个衍生短动作可被真正加载（透明 WebP + 帧数）
  const derived = await cdp.evaluate(`window.pet.loadAction("挥手打招呼")`);
  assert.ok(derived && derived.spritesheet.frameCount === 24 && derived.spritesheet.fps === 12);
  assert.ok(derived.dataUrl.startsWith("data:image/webp;base64,"));
  const derivedPat = await cdp.evaluate(`window.pet.loadAction("摸头害羞笑")`);
  assert.equal(derivedPat.spritesheet.frameCount, 26);

  // 3. 设置页预览：动作 + 台词同时生效
  host.send({ type: "host.preview", actionId: "歪头探看", scene: "windowPeek", line: "预览台词" });
  await waitFor("预览气泡", async () => (await inspect()).bubbleText === "预览台词", 4000);
  await cdp.evaluate(`document.getElementById("bubble").click()`);
  await waitFor("预览气泡消失", async () => (await inspect()).bubbleHidden === true);

  // 4. reaction 气泡不绑定回复目标；final 抢占期间 reaction 被拒
  host.say("s-1", { text: "普通一句", kind: "interim", replyTo: null, dwellMs: 60000 });
  assert.equal((await host.take((m) => m.type === "said" && m.seq === "s-1")).ok, true);
  await waitFor("普通气泡显示", async () => (await inspect()).bubbleText === "普通一句", 4000);
  await cdp.evaluate(`document.getElementById("bubble").click()`);
  await waitFor("普通气泡消失", async () => (await inspect()).bubbleHidden === true, 4000);
  host.say("r-1", { text: "轻互动气泡", kind: "reaction", replyTo: null, dwellMs: 2100 });
  assert.equal((await host.take((m) => m.type === "said" && m.seq === "r-1")).ok, true);
  await waitFor("reaction 气泡显示", async () => (await inspect()).bubbleText === "轻互动气泡", 4000);
  await cdp.evaluate(`document.getElementById("bubble").click()`);
  await waitFor("reaction 气泡消失", async () => (await inspect()).bubbleHidden === true);
  let view = await inspect();
  await cdp.click(view.pet.left + view.pet.width / 2, view.pet.top + view.pet.height / 2);
  const hist = await host.take((m) => m.type === "pet.history.req", 4000);
  assert.equal(hist.replyTo, "s-1", "reaction 不应覆盖最新回复目标");
  host.send({ type: "host.history.res", reqId: hist.reqId, items: [], hasMore: false, nextBefore: null });
  await waitFor("对话框打开", async () => (await inspect()).dialogHidden === false, 4000);
  await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))`);
  await waitFor("对话框关闭", async () => (await inspect()).dialogHidden === true, 4000);

  host.say("f-1", { text: "最终回答气泡", kind: "final", batchId: "b-1", index: 1, total: 1, replyTo: null, dwellMs: 60000 });
  assert.equal((await host.take((m) => m.type === "said" && m.seq === "f-1")).ok, true);
  await waitFor("final 占用", async () => (await cdp.evaluate(`window.__smoke.guard?.highest`)) >= 80, 4000);
  host.say("r-2", { text: "不该出现的 reaction", kind: "reaction", replyTo: null, dwellMs: 2100 });
  const busy = await host.take((m) => m.type === "said" && m.seq === "r-2", 4000);
  assert.equal(busy.ok, false);
  assert.equal(busy.code, "busy");
  await cdp.evaluate(`document.getElementById("bubble").click()`);
  await waitFor("final 气泡消失", async () => (await inspect()).bubbleHidden === true, 4000);

  // 5. TaskGuard 抢占与释放
  await cdp.evaluate(`window.pet.guardAcquire({ id: "smoke:ambient", priority: 10 })`);
  await waitFor("ambient 占用", async () => (await cdp.evaluate(`window.__smoke.guard?.highest`)) === 10, 3000);
  await cdp.evaluate(`window.pet.guardAcquire({ id: "smoke:user", priority: 100 })`);
  await waitFor("user 抢占", async () => (await cdp.evaluate(`window.__smoke.guard?.highest`)) === 100, 3000);
  assert.ok((await cdp.evaluate(`window.__smoke.revokes`)).some((r) => r.id === "smoke:ambient"));
  await cdp.evaluate(`window.pet.guardRelease("smoke:user")`);
  await waitFor("占用释放完毕", async () => (await cdp.evaluate(`window.__smoke.guard?.busy`)) === false, 3000);

  // 6. 沙箱能力：授权与撤销即时生效；撤销产生 activity.interrupted
  assert.deepEqual((await cdp.evaluate(`window.__smoke.capabilities.granted`)), []);
  host.send({ type: "host.capabilities", granted: ["window.geometry"], version: 2 });
  await waitFor("能力授权下发", async () => (await cdp.evaluate(`window.__smoke.capabilities.granted`)).includes("window.geometry"), 4000);
  host.send({ type: "host.capabilities", granted: [], version: 3 });
  await waitFor("能力撤销下发", async () => (await cdp.evaluate(`window.__smoke.capabilities.granted`)).length === 0, 4000);
  const interrupted = await host.take((m) => m.type === "pet.event" && m.eventType === "activity.interrupted", 5000);
  assert.match(interrupted.details.reason, /沙箱授权撤销/);

  // 7. 真实系统光标：停留招手（自定义台词与动作角色位）
  view = await inspect();
  const hit = await cdp.evaluate(`(() => {
    const masks = [...maskCache.entries()]
      .filter(([key, bits]) => key.startsWith(idleActionId + ":") && bits && bits.length >= 640 * 360 / 8)
      .map(([, bits]) => bits);
    if (!masks.length) return null;
    // 待机动作多帧都在动：要求所选点在全部已缓存帧中均为不透明，避免动画播放中 hit 抖动。
    const hit = (fx, fy) => masks.every((bits) => {
      const i = fy * 640 + fx;
      return ((bits[i >> 3] >> (i & 7)) & 1) === 1;
    });
    for (const radius of [14, 9, 5, 2]) {
      for (let fy = 60 + radius; fy < 195 - radius; fy += 4) {
        for (let fx = 120 + radius; fx < 520 - radius; fx += 4) {
          if (!hit(fx, fy)) continue;
          let solid = true;
          for (let dy = -radius; dy <= radius && solid; dy += radius) {
            for (let dx = -radius; dx <= radius; dx += radius) {
              if (!hit(fx + dx, fy + dy)) { solid = false; break; }
            }
          }
          if (solid) return { fx, fy, radius };
        }
      }
    }
    return null;
  })()`);
  assert.ok(hit, "应找到立绘上半部不透明像素");
  const scale = view.pet.width / 640;
  const sx = view.screenX + view.pet.left + hit.fx * scale;
  const sy = view.screenY + view.pet.top + hit.fy * scale;
  await setCursor(sx, sy);
  const hover = await host.take((m) => m.type === "pet.reaction" && m.scene === "hover_greeting", 6000);
  assert.equal(hover.scene, "hover_greeting");
  const hoverAction = await cdp.evaluate(`window.__smoke.reactions.find(r => r.scene === "hover_greeting")?.actionId`);
  assert.equal(hoverAction, "挥手打招呼", "动作角色位应使用衍生短动作");
  host.say("rh-1", { text: "挥挥手～", kind: "reaction", replyTo: null, dwellMs: 2100 });
  await waitFor("自定义停留台词", async () => (await inspect()).bubbleText === "挥挥手～", 4000);
  await cdp.evaluate(`document.getElementById("bubble").click()`);
  await waitFor("停留气泡消失", async () => (await inspect()).bubbleHidden === true, 4000);

  // 8. 真实系统光标：头顶揉动摸头（在 mask 确认的不透明横向带内往复，避免 hit=false 重置判定）
  await waitFor("招手动作与占用结束", async () => (await cdp.evaluate(`window.__smoke.guard?.busy === false`)) === true, 6000);
  const band = await cdp.evaluate(`(() => {
    const masks = [...maskCache.entries()]
      .filter(([key, bits]) => key.startsWith(idleActionId + ":") && bits && bits.length >= 640 * 360 / 8)
      .map(([, bits]) => bits);
    if (!masks.length) return null;
    const hit = (fx, fy) => masks.every((bits) => {
      const i = fy * 640 + fx;
      return ((bits[i >> 3] >> (i & 7)) & 1) === 1;
    });
    for (let fy = 70; fy < 190; fy += 6) {
      for (let fx0 = 140; fx0 < 320; fx0 += 6) {
        const fx1 = fx0 + 140;
        let solid = true;
        for (let fx = fx0; fx <= fx1; fx += 6) if (!hit(fx, fy)) { solid = false; break; }
        if (solid) return { fx0, fx1, fy };
      }
    }
    return null;
  })()`);
  assert.ok(band, "应找到头顶不透明横向带");
  const x0 = view.screenX + view.pet.left + band.fx0 * scale;
  const x1 = view.screenX + view.pet.left + band.fx1 * scale;
  const y = view.screenY + view.pet.top + band.fy * scale;
  await sweepCursor(x0, x1, y, 3);
  const pat = await host.take((m) => m.type === "pet.reaction" && m.scene === "head_pat", 6000);
  assert.equal(pat.scene, "head_pat");
  const patAction = await cdp.evaluate(`window.__smoke.reactions.find(r => r.scene === "head_pat")?.actionId`);
  assert.equal(patAction, "摸头害羞笑", "摸头动作角色位应使用衍生短动作");
}

async function cleanup() {
  try {
    if (state.originalCursor) await setCursor(state.originalCursor.x, state.originalCursor.y);
  } catch { /* 光标恢复失败不阻塞清理 */ }
  try { state.cdpWs?.close(); } catch { /* 已关闭 */ }
  if (state.child) {
    try { state.child.kill(); } catch { /* 已退出 */ }
    try { spawnSync("taskkill.exe", ["/PID", String(state.child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); }
    catch { /* 已退出 */ }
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
    catch { console.warn("清理临时目录失败：" + target); }
  }
}

try {
  await run();
  console.log("P1–P3 联调 smoke 通过");
} catch (error) {
  console.error("P1–P3 联调 smoke 失败：", error);
  if (state.root) {
    try { console.error("--- Electron 输出 ---\n" + (await readFile(join(state.root, "electron.log"), "utf8")).slice(-4000)); }
    catch { /* 无日志 */ }
  }
  process.exitCode = 1;
} finally {
  await cleanup();
}
