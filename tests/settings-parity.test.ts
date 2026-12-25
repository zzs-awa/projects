/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.13.0 P0-2 / P0-5 / P0-4：双端设置对拍、能力门控与事实日志单测。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_SETTINGS,
  ROLE_IDS,
  SETTINGS_LIMITS,
  normalizeSettings,
} from "../src/settings.ts";
import {
  CAPABILITY_LIST,
  capabilityListView,
  checkCapability,
  invokeCapability,
  normalizeGranted,
} from "../src/capabilities.ts";
import { ExperienceLog } from "../src/experience.ts";

const require = createRequire(import.meta.url);
const desktopRoot = resolve(import.meta.dirname, "../../dafeiyu-desktop");
const jsSettings = require(join(desktopRoot, "lib", "settings.js"));
const jsCapabilities = require(join(desktopRoot, "lib", "capabilities.js"));

test("双端设置默认值、范围与角色位清单严格对拍", () => {
  assert.deepEqual(jsSettings.DEFAULTS, DEFAULT_SETTINGS);
  assert.deepEqual(jsSettings.LIMITS, SETTINGS_LIMITS);
  assert.deepEqual(jsSettings.ROLE_IDS, [...ROLE_IDS]);
  assert.deepEqual(jsSettings.DEFAULT_FEATURED_ACTIONS, [...DEFAULT_SETTINGS.featuredActions]);
});

test("双端设置逐项规范化结果一致（含旧配置升级、坏字段、台词与 actionMap）", () => {
  const cases: unknown[] = [
    undefined,
    null,
    [],
    {},
    { pack: "dsh1", scale: 9, bubbleMaxChars: "bad", interactions: { cooldownScale: 0.1, headPat: "yes" } },
    {
      pack: "dsh1", scale: 1.2, alwaysOnTop: false, touch: true, contextMenu: false, idleWalk: true,
      bubbleMaxChars: 350, dwellMultiplier: 0.8, historyFirstPage: 6,
      featuredActions: ["狂喜原地跳", "狂喜原地跳", 42],
      interactions: { hoverGreeting: false, headPat: true, windowPeek: true, speech: false, cooldownScale: 2.5 },
      life: { enabled: false, quietMode: true, localModel: false, aiPlan: true },
      lines: { hoverGreeting: "  嗨！  ", headPat: "x".repeat(60), windowPeek: 123 },
      actionMap: { hoverGreeting: "挥手打招呼", unknownRole: "x" },
      electronMirror: "https://npmmirror.com/mirrors/electron/{version}/{zipName}",
    },
    { electronMirror: "http://insecure.example/{version}/{zipName}" },
    { electronMirror: "https://example.com/missing-placeholders" },
  ];
  for (const input of cases) {
    assert.deepEqual(jsSettings.normalizeSettings(input), normalizeSettings(input));
  }
  const normalized = normalizeSettings(cases[5]);
  assert.equal(normalized.interactions.cooldownScale, SETTINGS_LIMITS.cooldownScale.max);
  assert.equal(normalized.lines.hoverGreeting, "嗨！");
  assert.equal(normalized.lines.headPat.length, SETTINGS_LIMITS.lineMaxChars);
  assert.equal(normalized.lines.windowPeek, "");
  assert.deepEqual(normalized.actionMap, { hoverGreeting: "挥手打招呼" });
  assert.deepEqual(normalized.featuredActions, ["狂喜原地跳"]);
  assert.equal(normalized.electronMirror, "https://npmmirror.com/mirrors/electron/{version}/{zipName}");
  assert.equal(normalizeSettings(cases[6]).electronMirror, "");
  assert.equal(normalizeSettings(cases[7]).electronMirror, "");
});

test("双端能力声明表一致，默认全禁用且未授权零副作用", () => {
  assert.deepEqual(jsCapabilities.CAPABILITY_LIST, CAPABILITY_LIST.map((item) => ({ ...item })));
  assert.deepEqual(jsCapabilities.RISK_LABELS, {
    "readonly-meta": "只读元信息",
    "desktop-ui": "桌面 UI 扩展",
    "desktop-write": "桌面写",
    destructive: "破坏性写",
  });
  for (const item of CAPABILITY_LIST) {
    assert.equal(item.implemented, false);
    assert.equal(checkCapability(item.id, []).code, "not_authorized");
    assert.equal(invokeCapability(item.id, { path: "C:/secret" }, []).code, "not_authorized");
    assert.equal(jsCapabilities.invokeCapability(item.id, { path: "C:/secret" }, []).code, "not_authorized");
    assert.equal(checkCapability(item.id, [item.id]).code, "not_implemented");
    assert.equal(jsCapabilities.checkCapability(item.id, [item.id]).code, "not_implemented");
  }
  assert.deepEqual(normalizeGranted(["window.geometry", "unknown.id", "window.geometry", 42]), ["window.geometry"]);
  assert.deepEqual(jsCapabilities.normalizeGranted(["window.geometry", "unknown.id", "window.geometry", 42]), ["window.geometry"]);
  assert.equal(capabilityListView([])[0].statusText, "等待沙箱授权");
  assert.equal(jsCapabilities.createGate(["window.geometry"]).status("window.geometry"), "not_implemented");
  assert.equal(jsCapabilities.createGate(["window.geometry"]).status("file.archive"), "not_authorized");
});

test("事实日志：白名单、幂等 id、上限 2000、重启中断标记与按需查询", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dafeiyu-exp-"));
  const file = join(dir, "experiences.jsonl");
  try {
    const log = new ExperienceLog(file, 20);
    await log.load();
    assert.equal(log.append({ type: "user.chatted" }), true);
    assert.equal(log.append({ type: "user.chatted" }), true); // 幂等 id 去重按显式 id
    assert.equal(log.append({ id: "dup-1", type: "user.touched" }), true);
    assert.equal(log.append({ id: "dup-1", type: "user.touched" }), false);
    assert.equal(log.append({ type: "unknown.type" }), false);
    log.record("main", "activity.started", { runId: "r1", activity: "observe" });
    log.record("main", "reaction.hover_greeting");
    assert.equal(log.view("main", "摸我的头").relevant.length, 1);
    assert.equal(log.recall("摸我的头").length, 1);
    assert.equal(log.recall("不存在的关键词").length, 0);
    for (let i = 0; i < 40; i++) log.append({ type: "activity.phase", details: { runId: "r1", activity: "observe", phase: `p${i}` } });
    assert.equal(log.size, 20);
    await log.flush();
    const raw = await readFile(file, "utf8");
    assert.ok(raw.trim().split(/\r?\n/).length <= 20 + 16, "追加日志压缩前应有界");
    assert.equal(log.size, 20);
    const reopened = new ExperienceLog(file, 20);
    await reopened.load();
    assert.ok(reopened.size <= 21, "重启载入后应裁到上限并标记中断");
    const interrupted = reopened.view("main").recent.find((item) => item.type === "activity.interrupted");
    assert.ok(interrupted, "重启未确认活动必须标为中断");
    assert.equal(interrupted.details.reason, "应用重启，后续执行未确认");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
