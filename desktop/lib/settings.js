/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 《完善与调整 v0.4》§5 + 方案 v0.13.0 P0-2：皮套侧读取 settings.json 的默认值与逐项回退。
// 单一写者是宿主；皮套只读。与 dafeiyu-plugin/src/settings.ts 保持同一套默认值与范围。
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PetSettings = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const ROLE_IDS = [
    "idle", "walkLeft", "walkRight", "peek",
    "hoverGreeting", "headPat", "windowPeek",
    "observe", "stretch", "play", "rest", "nap",
    "discover", "celebrate", "stroll",
  ];
  const ROLE_SET = new Set(ROLE_IDS);

  const DEFAULT_FEATURED_ACTIONS = [
    "害羞捂脸偷看",
    "尴尬抠手指",
    "得意炫耀转圈",
    "惊讶下巴掉",
    "狂喜原地跳",
    "无语扶额",
  ];

  const LIMITS = {
    scale: { min: 0.5, max: 1.5 },
    bubbleMaxChars: { min: 200, max: 800 },
    dwellMultiplier: { min: 0.5, max: 2.0 },
    historyFirstPage: { min: 1, max: 20 },
    cooldownScale: { min: 0.5, max: 2.0 },
    lineMaxChars: 40,
    mirrorMaxChars: 200,
  };

  const DEFAULTS = {
    pack: "dsh1",
    scale: 1,
    alwaysOnTop: true,
    touch: true,
    contextMenu: true,
    idleWalk: true,
    bubbleMaxChars: 400,
    dwellMultiplier: 1,
    historyFirstPage: 4,
    featuredActions: DEFAULT_FEATURED_ACTIONS.slice(),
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

  function clampNumber(value, min, max, fallback, step) {
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
    const clamped = Math.min(max, Math.max(min, value));
    const unit = step || 0.01;
    return Math.round(clamped / unit) * unit;
  }

  function boolOr(value, fallback) {
    return typeof value === "boolean" ? value : fallback;
  }

  function normalizeFeatured(value) {
    if (!Array.isArray(value)) return DEFAULTS.featuredActions.slice();
    const seen = new Set();
    const list = [];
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

  function normalizeLines(value) {
    const input = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    const clean = (key) => {
      const raw = typeof input[key] === "string" ? input[key] : "";
      return raw.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, LIMITS.lineMaxChars);
    };
    return {
      hoverGreeting: clean("hoverGreeting"),
      headPat: clean("headPat"),
      windowPeek: clean("windowPeek"),
    };
  }

  function normalizeActionMap(value) {
    const input = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    const out = {};
    for (const role of ROLE_IDS) {
      if (!ROLE_SET.has(role)) continue;
      const raw = input[role];
      if (typeof raw !== "string") continue;
      const id = raw.trim().slice(0, 120);
      if (id) out[role] = id;
    }
    return out;
  }

  function normalizeElectronMirror(value) {
    if (typeof value !== "string") return DEFAULTS.electronMirror;
    const raw = value.replace(/[\u0000-\u001f]/g, "").trim().slice(0, LIMITS.mirrorMaxChars);
    if (!raw) return "";
    if (!/^https:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%{}\-]+$/.test(raw)) return "";
    if (!raw.includes("{version}") || !raw.includes("{zipName}")) return "";
    return raw;
  }

  /** 逐项回退：坏字段回退默认值，不整份丢弃、不崩。 */
  function normalizeSettings(raw) {
    const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    const interactions = input.interactions && typeof input.interactions === "object" && !Array.isArray(input.interactions)
      ? input.interactions : {};
    const life = input.life && typeof input.life === "object" && !Array.isArray(input.life)
      ? input.life : {};
    return {
      pack: typeof input.pack === "string" && input.pack.trim() && input.pack.length <= 80
        ? input.pack.trim() : DEFAULTS.pack,
      scale: clampNumber(input.scale, LIMITS.scale.min, LIMITS.scale.max, DEFAULTS.scale, 0.01),
      alwaysOnTop: boolOr(input.alwaysOnTop, DEFAULTS.alwaysOnTop),
      touch: boolOr(input.touch, DEFAULTS.touch),
      contextMenu: boolOr(input.contextMenu, DEFAULTS.contextMenu),
      idleWalk: boolOr(input.idleWalk, DEFAULTS.idleWalk),
      bubbleMaxChars: Math.round(clampNumber(input.bubbleMaxChars, LIMITS.bubbleMaxChars.min, LIMITS.bubbleMaxChars.max, DEFAULTS.bubbleMaxChars, 1)),
      dwellMultiplier: clampNumber(input.dwellMultiplier, LIMITS.dwellMultiplier.min, LIMITS.dwellMultiplier.max, DEFAULTS.dwellMultiplier, 0.01),
      historyFirstPage: Math.round(clampNumber(input.historyFirstPage, LIMITS.historyFirstPage.min, LIMITS.historyFirstPage.max, DEFAULTS.historyFirstPage, 1)),
      featuredActions: normalizeFeatured(input.featuredActions),
      interactions: {
        hoverGreeting: boolOr(interactions.hoverGreeting, DEFAULTS.interactions.hoverGreeting),
        headPat: boolOr(interactions.headPat, DEFAULTS.interactions.headPat),
        windowPeek: boolOr(interactions.windowPeek, DEFAULTS.interactions.windowPeek),
        speech: boolOr(interactions.speech, DEFAULTS.interactions.speech),
        cooldownScale: clampNumber(interactions.cooldownScale, LIMITS.cooldownScale.min, LIMITS.cooldownScale.max, DEFAULTS.interactions.cooldownScale, 0.01),
      },
      life: {
        enabled: boolOr(life.enabled, DEFAULTS.life.enabled),
        quietMode: boolOr(life.quietMode, DEFAULTS.life.quietMode),
        localModel: boolOr(life.localModel, DEFAULTS.life.localModel),
        aiPlan: boolOr(life.aiPlan, DEFAULTS.life.aiPlan),
      },
      lines: normalizeLines(input.lines),
      actionMap: normalizeActionMap(input.actionMap),
      electronMirror: normalizeElectronMirror(input.electronMirror),
    };
  }

  function parseSettingsText(text) {
    try {
      return normalizeSettings(JSON.parse(text));
    } catch {
      return normalizeSettings(null);
    }
  }

  return { ROLE_IDS, DEFAULTS, LIMITS, DEFAULT_FEATURED_ACTIONS, normalizeSettings, parseSettingsText };
});
