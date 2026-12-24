/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 生成干净的社区发行目录 dist/：
// 只放宿主插件源码与运行依赖、桌面端源码与完整动作素材、许可文件；不带 data/、backup/、tests/、logs/、window.json 或 Electron 二进制。
// 用法：node scripts/build-dist.mjs [输出目录] [--desktop 桌面端源码目录]
import { cp, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { realpathSync, existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, "..");

const args = process.argv.slice(2);
let desktopSource = process.env.DAFEIYU_DESKTOP_SRC || resolve(SRC, "../dafeiyu-desktop");
let outDir = join(SRC, "dist");
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--desktop" && args[i + 1]) { desktopSource = resolve(args[++i]); continue; }
  if (!args[i].startsWith("--")) outDir = resolve(args[i]);
}
desktopSource = resolve(desktopSource);

if (existsSync(outDir) && (outDir === SRC || outDir === desktopSource || SRC.startsWith(outDir + "\\") || SRC.startsWith(outDir + "/"))) {
  throw new Error(`拒绝清理插件源码目录本身作为输出目录：${outDir}`);
}
await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const ROOT_FILES = [
  "index.ts", "plugin.yaml", "package.json", "README.md",
  "LICENSE", "LICENSE-ADDITIONAL", "NOTICE.md", "THIRD-PARTY-NOTICES.md",
];
for (const name of ROOT_FILES) await cp(join(SRC, name), join(outDir, name));

// 源码目录 src/（含 src/web 设置页）
await cp(join(SRC, "src"), join(outDir, "src"), {
  recursive: true,
  filter: (p) => !p.split(/[\\/]/).some((seg) => seg.startsWith(".")),
});

// 运行依赖 ws（宿主 WebSocket 服务与桌面端共用）
async function copyWs(targetDir) {
  await mkdir(dirname(targetDir), { recursive: true });
  await cp(join(SRC, "node_modules/ws"), targetDir, {
    recursive: true,
    filter: (p) => {
      const segs = relative(join(SRC, "node_modules/ws"), p).split(/[\\/]/);
      return segs.every((s) => !s.startsWith("."));
    },
  });
}
await copyWs(join(outDir, "node_modules/ws"));

// 桌面端源码（不含 Electron 运行时 .runtime、配置缓存 .user-data、日志 logs 与 window.json）
const DESKTOP_FILES = [
  "main.js", "menu.js", "menu-preload.js", "menu.html", "menu.css", "preload.js",
  "package.json", "README.md", "LICENSE", "LICENSE-ADDITIONAL", "NOTICE.md", "THIRD-PARTY-NOTICES.md",
];
const DESKTOP_DIRS = ["renderer", "lib"];
if (!existsSync(join(desktopSource, "main.js"))) throw new Error(`桌面端源码目录不存在 main.js：${desktopSource}`);
for (const name of DESKTOP_FILES) {
  const from = join(desktopSource, name);
  if (existsSync(from)) await cp(from, join(outDir, "desktop", name));
}
for (const name of DESKTOP_DIRS) {
  await cp(join(desktopSource, name), join(outDir, "desktop", name), {
    recursive: true,
    filter: (p) => !p.split(/[\\/]/).some((seg) => seg.startsWith(".")),
  });
}

// 桌面端 ws 也放一份到 desktop/node_modules/ws（仅约 200KB），避免任何父级 node_modules 解析差异
await copyWs(join(outDir, "desktop/node_modules/ws"));

// 动作包素材：只放公开素材文件（webp/m4a/json/txt），显式拒绝隐藏文件与软链接
const ALLOWED_EXT = new Set([".webp", ".m4a", ".mp3", ".wav", ".ogg", ".json", ".txt"]);
import { extname } from "node:path";
const packsDir = join(desktopSource, "assets", "packs");
for (const entry of await readdir(packsDir, { withFileTypes: true })) {
  if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
  const srcPack = join(packsDir, entry.name);
  const destPack = join(outDir, "desktop", "assets", "packs", entry.name);
  await mkdir(destPack, { recursive: true });
  for (const sub of await readdir(srcPack, { withFileTypes: true })) {
    if (sub.name.startsWith(".")) continue;
    if (sub.isFile() && (ALLOWED_EXT.has(extname(sub.name)) || sub.name === "LICENSE")) {
      await cp(join(srcPack, sub.name), join(destPack, sub.name));
    } else if (sub.isDirectory() && (sub.name === "spritesheet" || sub.name === "audio")) {
      const destSub = join(destPack, sub.name);
      await mkdir(destSub, { recursive: true });
      for (const item of await readdir(join(srcPack, sub.name), { withFileTypes: true })) {
        if (!item.isFile() || item.name.startsWith(".") || !ALLOWED_EXT.has(extname(item.name))) continue;
        const from = join(srcPack, sub.name, item.name);
        if (lstat(from) && (await lstat(from)).isSymbolicLink()) throw new Error(`素材含软链接：${from}`);
        await cp(from, join(destSub, item.name));
      }
    }
  }
}

// 自检：dist 内不得出现 data/config.json、token、日志、window.json、Electron 运行时目录
function assertClean(dir) {
  return readdir(dir, { withFileTypes: true }).then(async (entries) => {
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.name === ".user-data" || e.name === "logs" || e.name === "backup" || e.name === ".runtime" || e.name === "data") {
        throw new Error(`发行目录混入不应包含的目录：${relative(outDir, full)}`);
      }
      if (e.name === "window.json" || e.name === "token" || e.name.endsWith(".log") || e.name === "config.json") {
        throw new Error(`发行目录混入本机配置/状态文件：${relative(outDir, full)}`);
      }
      if (e.isDirectory()) await assertClean(full);
    }
  });
}
await assertClean(outDir);
console.log(JSON.stringify({ ok: true, dist: outDir, desktopSource }, null, 2));
