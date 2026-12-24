# 第三方材料与许可

## 蓝毛小女仆·新动作包（pets/dsh1）

- 来源：<https://github.com/hunmer/aboutme-pets>，角色包目录 `pets/dsh1`。
- 本地抓取日期：2026-12-20。
- 内容：167 个透明 WebP 精灵图动作（`spritesheet/*.webp`，每个动作同名 JSON）、2 条 AAC 音轨（`audio/*.m4a`）、`manifest.json`、`actions.json`、`avatar.webp`。
- 上游仓库自身说明：除 `pets/dsh` 外的角色包，动作素材由该仓库作者生成，基础立绘形象来自 <https://github.com/lokicorvus/crosspet>，按 CC BY-NC-SA 4.0 授权：<https://creativecommons.org/licenses/by-nc-sa/4.0/>。
- 该角色包随附的 `NOTICE.txt` 写明：素材禁止商用；二创在公开渠道须署名上游仓库。原文保留在 `assets/packs/dsh1/NOTICE.txt`，批次说明在 `assets/packs/dsh1/BATCH-source.txt`。
- 本项目不改变上述授权；转换/播放不授予额外许可。公开使用、二创或再分发前，请核对上游最新说明并保留署名。

## ws

- 版本：8.22.0。
- 用途：皮套主进程连接本机 WhaleLife 的 WebSocket。
- 许可：MIT，许可证原文见 `node_modules/ws/LICENSE`。

## Electron

- 版本：45.5.0（`process.versions.node` 为 24.22.3）。
- 来源：不在插件发行包内打包 Electron 二进制；首次运行时由宿主插件从 Electron 官方 GitHub Release（`https://github.com/electron/electron/releases/tag/v45.5.0`）下载 `electron-v45.5.0-win32-x64.zip` 并核对官方 `SHASUMS256.txt` 对应 SHA-256 后解压运行。
- 许可：MIT；解压后的 `LICENSE` 与 `LICENSES.chromium.html` 随运行时一同保存在运行目录内。
