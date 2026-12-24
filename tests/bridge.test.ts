/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { Bridge, PROTOCOL_VERSION, ensureToken } from "../src/bridge.ts";

process.env.DAFEIYU_SKIP_ACL = "1";
const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = resolve(HERE, "../.artifacts/tests");
const logger = { info() {}, warn() {}, debug() {}, error() {} };

async function tempDir(t: any, prefix: string) {
  await mkdir(BASE, { recursive: true });
  const dir = await mkdtemp(join(BASE, prefix));
  t.after(async () => {
    const target = resolve(dir);
    if (dirname(target) !== BASE) throw Error("refuse cleanup outside test root");
    await rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return dir;
}

async function freeRange() {
  // 找一段当前空闲的端口；测试仍可能和本机其它进程竞争，因此失败时换一段。
  for (let base = 18700; base < 24000; base += 50) {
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

function connect(port: number): Promise<WebSocket> {
  return new Promise((resolveConnect, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.once("open", () => resolveConnect(ws));
    ws.once("error", reject);
  });
}

function nextJson(ws: WebSocket): Promise<any> {
  return new Promise((resolveMessage, reject) => {
    const timer = setTimeout(() => reject(Error("等待消息超时")), 3000);
    ws.once("message", (data) => {
      clearTimeout(timer);
      try { resolveMessage(JSON.parse(data.toString("utf8"))); }
      catch (error) { reject(error); }
    });
  });
}

function closed(ws: WebSocket): Promise<number> {
  return new Promise((resolveClose) => ws.once("close", (code) => resolveClose(code)));
}

test("token 首次生成 32 字节并在以后复用", async (t) => {
  const dir = await tempDir(t, "dafeiyu-token-");
  const file = join(dir, "token");
  const first = await ensureToken(file, logger);
  const raw = await readFile(file, "utf8");
  assert.equal(first.length, 64);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(raw.trim(), first);
  const second = await ensureToken(file, logger);
  assert.equal(second, first);
});

test("握手、心跳、消息转发、错误 token 与断开清理", async (t) => {
  const dir = await tempDir(t, "dafeiyu-bridge-");
  const range = await freeRange();
  const messages: any[] = [];
  let ready = 0, disconnected = 0;
  const bridge = new Bridge({
    dataDir: dir,
    hostBootId: "h-test",
    logger,
    ...range,
    onReady: () => { ready++; },
    onDisconnect: () => { disconnected++; },
    onMessage: (message) => messages.push(message),
  });
  t.after(() => bridge.close());
  const { port } = await bridge.start();
  assert.equal(await readFile(join(dir, "port"), "utf8").then((x) => Number(x.trim())), port);

  // 握手前不能发 say。
  assert.equal(bridge.send({ type: "say", seq: "s-0" }), false);

  const token = await readFile(join(dir, "token"), "utf8");
  const accepted = await connect(port);
  assert.equal(bridge.isReady(), false);
  accepted.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, token: token.trim() }));
  const readyMessage = await nextJson(accepted);
  assert.deepEqual(readyMessage, { type: "ready", protocol: PROTOCOL_VERSION, hostBootId: "h-test" });
  assert.equal(bridge.isReady(), true);
  assert.equal(ready, 1);

  accepted.send(JSON.stringify({ type: "ping" }));
  assert.deepEqual(await nextJson(accepted), { type: "pong" });

  accepted.send(JSON.stringify({ type: "said", seq: "s-1", ok: true, code: "ok" }));
  accepted.send(JSON.stringify({ type: "unknown", anything: 1 }));
  await new Promise((resolveWait) => setTimeout(resolveWait, 30));
  assert.deepEqual(messages, [{ type: "said", seq: "s-1", ok: true, code: "ok" }]);
  assert.equal(bridge.isReady(), true, "未知 type 不应断线");

  // 错误 token 应断开，且不影响当前皮套。
  const rejected = await connect(port);
  rejected.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, token: "bad" }));
  assert.equal(await closed(rejected), 4001);
  assert.equal(bridge.isReady(), true);

  accepted.close();
  await new Promise((resolveWait) => setTimeout(resolveWait, 30));
  assert.equal(bridge.isReady(), false);
  assert.equal(disconnected, 1);
});

test("端口占用时换下一个端口，并把实际端口写入 port 文件", async (t) => {
  const dir = await tempDir(t, "dafeiyu-port-");
  const range = await freeRange();
  const occupied = createNetServer();
  await new Promise<void>((resolveListen) => occupied.listen(range.portStart, "127.0.0.1", () => resolveListen()));
  t.after(() => new Promise<void>((resolveClose) => occupied.close(() => resolveClose())));
  const bridge = new Bridge({
    dataDir: dir,
    hostBootId: "h-port",
    logger,
    portStart: range.portStart,
    portEnd: range.portEnd,
  });
  t.after(() => bridge.close());
  const { port } = await bridge.start();
  assert.notEqual(port, range.portStart);
  assert.equal(Number((await readFile(join(dir, "port"), "utf8")).trim()), port);
});

test("新连接握手成功时替换旧连接并通知清理", async (t) => {
  const dir = await tempDir(t, "dafeiyu-replace-");
  const range = await freeRange();
  let disconnected = 0;
  const bridge = new Bridge({
    dataDir: dir, hostBootId: "h-replace", logger, ...range,
    onDisconnect: () => { disconnected++; },
  });
  t.after(() => bridge.close());
  const { port } = await bridge.start();
  const token = (await readFile(join(dir, "token"), "utf8")).trim();
  const first = await connect(port);
  first.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, token }));
  await nextJson(first);
  const second = await connect(port);
  second.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, token }));
  await nextJson(second);
  await closed(first);
  assert.equal(await bridge.isReady(), true);
  assert.equal(disconnected, 1);
  second.close();
});
