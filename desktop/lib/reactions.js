/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.14.0 P1-1 / P1-2：鼠标停留招手与头顶揉动摸头的纯判定器（可单测）。
// 判定算法源自 so1_dafeiyu_inbox/component/desktop-reactions.cjs（MIT），
// 改为由主进程已有 60/120ms 光标轮询喂入，不监听/不拦截用户真实输入。
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PetReactions = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DEFAULTS = {
    hoverMs: 1200,
    hoverCooldownMs: 45000,
    patCooldownMs: 8000,
    patWindowMs: 1500,
    patGapMs: 450,
    patMinDurationMs: 110,
    patMinTurns: 2,
  };

  function createReactions(options) {
    const opts = options || {};
    const cfg = { ...DEFAULTS, ...opts };
    let hover = null; // { x, y, since, fired }
    let rub = null; // { start, last, edge, dir, turns }
    const nextAt = { hover_greeting: 0, head_pat: 0 };
    let scale = typeof opts.cooldownScale === "number" && opts.cooldownScale > 0 ? opts.cooldownScale : 1;

    function reset() {
      hover = null;
      rub = null;
    }

    function cooldownFor(scene) {
      return (scene === "hover_greeting" ? cfg.hoverCooldownMs : cfg.patCooldownMs) * scale;
    }

    function setCooldownScale(value) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0.5 && value <= 2) scale = value;
    }

    function trigger(scene, now, targets) {
      if (now < (nextAt[scene] || 0)) return false;
      if (targets && targets[scene] === false) return false;
      nextAt[scene] = now + cooldownFor(scene);
      return true;
    }

    /**
     * 喂入一次光标采样。返回本帧是否触发场景（"hover_greeting" | "head_pat" | null）。
     * input: { now, x, y, rect:{x,y,width,height}, hit, pressed, modifiers, enabled:{hoverGreeting,headPat} }
     */
    function feed(input) {
      if (!input || !Number.isFinite(input.now) || !input.rect || !input.rect.width || !input.rect.height) {
        reset();
        return null;
      }
      const enabled = input.enabled || {};
      if (input.pressed || input.modifiers || input.hit !== true ||
          (enabled.hoverGreeting === false && enabled.headPat === false)) {
        reset();
        return null;
      }
      const r = input.rect;
      const lx = input.x - r.x, ly = input.y - r.y;
      if (!(lx >= 0 && lx <= r.width && ly >= 0 && ly <= r.height)) { reset(); return null; }
      const now = input.now;
      let fired = null;
      const tolerance = Math.max(5, r.width * 0.045);

      // 鼠标停留：位移未超容差持续 1200ms。
      if (enabled.hoverGreeting !== false) {
        if (!hover || Math.hypot(lx - hover.x, ly - hover.y) > tolerance) {
          hover = { x: lx, y: ly, since: now };
        } else if (!hover.fired && now - hover.since >= cfg.hoverMs && !(rub && rub.turns)) {
          if (trigger("hover_greeting", now, { hover_greeting: enabled.hoverGreeting })) {
            hover.fired = true;
            fired = "hover_greeting";
          }
        }
      } else {
        hover = null;
      }

      // 头顶揉动：仅 y <= 0.55h；1.5s 窗口内记录局部极值，换向 ≥2 次且水平位移达标。
      if (enabled.headPat !== false && ly <= r.height * 0.55) {
        if (!rub || now - rub.start > cfg.patWindowMs || now - rub.last > cfg.patGapMs) {
          rub = { start: now, last: now, edge: lx, dir: 0, turns: 0 };
        } else {
          rub.last = now;
          const dx = lx - rub.edge;
          const dir = Math.sign(dx);
          if (dir === rub.dir) {
            rub.edge = lx;
          } else if (Math.abs(dx) >= Math.max(6, r.width * 0.14)) {
            if (rub.dir) rub.turns++;
            rub.edge = lx;
            rub.dir = dir;
            if (rub.turns >= cfg.patMinTurns && now - rub.start >= cfg.patMinDurationMs) {
              if (trigger("head_pat", now, { head_pat: enabled.headPat })) {
                fired = "head_pat";
              }
              rub = null;
            }
          }
        }
      } else {
        rub = null;
      }
      return fired;
    }

    return {
      feed,
      reset,
      setCooldownScale,
      nextAllowed: (scene) => nextAt[scene] || 0,
      snapshot() { return { hover: hover ? { ...hover } : null, rub: rub ? { ...rub } : null, nextAt: { ...nextAt }, scale }; },
    };
  }

  return { DEFAULTS, createReactions };
});
