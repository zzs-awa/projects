/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 《完善与调整 v0.4》单元测试：设置规范化与原子写、历史翻页、60 秒预算与收尾气泡。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLOSING_BUBBLE_SECONDS,
  CLOSING_BUBBLE_TEXT,
  FINAL_BATCH_BUDGET_SECONDS,
  bubbleDurationSeconds,
  planFinalBatch,
} from "../src/text.ts";
import {
  DEFAULT_FEATURED_ACTIONS,
  DEFAULT_SETTINGS,
  SETTINGS_LIMITS,
  ensureSettingsFile,
  normalizeSettings,
  readSettingsFile,
  writeSettingsAtomic,
} from "../src/settings.ts";
import {
  MAX_HISTORY_ITEM_CHARS,
  MAX_HISTORY_RAW_EVENTS,
  clampHistoryLimit,
  emptyHistoryPage,
  isHistoryRow,
  readHistoryPage,
  stripQuotePrefix,
} from "../src/history.ts";

test("设置规范化：坏字段逐项回退、数值夹紧、精选动作去重", () => {
  assert.deepEqual(normalizeSettings(undefined), DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings(null), DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings([]), DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings("garbage"), DEFAULT_SETTINGS);

  const fixed = normalizeSettings({
    pack: "  custom-pack  ",
    scale: 9,
    alwaysOnTop: false,
    touch: "yes",
    contextMenu: 0,
    idleWalk: true,
    bubbleMaxChars: 9999,
    dwellMultiplier: 0.01,
    historyFirstPage: 0,
    featuredActions: [" 动作甲 ", "动作甲", "", 3, "动作乙", "x".repeat(200)],
    unknownField: "ignored",
  });
  assert.equal(fixed.pack, "custom-pack");
  assert.equal(fixed.scale, SETTINGS_LIMITS.scale.max);
  assert.equal(fixed.alwaysOnTop, false);
  assert.equal(fixed.touch, DEFAULT_SETTINGS.touch);
  assert.equal(fixed.contextMenu, DEFAULT_SETTINGS.contextMenu);
  assert.equal(fixed.idleWalk, true);
  assert.equal(fixed.bubbleMaxChars, SETTINGS_LIMITS.bubbleMaxChars.max);
  assert.equal(fixed.dwellMultiplier, SETTINGS_LIMITS.dwellMultiplier.min);
  assert.equal(fixed.historyFirstPage, SETTINGS_LIMITS.historyFirstPage.min);
  assert.deepEqual(fixed.featuredActions, ["动作甲", "动作乙"]);
  assert.equal("unknownField" in fixed, false);

  const low = normalizeSettings({ scale: 0.1, bubbleMaxChars: 1, dwellMultiplier: 9, historyFirstPage: 99 });
  assert.equal(low.scale, SETTINGS_LIMITS.scale.min);
  assert.equal(low.bubbleMaxChars, SETTINGS_LIMITS.bubbleMaxChars.min);
  assert.equal(low.dwellMultiplier, SETTINGS_LIMITS.dwellMultiplier.max);
  assert.equal(low.historyFirstPage, SETTINGS_LIMITS.historyFirstPage.max);
  assert.equal(normalizeSettings({ featuredActions: [] }).featuredActions.length, 0);
  assert.deepEqual(normalizeSettings({ featuredActions: "bad" }).featuredActions, [...DEFAULT_FEATURED_ACTIONS]);
});

test("settings.json：缺失种默认、损坏重写、原子写可读回", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dafeiyu-settings-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const file = join(dir, "data/settings.json");

  const missing = await readSettingsFile(file);
  assert.equal(missing.existed, false);
  assert.equal(missing.corrupt, false);
  const seeded = await ensureSettingsFile(file);
  assert.deepEqual(seeded, DEFAULT_SETTINGS);
  const onDisk = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(onDisk, DEFAULT_SETTINGS);

  await writeFile(file, "{ not json", "utf8");
  const broken = await readSettingsFile(file);
  assert.equal(broken.corrupt, true);
  assert.deepEqual(await ensureSettingsFile(file), DEFAULT_SETTINGS);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), DEFAULT_SETTINGS);

  await writeSettingsAtomic(file, { ...DEFAULT_SETTINGS, scale: 1.25, bubbleMaxChars: 600, featuredActions: ["动作甲"] });
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.scale, 1.25);
  assert.equal(saved.bubbleMaxChars, 600);
  assert.deepEqual(saved.featuredActions, ["动作甲"]);
  // 不留下临时文件
  const { readdir } = await import("node:fs/promises");
  assert.deepEqual(await readdir(join(dir, "data")), ["settings.json"]);
});

test("历史过滤与引用前缀：只剥 dafeiyu 来源的 user 行", () => {
  assert.equal(stripQuotePrefix("[回复气泡 #s-12] 原句：原气泡内容\n真正的用户输入"), "真正的用户输入");
  assert.equal(stripQuotePrefix("普通消息\n第二行"), "普通消息\n第二行");
  assert.equal(isHistoryRow({ type: "message", role: "user", text: "  " }), false);
  assert.equal(isHistoryRow({ type: "message", role: "user", text: "hi", transient: true }), false);
  assert.equal(isHistoryRow({ type: "tool", role: "user", text: "hi" }), false);
  assert.equal(isHistoryRow({ type: "channel_receipt", role: null, text: null }), false);
  assert.equal(isHistoryRow({ type: "message", role: "system", text: "sys" }), false);
  assert.equal(isHistoryRow({ type: "message", role: "assistant", text: "答" }), true);
  assert.equal(clampHistoryLimit(undefined), 20);
  assert.equal(clampHistoryLimit("10"), 20);
  assert.equal(clampHistoryLimit(0), 1);
  assert.equal(clampHistoryLimit(999), 50);
  assert.equal(clampHistoryLimit(12.9), 12);
  assert.deepEqual(emptyHistoryPage(), { items: [], hasMore: false, nextBefore: null });
});

type Row = { id: string; type?: string; role?: string | null; text?: string | null; channel?: string; transient?: boolean };

function makeSession(rows: Row[]) {
  const calls: Array<{ limit?: number; beforeId?: string }> = [];
  return {
    calls,
    deps: {
      async readSession(_sessionId: string, limit = 100, beforeId?: string) {
        calls.push({ limit, beforeId });
        // 与真实宿主一致：返回 beforeId 之前（不含）的最近 limit 条，按时间正序；单次最多 100 条。
        const end = beforeId ? rows.findIndex((row) => row.id === beforeId) : rows.length;
        if (beforeId && end < 0) throw Error("历史分页消息ID不存在");
        const capped = Math.min(Math.trunc(limit) || 100, 100);
        return rows.slice(Math.max(0, end - capped), end).map((row) => ({ ...row }));
      },
    },
  };
}

function msg(index: number, role: "user" | "assistant", extra: Partial<Row> = {}): Row {
  return { id: `e-${String(index).padStart(4, "0")}`, type: "message", role, text: `消息${index}`, channel: "web", ...extra };
}

test("历史翻页：过滤非消息、倒序取最近 limit 条、按时间正序返回、游标可继续向前", async () => {
  const rows: Row[] = [];
  for (let i = 0; i < 30; i++) {
    if (i % 3 === 0) rows.push({ id: `e-${String(i).padStart(4, "0")}`, type: "tool", role: null, text: null });
    else if (i % 3 === 1) rows.push({ id: `e-${String(i).padStart(4, "0")}`, type: "channel_receipt", role: null, text: null });
    else rows.push(msg(i, i % 2 ? "assistant" : "user"));
  }
  const session = makeSession(rows);
  const page = await readHistoryPage(session.deps, "s1", { limit: 4 });
  // 有效消息为 i = 2,5,8,11,14,17,20,23,26,29；最后 4 条是 20,23,26,29
  assert.deepEqual(page.items.map((item) => item.text), ["消息20", "消息23", "消息26", "消息29"]);
  assert.equal(page.hasMore, true);
  assert.equal(page.nextBefore, "e-0020");
  assert.equal(session.calls.length, 1);
  assert.equal(session.calls[0].limit, 100);

  const older = await readHistoryPage(session.deps, "s1", { before: page.nextBefore, limit: 4 });
  assert.deepEqual(older.items.map((item) => item.text), ["消息8", "消息11", "消息14", "消息17"]);
  assert.equal(older.hasMore, true);
  assert.equal(older.nextBefore, "e-0008");

  const oldest = await readHistoryPage(session.deps, "s1", { before: older.nextBefore, limit: 10 });
  assert.deepEqual(oldest.items.map((item) => item.text), ["消息2", "消息5"]);
  assert.equal(oldest.hasMore, false);
  assert.equal(oldest.nextBefore, "e-0002");

  const empty = await readHistoryPage(session.deps, "s1", { before: oldest.nextBefore, limit: 5 });
  assert.deepEqual(empty, emptyHistoryPage());
});

test("历史翻页：dafeiyu 引用前缀剥离、非 dafeiyu 保留、8000 字截断、异常回空表", async () => {
  const longText = "长".repeat(MAX_HISTORY_ITEM_CHARS + 50);
  const rows: Row[] = [
    msg(1, "user", { channel: "dafeiyu", text: "[回复气泡 #s-3] 原句：原气泡压成一行\n我的回复" }),
    msg(2, "assistant", { text: "回答一" }),
    msg(3, "user", { channel: "web", text: "[回复气泡 #s-4] 原句：不该剥\n网页消息" }),
    msg(4, "assistant", { text: longText }),
    msg(5, "assistant", { text: "   " }),
    { id: "e-0006", type: "message", role: "assistant", text: "临时消息", transient: true },
    msg(7, "assistant", { text: "回答二" }),
  ];
  const session = makeSession(rows);
  const page = await readHistoryPage(session.deps, "s1", { limit: 20 });
  assert.deepEqual(page.items.map((item) => item.role), ["user", "assistant", "user", "assistant", "assistant"]);
  assert.equal(page.items[0].text, "我的回复");
  assert.equal(page.items[1].text, "回答一");
  assert.equal(page.items[2].text, "[回复气泡 #s-4] 原句：不该剥\n网页消息");
  assert.equal(page.items[3].truncated, true);
  assert.equal(Array.from(page.items[3].text).length, MAX_HISTORY_ITEM_CHARS);
  assert.equal(page.items[4].text, "回答二");
  assert.equal(page.hasMore, false);

  const failing = {
    async readSession() { throw Error("历史分页消息ID不存在"); },
  };
  assert.deepEqual(await readHistoryPage(failing, "s1", { before: "bad", limit: 5 }), emptyHistoryPage());
});

test("历史翻页：单页最多回溯 500 个原始事件，且每次读取不超过 100 条", async () => {
  // 前 600 条全是工具记录，只有最老的一条是消息；单页不能越过 500 条上限。
  const rows: Row[] = [msg(0, "user")];
  for (let i = 1; i <= 600; i++) rows.push({ id: `e-${String(i).padStart(4, "0")}`, type: "tool", role: null, text: null });
  const session = makeSession(rows);
  const page = await readHistoryPage(session.deps, "s1", { limit: 5 });
  assert.deepEqual(page.items, []);
  assert.equal(page.hasMore, false);
  assert.equal(session.calls.length, MAX_HISTORY_RAW_EVENTS / 100);
  assert.ok(session.calls.every((call) => call.limit === 100));

  // 中间夹着有效消息时，只回溯 500 条内的消息，并声明 hasMore。
  const rows2: Row[] = [];
  for (let i = 0; i < 700; i++) rows2.push(msg(i, i % 2 ? "assistant" : "user"));
  const session2 = makeSession(rows2);
  const page2 = await readHistoryPage(session2.deps, "s2", { limit: 3 });
  assert.deepEqual(page2.items.map((item) => item.text), ["消息697", "消息698", "消息699"]);
  assert.equal(page2.hasMore, true);
  assert.equal(page2.nextBefore, "e-0697");
});

test("60 秒预算：默认 400 字完整播完不出现收尾气泡，800 字以收尾气泡替代", () => {
  const longAnswer = "这是一段很长的最终回答，用来测试分段与停留预算。".repeat(60);
  const normal = planFinalBatch(longAnswer, { maxChars: 400, dwellMultiplier: 1 });
  assert.ok(normal.length >= 6);
  assert.equal(normal.some((item) => item.closing), false);
  const total = normal.reduce((sum, item) => sum + item.dwellMs, 0);
  assert.ok(total <= FINAL_BATCH_BUDGET_SECONDS * 1000, `默认配置总时长 ${total}ms 超出预算`);
  for (const item of normal) {
    assert.equal(item.dwellMs, Math.round(bubbleDurationSeconds(item.text, 1) * 1000));
    assert.ok(item.dwellMs >= 2500 && item.dwellMs <= 12000);
  }

  const big = planFinalBatch(longAnswer, { maxChars: 800, dwellMultiplier: 1 });
  const closing = big.at(-1)!;
  assert.equal(closing.closing, true);
  assert.equal(closing.text, CLOSING_BUBBLE_TEXT);
  assert.equal(closing.dwellMs, CLOSING_BUBBLE_SECONDS * 1000);
  const body = big.slice(0, -1);
  const bodyMs = body.reduce((sum, item) => sum + item.dwellMs, 0);
  assert.ok(bodyMs <= FINAL_BATCH_BUDGET_SECONDS * 1000);
  assert.ok(bodyMs + 60000 > 0 && bodyMs > 52000, `正片应尽量装满预算，实际 ${bodyMs}ms`);
  assert.ok(bodyMs + closing.dwellMs <= 62500);

  // 停留倍率同样吃预算：400 字 × 2.0 会超出 60 秒 → 收尾气泡。
  const slow = planFinalBatch(longAnswer, { maxChars: 400, dwellMultiplier: 2 });
  assert.equal(slow.at(-1)?.closing, true);
  // 倍率调低后 800 字又能完整播完。
  const fast = planFinalBatch(longAnswer, { maxChars: 800, dwellMultiplier: 0.5 });
  assert.equal(fast.some((item) => item.closing), false);
  // 短回答不截断。
  const short = planFinalBatch("好的。", {});
  assert.deepEqual(short.map((item) => item.text), ["好的。"]);
  assert.deepEqual(planFinalBatch("   ", {}), []);
});

test("停留时长倍率：公式乘倍率后仍夹在 2.5–12 秒", () => {
  assert.equal(bubbleDurationSeconds("你好", 1), 2.5);
  assert.equal(bubbleDurationSeconds("一".repeat(25), 1), 4);
  assert.equal(bubbleDurationSeconds("一".repeat(25), 2), 8);
  assert.equal(bubbleDurationSeconds("一".repeat(25), 0.5), 2.5);
  assert.equal(bubbleDurationSeconds("一".repeat(200), 2), 12);
  assert.equal(bubbleDurationSeconds("一".repeat(200), 1), 12);
  assert.equal(bubbleDurationSeconds("一".repeat(25), 0), 4);
  assert.equal(bubbleDurationSeconds("一".repeat(25), NaN), 4);
});
