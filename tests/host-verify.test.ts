/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.10 §9.1：在隔离宿主里验证 active persona、当前会话/bind、enqueueTransient。
// 临时根目录只在本测试拥有并校验过的目录内创建与清理，不接触正式记忆。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { boot } from "../../whalelife/core/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = resolve(HERE, "../.artifacts/tests");

const probeSource = `
export function apply(ctx) {
  const sent = [], caps = {
    activePersona: ctx.channels.supportsActivePersona === true,
    current: typeof ctx.sessions.current === "function",
    enqueueTransient: typeof ctx.sessions.enqueueTransient === "function",
    enqueue: typeof ctx.sessions.enqueue === "function",
    isolatedContext: ctx.sessions.isolatedContext === true,
    transientTaskData: ctx.sessions.transientTaskData === true,
    apiVersion: ctx.apiVersion,
  };
  let channel;
  if (caps.activePersona) {
    channel = ctx.channels.register({
      id: "dafeiyu", name: "Dafeiyu Verify", account: "local",
      personaMode: "active", permission: "full",
      async send(message) {
        sent.push({ text: message.text, peer: message.peer, replyTo: message.replyTo,
          sessionId: message.sessionId, deliveryId: message.deliveryId });
      },
    });
  }
  ctx.provide("host-probe", {
    caps: () => caps,
    hasChannel: () => !!channel,
    channelPersona: () => channel?.currentPersona?.() ?? null,
    sent: () => sent.slice(),
    current: () => ctx.sessions.current(),
    listSessions: () => ctx.sessions.list(),
    bind: (peer, sessionId) => channel.bind(peer, sessionId),
    receive: (peer, messageId, text) => channel.receive({ peer, sender: "local-user", messageId, text }),
    transient: (text, sessionId, permission = "full") => ctx.sessions.enqueueTransient({
      text, ...(sessionId ? { sessionId } : {}), permission, origin: { action: "宿主发起验证" },
    }),
    enqueue: (text, sessionId, permission = "full") => ctx.sessions.enqueue({
      text, ...(sessionId ? { sessionId } : {}), permission, origin: { action: "留痕验证" },
    }),
  });
}
`;

async function fixture(t: any) {
  await mkdir(BASE, { recursive: true });
  const root = await mkdtemp(join(BASE, "dafeiyu-host-verify-"));
  // 先登记清理，再创建宿主资源。
  t.after(async () => {
    const target = resolve(root);
    if (dirname(target) !== BASE) throw Error("拒绝清理测试根目录之外的路径");
    await rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  await mkdir(join(root, "config"), { recursive: true });
  await mkdir(join(root, "plugins/host-probe"), { recursive: true });
  await writeFile(join(root, "plugins/host-probe/plugin.yaml"),
    "id: host-probe\nname: Host probe\nversion: 1.0.0\ndescription: 方案 v0.10 宿主能力验证\napiVersion: \"1\"\n");
  await writeFile(join(root, "plugins/host-probe/index.ts"), probeSource);
  await writeFile(join(root, "a.md"), "# A\n你是人格甲，记住人格标记青柠。用简短中文回答。\n");
  await writeFile(join(root, "b.md"), "# B\n你是人格乙，记住人格标记海盐。用简短中文回答。\n");
  await writeFile(join(root, "config/config.json"), JSON.stringify({
    log: { level: "error" },
    web: { port: 0, open_browser_on_start: false },
    providers: [{ id: "test", base_url: "https://unused.invalid/v1", api_key: "synthetic" }],
    models: [{ id: "chat", name: "Test", provider: "test", model: "test", type: "chat", enabled: true, context_window: 32000 }],
    model_bindings: { chat: "chat" },
    personas: {
      a: { name: "A", file: "a.md", permission: "full", model: "chat" },
      b: { name: "B", file: "b.md", permission: "full", model: "chat" },
    },
    channels: { web: { persona: "a", permission: "full" } },
    memory: { root: "memory", budget_tokens: 6000 },
  }));
  let app: any;
  t.after(async () => { await app?.close(); });
  app = await boot(root);
  const requests: any[] = [];
  let reply: any = { text: "默认回答", toolCalls: [], usage: { prompt_tokens: 10, completion_tokens: 3 } };
  app.llm.chat = async (input: any) => {
    requests.push(JSON.parse(JSON.stringify(input)));
    return typeof reply === "function" ? reply(input) : reply;
  };
  const api = () => app.runtime.services.get("host-probe").value;
  return {
    root, get app() { return app; }, get api() { return api(); }, requests,
    setReply(value: any) { reply = value; },
  };
}

test("§9.1 宿主具备 active persona、sessions.current/bind、enqueueTransient", async (t) => {
  const f = await fixture(t);
  const probe = f.api;
  const caps = await probe.caps();
  assert.equal(caps.activePersona, true, "supportsActivePersona");
  assert.equal(caps.current, true, "sessions.current");
  assert.equal(caps.enqueueTransient, true, "sessions.enqueueTransient");
  assert.equal(caps.enqueue, true, "sessions.enqueue");
  assert.equal(await probe.hasChannel(), true, "active persona 渠道应注册成功");

  const current = await probe.current();
  assert.equal(typeof current, "string");
  assert.ok(current.length > 0);
  assert.ok((await probe.listSessions()).some((s: any) => s.id === current));
  assert.equal(await probe.bind("session:" + current, current), current, "sessions.current() 可用于 bind");

  // 初始 Web 人格甲；渠道跟随 active persona。
  f.setReply({ text: "甲的回答", toolCalls: [], usage: { prompt_tokens: 20, completion_tokens: 4 } });
  assert.equal(await probe.channelPersona(), "a");
  const first = await probe.receive("session:" + current, "verify-a", "第一句");
  assert.equal(first.status, "sent");
  assert.equal(first.sessionId, current);
  assert.match(JSON.stringify(f.requests.at(-1)), /人格标记青柠/);

  // 切换当前 Web 人格；新轮次应跟随乙，并沿用同一渠道绑定。
  f.app.config.channels.web.persona = "b";
  assert.equal(await probe.channelPersona(), "b");
  f.setReply({ text: "乙的回答", toolCalls: [], usage: { prompt_tokens: 21, completion_tokens: 4 } });
  const second = await probe.receive("session:" + current, "verify-b", "第二句");
  assert.equal(second.status, "sent");
  assert.equal(second.sessionId, current);
  assert.match(JSON.stringify(f.requests.at(-1)), /人格标记海盐/);
  const sent = await probe.sent();
  assert.deepEqual(sent.map((x: any) => x.text), ["甲的回答", "乙的回答"]);
  assert.deepEqual(sent.map((x: any) => x.replyTo), ["verify-a", "verify-b"]);

  // 宿主发起：transient 输入使用当前 Web 人格，输入不留 user 历史，最终回答仍保存。
  f.setReply({ text: "宿主发起最终回答", toolCalls: [], usage: { prompt_tokens: 22, completion_tokens: 5 } });
  const marker = "宿主发起临时输入-不落用户历史-7f3a";
  assert.equal(await probe.transient(marker, current), "宿主发起最终回答");
  assert.match(JSON.stringify(f.requests.at(-1)), /人格标记海盐/);
  const rows = await f.app.memory.readSession(current);
  assert.equal(JSON.stringify(rows).includes(marker), false, "transient 输入不得保存为 user 历史");
  assert.ok(rows.some((row: any) => row.type === "message" && row.role === "assistant" && row.text === "宿主发起最终回答"),
    "transient 最终回答仍按宿主规则保存");

  // 没有 user 轮的孤立 assistant 消息可以接受。
  const fresh = await f.app.sessions.create("孤立回答验证");
  f.setReply({ text: "孤立回答", toolCalls: [], usage: { prompt_tokens: 23, completion_tokens: 3 } });
  assert.equal(await probe.transient("孤立输入-只有临时输入", fresh), "孤立回答");
  const freshRows = await f.app.memory.readSession(fresh);
  assert.equal(freshRows.filter((row: any) => row.type === "message" && row.role === "user").length, 0);
  assert.ok(freshRows.some((row: any) => row.type === "message" && row.role === "assistant" && row.text === "孤立回答"));

  // 留痕模式另测 enqueue：输入确实保存为 plugin 来源的 user 消息。
  const traced = await f.app.sessions.create("留痕验证");
  f.setReply({ text: "留痕回答", toolCalls: [], usage: { prompt_tokens: 24, completion_tokens: 3 } });
  assert.equal(await probe.enqueue("留痕输入-应保存", traced), "留痕回答");
  const tracedRows = await f.app.memory.readSession(traced);
  const userRow = tracedRows.find((row: any) => row.type === "message" && row.role === "user");
  assert.ok(userRow, "enqueue 输入应保存为 user 历史");
  assert.match(userRow.text, /留痕输入-应保存/);
  assert.equal(userRow.channel, "plugin");
  assert.equal(userRow.origin?.plugin, "host-probe");
});

test("留痕模式的系统提示样式渲染能力：当前宿主 UI 无该样式（只读核对）", async () => {
  // 宿主 Web UI 把 role=user 的消息一律渲染成 user 气泡，没有按插件来源改样式的分支。
  // 这里只确认本测试使用的宿主 UI 源码中不存在该能力标记；未验证前留痕模式不启用。
  const appJs = await readFile(resolve(HERE, "../../whalelife/core/ui/app.js"), "utf8");
  assert.equal(/origin(Channel)?\s*===?\s*["']plugin["'][\s\S]{0,200}(system|system-note)/.test(appJs), false);
});
