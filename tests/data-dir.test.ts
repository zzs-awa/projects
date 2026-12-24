/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 《完善与调整 v0.4》§5：DAFEIYU_DATA_DIR 取代 DAFEIYU_TOKEN_FILE / DAFEIYU_PORT_FILE，
// token / port / settings.json 都落在该目录；插件安装目录的 data/ 不再写运行期文件。
import { test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDesktopEnv } from "../src/desktop.ts";

process.env.DAFEIYU_NO_AUTOLAUNCH = "1";
process.env.DAFEIYU_SKIP_ACL = "1";
const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = resolve(HERE, "../.artifacts/tests");
const SOURCE = resolve(HERE, "..");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("buildDesktopEnv：通过 DAFEIYU_DATA_DIR 传数据目录，并隔离 profile、去掉 ELECTRON_RUN_AS_NODE", () => {
  const env = buildDesktopEnv(
    { dataDir: "D:\\pet-data", profileDir: "D:\\pet-profile" },
    { PATH: "x", ELECTRON_RUN_AS_NODE: "1", DAFEIYU_DATA_DIR: "stale" },
  );
  assert.equal(env.DAFEIYU_DATA_DIR, "D:\\pet-data");
  assert.equal(env.APPDATA, "D:\\pet-profile");
  assert.equal(env.LOCALAPPDATA, "D:\\pet-profile");
  assert.equal(env.PATH, "x");
  assert.equal("ELECTRON_RUN_AS_NODE" in env, false);
  // 不修改传入的 baseEnv
  const base = { PATH: "x", ELECTRON_RUN_AS_NODE: "1" };
  buildDesktopEnv({ dataDir: "d", profileDir: "p" }, base);
  assert.equal(base.ELECTRON_RUN_AS_NODE, "1");
  assert.equal("DAFEIYU_DATA_DIR" in base, false);
});

async function freeRange() {
  for (let base = 23000; base < 26000; base += 50) {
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

async function waitForFile(file: string, timeout = 15000): Promise<string> {
  const deadline = Date.now() + timeout;
  let last: any;
  while (Date.now() < deadline) {
    try { return (await readFile(file, "utf8")).trim(); } catch (error) { last = error; }
    await sleep(50);
  }
  throw Error(`等待文件超时：${file}（${last?.message ?? ""}）`);
}

test("DAFEIYU_DATA_DIR：运行期文件写到指定目录，插件目录 data/ 不落 token/port/settings", async (t) => {
  await mkdir(BASE, { recursive: true });
  const root = await mkdtemp(join(BASE, "dafeiyu-data-dir-"));
  t.after(async () => {
    const target = resolve(root);
    if (dirname(target) !== BASE) throw Error("拒绝清理测试根目录之外的路径");
    await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const ports = await freeRange();
  const pluginDir = join(root, "plugins/dafeiyu");
  await mkdir(pluginDir, { recursive: true });
  for (const name of ["index.ts", "plugin.yaml", "package.json"]) await cp(join(SOURCE, name), join(pluginDir, name));
  await cp(join(SOURCE, "src"), join(pluginDir, "src"), { recursive: true });
  await cp(join(SOURCE, "node_modules/ws"), join(pluginDir, "node_modules/ws"), { recursive: true });
  await mkdir(join(pluginDir, "data"), { recursive: true });
  await writeFile(join(pluginDir, "data/config.json"), JSON.stringify({
    ...ports,
    autoLaunch: false,
    desktopDir: "/nonexistent-test-desktop",
    openText: "请用当前人格主动和对方说一句自然、简短的话。",
  }));

  const dataDir = join(root, "external-data");
  process.env.DAFEIYU_DATA_DIR = dataDir;
  await mkdir(join(root, "config"), { recursive: true });
  await writeFile(join(root, "a.md"), "# A\n你是人格甲。\n");
  await writeFile(join(root, "config/config.json"), JSON.stringify({
    log: { level: "error" },
    web: { port: 0, open_browser_on_start: false },
    providers: [{ id: "test", base_url: "https://unused.invalid/v1", api_key: "synthetic" }],
    models: [{ id: "chat", name: "Test", provider: "test", model: "test", type: "chat", enabled: true, context_window: 32000 }],
    model_bindings: { chat: "chat" },
    personas: { a: { name: "A", file: "a.md", permission: "full", model: "chat" } },
    channels: { web: { persona: "a", permission: "full" } },
    memory: { root: "memory", budget_tokens: 6000, diary_enabled: false },
  }));

  const coreModule = await import(process.env.WHALELIFE_CORE || "../../whalelife/core/index.ts");
  const app: any = await coreModule.boot(root);
  t.after(async () => { await app?.close(); });
  const record = app.runtime.records.get("dafeiyu");
  assert.equal(record?.status, "active", `插件未激活：${record?.error ?? "unknown"}`);

  const port = Number(await waitForFile(join(dataDir, "port")));
  const token = await waitForFile(join(dataDir, "token"));
  assert.ok(Number.isInteger(port) && port > 0);
  assert.equal(token.length, 64);
  const settings = JSON.parse(await readFile(join(dataDir, "settings.json"), "utf8"));
  assert.equal(settings.bubbleMaxChars, 400);

  const pluginDataFiles = await readdir(join(pluginDir, "data"));
  assert.deepEqual(pluginDataFiles, ["config.json"], "插件目录 data/ 不应写入运行期文件");

  // 设置页状态里的数据目录指向 DAFEIYU_DATA_DIR。
  const baseUrl = `http://127.0.0.1:${app.web.server.address().port}`;
  const login = await fetch(new URL("/api/login", baseUrl), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "" }),
  });
  const cookie = (login.headers.getSetCookie?.()[0] || "").split(";")[0];
  await login.text();
  const stateRes = await fetch(new URL("/plugins/dafeiyu/api/state", baseUrl), { headers: { cookie } });
  const state = await stateRes.json();
  assert.equal(state.about.dataDir, resolve(dataDir));
});
