# 第三方材料与许可

## 蓝毛小女仆·新动作包（pets/dsh1）

- 来源：<https://github.com/hunmer/aboutme-pets>，角色包目录 `pets/dsh1`。
- 本地抓取日期：2026-12-20。
- 内容：167 个透明 WebP 精灵图动作（`spritesheet/*.webp`，每个动作同名 JSON）、2 条 AAC 音轨（`audio/*.m4a`）、`manifest.json`、`actions.json`、`avatar.webp`；本项目另追加「侧身探头」（2026-12-23 AI 生成抠图）与 6 个 1.5–3 秒衍生短动作（2026-12-25，见下），现 `actions.json` 共 174 条。
- 上游仓库自身说明：除 `pets/dsh` 外的角色包，动作素材由该仓库作者生成，基础立绘形象来自 <https://github.com/lokicorvus/crosspet>，按 CC BY-NC-SA 4.0 授权：<https://creativecommons.org/licenses/by-nc-sa/4.0/>。
- 该角色包随附的 `NOTICE.txt` 写明：素材禁止商用；二创在公开渠道须署名上游仓库。原文保留在 `assets/packs/dsh1/NOTICE.txt`，批次说明在 `assets/packs/dsh1/BATCH-source.txt`。
- 本项目不改变上述授权；转换/播放不授予额外许可。公开使用、二创或再分发前，请核对上游最新说明并保留署名。
- 本项目新增衍生动作（均按 CC BY-NC-SA 4.0，禁止商用、须署名、相同方式共享）：
  - `侧身探头`：基于上述立绘形象 AI 生成并抠图排版，8 帧 640x360 / 6fps。
  - 6 个轻互动/自主生活短动作：`挥手打招呼`、`摸头害羞笑`、`歪头探看`、`发现东西`、`舒展筋骨`、`打盹呼吸`；从本包现有 180 帧透明 WebP 精灵图裁切干净起止段并按 8 列 640x360 / 12fps 重新排版编码（保留 alpha，单图 ≤1,500,000 字节），仅追加至 `actions.json`，未改动上游条目。来源帧与参数见 `docs/derived-actions.json`、`docs/derived-manifests/*.derive.json`，逐帧盘点见 `docs/pack-audit.json`。

## ws

- 版本：8.22.0。
- 用途：皮套主进程连接本机 WhaleLife 的 WebSocket。
- 许可：MIT，许可证原文见 `node_modules/ws/LICENSE`。

## Electron

- 版本：45.5.0（`process.versions.node` 为 24.22.3）。
- 来源：不在插件发行包内打包 Electron 二进制；首次运行时由宿主插件从 Electron 官方 GitHub Release（`https://github.com/electron/electron/releases/tag/v45.5.0`）下载 `electron-v45.5.0-win32-x64.zip` 并核对官方 `SHASUMS256.txt` 对应 SHA-256 后解压运行。
- 许可：MIT；解压后的 `LICENSE` 与 `LICENSES.chromium.html` 随运行时一同保存在运行目录内。
