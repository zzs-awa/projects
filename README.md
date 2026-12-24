# 鲸语· 桌宠 宿主插件

《方案 v0.10》+《完善与调整 v0.4》的 WhaleLife 侧薄桥。皮套不带模型；这个插件负责本地 WebSocket、token/端口、握手、`pet_say`、渠道入站与最终回答路由、宿主发起入口、摸头句子池、历史翻页、设置页与设置文件，并负责拉起身旁的桌面立绘进程。

当前版本：**0.12.0**。

## 发行包内容与开箱流程（v0.12.0 起）

从 v0.12.0 起，`.wlpkg.gz` 社区发行包**自带完整桌面端程序与全部动作素材**，不再需要本机预装 `dafeiyu-desktop` 目录：

- `desktop/`（位于安装后的插件目录内）：桌面立绘 Electron 应用源码（`main.js`、`renderer/`、`lib/`、`menu*` 等）以及 `desktop/assets/packs/dsh1/` 下**全部 168 个动作精灵图**、音轨、立绘头像与清单。
- Electron 运行时二进制（45.5.0）**不打包进 `.wlpkg.gz`**：首次启用且 `autoLaunch: true`（默认）时，插件在后台自动从 Electron 官方 GitHub Release（`https://github.com/electron/electron/releases/download/v45.5.0/electron-v45.5.0-win32-x64.zip`）下载压缩包（约 151MB），核对代码中写死的官方 `SHASUMS256.txt` SHA-256 后再解压，原子放入插件数据目录 `data/electron/45.5.0/`。下载期间宿主插件立即 `active` 可用，不会阻塞控制台和其他插件。
- 解压完成后自动拉起立绘并通过本地 WebSocket 连接宿主（`token`、`port` 写入数据目录）。第二次启动直接复用已下载的运行时，不重复下载。
- 默认 `desktopDir` 改为**包内 `desktop/` 目录**，不再是作者本机绝对路径。`data/config.json` 仍可覆盖 `desktopDir`、`electronPath`、`autoLaunch` 等字段供高级用户自定义。

> 开发目录直接加载源码（未跑 `build-dist` 生成 `desktop/`）时，可在 `data/config.json` 中显式指定本机 `desktopDir`；或先执行 `node scripts/build-dist.mjs` 生成干净发行目录。

## 本地开发与目录安装

- 宿主插件源码目录：本仓库根目录（默认桌面端源码在同级 `../dafeiyu-desktop`，也可通过 `--desktop` 指定，构建脚本会把二者组装到 `dist/`）。
- 开发安装目录：`<WhaleLife 宿主目录>/plugins/dafeiyu`。
- 生成干净发行目录：在插件根目录运行

  ```powershell
  node scripts/build-dist.mjs [输出目录，默认 ./dist] [--desktop ../dafeiyu-desktop]
  ```

  输出目录只含 `index.ts`、`plugin.yaml`、`package.json`、`src/`、`node_modules/ws`、`desktop/`、许可文件；脚本会自检并拒绝 `data/`、`backup/`、`logs/`、`config.json`、`window.json`、`token`、`.runtime` 等混入。
- 再用 WhaleLife 主仓工具打包（从主仓根目录运行）：

  ```powershell
  node tools/build-community-package.mjs <干净 dist 目录> <发行输出目录> --from-dir
  ```

- `data/config.json`：用户固定配置，**不进入发行包**（运行时可放插件数据目录 `data/config.json`）：
  - `portStart` / `portEnd`：默认 `17893` / `17900`（被占用时顺延到范围内的空闲端口，实际监听端口写入 `data/port`）。
  - `desktopDir`：默认插件包内的 `desktop/` 目录。
  - `electronPath`：默认空，优先使用 `data/electron/<版本>/electron.exe`；填入可执行文件路径则优先使用用户指定的 Electron。
  - `autoLaunch`：默认 `true`（安装/启用后后台准备运行时并拉起立绘；设为 `false` 则只在设置页手动点击启动时拉起）。
  - `openText`：宿主发起时送给模型的临时输入。
- 环境变量：
  - `DAFEIYU_DATA_DIR`：指定运行数据目录（`token`、`port`、`settings.json`、`electron/`）。不设则默认 `<插件目录>/data/`。
  - `DAFEIYU_NO_AUTOLAUNCH=1`：完全禁止自动与手动拉起/下载皮套进程（用于测试环境）。

## 设置页与运行时管理接口

挂在 WhaleLife 控制台：`/plugins/dafeiyu/settings`（`ctx.web.page`，仅 GET，需控制台登录），四个页签：

- 外观：立绘/动作包、缩放、置顶；新增「桌面端运行环境」卡片（显示下载百分比/解压/连接状态，按钮「安装运行时并启动」「重启皮套」，安装中自动轮询状态且不打断表单编辑）。
- 交互：摸头、右键菜单、闲时溜达、精选动作搜索勾选
- 对话：气泡字数上限（含 60 秒预算提示）、停留倍率、历史首屏条数
- 关于：版本、日志路径、端口、连接状态、数据目录（不显示 token）

辅助路由（均需控制台登录）：

- `GET /plugins/dafeiyu/settings.css`、`settings.js`、`avatar`
- `GET /plugins/dafeiyu/api/state`：返回 `{ settings, defaults, limits, packs, actions, about }`；`about` 含 `{ version, logPath, port, connected, dataDir, desktopDir, electronVersion, electron: { status, progress, message } }`
- `POST /plugins/dafeiyu/api/settings`：接收 `{ settings }`，逐项规范化 → 原子写 `settings.json` → 更新内存设置并返回最新状态。皮套通过 `fs.watch` 重读 `settings.json` 热生效。
- `POST /plugins/dafeiyu/api/electron`：接收 `{ action }`（`"install"` 后台确保运行时存在并拉起、`"restart"` 停掉旧皮套后重新拉起、`"stop"` 停止皮套），立即返回 `{ ok: true, about }`。

## 桌面交互要点（`dafeiyu-desktop`）

- 左键单击立绘：打开对话输入框；双击：随机播动作并触发摸头句池。
- 左键长按 ≥350ms 或移动 >3px：全屏自由拖动立绘（可跨屏、拖出桌面）。
- 拖出桌面边界超过立绘 30% 松手：贴边进入**侧身探头**（左右边用专属动作「侧身探头」8 帧循环，人物背线贴屏幕边缘、右侧镜像；下边露上半身；向上拖出夹回桌面）。探头时可照常冒泡（气泡位于头部上方），左键单击/双击立绘回正到桌面并弹出输入框。探头期间不溜达、不写 `window.json`。

## 对外入口与协议

- 工具 `pet_say({ text })`：只允许当前 Web 会话主动发言。未连接返回 `not_connected`；非当前会话返回 `not_allowed`；绑定失败返回 `no_session`；文本为空返回 `bad_payload`。返回 `{ok:true,status:"accepted",seq,seqs?}`。
- 服务 `dafeiyu.open({ text? })`：宿主/自主功能发起一轮 `sessions.enqueueTransient`。
- 渠道入站：皮套的 `user` 消息经 `ctx.channels.receive` 进入原会话，`sender = "local-user"`，输入前带 `[回复气泡 #seq] 原句：...`；渠道 `send` 回调放行已受理入站的最终回答回桌面。
- 协议：一行一条 JSON，`protocol = 1`。握手 `hello`（带 token）→ `ready`（带 `hostBootId`），错误 token 直接关闭连接（WS 关闭码 `4001`）。消息类型 `say`、`said`、`user`、`user.ack`、`pet.touch`、`pet.history.req`/`host.history.res`、`ping`/`pong`。

### 最终回答预算与历史翻页

`planFinalBatch` 先按 `bubbleMaxChars` 取纯文本预览，再按每段实际停留时长累加：超过 60 秒的部分改为固定 2.5 秒的收尾气泡「（以下略，全文在 WhaleLife）」。历史只保留 `role` 为 `user` / `assistant` 的非空正文，`before` 游标开区间翻页，单条 8000 字封顶，异常或映射不到一律回空表。

## 测试

在 Node 24（或支持原生 TS 类型擦除的 Node 22.18+）下运行：

```powershell
node --test tests/text.test.ts tests/bridge.test.ts tests/v04.test.ts
node --test tests/electron-runtime.test.ts
node --test tests/data-dir.test.ts
node --test tests/host-e2e.test.ts tests/host-verify.test.ts
```

## 许可

- **原创程序代码**：AGPL-3.0-only；附加条款见 `LICENSE-ADDITIONAL`，第三方代码组件见 `THIRD-PARTY-NOTICES.md`。设置页样式源自 `dsh-pet-so1-interactions-main`（MIT）。
- **动作素材与立绘形象（`desktop/assets/packs/dsh1/`）**：按上游授权采用 **CC BY-NC-SA 4.0**（非商用、须署名、相同方式共享；上游注明**禁止商用**）。来源：`aboutme-pets`（`pets/dsh1`）/`dsh-pet`、`crosspet` 基础立绘；原文 `NOTICE.txt` 随包保留。本项目新增的「侧身探头」衍生动作同样按 CC BY-NC-SA 4.0 发布。**商用前请务必先阅读 `THIRD-PARTY-NOTICES.md` 并处理素材授权。**
- **Electron 运行时**：MIT，运行时从官方 GitHub Release 下载，其许可证文件随解压保留。
