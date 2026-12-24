/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 《完善与调整 v0.4》§2：四种手势互不误触的纯状态机。
// 单击在松开时起算，等一个双击窗口（系统 GetDoubleClickTime()/2，夹在 200–350ms）；
// 按下起计时，超 350ms 或累计挪动超 3px 进 dragging；拖过就不判单击、双击。
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PetGesture = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  class GestureRecognizer {
    constructor(options) {
      const opts = options || {};
      const rawWindow = typeof opts.doubleClickWindowMs === "number" && Number.isFinite(opts.doubleClickWindowMs)
        ? opts.doubleClickWindowMs : 250;
      this.doubleClickWindowMs = clamp(rawWindow, 200, 350);
      this.longPressMs = typeof opts.longPressMs === "number" ? opts.longPressMs : 350;
      this.moveThresholdPx = typeof opts.moveThresholdPx === "number" ? opts.moveThresholdPx : 3;
      this.handlers = {
        onSingle: opts.onSingle || (() => {}),
        onDouble: opts.onDouble || (() => {}),
        onDragStart: opts.onDragStart || (() => {}),
        onDragEnd: opts.onDragEnd || (() => {}),
        onRightClick: opts.onRightClick || (() => {}),
      };
      this.pressed = null; // { x, y, t, dragging }
      this.pendingSingle = null; // { due, x, y }
      this.secondCandidate = false;
    }

    advance(now) {
      if (this.pressed && !this.pressed.dragging && now - this.pressed.t >= this.longPressMs) {
        this.startDrag();
      }
      if (this.pendingSingle && now >= this.pendingSingle.due) {
        const pending = this.pendingSingle;
        this.pendingSingle = null;
        this.handlers.onSingle({ x: pending.x, y: pending.y, now });
      }
    }

    startDrag() {
      if (!this.pressed || this.pressed.dragging) return;
      this.pressed.dragging = true;
      this.secondCandidate = false;
      this.pendingSingle = null;
      this.handlers.onDragStart({ x: this.pressed.x, y: this.pressed.y });
    }

    pointerDown(input) {
      const now = input.now;
      this.advance(now);
      if ((input.button ?? 0) !== 0) return;
      if (this.pendingSingle && now <= this.pendingSingle.due) {
        // 双击窗口内来了第二下：撤掉单击，等第二下松开走摸头。
        this.pendingSingle = null;
        this.secondCandidate = true;
      } else {
        this.pendingSingle = null;
        this.secondCandidate = false;
      }
      this.pressed = { x: input.x, y: input.y, t: now, dragging: false };
    }

    pointerMove(input) {
      const now = input.now;
      this.advance(now);
      if (!this.pressed || this.pressed.dragging) return;
      const dx = input.x - this.pressed.x;
      const dy = input.y - this.pressed.y;
      if (Math.hypot(dx, dy) > this.moveThresholdPx) this.startDrag();
    }

    pointerUp(input) {
      const now = input.now;
      this.advance(now);
      if (!this.pressed) return;
      const wasDragging = this.pressed.dragging;
      const wasSecond = this.secondCandidate;
      this.pressed = null;
      this.secondCandidate = false;
      if (wasDragging) {
        this.handlers.onDragEnd({ x: input.x, y: input.y, now });
        return;
      }
      if (wasSecond) {
        this.handlers.onDouble({ x: input.x, y: input.y, now });
        return;
      }
      // 单击在松开时起算，等一个双击窗口。
      this.pendingSingle = { due: now + this.doubleClickWindowMs, x: input.x, y: input.y };
    }

    contextMenu(input) {
      const now = input.now;
      this.advance(now);
      if (this.pressed) return;
      this.handlers.onRightClick({ x: input.x, y: input.y, now });
    }

    cancel(input) {
      const wasDragging = this.pressed && this.pressed.dragging;
      this.pressed = null;
      this.pendingSingle = null;
      this.secondCandidate = false;
      if (wasDragging) this.handlers.onDragEnd({ x: input?.x ?? 0, y: input?.y ?? 0, now: input?.now ?? 0 });
    }

    /** 下一次需要 advance 的时间点；没有则为 null。 */
    nextDue() {
      const dues = [];
      if (this.pressed && !this.pressed.dragging) dues.push(this.pressed.t + this.longPressMs);
      if (this.pendingSingle) dues.push(this.pendingSingle.due);
      return dues.length ? Math.min(...dues) : null;
    }
  }

  return { GestureRecognizer, clamp };
});
