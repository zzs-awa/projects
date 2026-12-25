/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.14.0 P1-3：窗口边缘偶遇纯判定器（可单测）。
// 算法源自 so1_dafeiyu_inbox/component/window-encounter.cjs（MIT）：
// 只读前台窗口矩形，需窗口移动且停稳 500ms；离开时 +18 DIP 滞回防抖。
// 只在宿主沙箱授予 window.geometry 后才允许启动采样；本模块本身不读取任何系统信息。
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PetWindowEncounter = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const rectOK = (r) => r && [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.width > 0 && r.height > 0;
  const changed = (a, b, tolerance = 0) =>
    Math.abs(a.x - b.x) > tolerance || Math.abs(a.y - b.y) > tolerance ||
    Math.abs(a.width - b.width) > tolerance || Math.abs(a.height - b.height) > tolerance;

  function nearEdge(w, b, extra = 0) {
    const gap = Math.min(48, Math.max(16, Math.min(b.width, b.height) * 0.28)) + extra;
    const overlapX = Math.min(w.x + w.width, b.x + b.width) - Math.max(w.x, b.x);
    const overlapY = Math.min(w.y + w.height, b.y + b.height) - Math.max(w.y, b.y);
    const beside = (x) => x >= b.x - gap && x <= b.x + b.width + gap;
    const above = (y) => y >= b.y - gap && y <= b.y + b.height + gap;
    return (overlapY >= 0.25 * Math.min(w.height, b.height) && (beside(w.x) || beside(w.x + w.width))) ||
      (overlapX >= 0.25 * Math.min(w.width, b.width) && (above(w.y) || above(w.y + w.height)));
  }

  function createEncounter() {
    let last = null, pending = null, latched = false;
    return {
      nearEdge,
      reset() { last = pending = null; latched = false; },
      /** 返回 true 表示发生一次窗口边缘偶遇。 */
      sample(input) {
        const { now, window: wnd, body, blocked } = input || {};
        if (!Number.isFinite(now) || !rectOK(wnd) || !rectOK(body)) {
          last = pending = null;
          latched = false;
          return false;
        }
        const previous = last;
        const w = { ...wnd };
        const b = { ...body };
        const regular = !w.desktop && !w.ignore && !w.maximized && w.width >= 120 && w.height >= 80;
        last = { now, w, body: b, regular };
        const near = regular && nearEdge(w, b);
        // 启动、传感器断流、锁屏、用户任务和桌宠自身移动只建立基线，不补播。
        if (!previous || now < previous.now || now - previous.now > 4500 || blocked ||
            !regular || changed(b, previous.body, 3)) {
          pending = null;
          latched = near;
          return false;
        }
        const switched = !previous.regular || previous.w.pid !== w.pid || previous.w.serial !== w.serial;
        if (switched || !nearEdge(w, b, 18)) {
          latched = false;
          pending = null;
        }
        if (!near || latched) {
          pending = null;
          return false;
        }
        if (!pending && !switched && !changed(w, previous.w)) return false;
        if (!pending || changed(pending.w, w, 2) || changed(pending.body, b, 3)) {
          pending = { now, w, body: b };
          return false;
        }
        if (now - pending.now < 500) return false;
        pending = null;
        latched = true;
        return true;
      },
    };
  }

  return { nearEdge, createEncounter };
});
