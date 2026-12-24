# 发行与打包说明

- 当前正式版本：`0.12.0`（对应 Tag `v0.12.0`）。
- 本 Git 仓库保存宿主插件与桌面端的**全部可读源码、测试与动作清单/头像/署名文件**；168 张精灵图（约 243MB）不打进 git 树，**完整打包在 Release 附件 `.wlpkg.gz` 内**。
- 准备发行包请使用正式 Release 附件 `.wlpkg.gz`（已含全部动作素材与 `desktop/` 代码），安装后无需用户手动复制目录。
- 本地构建流程：
  1. 安装宿主插件依赖（`ws`，仓库内亦已跟踪 `node_modules/ws`）。
  2. 在同级放置含完整 `assets/packs/` 的桌面端目录，运行 `node scripts/build-dist.mjs ./dist --desktop <桌面端目录>` 生成干净发行目录（脚本自检拒绝 data/backup/logs 等混入）。
  3. 在 WhaleLife 主仓根目录运行 `node tools/build-community-package.mjs <dist 路径> <输出目录> --from-dir`。
- 许可证：代码 AGPL-3.0-only；随包动作素材与立绘形象 CC BY-NC-SA 4.0（禁止商用），详见 `THIRD-PARTY-NOTICES.md`。
