/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.10 §2：用正式宿主代码（当前 active release）在隔离位置还原 backup，确认能解析、能加载。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { boot } from "../../whalelife/.whalelife-updates/releases/0.1.27/core/index.ts";

process.env.DAFEIYU_NO_AUTOLAUNCH = "1";
process.env.DAFEIYU_SKIP_ACL = "1";
const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = resolve(HERE, "../.artifacts/tests");
const BACKUP = resolve(HERE, "../backup");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function sha256(file: string): Promise<string> {
  return createHash("sha256").update(await readFile(file)).digest("hex");
}

async function verifyBackupHashes(): Promise<void> {
  const lines = (await readFile(join(BACKUP, "SHA256SUMS.txt"), "utf8"))
    .replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    const match = /^([0-9a-f]{64})\s+(.+)$/i.exec(line);
    assert.ok(match, `SHA256SUMS 行格式无效：${line}`);
    assert.equal((await sha256(join(BACKUP, "install/dafeiyu", match[2]))).toLowerCase(), match[1].toLowerCase(), match[2]);
  }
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
  throw Error(`等待还原后的插件端口文件超时：${last?.message ?? file}`);
}

test("备份的 plugins.json 可解析、安装副本可被当前宿主加载并完成握手", async (t) => {
  await verifyBackupHashes();
  const backupState = JSON.parse(await readFile(join(BACKUP, "plugins.json"), "utf8"));
  assert.ok(Array.isArray(backupState.disabled));
  assert.equal(backupState.disabled.includes("dafeiyu"), false);

  await mkdir(BASE, { recursive: true });
  const root = await mkdtemp(join(BASE, "dafeiyu-restore-"));
  t.after(async () => {
    const target = resolve(root);
    if (dirname(target) !== BASE) throw Error("拒绝清理测试根目录之外的路径");
    await rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  await mkdir(join(root, "config"), { recursive: true });
  await cp(join(BACKUP, "install/dafeiyu"), join(root, "plugins/dafeiyu"), { recursive: true });
  await cp(join(BACKUP, "plugins.json"), join(root, "config/plugins.json"));
  await writeFile(join(root, "a.md"), "# A\n你是人格甲，记住人格标记青柠。\n");
  await writeFile(join(root, "config/config.json"), JSON.stringify({
    log: { level: "error" },
    web: { port: 0, open_browser_on_start: false },
    providers: [{ id: "test", base_url: "https://unused.invalid/v1", api_key: "synthetic" }],
    models: [{ id: "chat", name: "Test", provider: "test", model: "test", type: "chat", enabled: true, context_window: 32000 }],
    model_bindings: { chat: "chat" },
    personas: { a: { name: "A", file: "a.md", permission: "full", model: "chat" } },
    channels: { web: { persona: "a", permission: "full" } },
    memory: { root: "memory", budget_tokens: 6000 },
  }));

  let app: any;
  t.after(async () => { await app?.close(); });
  app = await boot(root);
  const record = app.runtime.records.get("dafeiyu");
  assert.equal(record?.status, "active", `还原后的插件未激活：${record?.error ?? "unknown"}`);
  const dataDir = join(root, "plugins/dafeiyu/data");
  const port = await waitPortFile(join(dataDir, "port"));
  const token = (await readFile(join(dataDir, "token"), "utf8")).trim();
  assert.equal(token.length, 64);

  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  t.after(() => ws.terminate());
  await new Promise<void>((resolveOpen, reject) => {
    ws.once("open", () => resolveOpen());
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ type: "hello", protocol: 1, token }));
  const ready = await new Promise<any>((resolveMessage, reject) => {
    const timer = setTimeout(() => reject(Error("还原后的插件握手超时")), 5000);
    ws.once("message", (data) => {
      clearTimeout(timer);
      try { resolveMessage(JSON.parse(data.toString("utf8"))); }
      catch (error) { reject(error); }
    });
  });
  assert.equal(ready.type, "ready");
  assert.equal(ready.protocol, 1);
  assert.match(ready.hostBootId, /^h-[0-9a-f]{8}$/);
  // 只确认监听与握手；不调用模型、不写正式记忆。
  const files = await readdir(dataDir);
  assert.ok(files.includes("token") && files.includes("port"));
});
