/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 《完善与调整 v0.4》§1.6：窗口位置记忆（皮套自己的 window.json）。
// 只记窗口左上角坐标与所在屏幕，不记情绪/状态，不写进宿主写的 settings.json。
"use strict";

function parseWindowPosition(raw) {
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object") return null;
    if (!Number.isFinite(value.x) || !Number.isFinite(value.y)) return null;
    if (typeof value.displayId !== "string" && typeof value.displayId !== "number") return null;
    return { x: Math.round(value.x), y: Math.round(value.y), displayId: String(value.displayId) };
  } catch {
    return null;
  }
}

function defaultPosition(primary, winW, winH) {
  const wa = primary.workArea;
  return {
    x: wa.x + wa.width - winW - 16,
    y: wa.y + wa.height - winH - 8,
    displayId: String(primary.id),
  };
}

/**
 * 启动时读回：目标屏不存在或坐标落在工作区外，回主屏默认位；
 * 缩放变大后按工作区右/下边夹回。
 */
function resolveStartupPosition(saved, displays, primary, winW, winH) {
  if (!saved) return defaultPosition(primary, winW, winH);
  const display = (displays || []).find((item) => String(item.id) === String(saved.displayId));
  if (!display) return defaultPosition(primary, winW, winH);
  const wa = display.workArea;
  const inside = saved.x >= wa.x && saved.x < wa.x + wa.width && saved.y >= wa.y && saved.y < wa.y + wa.height;
  if (!inside) return defaultPosition(primary, winW, winH);
  const x = Math.min(Math.max(saved.x, wa.x), Math.max(wa.x, wa.x + wa.width - winW));
  const y = Math.min(Math.max(saved.y, wa.y), Math.max(wa.y, wa.y + wa.height - winH));
  return { x, y, displayId: String(display.id) };
}

module.exports = { parseWindowPosition, defaultPosition, resolveStartupPosition };
