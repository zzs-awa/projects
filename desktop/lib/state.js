/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 《完善与调整 v0.4》§1.1：六态穿透状态机（hidden / hover / dialog / menu / dragging / walking）。
// 单入口 setMode(next)；ignore 由 setMode 和命中判断统一计算，调用方不传。
"use strict";

const MODES = ["hidden", "hover", "dialog", "menu", "dragging", "walking"];

class PetStateMachine {
  constructor(onChange) {
    this.mode = "hidden";
    this.hit = false;
    this.flags = { dialog: false, menu: false, dragging: false, walking: false };
    this.ignore = true;
    this.onChange = typeof onChange === "function" ? onChange : () => {};
  }

  computeIgnore() {
    if (this.mode === "dragging") return false; // 整窗固定，直到松手
    if (this.mode === "walking") return true; // 溜达时透明区全程穿透
    if (this.mode === "hidden") return true;
    // hover / dialog / menu：按命中区，透明区穿透
    return !this.hit;
  }

  apply() {
    const next = this.computeIgnore();
    if (next !== this.ignore) {
      this.ignore = next;
      this.onChange(next, this.mode);
    }
    return next;
  }

  setMode(next) {
    if (!MODES.includes(next)) return this.mode;
    this.mode = next;
    this.apply();
    return this.mode;
  }

  desiredMode() {
    const f = this.flags;
    if (f.dragging) return "dragging";
    if (f.menu) return "menu";
    if (f.dialog) return "dialog";
    if (f.walking) return "walking";
    return this.hit ? "hover" : "hidden";
  }

  /** 光标命中或状态标记变化后统一重算。 */
  update({ hit, flags } = {}) {
    if (typeof hit === "boolean") this.hit = hit;
    if (flags && typeof flags === "object") {
      for (const name of Object.keys(this.flags)) {
        if (typeof flags[name] === "boolean") this.flags[name] = flags[name];
      }
    }
    this.mode = this.desiredMode();
    this.apply();
    return this.mode;
  }

  setFlag(name, value) {
    if (!(name in this.flags)) return this.mode;
    this.flags[name] = value === true;
    return this.update();
  }

  snapshot() {
    return { mode: this.mode, hit: this.hit, ignore: this.ignore, flags: { ...this.flags } };
  }
}

module.exports = { MODES, PetStateMachine };
