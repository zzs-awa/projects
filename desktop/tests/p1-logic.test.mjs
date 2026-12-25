/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.14.0 / v0.15.0：轻互动判定、窗口滞回与自主生活虚拟时间单测。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const reactions = require("../lib/reactions.js");
const encounter = require("../lib/window-encounter.js");
const life = require("../lib/life.js");

const RECT = { x: 100, y: 100, width: 200, height: 200 };
const base = (overrides = {}) => ({
  now: 1000, x: 200, y: 200, rect: RECT, hit: true, pressed: false,
  modifiers: false, enabled: { hoverGreeting: true, headPat: true }, ...overrides,
});

test("鼠标停留：1200ms 触发一次、位移超容差重置、按键/修饰键/失焦立即重置", () => {
  const r = reactions.createReactions();
  assert.equal(r.feed(base({ now: 1000 })), null);
  assert.equal(r.feed(base({ now: 2199 })), null, "不足 1200ms");
  assert.equal(r.feed(base({ now: 2200 })), "hover_greeting");
  assert.equal(r.feed(base({ now: 2300 })), null, "触发后不连续重复");
  assert.equal(r.feed(base({ now: 47000 })), null, "45 秒冷却内不重复");
  assert.equal(r.feed(base({ now: 48000, pressed: true })), null);
  // 位移超容差 max(5, 200*0.045=9) 重置计时器
  const r2 = reactions.createReactions();
  assert.equal(r2.feed(base({ now: 0, x: 200 })), null);
  assert.equal(r2.feed(base({ now: 1000, x: 215 })), null);
  assert.equal(r2.feed(base({ now: 2199, x: 215 })), null);
  assert.equal(r2.feed(base({ now: 2200, x: 215 })), "hover_greeting");
  // 修饰键或按键打断
  const r3 = reactions.createReactions();
  assert.equal(r3.feed(base({ now: 0, modifiers: true })), null);
  assert.equal(r3.feed(base({ now: 2000 })), null);
  assert.equal(r3.feed(base({ now: 3200 })), "hover_greeting");
});

test("头顶揉动：仅头顶区、换向 ≥2 且水平位移达标才触发；手抖/单向扫过不触发", () => {
  const r = reactions.createReactions();
  // 单向扫过：不算揉头
  assert.equal(r.feed(base({ now: 0, x: 120, y: 130 })), null);
  assert.equal(r.feed(base({ now: 100, x: 160, y: 130 })), null);
  assert.equal(r.feed(base({ now: 200, x: 260, y: 130 })), null);
  // 换向 2 次：左→右→左→右
  const r2 = reactions.createReactions();
  const seq = [
    [0, 120], [120, 260], [240, 120], [360, 260],
  ];
  let fired = null;
  for (const [t, x] of seq) {
    const hit = r2.feed(base({ now: t, x, y: 130, enabled: { hoverGreeting: false, headPat: true } }));
    if (hit) fired = hit;
  }
  assert.equal(fired, "head_pat");
  // 身体下半区不触发
  const r3 = reactions.createReactions();
  assert.equal(r3.feed(base({ now: 0, x: 120, y: 230, enabled: { hoverGreeting: false, headPat: true } })), null);
  assert.equal(r3.feed(base({ now: 120, x: 260, y: 230, enabled: { hoverGreeting: false, headPat: true } })), null);
  assert.equal(r3.feed(base({ now: 240, x: 120, y: 230, enabled: { hoverGreeting: false, headPat: true } })), null);
});

test("窗口边缘偶遇：需窗口移动且停稳 500ms，离开有 18 DIP 滞回，启动不补播", () => {
  const e = encounter.createEncounter();
  const body = { x: 500, y: 200, width: 200, height: 200 };
  const near = { x: 330, y: 200, width: 120, height: 200, pid: 1, serial: 1 };
  const away = { x: 0, y: 0, width: 120, height: 200, pid: 1, serial: 1 };
  assert.equal(e.sample({ now: 0, window: near, body }), false, "首次采样只建基线");
  assert.equal(e.sample({ now: 100, window: near, body }), false, "未移动不触发");
  assert.equal(e.sample({ now: 200, window: { ...near, x: 340 }, body }), false, "需停稳 500ms");
  assert.equal(e.sample({ now: 720, window: { ...near, x: 340 }, body }), true, "停稳后触发");
  assert.equal(e.sample({ now: 900, window: near, body }), false, "latched 不重复");
  // 滞后离开后再靠近才能再次触发
  e.sample({ now: 1000, window: away, body });
  e.sample({ now: 1200, window: away, body });
  assert.equal(e.sample({ now: 1400, window: { ...near, x: 340 }, body }), false);
  assert.equal(e.sample({ now: 2000, window: { ...near, x: 340 }, body }), true);
});

test("自主生活虚拟 8 小时：不越冷却、不重复播、挂起不补发、用户操作即抢占", () => {
  const l = life.createLife({}, () => 0.01);
  const env = (now, extra = {}) => ({
    now, hour: 12, idle: 400, canStroll: true, available: life.ACTIVITIES,
    enabled: true, quietMode: false, busy: false, interacting: false, suspended: false, fullscreen: false,
    ...extra,
  });
  let t = 0;
  const starts = [];
  const at = (t1) => {
    const r = l.tick(env(t1));
    if (r.started && r.startedActivity !== "quiet") starts.push({ at: t1, activity: r.startedActivity });
    return r;
  };
  // 预置 quiet 到 60s，之后开始活动
  at(0);
  for (let step = 1; step <= 8 * 3600; step += 30) { t = step * 1000; at(t); }
  assert.ok(starts.length > 0, "应有自主活动");
  for (let i = 1; i < starts.length; i++) {
    const prev = starts[i - 1];
    const cur = starts[i];
    if (prev.activity === cur.activity) {
      assert.ok(cur.at - prev.at >= life.COOLDOWN_SEC[cur.activity] * 1000, `${cur.activity} 越冷却`);
    }
  }
  // 挂起 2 小时不补播活动
  const beforeSuspend = starts.length;
  const suspendedAt = t + 1000;
  l.tick(env(suspendedAt, { suspended: true }));
  const resumed = l.tick(env(suspendedAt + 2 * 3600 * 1000, { suspended: false }));
  assert.equal(resumed.activity, "quiet");
  assert.equal(starts.length, beforeSuspend, "挂起恢复不得补播旧活动");
  // 用户操作立即抢占进入 quiet 25s
  const started = l.tick(env(suspendedAt + 2 * 3600 * 1000 + 120000));
  assert.ok(started.activity, "活动有效");
  const interrupted = l.tick(env(suspendedAt + 2 * 3600 * 1000 + 121000, { interacting: true }));
  assert.equal(interrupted.activity, "quiet");
  assert.equal(interrupted.reason, "正在回应你");
});
