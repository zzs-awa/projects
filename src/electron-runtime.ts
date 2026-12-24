/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// Electron 运行时获取：不从第三方镜像拉二进制；默认从 electron/electron 官方 GitHub Release 下载，
// 下载前/后核对固定 SHA-256，纯 Node zlib 解压（带路径防穿越与 CRC32 校验），就绪后原子换目录再拉起。
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { crc32 as nodeCrc32, inflateRaw } from "node:zlib";
import type { BridgeLogger } from "./bridge.ts";

const inflateRawAsync = promisify(inflateRaw);

export const ELECTRON_VERSION = "45.5.0";
// 官方 SHASUMS256.txt 中 electron-v45.5.0-win32-x64.zip 的 SHA-256（固定，不接受运行时替换）。
export const ELECTRON_PINNED_SHA256: Record<string, string> = {
  "win32-x64": "20155c8b8aa5b1f575f3757bdf21490e0bac2f19a65a26ce9ba99bcf9f2c69bd",
};

const PLATFORM_ARCH_TO_TARGET: Record<string, string> = {
  "win32:x64": "win32-x64",
  "win32:arm64": "win32-arm64",
  "win32:ia32": "win32-ia32",
  "darwin:x64": "darwin-x64",
  "darwin:arm64": "darwin-arm64",
  "linux:x64": "linux-x64",
  "linux:arm64": "linux-arm64",
};

export interface ElectronTarget {
  platform: string;
  arch: string;
  target: string;
  zipName: string;
  exeRelative: string;
  expectedSha256: string;
}

export function electronTarget(platform = process.platform, arch = process.arch): ElectronTarget {
  const target = PLATFORM_ARCH_TO_TARGET[`${platform}:${arch}`];
  if (!target) throw new Error(`当前平台/架构不支持自动获取 Electron：${platform}/${arch}`);
  const expectedSha256 = ELECTRON_PINNED_SHA256[target];
  if (!expectedSha256) throw new Error(`未内置 ${target} 的官方 SHA-256，不支持自动下载`);
  const zipName = `electron-v${ELECTRON_VERSION}-${target}.zip`;
  const exeRelative = platform === "win32"
    ? "electron.exe"
    : platform === "darwin"
      ? "Electron.app/Contents/MacOS/Electron"
      : "electron";
  return { platform, arch, target, zipName, exeRelative, expectedSha256 };
}

export function managedElectronDir(dataDir: string, version = ELECTRON_VERSION): string {
  return join(dataDir, "electron", version);
}

/** 按优先级找可用的 Electron：用户显式 electronPath → 已下载到数据目录的运行时 → 外部皮套目录自带 .runtime（开发环境）。 */
export function resolveElectronExecutable(input: {
  configElectronPath?: string;
  dataDir: string;
  desktopDir: string;
  platform?: string;
  arch?: string;
}): string | null {
  const platform = input.platform || process.platform;
  const arch = input.arch || process.arch;
  const target = electronTarget(platform, arch);
  const candidates = [
    typeof input.configElectronPath === "string" && input.configElectronPath.trim()
      ? resolve(input.configElectronPath.trim())
      : null,
    join(managedElectronDir(input.dataDir), target.exeRelative),
    join(input.desktopDir, ".runtime", "electron", platform === "win32" ? "electron.exe" : "electron"),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

export async function sha256OfFile(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function crc32Of(buf: Buffer): number {
  if (typeof nodeCrc32 === "function") return nodeCrc32(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** 安全清洗 ZIP 内条目路径：拒绝绝对路径、盘符和 ..，确保目标落在 destDir 内。 */
export function safeZipEntryPath(destDir: string, entryName: string): string | null {
  const normalized = entryName.replaceAll("\\", "/");
  if (!normalized || normalized.endsWith("/") || normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) return null;
  const parts = normalized.split("/");
  if (parts.some((part) => part === "" || part === ".." || part === ".")) return null;
  const root = resolve(destDir);
  const full = resolve(root, ...parts);
  if (full !== root && full.startsWith(root + sep)) return full;
  return null;
}

/** 纯内存解析 ZIP 并写入目标目录（支持 store/deflate，逐项核对 CRC32 和未压缩大小）。 */
export async function extractZipBuffer(zip: Buffer, destDir: string): Promise<number> {
  if (zip.length < 22) throw new Error("ZIP 文件过短");
  let eocd = -1;
  const minPos = Math.max(0, zip.length - 22 - 65535);
  for (let i = zip.length - 22; i >= minPos; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("未找到 ZIP 结尾目录（可能不是有效 zip）");
  const count = zip.readUInt16LE(eocd + 10);
  const cdOffset = zip.readUInt32LE(eocd + 16);
  const cdSize = zip.readUInt32LE(eocd + 12);
  if (cdOffset + cdSize > zip.length) throw new Error("ZIP 中央目录越界");

  let ptr = cdOffset;
  let extracted = 0;
  for (let n = 0; n < count; n++) {
    if (ptr + 46 > zip.length || zip.readUInt32LE(ptr) !== 0x02014b50) throw new Error("ZIP 中央目录项损坏");
    const method = zip.readUInt16LE(ptr + 10);
    const expectedCrc = zip.readUInt32LE(ptr + 16);
    const compressedSize = zip.readUInt32LE(ptr + 20);
    const uncompressedSize = zip.readUInt32LE(ptr + 24);
    const nameLen = zip.readUInt16LE(ptr + 28);
    const extraLen = zip.readUInt16LE(ptr + 30);
    const commentLen = zip.readUInt16LE(ptr + 32);
    const localOffset = zip.readUInt32LE(ptr + 42);
    if (ptr + 46 + nameLen + extraLen + commentLen > zip.length) throw new Error("ZIP 条目字段越界");
    const name = zip.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8");
    ptr += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue; // 目录项由写文件时自动 mkdir 创建
    const outPath = safeZipEntryPath(destDir, name);
    if (!outPath) throw new Error(`ZIP 含不安全路径条目，已拒绝解压：${name.slice(0, 80)}`);

    if (localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== 0x04034b50) throw new Error("ZIP 本地头损坏");
    const localNameLen = zip.readUInt16LE(localOffset + 26);
    const localExtraLen = zip.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zip.length) throw new Error("ZIP 压缩数据越界");
    const compressed = zip.subarray(dataStart, dataEnd);

    let raw: Buffer;
    if (method === 0) raw = Buffer.from(compressed);
    else if (method === 8) {
      raw = await inflateRawAsync(compressed, { maxOutputLength: Math.max(uncompressedSize, 1) + 16 } as any);
    } else {
      throw new Error(`ZIP 使用了不支持的压缩方式：${method}`);
    }
    if (raw.length !== uncompressedSize) throw new Error(`ZIP 解压后大小不符：${name}`);
    if (crc32Of(raw) !== expectedCrc) throw new Error(`ZIP CRC32 校验失败：${name}`);

    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, raw);
    if (process.platform !== "win32" && !name.includes("locales/")) {
      try { await (await import("node:fs/promises")).chmod(outPath, 0o755); } catch { /* 非关键 */ }
    }
    extracted++;
  }
  return extracted;
}

export interface DownloadElectronOptions {
  dataDir: string;
  logger?: BridgeLogger;
  onProgress?: (state: { phase: "downloading" | "extracting" | "ready"; receivedBytes: number; totalBytes: number }) => void;
  /** 测试专用：覆盖下载地址或 fetch；正式运行一律用固定官方地址与固定 SHA-256。 */
  urlOverride?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

/** 下载 Electron 官方 zip 到数据目录，核对固定 SHA-256 后解压到临时目录并原子替换到版本目录。 */
export async function downloadElectronRuntime(options: DownloadElectronOptions): Promise<{ electronPath: string; alreadyPresent: boolean }> {
  const target = electronTarget();
  const finalDir = managedElectronDir(options.dataDir);
  const finalExe = join(finalDir, target.exeRelative);
  if (existsSync(finalExe)) return { electronPath: finalExe, alreadyPresent: true };

  const cacheDir = join(options.dataDir, "electron", ".cache");
  await mkdir(cacheDir, { recursive: true });
  const zipPath = join(cacheDir, target.zipName);
  const partPath = `${zipPath}.part`;

  if (existsSync(zipPath)) {
    const digest = await sha256OfFile(zipPath);
    if (digest === target.expectedSha256) {
      options.logger?.info?.("复用已校验的 Electron 压缩包", { zipName: target.zipName });
      return extractAndFinalize(zipPath, options.dataDir, target.exeRelative, options);
    }
    await rm(zipPath, { force: true });
  }

  const url = options.urlOverride || `https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}/${target.zipName}`;
  const fetchImpl = options.fetchImpl || fetch;
  options.logger?.info?.("开始从官方 Release 下载 Electron 运行时", { version: ELECTRON_VERSION, zipName: target.zipName });
  const response = await fetchImpl(url, { redirect: "follow", signal: options.signal });
  if (!response.ok || !response.body) {
    throw new Error(`下载 Electron 失败（HTTP ${response.status}）`);
  }
  const totalBytes = Number(response.headers.get("content-length")) || 0;
  const hash = createHash("sha256");
  const out = createWriteStream(partPath);
  let receivedBytes = 0;
  try {
    for await (const chunk of response.body as any) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      receivedBytes += buf.length;
      if (!out.write(buf)) await new Promise<void>((res) => out.once("drain", res));
      options.onProgress?.({ phase: "downloading", receivedBytes, totalBytes });
    }
    await new Promise<void>((res, rej) => { out.end((err?: any) => (err ? rej(err) : res())); });
  } catch (error) {
    await new Promise<void>((res) => { out.destroy(); res(); });
    await rm(partPath, { force: true }).catch(() => {});
    throw error;
  }

  const actualSha256 = hash.digest("hex");
  if (actualSha256 !== target.expectedSha256) {
    await rm(partPath, { force: true });
    throw new Error(`Electron 压缩包 SHA-256 不匹配，已删除临时文件（期望 ${target.expectedSha256.slice(0, 12)}…，实得 ${actualSha256.slice(0, 12)}…）`);
  }
  await rename(partPath, zipPath);
  return extractAndFinalize(zipPath, options.dataDir, target.exeRelative, options);
}

async function extractAndFinalize(
  zipPath: string,
  dataDir: string,
  exeRelative: string,
  options: DownloadElectronOptions,
): Promise<{ electronPath: string; alreadyPresent: boolean }> {
  const finalDir = managedElectronDir(dataDir);
  options.onProgress?.({ phase: "extracting", receivedBytes: 0, totalBytes: 0 });
  options.logger?.info?.("Electron SHA-256 校验通过，开始解压", { zipName: targetZipLabel() });
  const stagingDir = join(options.dataDir, "electron", `.extracting-${process.pid}-${Date.now()}`);
  await rm(stagingDir, { recursive: true, force: true });
  try {
    const zip = await readFile(zipPath);
    const count = await extractZipBuffer(zip, stagingDir);
    options.logger?.info?.("Electron 解压完成", { files: count });
    await rm(finalDir, { recursive: true, force: true });
    await rename(stagingDir, finalDir);
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
  const finalExe = join(finalDir, exeRelative);
  if (!existsSync(finalExe)) throw new Error("解压完成后未找到 electron 可执行文件");
  options.onProgress?.({ phase: "ready", receivedBytes: 0, totalBytes: 0 });
  return { electronPath: finalExe, alreadyPresent: false };
}

function targetZipLabel(): string {
  return electronTarget().zipName;
}
