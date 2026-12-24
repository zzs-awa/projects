# 鲸语· 桌宠 桌面端

《方案 v0.10》+《完善与调整 v0.4》的皮套部分。皮套不带模型：只画脸、播动作、弹气泡、开对话框、收输入。脑子、记忆、会话和最终回答都在 WhaleLife。

## 启动

- **自动**：WhaleLife 的 `dafeiyu` 插件监听 `127.0.0.1` 后自动拉起本目录，并通过 `DAFEIYU_DATA_DIR` 传入数据目录（`token` / `port` / `settings.json` 都在该目录）。
- **手动**：双击 `start-pet.cmd`。会带上 `--no-sandbox` 和独立 profile（`.user-data`），并读取同一份 `../whalelife/plugins/dafeiyu/data/`。
- 本机 Chromium 沙箱初始化会崩溃（0x80000003），因此启动时固定使用 `--no-sandbox` 和独立 profile；profile 仍放在皮套目录内。
- 单实例：第二个皮套进程会直接退出。
- 环境变量（均可省略）：
  - `DAFEIYU_DATA_DIR`：数据目录，默认 `../whalelife/plugins/dafeiyu/data`。
  - `DAFEIYU_PROFILE_DIR`：Electron profile 目录，默认 `.user-data`。
- 运行日志：`logs/desktop.log`（超过 2 MB 轮转一份）。

## 行为

### 气泡与最终回答

- 屏幕同时只显示一个气泡；当前气泡不被打断。普通气泡队列最多 5 条（不含当前气泡）；最终回答批次优先，到达时丢弃尚未上屏的普通气泡，批次内不丢。
- 停留时长优先用宿主下发的 `payload.dwellMs`；缺失时按 `1 + 字数 × 0.12` × 设置倍率计算，仍夹在 2.5–12 秒。输入框聚焦或里面有草稿时暂停消失计时。
- 点展开态气泡正文或气泡空白跳过当前气泡；有草稿时不跳过。折叠摘要不接收点击。
- 宿主侧对最终回答有 60 秒预算，超出部分以收尾气泡「（以下略，全文在 WhaleLife）」替代。

### 立绘、动作包与命中区

- 动作包来自 `assets/packs/<id>/`（当前 `dsh1`），待机/走路映射清单里的 `idleAnimationId` 与 `movement.leftAnimationId / rightAnimationId`，不按字面名 `idle` / `walk`。
- 渲染层按动作帧预烘焙 1 位/像素 alpha 位图（阈值 16）并缓存，每帧变化时把当前帧位图发给主进程；主进程轮询光标时只查单点，屏幕坐标按缩放换算回帧像素。
- 命中区 = 立绘可见像素 ∪ 展开态气泡面板 ∪ 对话框整块；折叠摘要、透明像素、窗口空白都不算。
- 六态穿透状态机 `hidden / hover / dialog / menu / dragging / walking`：`dragging` 整窗不穿透；`walking` 全程穿透；其余按命中区 `!hit`。状态变化统一走 `PetStateMachine`。

### 手势与菜单

- 左键单击：松开后等双击窗口（系统 `DoubleClickSpeed / 2`，夹 200–350ms）再开对话框；已有对话框时不换绑，只把焦点放回输入框。
- 左键双击：摸头。随机切一个动作（排除走路与待机动作），播完一轮回待机；8 秒冷却内只切动作，不发 `pet.touch`。
- 左键长按 ≥350ms 或移动 >3px：拖动立绘；拖过不判单双击；拖动期间全屏自由拖移，可跨屏、可拖出桌面；松手 300ms 后写 `window.json`（探头状态不写）。
- 拖出桌面超过立绘 30% 松手：贴最近那条边进入侧身探头——动作包里有专用动作「侧身探头」（8 帧循环，640×360，双手扒着边缘侧身露头）时，按人物背线贴左右屏幕边缘、右边水平镜像，尺寸随立绘缩放；没有专用动作时退回裁切：左右边只露靠屏幕一侧的 45% 宽度，下边只露上半身（56% 高度）。只探出一点或向上拖出则夹回桌面。探头时左键单击或双击，整只立绘回正到该屏桌面内并弹出输入框（恢复对话框）；探头期间不溜达、不写 `window.json`，气泡照常冒出并贴在探头头部上方（上方不够则放下方）。
- 右键：打开独立无边框可聚焦菜单窗（`menu.html`），平铺设置里勾选的精选动作；`blur`、ESC、点菜单外都关闭，关闭那一下不连带触发跳过/开框/摸头。对话框开着且无草稿时先关对话框再开菜单；有草稿不弹菜单。
- 透明区域用 `setIgnoreMouseEvents(ignore, { forward: true })` 点击穿透。

### 对话框与历史

- 点立绘打开；宽 420、高 260 起，可拖右下角拉大，上限夹在当前工作区。方向按 下 → 上 → 右 → 左 择优；都放不下时整体平移窗口，立绘屏幕坐标不变。
- 打开时锁定当时的 `replyTo`，之后新气泡不换绑；锁定时为空则允许被第一个到达的有效气泡自动绑定一次。气泡照常入队，但折叠为单行摘要（前 20 字素 + 省略号）。
- 关闭路径：发送成功（`user.ack ok`）、ESC、关闭按钮、右键转菜单（无草稿）、窗口失焦（无草稿）、换包/缩放重建。断线不关闭但禁用输入并保留草稿。
- 发送后清空输入，对话框保留到 ack；2 秒无 ack 同 `id` 重发，最多 3 次；失败按错误码提示，致命错误（`unknown_reply_to` / `no_session` / `not_allowed`）禁用输入。
- 历史走宿主 `pet.history.req` / `host.history.res`：首屏拉 `historyFirstPage` 条，滚到顶每次拉 20 条并保持滚动位置；2 秒无响应提示「加载失败」；同一时刻只挂一个在途请求，旧响应按 `reqId` 丢弃；相邻同 role 合并显示，过长条目显示「过长，去 WhaleLife 看」，点击展开/收起。

### 闲时溜达

- 3 分钟无交互（光标离开窗口后重新计），且没有气泡、对话框、菜单、拖动时触发；按光标所在屏重新落位，单屏工作区内随机走 60–180px，速度取动作包 `movement.speed`（默认 40）。
- 溜达中全程穿透；光标压到可见立绘立即停步并转 `hover` 可交互；光标移开后回 `hidden`，不续走，重新等 3 分钟。没有 walk / idle 动作时不做。

### 断线与设置

- 断开或 `hostBootId` 变化时清掉气泡、`seq`、`replyTo` 绑定、未完成 ack 重试与在途历史请求；不补发。
- 每次重连前重读 `token` 和 `port`；端口文件失效时扫描 `17893–17900`，只有通过 token 与 protocol 握手的端口才会采用。
- `settings.json` 由宿主写、皮套只读：主进程 `fs.watch` 数据目录（防抖 200ms）静默重读并热生效；换包/缩放会关闭菜单与对话框、丢弃草稿、清 alpha mask 与动作缓存、重算窗口并重播待机。窗口位置单独记在皮套目录的 `window.json`，启动时读回，屏不存在或出界回主屏默认位，窗口变大按工作区右/下边夹回。

## 目录

- `main.js`：Electron 主进程。连接/重连、协议、心跳、`user` 重发、布局与窗口几何、命中与穿透状态机、光标轮询（hidden 120ms / 其余 60ms，光标移动立即 60ms）、手势落点、拖动/溜达、菜单窗、设置监听、`window.json`。
- `preload.js`：只暴露给渲染层的窄接口（`window.pet`）。
- `menu.html` / `menu.css` / `menu.js` / `menu-preload.js`：独立精选动作菜单窗。
- `renderer/`：透明窗、动作播放与 alpha mask 预烘焙、气泡队列与折叠摘要、对话框与历史、手势识别、设置应用。
- `lib/`：纯逻辑模块（可单测）——`settings.js`（与插件同一套默认值与范围）、`mask.js`、`geometry.js`、`state.js`、`gesture.js`、`walk.js`、`position.js`。
- `assets/packs/dsh1/`：蓝毛小女仆·新动作包素材（167 个动作 WebP、2 条音轨、清单与许可）。
- `.runtime/electron/`：Electron 运行时。
- `node_modules/ws/`：本地 WebSocket 客户端依赖。
- `tools/fetch-pack.mjs`：重新抓取 `pets/dsh1` 的开发脚本。

## 测试

- `node --test tests/lib.test.mjs`：纯逻辑单测（设置、alpha mask、布局方向与平移、六态穿透、手势防撞、溜达规划、位置记忆）。
- `node tests/ui-smoke.mjs`：真实 Electron + 假宿主，覆盖待机渲染、气泡展开/跳过、单击开对话框与锁定、气泡折叠摘要、历史首屏/上翻、发送重发与 ack 关闭、ESC、双击摸头与 8 秒冷却、右键菜单窗、缩放热更新、拖动状态机与 `window.json`、断线清理与重连。脚本用 `DAFEIYU_ELECTRON` 可覆盖 Electron 路径（某些受限环境需要先把 Electron 复制到可执行目录）。
- `node tools/pet-chat-test.mjs`：在临时会话里让真实模型调用 `pet_say`，随后恢复原当前会话并删除临时会话。需要 WhaleLife 正在运行。
- `tools/capture-pet-loop.py`：按固定间隔截取皮套窗口，用于核对真实气泡。

## 素材与许可

必须保留：

- 待机动作来自 <https://github.com/hunmer/aboutme-pets> 的 `pets/dsh1`（蓝毛小女仆·新动作包），2026-12-20 抓取。
- 原始 `NOTICE.txt` / `BATCH-source.txt` 在 `assets/packs/dsh1/`。素材**禁止商用**；二创在公开渠道须署名上游仓库。
- 基础立绘形象来自 `lokicorvus/crosspet`，按 CC BY-NC-SA 4.0 授权；详见 `THIRD-PARTY-NOTICES.md`。
- 本目录的原创代码为 AGPL-3.0-only；Electron、ws 和动作包各自保留原许可。
