/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 《完善与调整 v0.4》§4.3：闲时溜达的纯规划逻辑（单屏、不跨屏、只在工作区内走）。
"use strict";

function planWalk(input) {
  const workArea = input.workArea;
  const spriteRect = input.spriteRect;
  const random = typeof input.rng === "function" ? input.rng : Math.random;
  const speed = typeof input.speed === "number" && input.speed > 0 ? input.speed : 40;
  const minDistance = typeof input.minDistance === "number" ? input.minDistance : 60;
  const maxDistance = typeof input.maxDistance === "number" ? input.maxDistance : 180;
  const minMove = typeof input.minMove === "number" ? input.minMove : 20;

  const maxLeft = spriteRect.x - workArea.x;
  const maxRight = workArea.x + workArea.width - (spriteRect.x + spriteRect.width);

  const tryDirection = (direction) => {
    const room = direction === "left" ? maxLeft : maxRight;
    if (room < minMove) return null;
    const lower = Math.min(minDistance, room);
    const upper = Math.min(maxDistance, room);
    let distance = lower + Math.floor(random() * Math.max(0, upper - lower + 1));
    distance = Math.min(room, Math.max(minMove, distance));
    if (distance < minMove) return null;
    return {
      direction,
      distance,
      speed,
      durationMs: Math.max(1, Math.round((distance / speed) * 1000)),
      targetX: direction === "left" ? spriteRect.x - distance : spriteRect.x + distance,
    };
  };

  const preferred = input.direction === "left" || input.direction === "right"
    ? input.direction
    : (random() < 0.5 ? "left" : "right");
  return tryDirection(preferred) || tryDirection(preferred === "left" ? "right" : "left");
}

/** 按已走时间推进；返回夹在目标内的新 x。 */
function walkPosition(startX, targetX, elapsedMs, durationMs) {
  if (durationMs <= 0) return targetX;
  const ratio = Math.min(1, Math.max(0, elapsedMs / durationMs));
  return Math.round(startX + (targetX - startX) * ratio);
}

module.exports = { planWalk, walkPosition };
