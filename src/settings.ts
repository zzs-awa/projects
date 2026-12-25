/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 《完善与调整 v0.4》§5 + 方案 v0.13.0 P0-2：data/settings.json 的默认值、逐项校验与原子写。
// 单一写者：宿主。皮套只读。窗口位置不进这里（走皮套自己的 window.json）。
// 与 dafeiyu-desktop/lib/settings.js 保持同一套默认值与范围（见 tests/settings-parity.test.ts）。
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const ROLE_IDS = [
  "idle", "walkLeft", "walkRight", "peek",
  "hoverGreeting", "headPat", "windowPeek",
  "observe", "stretch", "play", "rest", "nap",
  "discover", "celebrate", "stroll",
] as const;
export type RoleId = typeof ROLE_IDS[number];

export interface InteractionSettings {
  hoverGreeting: boolean;
  headPat: boolean;
  windowPeek: boolean;
  speech: boolean;
  cooldownScale: number;
}

export interface LifeSettings {
  enabled: boolean;
  quietMode: boolean;
  localModel: boolean;
  aiPlan: boolean;
}

export interface LineSettings {
  hoverGreeting: string;
  headPat: string;
  windowPeek: string;
}

export interface DesktopSettings {
  pack: string;
  scale: number;
  alwaysOnTop: boolean;
  touch: boolean;
  contextMenu: boolean;
  idleWalk: boolean;
  bubbleMaxChars: number;
  dwellMultiplier: number;
  historyFirstPage: number;
  featuredActions: string[];
  interactions: InteractionSettings;
  life: LifeSettings;
  lines: LineSettings;
  actionMap: Partial<Record<RoleId, string>>;
  /** Electron 运行时下载镜像模板；空串用官方 Release。必须含 {version} 与 {zipName}，SHA-256 固定校验不放松。 */
  electronMirror: string;
}

export const DEFAULT_FEATURED_ACTIONS = [
  "害羞捂脸偷看",
  "尴尬抠手指",
  "得意炫耀转圈",
  "惊讶下巴掉",
  "狂喜原地跳",
  "无语扶额",
] as const;

export const SETTINGS_LIMITS = {
  scale: { min: 0.5, max: 1.5 },
  bubbleMaxChars: { min: 200, max: 800 },
  dwellMultiplier: { min: 0.5, max: 2.0 },
  historyFirstPage: { min: 1, max: 20 },
  cooldownScale: { min: 0.5, max: 2.0 },
  lineMaxChars: 40,
  mirrorMaxChars: 200,
} as const;

export const DEFAULT_SETTINGS: DesktopSettings = {
  pack: "dsh1",
  scale: 1,
  alwaysOnTop: true,
  touch: true,
  contextMenu: true,
  idleWalk: true,
  bubbleMaxChars: 400,
  dwellMultiplier: 1,
  historyFirstPage: 4,
  featuredActions: [...DEFAULT_FEATURED_ACTIONS],
  interactions: {
    hoverGreeting: true,
    headPat: true,
    windowPeek: false,
    speech: true,
    cooldownScale: 1,
  },
  life: {
    enabled: true,
    quietMode: false,
    localModel: true,
    aiPlan: false,
  },
  lines: {
    hoverGreeting: "",
    headPat: "",
    windowPeek: "",
  },
  actionMap: {},
  electronMirror: "",
};

function clampNumber(value: unknown, min: number, max: number, fallback: number, step = 0.01): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const clamped = Math.min(max, Math.max(min, value));
  return Math.round(clamped / step) * step;
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function normalizeFeatured(value: unknown): string[] {
  if (!Array.isArray(value)) return [...DEFAULT_SETTINGS.featuredActions];
  const seen = new Set<string>();
  const list: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id || id.length > 120 || seen.has(id)) continue;
    seen.add(id);
    list.push(id);
    if (list.length >= 200) break;
  }
  return list;
}

function normalizeLines(value: unknown): LineSettings {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const clean = (key: string): string => {
    const raw = typeof input[key] === "string" ? input[key] : "";
    return raw.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, SETTINGS_LIMITS.lineMaxChars);
  };
  return {
    hoverGreeting: clean("hoverGreeting"),
    headPat: clean("headPat"),
    windowPeek: clean("windowPeek"),
  };
}

function normalizeActionMap(value: unknown): Partial<Record<RoleId, string>> {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const out: Partial<Record<RoleId, string>> = {};
  for (const role of ROLE_IDS) {
    const raw = input[role];
    if (typeof raw !== "string") continue;
    const id = raw.trim().slice(0, 120);
    if (id) out[role] = id;
  }
  return out;
}

function normalizeElectronMirror(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_SETTINGS.electronMirror;
  const raw = value.replace(/[\u0000-\u001f]/g, "").trim().slice(0, SETTINGS_LIMITS.mirrorMaxChars);
  if (!raw) return "";
  if (!/^https:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%{}\-]+$/.test(raw)) return "";
  if (!raw.includes("{version}") || !raw.includes("{zipName}")) return "";
  return raw;
}

/** 逐项校验：坏字段回退默认值，不整份丢弃、不崩。 */
export function normalizeSettings(raw: unknown): DesktopSettings {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const interactions = input.interactions && typeof input.interactions === "object" && !Array.isArray(input.interactions)
    ? input.interactions as Record<string, unknown> : {};
  const life = input.life && typeof input.life === "object" && !Array.isArray(input.life)
    ? input.life as Record<string, unknown> : {};
  return {
    pack: typeof input.pack === "string" && input.pack.trim() && input.pack.length <= 80
      ? input.pack.trim() : DEFAULT_SETTINGS.pack,
    scale: clampNumber(input.scale, SETTINGS_LIMITS.scale.min, SETTINGS_LIMITS.scale.max, DEFAULT_SETTINGS.scale, 0.01),
    alwaysOnTop: boolOr(input.alwaysOnTop, DEFAULT_SETTINGS.alwaysOnTop),
    touch: boolOr(input.touch, DEFAULT_SETTINGS.touch),
    contextMenu: boolOr(input.contextMenu, DEFAULT_SETTINGS.contextMenu),
    idleWalk: boolOr(input.idleWalk, DEFAULT_SETTINGS.idleWalk),
    bubbleMaxChars: Math.round(clampNumber(
      input.bubbleMaxChars,
      SETTINGS_LIMITS.bubbleMaxChars.min,
      SETTINGS_LIMITS.bubbleMaxChars.max,
      DEFAULT_SETTINGS.bubbleMaxChars,
      1,
    )),
    dwellMultiplier: clampNumber(
      input.dwellMultiplier,
      SETTINGS_LIMITS.dwellMultiplier.min,
      SETTINGS_LIMITS.dwellMultiplier.max,
      DEFAULT_SETTINGS.dwellMultiplier,
      0.01,
    ),
    historyFirstPage: Math.round(clampNumber(
      input.historyFirstPage,
      SETTINGS_LIMITS.historyFirstPage.min,
      SETTINGS_LIMITS.historyFirstPage.max,
      DEFAULT_SETTINGS.historyFirstPage,
      1,
    )),
    featuredActions: normalizeFeatured(input.featuredActions),
    interactions: {
      hoverGreeting: boolOr(interactions.hoverGreeting, DEFAULT_SETTINGS.interactions.hoverGreeting),
      headPat: boolOr(interactions.headPat, DEFAULT_SETTINGS.interactions.headPat),
      windowPeek: boolOr(interactions.windowPeek, DEFAULT_SETTINGS.interactions.windowPeek),
      speech: boolOr(interactions.speech, DEFAULT_SETTINGS.interactions.speech),
      cooldownScale: clampNumber(
        interactions.cooldownScale,
        SETTINGS_LIMITS.cooldownScale.min,
        SETTINGS_LIMITS.cooldownScale.max,
        DEFAULT_SETTINGS.interactions.cooldownScale,
        0.01,
      ),
    },
    life: {
      enabled: boolOr(life.enabled, DEFAULT_SETTINGS.life.enabled),
      quietMode: boolOr(life.quietMode, DEFAULT_SETTINGS.life.quietMode),
      localModel: boolOr(life.localModel, DEFAULT_SETTINGS.life.localModel),
      aiPlan: boolOr(life.aiPlan, DEFAULT_SETTINGS.life.aiPlan),
    },
    lines: normalizeLines(input.lines),
    actionMap: normalizeActionMap(input.actionMap),
    electronMirror: normalizeElectronMirror(input.electronMirror),
  };
}

export async function readSettingsFile(file: string): Promise<{ settings: DesktopSettings; existed: boolean; corrupt: boolean }> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") return { settings: { ...DEFAULT_SETTINGS }, existed: false, corrupt: false };
    return { settings: { ...DEFAULT_SETTINGS }, existed: false, corrupt: true };
  }
  try {
    return { settings: normalizeSettings(JSON.parse(raw)), existed: true, corrupt: false };
  } catch {
    return { settings: { ...DEFAULT_SETTINGS }, existed: true, corrupt: true };
  }
}

/** 原子写：先写临时文件再 rename；写失败时清理临时文件。 */
export async function writeSettingsAtomic(file: string, value: DesktopSettings): Promise<void> {
  const normalized = normalizeSettings(value);
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, JSON.stringify(normalized, null, 2) + "\n", "utf8");
  try {
    await rename(temp, file);
  } catch (error) {
    try { await (await import("node:fs/promises")).rm(temp, { force: true }); } catch { /* 忽略清理失败 */ }
    throw error;
  }
}

/** 启动时确保 settings.json 存在；缺失或损坏时写入默认值（逐项回退后的结果）。 */
export async function ensureSettingsFile(file: string): Promise<DesktopSettings> {
  const loaded = await readSettingsFile(file);
  if (!loaded.existed || loaded.corrupt) {
    await writeSettingsAtomic(file, loaded.settings);
    return normalizeSettings(loaded.settings);
  }
  return loaded.settings;
}
