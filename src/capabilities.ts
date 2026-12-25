/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.13.0 P0-5 / P3-2：宿主侧沙箱能力声明与门控。
// 沙箱开关状态由 WhaleLife 决定，插件不得自行推断、缓存放宽或提供绕过入口。
// 当前版本所有能力体均未实现；未授权 not_authorized，已授权未实现 not_implemented。
export type CapabilityRisk = "readonly-meta" | "desktop-ui" | "desktop-write" | "destructive";

export interface CapabilityDeclaration {
  readonly id: string;
  readonly label: string;
  readonly risk: CapabilityRisk;
  readonly permission: string;
  readonly implemented: boolean;
}

export const CAPABILITY_LIST: readonly CapabilityDeclaration[] = [
  { id: "window.geometry", label: "窗口边缘偶遇（只读前台窗口矩形）", risk: "readonly-meta", permission: "桌面几何只读", implemented: false },
  { id: "pet.drop.meta", label: "拖放文件元信息（仅名称与大小，不含路径）", risk: "readonly-meta", permission: "拖放元信息", implemented: false },
  { id: "desktop.watch.meta", label: "桌面新文件观察（仅名称、大小、修改时间）", risk: "readonly-meta", permission: "桌面目录只读元数据", implemented: false },
  { id: "game.mode", label: "游戏模式（贴边隐藏、探头、揪出来）", risk: "desktop-ui", permission: "桌面 UI 扩展", implemented: false },
  { id: "desktop.tidy.push", label: "图标推回左侧（预览落点 + 确认）", risk: "desktop-write", permission: "桌面布局写", implemented: false },
  { id: "desktop.tidy.classify", label: "按类型整理桌面图标", risk: "desktop-write", permission: "桌面布局写", implemented: false },
  { id: "desktop.prank", label: "坏心眼整理（进回收站 + 撤销）", risk: "destructive", permission: "回收站写 + 撤销记录", implemented: false },
  { id: "file.archive", label: "文件自动归档 / 移动原件", risk: "destructive", permission: "文件系统写", implemented: false },
];

export const CAPABILITIES: Readonly<Record<string, CapabilityDeclaration>> = Object.freeze(
  Object.fromEntries(CAPABILITY_LIST.map((item) => [item.id, Object.freeze(item)])),
);

export const RISK_LABELS: Readonly<Record<CapabilityRisk, string>> = Object.freeze({
  "readonly-meta": "只读元信息",
  "desktop-ui": "桌面 UI 扩展",
  "desktop-write": "桌面写",
  destructive: "破坏性写",
});

const KNOWN_IDS = new Set(CAPABILITY_LIST.map((item) => item.id));

/** 白名单过滤：未知 id 丢弃、重复去重。 */
export function normalizeGranted(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !KNOWN_IDS.has(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out.sort();
}

export function isCapabilityGranted(id: unknown, granted: readonly string[]): boolean {
  return typeof id === "string" && KNOWN_IDS.has(id) && granted.includes(id);
}

export function checkCapability(id: unknown, granted: readonly string[]): { ok: boolean; code: "not_authorized" | "not_implemented" | "enabled" } {
  if (!isCapabilityGranted(id, granted)) return { ok: false, code: "not_authorized" };
  if (!CAPABILITIES[String(id)].implemented) return { ok: false, code: "not_implemented" };
  return { ok: true, code: "enabled" };
}

export function invokeCapability(id: unknown, args: unknown, granted: readonly string[]): { ok: false; code: "not_authorized" | "not_implemented"; id: string } {
  return { ok: false, code: checkCapability(id, granted).code, id: typeof id === "string" ? id : "" };
}

export function capabilityListView(granted: readonly string[]) {
  const clean = normalizeGranted(granted);
  return CAPABILITY_LIST.map((item) => {
    const code = checkCapability(item.id, clean).code;
    return {
      ...item,
      status: code,
      statusText: code === "not_authorized" ? "等待沙箱授权" : code === "not_implemented" ? "已授权·待实现" : "已启用",
    };
  });
}
