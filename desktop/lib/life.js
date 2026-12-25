/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.15.0 P2-1：本地行为模型（纯逻辑，可用虚拟时间单测）。
// 四状态随时间演化；活动白名单 + 冷却权重；离线/挂起只估算恢复，不补播活动。
// 算法源自 so1_dafeiyu_inbox/component/life-core.cjs（MIT），按鲸语活动白名单裁剪。
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PetLife = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const ACTIVITIES = ["quiet", "observe", "stretch", "play", "rest", "nap", "stroll"];
  const COOLDOWN_SEC = { observe: 150, stretch: 240, play: 300, stroll: 300, rest: 180, nap: 600 };
  const clamp = (x) => Math.max(0, Math.min(100, x));
  const number = (x, fallback) => (Number.isFinite(x) ? x : fallback);

  function createLife(saved, random) {
    const src = saved && typeof saved === "object" ? saved : {};
    const rng = typeof random === "function" ? random : Math.random;
    const state = {
      version: 1,
      energy: clamp(number(src.energy, 78)),
      sleepiness: clamp(number(src.sleepiness, 12)),
      mood: clamp(number(src.mood, 65)),
      curiosity: clamp(number(src.curiosity, 35)),
      updatedAt: number(src.updatedAt, 0),
    };
    let activity = "quiet";
    let reason = "安静陪着你";
    let until = 0;
    let lastSpecial = -Infinity;
    let last = "";
    let changedAt = 0;
    const cooldown = {};

    function record(kind, text, now) {
      state.history = Array.isArray(state.history) ? state.history : [];
      state.history.push({ kind, text, at: now });
      state.history = state.history.slice(-40);
    }

    function select(id, why, seconds, now) {
      const isSpecial = id !== "quiet";
      activity = id;
      reason = why;
      until = now + seconds * 1000;
      changedAt = now;
      if (isSpecial) {
        lastSpecial = now;
        cooldown[id] = now;
        last = id;
        record("intent", "打算：" + why, now);
        record("started", "实际开始" + id, now);
      }
      return isSpecial;
    }

    function interrupt(now, why) {
      if (activity !== "quiet" && until > now) {
        record("interrupted", `${activity}被打断：${why || "情境变化"}；后续策略：重新安排`, now);
      }
      return select("quiet", why || "正在回应你", 25, now);
    }

    function tick(env) {
      const e = env || {};
      const now = number(e.now, Date.now());
      const elapsed = state.updatedAt ? Math.max(0, (now - state.updatedAt) / 1000) : 0;
      const away = elapsed > 30 || e.suspended === true;
      const dt = Math.min(elapsed, 8 * 3600);
      const resting = away || activity === "nap" || activity === "rest";
      state.energy = Math.round(clamp(state.energy + dt * (resting ? 0.018 : -0.003)) * 100) / 100;
      state.sleepiness = Math.round(clamp(state.sleepiness + dt * (resting ? -0.025 : 0.004)) * 100) / 100;
      state.curiosity = Math.round(clamp(state.curiosity + Math.min(dt, 30) * (activity === "observe" ? -0.15 : 0.015)) * 100) / 100;
      state.updatedAt = now;

      let started = false;
      if (away) {
        select("quiet", "休息过了，慢慢醒来", 35, now);
      }
      const blocked = e.busy === true || e.interacting === true || e.external === true;
      if (blocked) {
        started = interrupt(now, e.busy ? "先把你的事情做好" : "正在回应你");
      } else if (e.suspended || e.fullscreen || e.quietMode || e.enabled === false) {
        started = interrupt(now, "安静陪着你");
      } else if (activity === "nap" && number(e.idle, 0) < 20) {
        started = interrupt(now, "你回来啦，慢慢醒来");
      } else if (!until) {
        select("quiet", reason, 35 + rng() * 25, now);
      } else if (now >= until) {
        const night = number(e.hour, 12) >= 23 || number(e.hour, 12) < 7;
        const available = Array.isArray(e.available) ? e.available : ACTIVITIES;
        const candidates = [
          ["observe", "看看周围有什么变化", 8, 20 + state.curiosity, COOLDOWN_SEC.observe],
          ["stretch", "舒展一下，继续陪你", 10, 25 + (100 - state.energy) * 0.4, COOLDOWN_SEC.stretch],
          ["play", "你暂时没操作，我自己玩一小会儿", 14, number(e.idle, 0) >= 120 ? 65 : 0, COOLDOWN_SEC.play],
          ["stroll", "去旁边慢慢溜达一下", 12, number(e.idle, 0) >= 90 && e.canStroll ? 60 : 0, COOLDOWN_SEC.stroll],
          ["rest", "忙了一阵，原地歇一会儿", 70, state.energy < 65 ? 90 : 15, COOLDOWN_SEC.rest],
          ["nap", "这里很安静，打个盹", 180, number(e.idle, 0) >= 300 ? 60 + state.sleepiness + (night ? 30 : 0) : 0, COOLDOWN_SEC.nap],
        ].filter(([id, , , weight, cd]) =>
          weight > 0 && ACTIVITIES.includes(id) && available.includes(id) &&
          id !== last && now - (cooldown[id] ?? -Infinity) >= cd * 1000);
        if (now - lastSpecial < 90000 || !candidates.length) {
          select("quiet", "安静陪着你", 25, now);
        } else {
          const total = candidates.reduce((sum, item) => sum + item[3], 0);
          let roll = rng() * total;
          const chosen = candidates.find((item) => (roll -= item[3]) < 0) || candidates[candidates.length - 1];
          started = select(chosen[0], chosen[1], chosen[2], now);
          record("completed", "上一阶段安静陪伴结束", now);
        }
      }
      return {
        activity,
        reason,
        until,
        state: { ...state },
        started,
        startedActivity: started ? activity : null,
        changedAt,
      };
    }

    return {
      state,
      tick,
      interrupt,
      snapshot() {
        return { ...state, activity, reason, until, last, cooldown: { ...cooldown } };
      },
      get activity() { return activity; },
      get reason() { return reason; },
      get until() { return until; },
    };
  }

  return { ACTIVITIES, COOLDOWN_SEC, createLife };
});
