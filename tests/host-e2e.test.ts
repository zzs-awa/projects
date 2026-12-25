/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.10 最小闭环的宿主侧端到端验证：真实插件子进程 + 本地 WebSocket + 假模型。
import { test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { previewFinal, splitBubbleText } from "../src/text.ts";

// 默认测仓库里的宿主；可用 WHALELIFE_CORE 指向正在运行的 active release。
const coreModule = await import(process.env.WHALELIFE_CORE || "../../whalelife/core/index.ts");
const boot = coreModule.boot;

process.env.DAFEIYU_NO_AUTOLAUNCH = "1";
process.env.DAFEIYU_SKIP_ACL = "1";
const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = resolve(HERE, "../.artifacts/tests");
const SOURCE = resolve(HERE, "..");

const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

class PetClient {
  private cursor = 0;
  private arrivals = 0;
  readonly messages: any[] = [];
  private readonly ws: WebSocket;
  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (data) => {
      try {
        const message = JSON.parse(data.toString("utf8"));
        message.__arrival = ++this.arrivals;
        this.messages.push(message);
      } catch { /* 测试客户端只接收合法 JSON */ }
    });
  }
  static async connect(port: number): Promise<PetClient> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((resolveOpen, reject) => {
      ws.once("open", () => resolveOpen());
      ws.once("error", reject);
    });
    return new PetClient(ws);
  }
  send(message: unknown) { this.ws.send(JSON.stringify(message)); }
  async take(predicate: (message: any) => boolean, timeout = 8000): Promise<any> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      for (let i = this.cursor; i < this.messages.length; i++) {
        if (predicate(this.messages[i])) {
          const [item] = this.messages.splice(i, 1);
          this.cursor = Math.max(0, Math.min(this.cursor, this.messages.length));
          return item;
        }
      }
      await sleep(10);
    }
    throw Error("等待皮套消息超时");
  }
  async noMessage(predicate: (message: any) => boolean, ms = 250): Promise<void> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (this.messages.some(predicate)) throw Error("收到了不应出现的消息");
      await sleep(10);
    }
  }
  close() { this.ws.close(); }
}

async function freeRange() {
  for (let base = 19000; base < 25000; base += 50) {
    let ok = true;
    for (let port = base; port < base + 3; port++) {
      const server = createNetServer();
      try {
        await new Promise<void>((resolveListen, reject) => {
          server.once("error", reject);
          server.listen(port, "127.0.0.1", () => resolveListen());
        });
      } catch { ok = false; }
      finally { await new Promise<void>((resolveClose) => server.close(() => resolveClose())); }
      if (!ok) break;
    }
    if (ok) return { portStart: base, portEnd: base + 2 };
  }
  throw Error("找不到空闲测试端口");
}

async function installPlugin(root: string, ports: { portStart: number; portEnd: number }) {
  const dest = join(root, "plugins/dafeiyu");
  await mkdir(dest, { recursive: true });
  for (const name of ["index.ts", "plugin.yaml", "package.json"]) await cp(join(SOURCE, name), join(dest, name));
  await cp(join(SOURCE, "src"), join(dest, "src"), { recursive: true });
  await cp(join(SOURCE, "node_modules/ws"), join(dest, "node_modules/ws"), { recursive: true });
  await mkdir(join(dest, "data"), { recursive: true });
  const fixtureDesktop = join(root, "desktop-fixture");
  const packDir = join(fixtureDesktop, "assets", "packs", "dsh1");
  await mkdir(packDir, { recursive: true });
  await writeFile(join(packDir, "manifest.json"), JSON.stringify({ id: "dsh1", name: "测试动作包" }));
  await writeFile(join(packDir, "actions.json"), JSON.stringify({
    animations: [
      { id: "害羞捂脸偷看", name: "害羞捂脸偷看", category: "情绪反应" },
      { id: "得意炫耀转圈", name: "得意炫耀转圈", category: "情绪反应" },
    ],
  }));
  await writeFile(join(packDir, "avatar.webp"), Buffer.from("fake-webp"));
  await writeFile(join(dest, "data/config.json"), JSON.stringify({
    ...ports,
    autoLaunch: false,
    desktopDir: fixtureDesktop,
    openText: "请用当前人格主动和对方说一句自然、简短的话。",
  }));
  return dest;
}

async function waitPortFile(file: string, timeout = 15000): Promise<number> {
  const deadline = Date.now() + timeout;
  let last: any;
  while (Date.now() < deadline) {
    try {
      const value = Number((await readFile(file, "utf8")).trim());
      if (Number.isInteger(value) && value > 0) return value;
    } catch (error) { last = error; }
    await sleep(50);
  }
  throw Error(`等待端口文件超时：${last?.message ?? file}`);
}

async function fixture(t: any) {
  await mkdir(BASE, { recursive: true });
  const root = await mkdtemp(join(BASE, "dafeiyu-host-e2e-"));
  t.after(async () => {
    const target = resolve(root);
    if (dirname(target) !== BASE) throw Error("拒绝清理测试根目录之外的路径");
    await rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const ports = await freeRange();
  const pluginDir = await installPlugin(root, ports);
  await mkdir(join(root, "config"), { recursive: true });
  await writeFile(join(root, "a.md"), "# A\n你是人格甲，记住人格标记青柠。用简短中文回答。\n");
  await writeFile(join(root, "b.md"), "# B\n你是人格乙，记住人格标记海盐。用简短中文回答。\n");
  await writeFile(join(root, "config/config.json"), JSON.stringify({
    log: { level: "error" },
    web: { port: 0, open_browser_on_start: false },
    providers: [{ id: "test", base_url: "https://unused.invalid/v1", api_key: "synthetic" }],
    models: [{ id: "chat", name: "Test", provider: "test", model: "test", type: "chat", enabled: true, context_window: 128000 }],
    model_bindings: { chat: "chat" },
    personas: {
      a: { name: "A", file: "a.md", permission: "full", model: "chat" },
      b: { name: "B", file: "b.md", permission: "full", model: "chat" },
    },
    channels: { web: { persona: "a", permission: "full" } },
    memory: { root: "memory", budget_tokens: 6000, diary_enabled: false },
  }));
  let app: any;
  t.after(async () => { await app?.close(); });
  app = await boot(root);
  const plugin = app.runtime.records.get("dafeiyu");
  assert.equal(plugin?.status, "active", `插件未激活：${plugin?.error ?? "unknown"}`);
  const port = await waitPortFile(join(pluginDir, "data/port"));
  const token = (await readFile(join(pluginDir, "data/token"), "utf8")).trim();

  const requests: any[] = [];
  let reply: (input: any) => any = () => ({ text: "默认回答。", toolCalls: [], usage: { prompt_tokens: 10, completion_tokens: 3 } });
  app.llm.chat = async (input: any) => {
    requests.push(JSON.parse(JSON.stringify(input)));
    return reply(input);
  };
  const network: any = await PetClient.connect(port);
  network.send({ type: "hello", protocol: 1, token });
  const ready = await network.take((message) => message.type === "ready");
  assert.equal(ready.protocol, 1);
  assert.match(ready.hostBootId, /^h-[0-9a-f]{8}$/);
  t.after(() => network.close());

  const current = await app.sessions.current();
  const other = await app.sessions.create("另一个会话");
  return {
    root, pluginDir, port, token, network, app, requests,
    current, other,
    setReply(fn: (input: any) => any) { reply = fn; },
    async petSay(sessionId: string, text: string) {
      return app.tools.call("pet_say", { text }, { id: sessionId, permission: "full" });
    },
    async connectPet() {
      const client = await PetClient.connect(port);
      client.send({ type: "hello", protocol: 1, token });
      await client.take((message) => message.type === "ready");
      return client;
    },
    async waitFor(predicate: () => Promise<boolean> | boolean, timeout = 8000) {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if (await predicate()) return;
        await sleep(30);
      }
      throw Error("等待条件超时");
    },
  };
}

test("宿主侧最小闭环：pet_say、回话 ack/最终批次、旧会话例外、宿主发起、断线清映射", async (t) => {
  const f = await fixture(t);
  const { app, network, current, other, requests } = f;

  // 1. pet_say：只允许当前 Web 会话；分段返回 seq/seqs。
  const interimText = "主动冒泡的第一句。".repeat(12);
  const first = await f.petSay(current, interimText);
  assert.equal(first.ok, true);
  assert.equal(first.result.ok, true);
  assert.equal(first.result.status, "accepted");
  assert.ok(first.result.seqs.length > 1);
  assert.equal(first.result.seq, first.result.seqs[0]);
  const interimMessages: any[] = [];
  for (const seq of first.result.seqs) {
    interimMessages.push(await network.take((m) => m.type === "say" && m.seq === seq));
  }
  for (const message of interimMessages) {
    assert.equal(message.payload.kind, "interim");
    assert.equal(message.payload.replyTo, null);
    network.send({ type: "said", seq: message.seq, ok: true, code: "ok" });
  }
  const replyTarget = interimMessages.at(-1).seq;

  // 2. 用户回话：先 ack，最终回答按入站 peer 放行，并经 400 字预览/分段。
  const finalText = "这是最终回答，带标点。".repeat(60);
  f.setReply(() => ({ text: finalText, toolCalls: [], usage: { prompt_tokens: 30, completion_tokens: 12 } }));
  const beforeRequests = requests.length;
  network.send({ type: "user", id: "u-1", payload: { text: "回你一句", replyTo: replyTarget } });
  const ack = await network.take((m) => m.type === "user.ack" && m.id === "u-1");
  assert.equal(ack.ok, true);
  assert.equal(ack.code, "ok");
  const firstFinal = await network.take((m) => m.type === "say" && m.payload.kind === "final");
  assert.ok(ack.__arrival < firstFinal.__arrival, "user.ack 必须先于最终回答");
  assert.equal(firstFinal.payload.replyTo, "u-1");
  const batchId = firstFinal.payload.batchId;
  const total = firstFinal.payload.total;
  const finalMessages = [firstFinal];
  for (let i = 1; i < total; i++) {
    finalMessages.push(await network.take((m) => m.type === "say" && m.payload.kind === "final" && m.payload.batchId === batchId));
  }
  finalMessages.sort((a, b) => a.payload.index - b.payload.index);
  assert.deepEqual(finalMessages.map((m) => m.payload.index), Array.from({ length: total }, (_, i) => i + 1));
  const expected = splitBubbleText(previewFinal(finalText).text, { protected: previewFinal(finalText).protected });
  assert.deepEqual(finalMessages.map((m) => m.payload.text), expected);
  assert.ok(finalMessages.at(-1).payload.text.includes("全文在 WhaleLife"));
  assert.equal(requests.length, beforeRequests + 1);
  const request = requests.at(-1);
  assert.match(JSON.stringify(request), /\[回复气泡 #s-/);
  assert.match(JSON.stringify(request), /回你一句/);
  assert.match(JSON.stringify(request), /人格标记青柠/);

  // 3. 同一 user.id 重发：返回缓存 ack，不再起模型、不再冒最终回答。
  const requestCount = requests.length;
  network.send({ type: "user", id: "u-1", payload: { text: "回你一句", replyTo: replyTarget } });
  const duplicateAck = await network.take((m) => m.type === "user.ack" && m.id === "u-1");
  assert.equal(duplicateAck.ok, true);
  await network.noMessage((m) => m.type === "say" && m.payload.kind === "final", 250);
  assert.equal(requests.length, requestCount);

  // 4. 气泡被丢后，对应 seq 不再可回复。
  const dropped = await f.petSay(current, "这条会被队列丢掉。");
  assert.equal(dropped.result.ok, true);
  network.send({ type: "said", seq: dropped.result.seq, ok: false, code: "queue_full" });
  await sleep(50);
  network.send({ type: "user", id: "u-dropped", payload: { text: "回丢掉的", replyTo: dropped.result.seq } });
  const droppedAck = await network.take((m) => m.type === "user.ack" && m.id === "u-dropped");
  assert.equal(droppedAck.ok, false);
  assert.equal(droppedAck.code, "unknown_reply_to");

  // 5. 切到别的 Web 会话：旧会话不能主动说；旧气泡仍可按 seq 回原会话，最终回答仍能上桌。
  const oldBubble = await f.petSay(current, "旧会话里留下的气泡。");
  assert.equal(oldBubble.result.ok, true);
  await network.take((m) => m.type === "say" && m.seq === oldBubble.result.seq);
  network.send({ type: "said", seq: oldBubble.result.seq, ok: true, code: "ok" });
  await app.memory.currentSession({ id: other });
  app.config.channels.web.persona = "b";
  assert.equal(await app.sessions.current(), other);
  const blocked = await f.petSay(current, "旧会话不该主动说。");
  assert.equal(blocked.result.ok, false);
  assert.equal(blocked.result.code, "not_allowed");
  await network.noMessage((m) => m.type === "say" && m.payload.text?.includes("旧会话不该主动说"), 200);
  const newBubble = await f.petSay(other, "新会话可以主动说。");
  assert.equal(newBubble.result.ok, true);
  await network.take((m) => m.type === "say" && m.seq === newBubble.result.seq);
  network.send({ type: "said", seq: newBubble.result.seq, ok: true, code: "ok" });

  const oldFinal = "旧会话的最终回答。";
  f.setReply(() => ({ text: oldFinal, toolCalls: [], usage: { prompt_tokens: 15, completion_tokens: 5 } }));
  network.send({ type: "user", id: "u-old", payload: { text: "回复旧气泡", replyTo: oldBubble.result.seq } });
  const oldAck = await network.take((m) => m.type === "user.ack" && m.id === "u-old");
  assert.equal(oldAck.ok, true);
  const oldFinalMessage = await network.take((m) => m.type === "say" && m.payload.kind === "final" && m.payload.replyTo === "u-old");
  assert.equal(oldFinalMessage.payload.text, oldFinal);
  assert.match(JSON.stringify(requests.at(-1)), /人格标记海盐/);
  await f.waitFor(async () => {
    const rows = await app.memory.readSession(current);
    return rows.some((row: any) => row.type === "message" && row.role === "assistant" && row.text?.includes(oldFinal));
  });
  assert.equal(await app.sessions.current(), other, "旧气泡回话不应切走当前 Web 会话");
  assert.equal((await app.memory.readSession(other)).some((row: any) => row.text?.includes(oldFinal)), false);

  // 6. 宿主发起：当前会话、已连接、用 transient 开一轮；最终回答自动冒泡，replyTo 为 null。
  const openText = "宿主主动开场回答。";
  f.setReply(() => ({ text: openText, toolCalls: [], usage: { prompt_tokens: 18, completion_tokens: 6 } }));
  const service = app.runtime.services.get("dafeiyu").value;
  const opened = await service.open();
  assert.deepEqual(opened, { ok: true, status: "accepted", sessionId: other });
  const openedFinal = await network.take((m) => m.type === "say" && m.payload.kind === "final" && m.payload.replyTo === null);
  assert.equal(openedFinal.payload.text, openText);
  await f.waitFor(async () => {
    const rows = await app.memory.readSession(other);
    return rows.some((row: any) => row.type === "message" && row.role === "assistant" && row.text === openText);
  });
  const openRequest = requests.at(-1);
  assert.match(JSON.stringify(openRequest), /人格标记海盐/);
  assert.equal(JSON.stringify(await app.memory.readSession(other)).includes("请用当前人格"), false, "宿主发起输入不应进入用户历史");

  // 7. 断线清 seq 映射：重连后旧气泡不可再回复。
  network.close();
  await sleep(80);
  const reconnected = await f.connectPet();
  reconnected.send({ type: "user", id: "u-after-reconnect", payload: { text: "回旧气泡", replyTo: newBubble.result.seq } });
  const afterAck = await reconnected.take((m) => m.type === "user.ack" && m.id === "u-after-reconnect");
  assert.equal(afterAck.ok, false);
  assert.equal(afterAck.code, "unknown_reply_to");
  reconnected.close();
});

// 《完善与调整 v0.4》宿主侧增量：dwellMs、摸头句子池、历史翻页、设置页与设置热生效。
test("v0.4 增量：dwellMs、pet.touch 本地句子池、pet.history.req 翻页、设置页读写与热生效", async (t) => {
  const f = await fixture(t);
  const { app, network, current, requests } = f;

  // 1. 设置文件在启动时由宿主种下默认值。
  const settingsFile = join(f.pluginDir, "data/settings.json");
  const seeded = JSON.parse(await readFile(settingsFile, "utf8"));
  assert.equal(seeded.bubbleMaxChars, 400);
  assert.equal(seeded.dwellMultiplier, 1);
  assert.equal(seeded.historyFirstPage, 4);

  // 2. interim 气泡带 dwellMs（默认倍率 1：25 字 → 1 + 25×0.12 = 4 秒）。
  const bubbleText = "一".repeat(25);
  const said = await f.petSay(current, bubbleText);
  assert.equal(said.result.ok, true);
  const bubble = await network.take((m) => m.type === "say" && m.seq === said.result.seq);
  assert.equal(bubble.payload.kind, "interim");
  assert.equal(bubble.payload.dwellMs, 4000);
  network.send({ type: "said", seq: bubble.seq, ok: true, code: "ok" });

  // 3. 摸头：不调模型、不写历史，只回一句本地句子池里的 reaction 气泡，固定 2.1 秒。
  const requestsBeforeTouch = requests.length;
  const rowsBeforeTouch = (await app.memory.readSession(current, 100)).length;
  network.send({ type: "pet.touch", seq: null });
  const touched = await network.take((m) => m.type === "say" && m.payload.kind === "reaction" && m.payload.replyTo === null);
  assert.ok(touched.payload.text.length > 0);
  assert.equal(touched.payload.text.includes(bubbleText), false);
  assert.equal(touched.payload.dwellMs, 2100);
  network.send({ type: "said", seq: touched.seq, ok: true, code: "ok" });
  await sleep(120);
  assert.equal(requests.length, requestsBeforeTouch, "摸头不应调用模型");
  const rowsAfterTouch = await app.memory.readSession(current, 100);
  assert.equal(rowsAfterTouch.length, rowsBeforeTouch, "摸头不应写入会话历史");
  assert.equal(JSON.stringify(rowsAfterTouch).includes(touched.payload.text), false);

  // 4. 两轮桌面回话，供历史翻页查询。
  const ask = async (id: string, text: string, answer: string, replyTo: string) => {
    f.setReply(() => ({ text: answer, toolCalls: [], usage: { prompt_tokens: 12, completion_tokens: 5 } }));
    network.send({ type: "user", id, payload: { text, replyTo } });
    const ack = await network.take((m) => m.type === "user.ack" && m.id === id);
    assert.equal(ack.ok, true);
    const final = await network.take((m) => m.type === "say" && m.payload.kind === "final" && m.payload.replyTo === id);
    return final;
  };
  const bubble2 = await f.petSay(current, "第二个气泡");
  await network.take((m) => m.type === "say" && m.seq === bubble2.result.seq);
  network.send({ type: "said", seq: bubble2.result.seq, ok: true, code: "ok" });
  const final1 = await ask("u-h1", "第一条用户消息", "第一条最终回答。", said.result.seq);
  const final2 = await ask("u-h2", "第二条用户消息", "第二条最终回答。", bubble2.result.seq);
  assert.ok(final1.payload.dwellMs >= 2500 && final2.payload.dwellMs >= 2500);
  network.send({ type: "said", seq: final1.seq, ok: true, code: "ok" });
  network.send({ type: "said", seq: final2.seq, ok: true, code: "ok" });
  await f.waitFor(async () => {
    const rows = await app.memory.readSession(current, 100);
    return rows.some((row: any) => row.role === "assistant" && row.text === "第二条最终回答。");
  });

  // 5. 历史翻页：按 replyTo 找原会话，剥引用前缀、只回 user/assistant，游标可继续向前。
  network.send({ type: "pet.history.req", reqId: "h-1", replyTo: bubble2.result.seq, before: null, limit: 2 });
  const page1 = await network.take((m) => m.type === "host.history.res" && m.reqId === "h-1");
  assert.equal(page1.items.length, 2);
  assert.deepEqual(page1.items.map((item: any) => item.role), ["user", "assistant"]);
  assert.equal(page1.items[0].text, "第二条用户消息");
  assert.equal(page1.items[1].text, "第二条最终回答。");
  assert.equal(page1.hasMore, true);
  assert.equal(typeof page1.nextBefore, "string");

  network.send({ type: "pet.history.req", reqId: "h-2", replyTo: bubble2.result.seq, before: page1.nextBefore, limit: 2 });
  const page2 = await network.take((m) => m.type === "host.history.res" && m.reqId === "h-2");
  assert.deepEqual(page2.items.map((item: any) => item.role), ["user", "assistant"]);
  assert.equal(page2.items[0].text, "第一条用户消息");
  assert.equal(page2.items[1].text, "第一条最终回答。");
  assert.equal(page2.hasMore, false);
  assert.equal(typeof page2.nextBefore, "string");

  // 6. 拿不准就回空表：未知 replyTo、非法 before、超界 limit 夹到 50。
  network.send({ type: "pet.history.req", reqId: "h-3", replyTo: "s-99999", before: null, limit: 5 });
  const emptyByReply = await network.take((m) => m.type === "host.history.res" && m.reqId === "h-3");
  assert.deepEqual(emptyByReply.items, []);
  assert.equal(emptyByReply.hasMore, false);
  assert.equal(emptyByReply.nextBefore, null);

  network.send({ type: "pet.history.req", reqId: "h-4", replyTo: bubble2.result.seq, before: "not-an-id", limit: 5 });
  const emptyByBefore = await network.take((m) => m.type === "host.history.res" && m.reqId === "h-4");
  assert.deepEqual(emptyByBefore.items, []);
  assert.equal(emptyByBefore.hasMore, false);

  network.send({ type: "pet.history.req", reqId: "h-5", replyTo: bubble2.result.seq, before: null, limit: 9999 });
  const clamped = await network.take((m) => m.type === "host.history.res" && m.reqId === "h-5");
  assert.ok(clamped.items.length >= 2 && clamped.items.length <= 50);
  assert.equal(clamped.items.at(-1).text, "第二条最终回答。");

  // 7. 设置页：登录控制台后读页面、样式、脚本、状态，再 POST 保存并热生效。
  const baseUrl = `http://127.0.0.1:${app.web.server.address().port}`;
  const login = await fetch(new URL("/api/login", baseUrl), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "" }),
  });
  const cookie = (login.headers.getSetCookie?.()[0] || "").split(";")[0];
  await login.text();
  assert.ok(cookie, "控制台登录应返回 cookie");

  const pageRes = await fetch(new URL("/plugins/dafeiyu/settings", baseUrl), { headers: { cookie } });
  assert.equal(pageRes.status, 200);
  assert.match(pageRes.headers.get("content-type") ?? "", /text\/html/);
  assert.match(pageRes.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  const html = await pageRes.text();
  for (const label of ["外观", "交互", "对话", "关于", "摸头", "闲时溜达", "气泡字数上限", "历史首屏条数"]) {
    assert.ok(html.includes(label), `设置页缺少「${label}」`);
  }
  for (const asset of ["settings.css", "settings.js"]) {
    const res = await fetch(new URL(`/plugins/dafeiyu/${asset}`, baseUrl), { headers: { cookie } });
    assert.equal(res.status, 200, asset);
    await res.text();
  }
  const statusRes = await fetch(new URL("/api/status", baseUrl), { headers: { cookie } });
  const status = await statusRes.json();
  assert.ok(status.pluginPages.some((p: any) => p.path === "/plugins/dafeiyu/settings" && p.settings === true));

  const stateRes = await fetch(new URL("/plugins/dafeiyu/api/state", baseUrl), { headers: { cookie } });
  assert.equal(stateRes.status, 200);
  const state = await stateRes.json();
  assert.equal(state.settings.bubbleMaxChars, 400);
  assert.equal(state.defaults.scale, 1);
  assert.equal(state.limits.bubbleMaxChars.max, 800);
  assert.deepEqual(state.packs.map((p: any) => p.id), ["dsh1"]);
  assert.ok(state.actions.length > 0, "应读到动作包的动作列表");
  assert.equal(state.about.version, "0.16.0");
  assert.equal(state.about.dataDir, join(f.pluginDir, "data"));
  assert.equal(JSON.stringify(state).includes(f.token), false, "状态接口不得泄露 token");

  const badRes = await fetch(new URL("/plugins/dafeiyu/api/settings", baseUrl), {
    method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({}),
  });
  assert.equal(badRes.status, 400);
  await badRes.text();

  const saveRes = await fetch(new URL("/plugins/dafeiyu/api/settings", baseUrl), {
    method: "POST", headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({
      settings: {
        pack: "dsh1", scale: 9, alwaysOnTop: false, touch: true, contextMenu: true, idleWalk: false,
        bubbleMaxChars: 800, dwellMultiplier: 2.0, historyFirstPage: 20,
        featuredActions: ["害羞捂脸偷看", "害羞捂脸偷看", " 得意炫耀转圈 ", "", 42],
      },
    }),
  });
  assert.equal(saveRes.status, 200);
  const saved = await saveRes.json();
  assert.equal(saved.ok, true);
  assert.equal(saved.settings.scale, 1.5);
  assert.equal(saved.settings.bubbleMaxChars, 800);
  assert.equal(saved.settings.dwellMultiplier, 2.0);
  assert.deepEqual(saved.settings.featuredActions, ["害羞捂脸偷看", "得意炫耀转圈"]);
  assert.equal(saved.settings.idleWalk, false);
  const onDisk = JSON.parse(await readFile(settingsFile, "utf8"));
  assert.deepEqual(onDisk, saved.settings);

  // 8. 设置热生效：interim 的 dwellMs 用新倍率（25 字 × 2 → 8 秒）。
  const hot = await f.petSay(current, bubbleText);
  const hotBubble = await network.take((m) => m.type === "say" && m.seq === hot.result.seq);
  assert.equal(hotBubble.payload.dwellMs, 8000);
  network.send({ type: "said", seq: hot.seq, ok: true, code: "ok" });

  // 9. 最终回答按 800 字上限预览，但 2.0 倍率装不进 60 秒预算 → 末尾追加收尾气泡。
  const longAnswer = "这是一段很长的最终回答，用来测试分段与停留预算。".repeat(60);
  f.setReply(() => ({ text: longAnswer, toolCalls: [], usage: { prompt_tokens: 30, completion_tokens: 12 } }));
  network.send({ type: "user", id: "u-long", payload: { text: "说长一点", replyTo: bubble2.result.seq } });
  await network.take((m) => m.type === "user.ack" && m.id === "u-long");
  const firstLong = await network.take((m) => m.type === "say" && m.payload.kind === "final" && m.payload.replyTo === "u-long");
  const total = firstLong.payload.total;
  const longMessages = [firstLong];
  for (let i = 1; i < total; i++) {
    longMessages.push(await network.take((m) => m.type === "say" && m.payload.kind === "final" && m.payload.batchId === firstLong.payload.batchId));
  }
  longMessages.sort((a, b) => a.payload.index - b.payload.index);
  assert.ok(total > 1);
  const closing = longMessages.at(-1);
  assert.equal(closing.payload.text, "（以下略，全文在 WhaleLife）");
  assert.equal(closing.payload.dwellMs, 2500);
  const bodyMs = longMessages.slice(0, -1).reduce((sum, m) => sum + m.payload.dwellMs, 0);
  assert.ok(bodyMs <= 60000, `正片停留 ${bodyMs}ms 超出 60 秒预算`);
  network.close();
  await sleep(120);
});

// 方案 v0.13.0 P0：协议增量、轻互动场景句子池、事实日志与沙箱能力门控（零副作用）。
test("v0.13 增量：host.capabilities、pet.reaction 不写历史、pet.event 事实日志与能力门控", async (t) => {
  const f = await fixture(t);
  const { app, network, current, requests } = f;
  const baseUrl = `http://127.0.0.1:${app.web.server.address().port}`;
  const login = await fetch(new URL("/api/login", baseUrl), { method: "POST" });
  const cookie = (login.headers.getSetCookie?.()[0] || "").split(";")[0];
  assert.ok(cookie, "控制台登录应返回 cookie");

  const caps = await network.take((m) => m.type === "host.capabilities");
  assert.deepEqual(caps.granted, []);
  assert.equal(caps.version, 1);

  const requestsBefore = requests.length;
  const rowsBefore = (await app.memory.readSession(current, 100)).length;
  network.send({ type: "pet.reaction", scene: "hover_greeting" });
  const reaction = await network.take((m) => m.type === "say" && m.payload.kind === "reaction");
  assert.equal(reaction.payload.dwellMs, 2100);
  assert.ok(reaction.payload.text.length > 0 && reaction.payload.text.length <= 40);
  network.send({ type: "said", seq: reaction.seq, ok: true, code: "ok" });
  // 45 秒冷却内重复触发不应再冒泡。
  network.send({ type: "pet.reaction", scene: "hover_greeting" });
  await network.noMessage((m) => m.type === "say" && m.payload.kind === "reaction", 250);
  // 未知 scene 直接丢弃。
  network.send({ type: "pet.reaction", scene: "unknown_scene" });
  await network.noMessage((m) => m.type === "say", 150);

  // 窗口偶遇未授予 window.geometry 时不应冒泡。
  network.send({ type: "pet.reaction", scene: "window_peek" });
  await network.noMessage((m) => m.type === "say" && m.payload.kind === "reaction", 200);

  network.send({ type: "pet.event", eventType: "user.touched", id: "evt-touch-1", details: { reason: "测试" } });
  network.send({ type: "pet.capability.request", id: "file.archive" });
  await sleep(180);
  assert.equal(requests.length, requestsBefore, "轻互动不应调用模型");
  assert.equal((await app.memory.readSession(current, 100)).length, rowsBefore, "轻互动不应写入会话历史");

  const stateRes = await fetch(new URL("/plugins/dafeiyu/api/state", baseUrl), { headers: { cookie } });
  const state = await stateRes.json();
  assert.equal(state.capabilities.length, 8);
  assert.ok(state.capabilities.every((item: any) => item.status === "not_authorized"));
  assert.equal(state.experience.recent.some((item: any) => item.id === "evt-touch-1"), true);
  assert.equal(state.experience.recent.some((item: any) => item.type === "capability.called" && item.details.code === "not_authorized"), true);

  // 预览接口只下发动作与气泡，不写历史、不调模型。
  const previewRes = await fetch(new URL("/plugins/dafeiyu/api/preview", baseUrl), {
    method: "POST", headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ scene: "head_pat", actionId: "害羞捂脸偷看", line: "预览台词" }),
  });
  assert.equal(previewRes.status, 200);
  const preview = await network.take((m) => m.type === "host.preview");
  assert.equal(preview.actionId, "害羞捂脸偷看");
  assert.equal(preview.line, "预览台词");
  assert.equal(requests.length, requestsBefore);
  assert.equal((await app.memory.readSession(current, 100)).length, rowsBefore);

  // 诊断导出：只含脱敏信息，不含 token 与聊天正文。
  const diagRes = await fetch(new URL("/plugins/dafeiyu/api/diagnostic", baseUrl), { headers: { cookie } });
  assert.equal(diagRes.status, 200);
  const diag = await diagRes.json();
  assert.equal(diag.capabilities.length, 8);
  assert.ok(diag.experience.recent.length <= 20);
  assert.equal(diag.lifeState, null);
  assert.equal(JSON.stringify(diag).includes(cookie), false);
  assert.match(diag.privacy, /token/);

  // 镜像模板可保存并规范化（非法模板被拒绝回空）。
  const mirrorRes = await fetch(new URL("/plugins/dafeiyu/api/settings", baseUrl), {
    method: "POST", headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ settings: { ...state.settings, electronMirror: "https://npmmirror.com/mirrors/electron/{version}/{zipName}" } }),
  });
  assert.equal(mirrorRes.status, 200);
  assert.equal((await mirrorRes.json()).settings.electronMirror, "https://npmmirror.com/mirrors/electron/{version}/{zipName}");

  // 协议占位的类型不产生任何宿主消息或能力副作用。
  network.send({ type: "pet.drop", files: [{ name: "a.txt", size: 1 }] });
  network.send({ type: "pet.desktop.event", kind: "created", name: "a.txt" });
  await network.noMessage((m) => m.type !== "pong", 200);
  network.close();
  await sleep(100);
});

