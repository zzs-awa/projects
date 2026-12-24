/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { crc32, deflateRawSync } from "node:zlib";
import {
  ELECTRON_PINNED_SHA256,
  ELECTRON_VERSION,
  downloadElectronRuntime,
  electronTarget,
  extractZipBuffer,
  resolveElectronExecutable,
  safeZipEntryPath,
} from "../src/electron-runtime.ts";

interface TestEntry { name: string; data: Buffer; method: 0 | 8 }

function buildZip(entries: TestEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const compressed = e.method === 8 ? deflateRawSync(e.data) : e.data;
    const crc = typeof crc32 === "function" ? (crc32(e.data) >>> 0) : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(e.method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(e.method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

test("electronTarget 内置官方固定 SHA-256，未知平台/未登记哈希直接拒绝", () => {
  const win = electronTarget("win32", "x64");
  assert.equal(win.zipName, `electron-v${ELECTRON_VERSION}-win32-x64.zip`);
  assert.equal(win.exeRelative, "electron.exe");
  assert.equal(win.expectedSha256, ELECTRON_PINNED_SHA256["win32-x64"]);
  assert.match(win.expectedSha256, /^[0-9a-f]{64}$/);
  assert.throws(() => electronTarget("aix", "ppc64"), /不支持/);
});

test("路径防穿越：拒绝 ../、绝对路径与盘符路径", async () => {
  assert.equal(safeZipEntryPath("C:\\dest", "../evil.txt"), null);
  assert.equal(safeZipEntryPath("C:\\dest", "a/../../evil.txt"), null);
  assert.equal(safeZipEntryPath("C:\\dest", "/abs.txt"), null);
  assert.equal(safeZipEntryPath("C:\\dest", "C:/abs.txt"), null);
  assert.ok(safeZipEntryPath("C:\\dest", "locales/zh-CN.pak"));
});

test("extractZipBuffer 解压 store 与 deflate 条目并保留目录结构；损坏 CRC 被拒绝", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dafeiyu-ziptest-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const zip = buildZip([
    { name: "electron.exe", data: Buffer.from("MZ-fake-exe-body"), method: 8 },
    { name: "version", data: Buffer.from(ELECTRON_VERSION), method: 0 },
    { name: "resources/app-info.txt", data: Buffer.from("hello assets"), method: 8 },
  ]);
  const count = await extractZipBuffer(zip, join(dir, "ok"));
  assert.equal(count, 3);
  assert.equal((await readFile(join(dir, "ok/electron.exe"))).toString(), "MZ-fake-exe-body");
  assert.equal((await readFile(join(dir, "ok/version"))).toString(), ELECTRON_VERSION);
  assert.equal((await readFile(join(dir, "ok/resources/app-info.txt"))).toString(), "hello assets");

  const badZip = Buffer.from(zip);
  // 篡改中央目录里第一个条目 CRC
  const eocd = badZip.length - 22;
  const cdOffset = badZip.readUInt32LE(eocd + 16);
  badZip.writeUInt32LE(12345, cdOffset + 16);
  await assert.rejects(() => extractZipBuffer(badZip, join(dir, "bad")), /CRC32/);

  const slipZip = buildZip([{ name: "../outside.txt", data: Buffer.from("bad"), method: 0 }]);
  await assert.rejects(() => extractZipBuffer(slipZip, join(dir, "slip")), /不安全路径/);
  assert.equal(existsSync(join(dir, "outside.txt")), false);
});

test("downloadElectronRuntime：SHA-256 不匹配删除临时文件；校验通过解压到 electron/<版本> 并可复用", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "dafeiyu-eledl-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const fakeZip = buildZip([
    { name: "electron.exe", data: Buffer.from("MZ-real-structure"), method: 8 },
    { name: "locales/en-US.pak", data: Buffer.from("pak-data"), method: 8 },
  ]);
  const goodSha = createHash("sha256").update(fakeZip).digest("hex");
  // 临时把 win32-x64 的固定哈希换成测试 zip 的哈希（测试完恢复），并走真实 downloadElectronRuntime 代码路径。
  const original = ELECTRON_PINNED_SHA256["win32-x64"];
  ELECTRON_PINNED_SHA256["win32-x64"] = goodSha;
  t.after(() => { ELECTRON_PINNED_SHA256["win32-x64"] = original; });

  let fetchCalls = 0;
  const fakeFetch: typeof fetch = (async () => {
    fetchCalls++;
    return new Response(new Uint8Array(fakeZip), { status: 200, headers: { "content-length": String(fakeZip.length) } });
  }) as any;

  await assert.rejects(() => downloadElectronRuntime({
    dataDir: join(dataDir, "bad"),
    fetchImpl: (async () => new Response(new Uint8Array(Buffer.from("tampered")), { status: 200 })) as any,
  }), /SHA-256 不匹配/);
  const badFiles = await readdir(join(dataDir, "bad/electron/.cache"));
  assert.equal(badFiles.some((f) => f.endsWith(".part")), false, "哈希失败不得残留 .part");

  const first = await downloadElectronRuntime({ dataDir, fetchImpl: fakeFetch, urlOverride: "https://example.invalid/test.zip" });
  assert.equal(first.alreadyPresent, false);
  assert.ok(existsSync(first.electronPath));
  assert.equal(first.electronPath, join(dataDir, "electron", ELECTRON_VERSION, "electron.exe"));

  // 第二次调用命中已有运行时，不再请求网络
  const second = await downloadElectronRuntime({ dataDir, fetchImpl: fakeFetch, urlOverride: "https://example.invalid/test.zip" });
  assert.equal(second.alreadyPresent, true);
  assert.equal(fetchCalls, 1);

  // resolveElectronExecutable 优先级：config 指定 > 已下载目录 > 旧 desktopDir/.runtime
  const resolved = resolveElectronExecutable({ dataDir, desktopDir: join(dataDir, "bundled-desktop") });
  assert.equal(resolved, first.electronPath);
  const customExe = join(dataDir, "custom-electron.exe");
  await writeFile(customExe, "MZ");
  assert.equal(resolveElectronExecutable({ configElectronPath: customExe, dataDir, desktopDir: "x" }), customExe);
});

test("resolveElectronExecutable：默认包内 desktopDir 无 .runtime 时回落到数据目录运行时，均不存在返回 null", () => {
  const dir = join(tmpdir(), "dafeiyu-nonexistent-resolve");
  assert.equal(resolveElectronExecutable({ dataDir: join(dir, "data-none"), desktopDir: join(dir, "desk-none") }), null);
});
