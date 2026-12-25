/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.14.0 P1-0：动作包逐帧光栅分析 + 衍生短动作合成器（Electron 辅助工具）。
// 用法（需复制到 ASCII 路径运行，并清除 ELECTRON_RUN_AS_NODE）：
//   electron.exe frame-lab.cjs --audit --pack <动作包目录> --out <报告.json> [--limit N]
//   electron.exe frame-lab.cjs --derive --pack <动作包目录> --spec <规格.json> --out <精灵图目录> [--manifest <元数据.json>]
//   （--manifest 省略时默认写到 --out 目录下的 <id>.derive.json）
// 依赖 Electron 内置 Chromium 的 WebP 解码与 canvas 编码，不引入外部图像库。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { app, BrowserWindow } = require("electron");

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : null;
};

const MODE = flag("--derive") ? "derive" : flag("--scan") ? "scan" : "audit";
const PACK_DIR = option("--pack");
const OUT = option("--out");
const SPEC_FILE = option("--spec");
const LIMIT = Number(option("--limit") || 0) || 0;
const OFFSET = Number(option("--offset") || 0) || 0;
const PROGRESS_FILE = option("--progress");
const MANIFEST_FILE = option("--manifest");

app.setPath("userData", path.join(path.dirname(__dirname), "audit-profile"));
app.commandLine.appendSwitch("no-sandbox");
app.commandLine.appendSwitch("disable-gpu");

async function withPage(fn) {
  const win = new BrowserWindow({
    show: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false, backgroundThrottling: false },
  });
  await win.loadURL("data:text/html,<canvas id='sheet'></canvas><canvas id='probe' width='160' height='90'></canvas>");
  try {
    return await fn(win.webContents);
  } finally {
    try { win.destroy(); } catch { /* 已关闭 */ }
  }
}

// 在渲染进程注入的分析函数（纯浏览器代码，字符串化后执行）。
const PAGE_HELPERS = `
window.__lab = {
  async load(dataUrl) {
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    const sheet = document.getElementById('sheet');
    sheet.width = img.naturalWidth; sheet.height = img.naturalHeight;
    sheet.getContext('2d').drawImage(img, 0, 0);
    return { width: img.naturalWidth, height: img.naturalHeight };
  },
  frameInfo(index, fw, fh, columns) {
    const sheet = document.getElementById('sheet');
    const probe = document.getElementById('probe');
    const pctx = probe.getContext('2d', { willReadFrequently: true });
    pctx.clearRect(0, 0, 160, 90);
    const col = index % columns, row = Math.floor(index / columns);
    pctx.drawImage(sheet, col * fw, row * fh, fw, fh, 0, 0, 160, 90);
    const pd = pctx.getImageData(0, 0, 160, 90).data;
    const sx = fw / 160, sy = fh / 90;
    let minX = 160, minY = 90, maxX = -1, maxY = -1, visible = 0, alphaSum = 0;
    const sig = new Uint8Array(160 * 90);
    for (let i = 0, p = 0; i < pd.length; i += 4, p++) {
      const a = pd[i + 3];
      alphaSum += a;
      sig[p] = a;
      if (a > 16) {
        const x = p % 160, y = (p / 160) | 0;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        visible++;
      }
    }
    return {
      box: maxX < 0 ? { x: 0, y: 0, width: 0, height: 0 } : {
        x: Math.floor(minX * sx), y: Math.floor(minY * sy),
        width: Math.ceil((maxX - minX + 1) * sx), height: Math.ceil((maxY - minY + 1) * sy),
      },
      visibleRatio: Math.round((visible / (160 * 90)) * 10000) / 10000,
      alphaSum,
      sig: Array.from(sig),
    };
  },
  diff(a, b) {
    let sum = 0;
    for (let i = 0; i < a.sig.length; i++) {
      sum += Math.abs(a.sig[i] - b.sig[i]);
    }
    return Math.round((sum / (a.sig.length * 255)) * 10000) / 10000;
  },
  async encodeDerive(frames, fw, fh, columns, fps, maxBytes) {
    const rows = Math.ceil(frames.length / columns);
    const out = document.createElement('canvas');
    out.width = columns * fw; out.height = rows * fh;
    const ctx = out.getContext('2d');
    const sheet = document.getElementById('sheet');
    for (let i = 0; i < frames.length; i++) {
      const src = frames[i];
      const col = src % columns, row = Math.floor(src / columns);
      const dx = (i % columns) * fw, dy = Math.floor(i / columns) * fh;
      ctx.drawImage(sheet, col * fw, row * fh, fw, fh, dx, dy, fw, fh);
    }
    let quality = 0.85, url = '';
    while (quality >= 0.45) {
      url = out.toDataURL('image/webp', quality);
      if (Math.round((url.length - 'data:image/webp;base64,'.length) * 3 / 4) <= maxBytes) break;
      quality -= 0.05;
    }
    return { base64: url.slice('data:image/webp;base64,'.length), quality, rows, width: out.width, height: out.height };
  },
};
void 0;
`;

async function audit(webContents, packDir) {
  const actions = JSON.parse(fs.readFileSync(path.join(packDir, "actions.json"), "utf8")).animations;
  await webContents.executeJavaScript(PAGE_HELPERS);
  const results = [];
  const total = Math.min(LIMIT ? OFFSET + LIMIT : actions.length, actions.length);
  for (let n = OFFSET; n < total; n++) {
    const action = actions[n];
    const sheet = action.spritesheet || {};
    const fw = Number(sheet.frameWidth) || 640;
    const fh = Number(sheet.frameHeight) || 360;
    const columns = Number(sheet.columns) || 8;
    const count = Number(sheet.frameCount) || 0;
    const fps = Number(sheet.fps) || 12;
    const buf = fs.readFileSync(path.join(packDir, action.sources.webp));
    const dataUrl = `data:image/webp;base64,${buf.toString("base64")}`;
    const indices = [...new Set([0, Math.floor(count * 0.25), Math.floor(count * 0.5), Math.floor(count * 0.75), count - 1])]
      .filter((i) => i >= 0 && i < count);
    const parsed = await webContents.executeJavaScript(`(async () => {
      await window.__lab.load('${dataUrl}');
      const list = ${JSON.stringify(indices)};
      const frames = list.map(i => window.__lab.frameInfo(i, ${fw}, ${fh}, ${columns}));
      const diffs = frames.slice(1).map((f, i) => window.__lab.diff(frames[i], f));
      return { frames: frames.map(({ box, visibleRatio, alphaSum }) => ({ box, visibleRatio, alphaSum })), diffs };
    })()`);
    const duration = Math.round((count / fps) * 100) / 100;
    results.push({
      id: action.id,
      name: action.name || action.id,
      category: action.category || "未分类",
      webp: action.sources.webp,
      bytes: buf.length,
      frameWidth: fw,
      frameHeight: fh,
      columns,
      frameCount: count,
      fps,
      durationSec: duration,
      samples: indices.map((index, i) => ({ index, ...parsed.frames[i] })),
      sampleDiffs: parsed.diffs,
      verdict: duration <= 3.5 ? "short-ready" : "needs-derived",
      trimmable: false,
      cleanSegments: [],
    });
    const line = `AUDIT-PROGRESS ${n + 1}/${total} ${action.id} ${buf.length}B ${Date.now()}\n`;
    console.error(line.trim());
    if (PROGRESS_FILE) fs.appendFileSync(PROGRESS_FILE, line);
  }
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    packDir,
    count: results.length,
    summary: {
      shortReady: results.filter((r) => r.verdict === "short-ready").length,
      trimmable: results.filter((r) => r.trimmable).length,
      needsDerived: results.filter((r) => r.verdict === "needs-derived").length,
      over8Sec: results.filter((r) => r.durationSec > 8).length,
    },
    actions: results,
  };
}

async function scan(webContents, packDir, ids, step) {
  const actions = JSON.parse(fs.readFileSync(path.join(packDir, "actions.json"), "utf8")).animations;
  await webContents.executeJavaScript(PAGE_HELPERS);
  const out = {};
  for (const id of ids) {
    const action = actions.find((item) => item.id === id);
    if (!action) continue;
    const sheet = action.spritesheet || {};
    const fw = Number(sheet.frameWidth) || 640;
    const fh = Number(sheet.frameHeight) || 360;
    const columns = Number(sheet.columns) || 8;
    const count = Number(sheet.frameCount) || 0;
    const buf = fs.readFileSync(path.join(packDir, action.sources.webp));
    const indices = [];
    for (let i = 0; i < count; i += step) indices.push(i);
    if (indices[indices.length - 1] !== count - 1) indices.push(count - 1);
    const parsed = await webContents.executeJavaScript(`(async () => {
      await window.__lab.load('data:image/webp;base64,${buf.toString("base64")}');
      const frames = ${JSON.stringify(indices)}.map(i => {
        const f = window.__lab.frameInfo(i, ${fw}, ${fh}, ${columns});
        return { index: i, box: f.box, visibleRatio: f.visibleRatio, alphaSum: f.alphaSum, sig: f.sig };
      });
      const diffs = frames.slice(1).map((f, i) => window.__lab.diff(frames[i], f));
      return { frames: frames.map(({ index, box, visibleRatio, alphaSum }) => ({ index, box, visibleRatio, alphaSum })), diffs };
    })()`);
    out[id] = {
      frameCount: count,
      fps: Number(sheet.fps) || 12,
      frames: parsed.frames,
      diffs: parsed.diffs,
    };
    console.error(`SCAN-DONE ${id} ${parsed.frames.length}`);
  }
  return out;
}

async function derive(webContents, packDir, spec, outDir) {
  const actions = JSON.parse(fs.readFileSync(path.join(packDir, "actions.json"), "utf8")).animations;
  const source = actions.find((item) => item.id === spec.sourceId);
  if (!source) throw Error(`找不到源动作：${spec.sourceId}`);
  const sheet = source.spritesheet;
  const fw = Number(sheet.frameWidth) || 640;
  const fh = Number(sheet.frameHeight) || 360;
  const columns = Number(sheet.columns) || 8;
  const buf = fs.readFileSync(path.join(packDir, source.sources.webp));
  const frames = [];
  for (let i = spec.startFrame; i < spec.startFrame + spec.frameCount; i++) frames.push(i);
  await webContents.executeJavaScript(PAGE_HELPERS);
  const encoded = await webContents.executeJavaScript(`(async () => {
    await window.__lab.load('data:image/webp;base64,${buf.toString("base64")}');
    return window.__lab.encodeDerive(${JSON.stringify(frames)}, ${fw}, ${fh}, ${columns}, ${spec.fps}, ${spec.maxBytes || 1500000});
  })()`);
  fs.mkdirSync(outDir, { recursive: true });
  const webpName = `${spec.id}.webp`;
  const outFile = path.join(outDir, webpName);
  const data = Buffer.from(encoded.base64, "base64");
  fs.writeFileSync(outFile, data);
  return {
    id: spec.id,
    name: spec.name,
    category: spec.category || "轻互动衍生",
    sources: { webp: `spritesheet/${webpName}` },
    spritesheet: {
      frameWidth: fw,
      frameHeight: fh,
      columns,
      rows: encoded.rows,
      frameCount: frames.length,
      fps: spec.fps,
    },
    derivedFrom: { id: source.id, startFrame: spec.startFrame, frameCount: spec.frameCount },
    bytes: data.length,
    quality: encoded.quality,
    durationSec: Math.round((frames.length / spec.fps) * 100) / 100,
  };
}

app.whenReady().then(async () => {
  try {
    if (!PACK_DIR || !OUT) throw Error("缺少 --pack 或 --out 参数");
    const result = await withPage(async (webContents) => {
      if (MODE === "derive") {
        const spec = JSON.parse(fs.readFileSync(SPEC_FILE, "utf8"));
        return derive(webContents, PACK_DIR, spec, OUT);
      }
      if (MODE === "scan") {
        const ids = (option("--ids") || "").split(",").map((x) => x.trim()).filter(Boolean);
        return scan(webContents, PACK_DIR, ids, Number(option("--step") || 3));
      }
      return audit(webContents, PACK_DIR);
    });
    // derive 模式把 WebP 写入 OUT 目录，元数据落到独立清单文件，避免把 JSON 写进目录。
    const reportFile = MODE === "derive" ? (MANIFEST_FILE || path.join(OUT, `${result.id}.derive.json`)) : OUT;
    fs.mkdirSync(path.dirname(reportFile), { recursive: true });
    fs.writeFileSync(reportFile, JSON.stringify(result, null, 2) + "\n", "utf8");
    console.log("FRAME-LAB-DONE", MODE, reportFile);
  } catch (error) {
    console.error("FRAME-LAB-FAIL", error?.stack || String(error));
    process.exitCode = 1;
  } finally {
    app.quit();
  }
});
