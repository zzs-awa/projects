/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.14.0 P1-0：动作包只读盘点（纯 Node，零图像依赖）。
// 校验 actions.json 与 spritesheet/ 一一对应、尺寸/列数/帧数/fps/时长/字节；
// 若提供 --raster（由 tools/frame-lab.cjs 在 Electron 中产出的逐帧 alpha 统计）则合并，
// 标注 short-ready / trimmable / needs-derived，并输出每个角色位的可用动作与缺口。
// 用法：node tools/audit-pack.mjs [--pack assets/packs/dsh1] [--raster docs/frame-raster.json] [--out docs/pack-audit.json]
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const packDir = resolve(ROOT, option("--pack", "assets/packs/dsh1"));
const rasterFile = option("--raster", "");
const outFile = resolve(ROOT, option("--out", "docs/pack-audit.json"));

const parsed = JSON.parse(await readFile(join(packDir, "actions.json"), "utf8"));
const animations = Array.isArray(parsed?.animations) ? parsed.animations : [];
const spriteFiles = new Set(
  (await readdir(join(packDir, "spritesheet"), { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".webp"))
    .map((entry) => entry.name),
);
const raster = rasterFile
  ? JSON.parse(await readFile(resolve(ROOT, rasterFile), "utf8"))
  : null;
const rasterById = new Map((raster?.actions || []).map((item) => [item.id, item]));

const seen = new Set();
const actions = [];
const missingFiles = [];
for (const item of animations) {
  if (!item || typeof item.id !== "string" || !item.id || seen.has(item.id)) continue;
  seen.add(item.id);
  const sheet = item.spritesheet || {};
  const relative = typeof item.sources?.webp === "string" ? item.sources.webp : "";
  const fileName = relative.split(/[\\/]/).pop() || "";
  let bytes = 0;
  if (fileName && spriteFiles.has(fileName)) {
    bytes = (await stat(join(packDir, "spritesheet", fileName))).size;
    spriteFiles.delete(fileName);
  } else {
    missingFiles.push(item.id);
  }
  const frameCount = Number(sheet.frameCount) || 0;
  const fps = Number(sheet.fps) || 12;
  const durationSec = Math.round((frameCount / fps) * 100) / 100;
  const r = rasterById.get(item.id);
  // 短动作（≤3.5s）直接可用；长动作中若存在 1.5–3s 干净起止段则可裁切；否则需补衍生动作。
  const verdict = durationSec <= 3.5
    ? "short-ready"
    : (r?.trimmable ? "trimmable" : "needs-derived");
  actions.push({
    id: item.id,
    name: item.name || item.id,
    category: item.category || "未分类",
    webp: relative,
    bytes,
    frameWidth: Number(sheet.frameWidth) || 0,
    frameHeight: Number(sheet.frameHeight) || 0,
    columns: Number(sheet.columns) || 0,
    rows: Number(sheet.rows) || 0,
    frameCount,
    fps,
    durationSec,
    verdict,
    samples: r?.samples || [],
    sampleDiffs: r?.sampleDiffs || [],
    cleanSegments: r?.cleanSegments || [],
  });
}

let roles = {};
try {
  roles = JSON.parse(await readFile(join(packDir, "roles.json"), "utf8"))?.roles || {};
} catch { /* 还没有 roles.json */ }
const known = new Set(actions.map((action) => action.id));
const roleGaps = [];
for (const [role, actionId] of Object.entries(roles)) {
  if (typeof actionId !== "string" || !known.has(actionId)) roleGaps.push({ role, actionId, status: "missing" });
}

const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  pack: packDir,
  actionsCount: actions.length,
  spritesheetFiles: actions.length + spriteFiles.size,
  missingFiles,
  unmatchedSpritesheetFiles: [...spriteFiles],
  frameDimensions: [...new Set(actions.map((a) => `${a.frameWidth}x${a.frameHeight}`))],
  columns: [...new Set(actions.map((a) => a.columns))],
  fpsDistribution: actions.reduce((acc, a) => { acc[a.fps] = (acc[a.fps] || 0) + 1; return acc; }, {}),
  durationDistribution: {
    shortReady: actions.filter((a) => a.durationSec <= 3.5).length,
    between3And8: actions.filter((a) => a.durationSec > 3.5 && a.durationSec <= 8).length,
    over8: actions.filter((a) => a.durationSec > 8).length,
  },
  verdicts: {
    "short-ready": actions.filter((a) => a.verdict === "short-ready").length,
    trimmable: actions.filter((a) => a.verdict === "trimmable").length,
    "needs-derived": actions.filter((a) => a.verdict === "needs-derived").length,
  },
  rasterIncluded: !!raster,
  roles,
  roleGaps,
  actions,
};
await writeFile(outFile, JSON.stringify(report, null, 2) + "\n", "utf8");
console.log(JSON.stringify({
  ok: true, out: outFile, actions: report.actionsCount,
  durationDistribution: report.durationDistribution,
  verdicts: report.verdicts, missingFiles: report.missingFiles.length,
  unmatchedSpritesheetFiles: report.unmatchedSpritesheetFiles.length,
  roleGaps: report.roleGaps.length,
}, null, 2));
