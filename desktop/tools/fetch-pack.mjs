// 拉取 hunmer/aboutme-pets 的 pets/dsh1（蓝毛小女仆·新动作包）素材。
// 仅用于本项目本地素材接入；来源与许可见 assets/packs/dsh1/NOTICE.txt。
// 用法：node tools/fetch-pack.mjs
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../assets/packs/dsh1");
const BASE = "https://cdn.jsdelivr.net/gh/hunmer/aboutme-pets@main/pets/dsh1/";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const actions = JSON.parse(await readFile(join(ROOT, "actions.json"), "utf8"));
const files = new Set(["actions.json", "manifest.json", "avatar.webp", "NOTICE.txt", "BATCH-source.txt"]);
for (const action of actions.animations) {
  if (action.sources?.webp) files.add(action.sources.webp);
  if (action.audio) files.add(action.audio);
}
const queue = [...files];
let done = 0, skipped = 0;
const failures = [];

async function download(relative) {
  const target = join(ROOT, relative);
  try {
    const info = await stat(target);
    if (info.size > 0) { skipped++; return; }
  } catch { /* 缺失时下载 */ }
  const url = BASE + relative.split("/").map(encodeURIComponent).join("/");
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, { headers: { "Accept-Encoding": "identity" } });
      if (!response.ok) throw Error(`HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!bytes.length) throw Error("empty response");
      await mkdir(dirname(target), { recursive: true });
      await writeFile(`${target}.part`, bytes);
      await rename(`${target}.part`, target);
      return;
    } catch (error) {
      if (attempt === 3) { failures.push({ relative, error: error.message }); return; }
      await sleep(500 * attempt);
    }
  }
}

async function worker() {
  while (queue.length) {
    const relative = queue.shift();
    await download(relative);
    done++;
    if (done % 10 === 0) console.log(`下载进度 ${done}/${files.size}（跳过 ${skipped}）`);
  }
}

await Promise.all(Array.from({ length: 6 }, () => worker()));
console.log(JSON.stringify({ files: files.size, done, skipped, failures }, null, 2));
if (failures.length) process.exitCode = 1;
