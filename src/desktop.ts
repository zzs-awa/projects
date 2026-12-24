/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.10 §3 + 《完善与调整 v0.4》§5：皮套由插件自动拉起；数据目录通过 DAFEIYU_DATA_DIR 传入，
// token / port / settings.json 都从该目录推。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { BridgeLogger } from "./bridge.ts";

export interface LaunchOptions {
  desktopDir: string;
  electronPath?: string;
  dataDir: string;
  logger: BridgeLogger;
  onExit?: (code: number | null) => void;
}

export interface LaunchedPet {
  child: ChildProcess;
  stop(): void;
}

/** 皮套子进程环境：独立 profile 防 Chromium 沙箱崩溃；数据目录只通过 DAFEIYU_DATA_DIR 传入。 */
export function buildDesktopEnv(options: { dataDir: string; profileDir: string }, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    // 本机 Electron 的 Chromium 沙箱初始化会崩溃；用独立 profile + --no-sandbox 启动。
    // profile 仍留在皮套目录内，不写桌面文件。
    APPDATA: options.profileDir,
    LOCALAPPDATA: options.profileDir,
    DAFEIYU_DATA_DIR: options.dataDir,
  };
  // 某些运行环境会把 Electron 当成 Node 用；皮套必须按普通 Electron 进程启动。
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

export function launchDesktop(options: LaunchOptions): LaunchedPet | undefined {
  if (process.env.DAFEIYU_NO_AUTOLAUNCH === "1") {
    options.logger.debug?.("已通过环境变量禁用皮套自动拉起");
    return undefined;
  }
  const electron = options.electronPath || join(options.desktopDir, ".runtime", "electron", "electron.exe");
  if (!existsSync(electron)) {
    options.logger.warn("未找到 Electron 运行时，跳过皮套自动拉起", { electron });
    return undefined;
  }
  if (!existsSync(join(options.desktopDir, "main.js"))) {
    options.logger.warn("未找到皮套入口 main.js，跳过自动拉起", { desktopDir: options.desktopDir });
    return undefined;
  }
  let child: ChildProcess;
  const profileDir = join(options.desktopDir, ".user-data");
  try {
    mkdirSync(profileDir, { recursive: true });
    const env = buildDesktopEnv({ dataDir: options.dataDir, profileDir });
    child = spawn(electron, ["--no-sandbox", `--user-data-dir=${profileDir}`, options.desktopDir], {
      cwd: options.desktopDir,
      env,
      stdio: "ignore",
      windowsHide: true,
    });
  } catch (error: any) {
    options.logger.warn("皮套自动拉起失败", { error: error?.code ?? error?.message ?? String(error) });
    return undefined;
  }
  child.once("error", (error: any) => {
    options.logger.warn("皮套进程启动失败", { error: error?.code ?? error?.message ?? String(error) });
  });
  child.once("exit", (code) => {
    if (code !== 0 && code !== null) options.logger.warn("皮套进程退出", { code });
    try { options.onExit?.(code); } catch { /* 回调异常不影响主流程 */ }
  });
  options.logger.info("已尝试拉起皮套", { electron });
  return {
    child,
    stop() {
      if (child.exitCode !== null || child.killed) return;
      try { child.kill(); } catch { /* 已退出 */ }
    },
  };
}
