# 第三方组件说明

本插件原创代码按 AGPL-3.0-only 授权；附加条款见 `LICENSE-ADDITIONAL`。

| 组件 | 用途 | 许可 | 许可证位置 |
| --- | --- | --- | --- |
| `ws` 8.22.0 | 宿主侧本地 WebSocket 服务端 | MIT | `node_modules/ws/LICENSE` |
| `dsh-pet-so1-interactions-main` 的 `shell-ui.css` / `life-ui.css` | 设置页样式来源（变量、基础控件与布局排法照搬到 `src/web/settings.css`） | MIT（Copyright (c) 2026 dsh-pet-inbox contributors） | 来源注释见 `src/web/settings.css` 顶部 |

## 蓝毛小女仆·新动作包（`dsh1`）与立绘形象 —— CC BY-NC-SA 4.0（禁止商用）

**本发行包包含并在 `desktop/assets/packs/dsh1/` 下随包分发该动作包的全部精灵图、音轨、立绘头像与清单**（不同于早期仅链接外部本机目录的做法）。非代码素材不采用 AGPL，而适用其上游授权：

- 角色包来源：<https://github.com/hunmer/aboutme-pets> 的 `pets/dsh1`；动作上游素材来源：<https://github.com/PC2005-cloud/dsh-pet>（`pets/dsh1/NOTICE.txt` 所列固定提交 `b78e3fcf92ac78cee569aed7cc27eeb2a8d51757`）。
- 基础立绘形象来源：<https://github.com/lokicorvus/crosspet>，按 **CC BY-NC-SA 4.0** 授权：<https://creativecommons.org/licenses/by-nc-sa/4.0/>。
- 上游与素材库明确注明：**素材禁止商用；二创及公开再分发须署名上述上游仓库，衍生素材以相同许可（CC BY-NC-SA 4.0）发布**。
- 本包中的 `desktop/assets/packs/dsh1/NOTICE.txt` 与 `BATCH-source.txt` 保留上游原文及批次转换说明；`desktop/THIRD-PARTY-NOTICES.md` 一并随包分发。
- 本项目新增的衍生动作 `spritesheet/侧身探头.webp`（基于同一立绘形象 AI 生成）同样按 **CC BY-NC-SA 4.0** 发布。
- **商用限制提醒**：使用本发行包即包含上述非商用素材。如需商业使用，请移除/替换 `desktop/assets/packs/` 中的动作素材并自行承担相应授权责任。

## Electron 运行时 —— 运行时下载，不随包打包

- 版本 `45.5.0`：发行包不内置 Electron 二进制；首次启动由插件从 Electron 官方 GitHub Release（`https://github.com/electron/electron/releases/tag/v45.5.0`）下载官方 zip 并核对固定的官方 `SHASUMS256.txt` 摘要后运行。
- 许可：MIT；其 `LICENSE` 与 `LICENSES.chromium.html` 随下载解压后的运行时一并保留。
