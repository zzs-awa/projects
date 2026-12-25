/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 《完善与调整 v0.4》皮套纯逻辑单元测试：设置、alpha mask、布局、穿透状态机、手势、溜达、位置记忆。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const lib = (name) => require(join(HERE, "../lib", name));

const settings = lib("settings.js");
const mask = lib("mask.js");
const geometry = lib("geometry.js");
const state = lib("state.js");
const gesture = lib("gesture.js");
const walk = lib("walk.js");
const position = lib("position.js");

const WORK = { x: 0, y: 0, width: 1920, height: 1040 };

test("设置：默认值与插件侧一致，解析坏 JSON 回默认，越界夹紧", () => {
  assert.deepEqual(settings.DEFAULTS, {
    pack: "dsh1",
    scale: 1,
    alwaysOnTop: true,
    touch: true,
    contextMenu: true,
    idleWalk: true,
    bubbleMaxChars: 400,
    dwellMultiplier: 1,
    historyFirstPage: 4,
    featuredActions: ["害羞捂脸偷看", "尴尬抠手指", "得意炫耀转圈", "惊讶下巴掉", "狂喜原地跳", "无语扶额"],
    interactions: { hoverGreeting: true, headPat: true, windowPeek: false, speech: true, cooldownScale: 1 },
    life: { enabled: true, quietMode: false, localModel: true, aiPlan: false },
    lines: { hoverGreeting: "", headPat: "", windowPeek: "" },
    actionMap: {},
    electronMirror: "",
  });
  assert.deepEqual(settings.LIMITS.scale, { min: 0.5, max: 1.5 });
  assert.deepEqual(settings.LIMITS.bubbleMaxChars, { min: 200, max: 800 });
  assert.deepEqual(settings.LIMITS.dwellMultiplier, { min: 0.5, max: 2.0 });
  assert.deepEqual(settings.LIMITS.historyFirstPage, { min: 1, max: 20 });
  assert.deepEqual(settings.LIMITS.cooldownScale, { min: 0.5, max: 2.0 });
  assert.equal(settings.LIMITS.lineMaxChars, 40);
  assert.equal(settings.LIMITS.mirrorMaxChars, 200);
  assert.deepEqual(settings.parseSettingsText("{broken"), settings.DEFAULTS);
  assert.deepEqual(settings.parseSettingsText(""), settings.DEFAULTS);
  const fixed = settings.parseSettingsText(JSON.stringify({
    scale: 3, bubbleMaxChars: 50, dwellMultiplier: 9, historyFirstPage: 100,
    idleWalk: false, featuredActions: [" 甲 ", "甲", "乙", 7],
  }));
  assert.equal(fixed.scale, 1.5);
  assert.equal(fixed.bubbleMaxChars, 200);
  assert.equal(fixed.dwellMultiplier, 2);
  assert.equal(fixed.historyFirstPage, 20);
  assert.equal(fixed.idleWalk, false);
  assert.deepEqual(fixed.featuredActions, ["甲", "乙"]);
  assert.equal(fixed.touch, true);
  // 返回的是新数组，改结果不影响默认值
  fixed.featuredActions.push("丙");
  assert.equal(settings.DEFAULTS.featuredActions.length, 6);
});

test("alpha mask：阈值 16、1 位打包、缩放后的单点命中", () => {
  // 4x2：像素 (1,0) alpha 17 命中；(2,0) alpha 16 不命中；(0,1) alpha 255 命中
  const rgba = new Uint8Array(4 * 2 * 4);
  rgba[(0 * 4 + 1) * 4 + 3] = 17;
  rgba[(0 * 4 + 2) * 4 + 3] = 16;
  rgba[(1 * 4 + 0) * 4 + 3] = 255;
  const bits = mask.packAlphaMask(rgba, 4, 2);
  assert.equal(bits.length, 1);
  assert.equal(mask.maskBitAt(bits, 4, 2, 1, 0), true);
  assert.equal(mask.maskBitAt(bits, 4, 2, 2, 0), false);
  assert.equal(mask.maskBitAt(bits, 4, 2, 0, 1), true);
  assert.equal(mask.maskBitAt(bits, 4, 2, 3, 1), false);
  assert.equal(mask.maskBitAt(bits, 4, 2, -1, 0), false);
  assert.equal(mask.maskBitAt(bits, 4, 2, 4, 0), false);

  // 立绘屏幕矩形放大 2 倍：屏幕点换算回帧像素再查表
  const frame = { bits, width: 4, height: 2 };
  const rect = { x: 100, y: 50, width: 8, height: 4 };
  assert.equal(mask.hitSpriteMask(frame, rect, 102, 50), true); // → (1,0)
  assert.equal(mask.hitSpriteMask(frame, rect, 105, 50), false); // → (2,0)
  assert.equal(mask.hitSpriteMask(frame, rect, 100, 53), true); // → (0,1)
  assert.equal(mask.hitSpriteMask(frame, rect, 99, 50), false);
  assert.equal(mask.hitSpriteMask(frame, rect, 108, 50), false);
  assert.equal(mask.hitSpriteMask(null, rect, 102, 50), false);
  assert.equal(mask.hitSpriteMask(frame, { ...rect, width: 0 }, 102, 50), false);
});

function rectInside(inner, outer) {
  return inner.x >= outer.x && inner.y >= outer.y
    && inner.x + inner.width <= outer.x + outer.width
    && inner.y + inner.height <= outer.y + outer.height;
}

test("布局：只包立绘/气泡/对话框，气泡优先在立绘上方，贴近屏幕顶时翻到下方", () => {
  const anchor = { x: 800, y: 600 };
  const base = geometry.computeLayout({ anchor, workArea: WORK, scale: 1 });
  assert.deepEqual(base.sprite, { x: geometry.PAD, y: geometry.PAD, width: 460, height: 259 });
  assert.equal(base.window.width, 460 + geometry.PAD * 2);
  assert.equal(base.window.height, 259 + geometry.PAD * 2);
  assert.equal(base.bubble, null);
  assert.equal(base.dialog, null);
  assert.deepEqual(base.anchor, anchor);

  const withBubble = geometry.computeLayout({
    anchor, workArea: WORK, scale: 1, bubble: { w: 300, h: 80 },
  });
  const bubbleScreen = {
    x: withBubble.window.x + withBubble.bubble.x,
    y: withBubble.window.y + withBubble.bubble.y,
    width: withBubble.bubble.width,
    height: withBubble.bubble.height,
  };
  const spriteScreen = {
    x: withBubble.window.x + withBubble.sprite.x,
    y: withBubble.window.y + withBubble.sprite.y,
    width: withBubble.sprite.width,
    height: withBubble.sprite.height,
  };
  assert.equal(bubbleScreen.y + bubbleScreen.height + geometry.GAP, spriteScreen.y, "气泡贴在立绘上方");
  assert.ok(Math.abs((bubbleScreen.x + bubbleScreen.width / 2) - (spriteScreen.x + spriteScreen.width / 2)) <= 1);
  assert.ok(rectInside(bubbleScreen, WORK));
  assert.ok(rectInside(spriteScreen, WORK));
  assert.deepEqual(withBubble.anchor, anchor);
  assert.equal(withBubble.window.width, Math.max(bubbleScreen.width, spriteScreen.width) + geometry.PAD * 2);

  // 立绘贴顶：上方放不下气泡，翻到立绘下方
  const top = geometry.computeLayout({ anchor: { x: 800, y: 0 }, workArea: WORK, scale: 1, bubble: { w: 300, h: 80 } });
  const topBubbleY = top.window.y + top.bubble.y;
  const topSpriteY = top.window.y + top.sprite.y;
  assert.equal(topBubbleY, topSpriteY + 259 + geometry.GAP);

  // 缩放：立绘 1.5 倍为 690×389
  const big = geometry.computeLayout({ anchor, workArea: WORK, scale: 1.5 });
  assert.equal(big.sprite.width, 690);
  assert.equal(big.sprite.height, 389);

  // 立绘超出工作区右/下：夹回工作区
  const clamped = geometry.computeLayout({ anchor: { x: 5000, y: 5000 }, workArea: WORK, scale: 1 });
  assert.deepEqual(clamped.anchor, { x: 1920 - 460, y: 1040 - 259 });
});

test("布局：对话框方向按 下→上→右→左 择优，空间不足整体平移窗口而立绘屏幕坐标不变", () => {
  // 立绘在左上，下方空间充足 → down
  const down = geometry.computeLayout({ anchor: { x: 200, y: 100 }, workArea: WORK, scale: 1, dialog: { w: 420, h: 260 } });
  assert.equal(down.direction, "down");
  const spriteScreen = (layout) => ({
    x: layout.window.x + layout.sprite.x,
    y: layout.window.y + layout.sprite.y,
    width: layout.sprite.width,
    height: layout.sprite.height,
  });
  const dialogScreen = (layout) => ({
    x: layout.window.x + layout.dialog.x,
    y: layout.window.y + layout.dialog.y,
    width: layout.dialog.width,
    height: layout.dialog.height,
  });
  assert.equal(dialogScreen(down).y, spriteScreen(down).y + 259 + geometry.DIALOG_GAP);
  assert.ok(rectInside(dialogScreen(down), WORK));
  assert.ok(rectInside(spriteScreen(down), WORK));
  assert.deepEqual(down.anchor, { x: 200, y: 100 });

  // 立绘在底部：下方放不下 → up
  const up = geometry.computeLayout({ anchor: { x: 600, y: 1040 - 259 }, workArea: WORK, scale: 1, dialog: { w: 420, h: 260 } });
  assert.equal(up.direction, "up");
  assert.equal(dialogScreen(up).y + 260 + geometry.DIALOG_GAP, spriteScreen(up).y);

  // 立绘在右下角：下方、上方都放不下 → right/left 择优
  const corner = geometry.computeLayout({ anchor: { x: 1920 - 460, y: 1040 - 259 }, workArea: WORK, scale: 1, dialog: { w: 420, h: 260 } });
  assert.ok(["up", "right", "left"].includes(corner.direction));
  assert.ok(rectInside(dialogScreen(corner), WORK));
  assert.ok(rectInside(spriteScreen(corner), WORK));
  assert.deepEqual(corner.anchor, { x: 1920 - 460, y: 1040 - 259 });

  // 窗口只有工作区一半宽（700×400）：立绘居中，任何方向都放不下 420×260 → 整体平移窗口，立绘屏幕坐标不变
  const small = { x: 0, y: 0, width: 700, height: 400 };
  const tight = geometry.computeLayout({ anchor: { x: 100, y: 60 }, workArea: small, scale: 1, dialog: { w: 420, h: 260 } });
  assert.ok(rectInside(dialogScreen(tight), small), "对话框夹在工作区内");
  assert.ok(rectInside(spriteScreen(tight), small), "立绘仍在工作区内");
  assert.deepEqual(tight.anchor, { x: 100, y: 60 }, "立绘屏幕坐标不变");
  assert.ok(rectInside({ x: tight.window.x, y: tight.window.y, width: tight.window.width, height: tight.window.height }, small));

  // 对话框最小 420×260；超出工作区时按工作区收窄
  const tiny = geometry.computeLayout({ anchor: { x: 0, y: 0 }, workArea: { x: 0, y: 0, width: 300, height: 200 }, scale: 1, dialog: { w: 100, h: 50 } });
  assert.equal(tiny.dialog.width, 300);
  assert.equal(tiny.dialog.height, 200);
  const min = geometry.computeLayout({ anchor: { x: 0, y: 0 }, workArea: WORK, scale: 1, dialog: { w: 100, h: 50 } });
  assert.equal(min.dialog.width, 420);
  assert.equal(min.dialog.height, 260);

  // 对话框打开时气泡折叠为单行摘要，摘要不与对话框重叠（优先在立绘上方）
  const withSummary = geometry.computeLayout({
    anchor: { x: 200, y: 400 }, workArea: WORK, scale: 1,
    dialog: { w: 420, h: 260 }, summary: { w: 200, h: 28 },
  });
  assert.equal(withSummary.bubble, null);
  assert.ok(withSummary.summary);
  const summaryScreen = {
    x: withSummary.window.x + withSummary.summary.x,
    y: withSummary.window.y + withSummary.summary.y,
    width: withSummary.summary.width,
    height: withSummary.summary.height,
  };
  assert.equal(geometry.overlapArea(summaryScreen, dialogScreen(withSummary)), 0);
  assert.equal(summaryScreen.y + summaryScreen.height + geometry.GAP, spriteScreen(withSummary).y);
  assert.ok(rectInside(summaryScreen, WORK));
});

test("穿透状态机：六态与 ignore 规则", () => {
  const changes = [];
  const sm = new state.PetStateMachine((ignore, mode) => changes.push({ ignore, mode }));
  assert.equal(sm.mode, "hidden");
  assert.equal(sm.ignore, true);

  // hidden：光标不在命中区且无其他标记时穿透
  assert.equal(sm.update({ hit: false }), "hidden");
  assert.equal(sm.ignore, true);
  assert.equal(sm.update({ hit: true }), "hover");
  assert.equal(sm.ignore, false, "hover 命中不穿透");

  // hover：命中不穿透，透明区穿透
  sm.update({ hit: false });
  assert.equal(sm.mode, "hidden");
  assert.equal(sm.ignore, true);
  sm.update({ hit: true });
  assert.equal(sm.ignore, false);
  sm.setFlag("dialog", true);
  assert.equal(sm.mode, "dialog");
  assert.equal(sm.ignore, false);
  sm.update({ hit: false });
  assert.equal(sm.mode, "dialog");
  assert.equal(sm.ignore, true, "对话框在但光标不在命中区 → 穿透");

  // menu 优先于 dialog；dragging 优先于 menu；walking 最低
  sm.setFlag("menu", true);
  assert.equal(sm.mode, "menu");
  assert.equal(sm.ignore, true);
  sm.setFlag("dragging", true);
  assert.equal(sm.mode, "dragging");
  assert.equal(sm.ignore, false, "拖动中整窗不穿透，即使光标不在命中区");
  sm.setFlag("menu", false);
  sm.setFlag("dialog", false);
  sm.setFlag("dragging", false);
  sm.setFlag("walking", true);
  assert.equal(sm.mode, "walking");
  assert.equal(sm.ignore, true);
  sm.update({ hit: true });
  assert.equal(sm.mode, "walking", "溜达时命中也不进 hover");
  assert.equal(sm.ignore, true, "溜达全程穿透");

  sm.setFlag("walking", false);
  sm.update({ hit: true });
  assert.equal(sm.mode, "hover");
  assert.equal(sm.ignore, false);

  assert.equal(sm.setMode("bogus"), "hover");
  assert.equal(sm.setFlag("bogus", true), "hover");
  const snap = sm.snapshot();
  assert.deepEqual(snap, { mode: "hover", hit: true, ignore: false, flags: { dialog: false, menu: false, dragging: false, walking: false } });
  assert.ok(changes.length > 0);
  assert.equal(changes.at(-1).ignore, false);
});

function gestureHarness(options = {}) {
  const events = [];
  const recognizer = new gesture.GestureRecognizer({
    doubleClickWindowMs: 250,
    ...options,
    onSingle: (e) => events.push(["single", e]),
    onDouble: (e) => events.push(["double", e]),
    onDragStart: (e) => events.push(["dragStart", e]),
    onDragEnd: (e) => events.push(["dragEnd", e]),
    onRightClick: (e) => events.push(["right", e]),
  });
  return { recognizer, events };
}

test("手势：单击等双击窗口、窗口内第二下走双击、窗口外第二下先出单击", () => {
  const { recognizer, events } = gestureHarness({ doubleClickWindowMs: 300 });
  assert.equal(recognizer.doubleClickWindowMs, 300);
  assert.equal(gestureHarness({ doubleClickWindowMs: 999 }).recognizer.doubleClickWindowMs, 350);
  assert.equal(gestureHarness({ doubleClickWindowMs: 50 }).recognizer.doubleClickWindowMs, 200);

  recognizer.pointerDown({ x: 10, y: 10, now: 0 });
  recognizer.pointerUp({ x: 10, y: 10, now: 40 });
  assert.equal(events.length, 0, "松开时不出单击，先等双击窗口");
  assert.equal(recognizer.nextDue(), 340);
  recognizer.advance(339);
  assert.equal(events.length, 0);
  recognizer.advance(340);
  assert.equal(events.length, 1);
  assert.equal(events[0][0], "single");
  assert.equal(recognizer.nextDue(), null);

  // 双击：第二下在窗口内按下 → 撤掉单击，第二下松开走双击
  events.length = 0;
  recognizer.pointerDown({ x: 10, y: 10, now: 1000 });
  recognizer.pointerUp({ x: 10, y: 10, now: 1020 });
  recognizer.pointerDown({ x: 12, y: 11, now: 1100 });
  assert.equal(recognizer.nextDue(), 1100 + 350, "等待长按判定");
  recognizer.pointerUp({ x: 12, y: 11, now: 1130 });
  recognizer.advance(2000);
  assert.deepEqual(events.map((e) => e[0]), ["double"]);

  // 第二下超出窗口：先出第一次单击，再等第二次单击
  events.length = 0;
  recognizer.pointerDown({ x: 10, y: 10, now: 3000 });
  recognizer.pointerUp({ x: 10, y: 10, now: 3010 });
  recognizer.pointerDown({ x: 10, y: 10, now: 3400 });
  recognizer.pointerUp({ x: 10, y: 10, now: 3420 });
  recognizer.advance(4000);
  assert.deepEqual(events.map((e) => e[0]), ["single", "single"]);
});

test("手势：长按 350ms 或移动超 3px 进拖拽，拖过不判单双击；右键独立", () => {
  const { recognizer, events } = gestureHarness();

  // 长按
  recognizer.pointerDown({ x: 0, y: 0, now: 0 });
  recognizer.advance(349);
  assert.equal(events.length, 0);
  recognizer.advance(350);
  assert.deepEqual(events.map((e) => e[0]), ["dragStart"]);
  recognizer.pointerUp({ x: 50, y: 0, now: 600 });
  assert.deepEqual(events.map((e) => e[0]), ["dragStart", "dragEnd"]);
  recognizer.advance(5000);
  assert.deepEqual(events.map((e) => e[0]), ["dragStart", "dragEnd"], "拖拽结束不补单击");

  // 移动超过 3px
  events.length = 0;
  recognizer.pointerDown({ x: 0, y: 0, now: 6000 });
  recognizer.pointerMove({ x: 3, y: 0, now: 6010 });
  assert.equal(events.length, 0, "移动 3px 还不算拖拽");
  recognizer.pointerMove({ x: 3.1, y: 0, now: 6020 });
  assert.deepEqual(events.map((e) => e[0]), ["dragStart"]);
  recognizer.pointerUp({ x: 30, y: 0, now: 6100 });
  assert.deepEqual(events.map((e) => e[0]), ["dragStart", "dragEnd"]);
  recognizer.advance(9000);
  assert.equal(events.length, 2);

  // 右键：没按下时触发；按下期间不触发
  events.length = 0;
  recognizer.contextMenu({ x: 5, y: 6, now: 9100 });
  assert.deepEqual(events.map((e) => e[0]), ["right"]);
  recognizer.pointerDown({ x: 5, y: 6, now: 9200 });
  recognizer.contextMenu({ x: 5, y: 6, now: 9210 });
  assert.equal(events.length, 1);
  recognizer.cancel({ x: 5, y: 6, now: 9220 });
  recognizer.pointerUp({ x: 5, y: 6, now: 9230 });
  recognizer.advance(10000);
  assert.equal(events.length, 1, "cancel 后不产生单击");

  // 拖拽中 cancel 也要收尾
  events.length = 0;
  recognizer.pointerDown({ x: 0, y: 0, now: 11000 });
  recognizer.advance(11400);
  recognizer.cancel({ x: 10, y: 10, now: 11450 });
  assert.deepEqual(events.map((e) => e[0]), ["dragStart", "dragEnd"]);

  // 非左键忽略
  events.length = 0;
  recognizer.pointerDown({ x: 0, y: 0, now: 12000, button: 2 });
  recognizer.pointerUp({ x: 0, y: 0, now: 12010 });
  recognizer.advance(13000);
  assert.equal(events.length, 0);
});

test("闲时溜达：单屏工作区内 60–180px，速度 40，不越界；没空间不出发", () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1040 };
  const spriteRect = { x: 900, y: 700, width: 460, height: 259 };
  const right = walk.planWalk({ workArea, spriteRect, speed: 40, rng: () => 0.5, direction: "right" });
  assert.ok(right);
  assert.equal(right.direction, "right");
  assert.ok(right.distance >= 60 && right.distance <= 180);
  assert.equal(right.targetX, spriteRect.x + right.distance);
  assert.equal(right.durationMs, Math.round((right.distance / 40) * 1000));
  assert.ok(right.targetX + spriteRect.width <= workArea.width);

  const left = walk.planWalk({ workArea, spriteRect, speed: 40, rng: () => 0.5, direction: "left" });
  assert.equal(left.direction, "left");
  assert.equal(left.targetX, spriteRect.x - left.distance);
  assert.ok(left.targetX >= 0);

  // 靠右边界只剩 80px：距离夹到 80，不会越界
  const nearRight = { ...spriteRect, x: workArea.width - 460 - 80 };
  const clamped = walk.planWalk({ workArea, spriteRect: nearRight, speed: 40, rng: () => 0.999, direction: "right" });
  assert.equal(clamped.direction, "right");
  assert.equal(clamped.distance, 80);
  assert.equal(clamped.targetX, workArea.width - 460);

  // 首选方向空间不足（<20px）→ 换另一方向；两边都不足 → null
  const tightRight = { ...spriteRect, x: workArea.width - 460 - 10 };
  const fallback = walk.planWalk({ workArea, spriteRect: tightRight, speed: 40, rng: () => 0, direction: "right" });
  assert.equal(fallback.direction, "left");
  const tiny = { x: 0, y: 0, width: 470, height: 300 };
  const noRoom = walk.planWalk({
    workArea: tiny, spriteRect: { x: 5, y: 5, width: 460, height: 259 }, speed: 40, rng: () => 0.5, direction: "right",
  });
  assert.equal(noRoom, null);

  // 默认 60–180 与随机方向
  const rnd = walk.planWalk({ workArea, spriteRect, rng: () => 0 });
  assert.ok(rnd.distance >= 60 && rnd.distance <= 180);
  assert.ok(rnd.direction === "left" || rnd.direction === "right");

  assert.equal(walk.walkPosition(100, 200, 0, 1000), 100);
  assert.equal(walk.walkPosition(100, 200, 500, 1000), 150);
  assert.equal(walk.walkPosition(100, 200, 1500, 1000), 200);
  assert.equal(walk.walkPosition(100, 200, -5, 1000), 100);
  assert.equal(walk.walkPosition(100, 200, 10, 0), 200);
});

test("位置记忆：window.json 解析、默认右下角、屏不存在/出界回默认、窗口变大夹回工作区", () => {
  assert.deepEqual(position.parseWindowPosition(JSON.stringify({ x: 10.4, y: 20.6, displayId: 7 })), { x: 10, y: 21, displayId: "7" });
  assert.equal(position.parseWindowPosition("{bad"), null);
  assert.equal(position.parseWindowPosition(JSON.stringify({ x: "1", y: 2, displayId: 1 })), null);
  assert.equal(position.parseWindowPosition(JSON.stringify({ x: 1, y: 2 })), null);
  assert.equal(position.parseWindowPosition("null"), null);

  const primary = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
  const secondary = { id: 2, workArea: { x: 1920, y: 0, width: 1280, height: 1024 } };
  const displays = [primary, secondary];
  assert.deepEqual(position.defaultPosition(primary, 500, 300), { x: 1920 - 500 - 16, y: 1040 - 300 - 8, displayId: "1" });

  // 有效位置保留
  assert.deepEqual(
    position.resolveStartupPosition({ x: 2000, y: 100, displayId: "2" }, displays, primary, 500, 300),
    { x: 2000, y: 100, displayId: "2" },
  );
  // 屏不存在 → 主屏默认
  assert.deepEqual(
    position.resolveStartupPosition({ x: 2000, y: 100, displayId: "9" }, displays, primary, 500, 300),
    position.defaultPosition(primary, 500, 300),
  );
  // 坐标在屏外 → 主屏默认
  assert.deepEqual(
    position.resolveStartupPosition({ x: 5000, y: 100, displayId: "2" }, displays, primary, 500, 300),
    position.defaultPosition(primary, 500, 300),
  );
  // 窗口变大：按工作区右下边夹回
  assert.deepEqual(
    position.resolveStartupPosition({ x: 1900, y: 1000, displayId: "1" }, displays, primary, 600, 400),
    { x: 1920 - 600, y: 1040 - 400, displayId: "1" },
  );
  // 没有保存 → 默认
  assert.deepEqual(position.resolveStartupPosition(null, displays, primary, 500, 300), position.defaultPosition(primary, 500, 300));
});

test("拖动：free 模式不夹回工作区，窗口跟随立绘出屏", () => {
  const off = { x: 1900, y: 500 };
  const normal = geometry.computeLayout({ anchor: off, workArea: WORK, scale: 1 });
  assert.equal(normal.anchor.x, 1920 - 460, "非拖动仍夹回工作区");
  const free = geometry.computeLayout({ anchor: off, workArea: WORK, scale: 1, free: true });
  assert.deepEqual(free.anchor, off);
  assert.equal(free.window.x + free.sprite.x, off.x);
  assert.ok(free.window.x + free.window.width > WORK.width);
});

test("贴边探头：侧身探头不旋转，只露一侧或上半身，窗口与气泡留在工作区内", () => {
  for (const side of ["left", "right", "bottom"]) {
    const layout = geometry.computePeekLayout({ side, along: 500, workArea: WORK, scale: 1, bubble: { w: 200, h: 60 } });
    assert.equal(layout.peek.side, side);
    assert.ok(rectInside(layout.window, WORK), `${side} 窗口在工作区内`);
    assert.ok(rectInside(layout.peek.visible, WORK), `${side} 可见区在工作区内`);
    assert.equal(layout.sprite.width, 460);
    assert.equal(layout.sprite.height, 259);
    assert.ok(layout.peek.visible.width * layout.peek.visible.height < 460 * 259, `${side} 只露出一部分`);
    const bubble = { x: layout.window.x + layout.bubble.x, y: layout.window.y + layout.bubble.y, width: layout.bubble.width, height: layout.bubble.height };
    assert.ok(rectInside(bubble, WORK));
  }
  const right = geometry.computePeekLayout({ side: "right", along: 500, workArea: WORK, scale: 1 });
  assert.equal(right.peek.visible.width, Math.round(460 * geometry.PEEK_SIDE_RATIO));
  assert.equal(right.peek.visible.x + right.peek.visible.width, WORK.width);
  assert.equal(right.peek.visible.height, 259);
  const left = geometry.computePeekLayout({ side: "left", along: 500, workArea: WORK, scale: 1 });
  assert.equal(left.peek.visible.x, WORK.x);
  assert.equal(left.peek.visible.width, Math.round(460 * geometry.PEEK_SIDE_RATIO));
  const bottom = geometry.computePeekLayout({ side: "bottom", along: 500, workArea: WORK, scale: 1 });
  assert.equal(bottom.peek.visible.height, Math.round(259 * geometry.PEEK_HEAD_RATIO));
  assert.equal(bottom.peek.visible.y + bottom.peek.visible.height, WORK.height);
});

test("拖动落点：桌面内收回、微出收回、大幅出屏贴边探头（多屏并集）", () => {
  const displays = [
    { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { id: 2, workArea: { x: 1920, y: 0, width: 1280, height: 1024 } },
  ];
  assert.deepEqual(geometry.classifyDrop({ x: 200, y: 100, width: 460, height: 259 }, displays), { type: "inside", x: 200, y: 100 });
  assert.equal(geometry.classifyDrop({ x: 1800, y: 100, width: 460, height: 259 }, displays).type, "inside");
  const slight = geometry.classifyDrop({ x: 3200 - 460 + 60, y: 100, width: 460, height: 259 }, displays);
  assert.equal(slight.type, "inside");
  assert.equal(slight.x, 3200 - 460);
  assert.deepEqual(geometry.classifyDrop({ x: 3200 - 460 + 300, y: 300, width: 460, height: 259 }, displays), { type: "peek", side: "right", along: 430, displayId: "2" });
  // 向上拖出直接夹回桌面（不做上边探头）
  assert.deepEqual(geometry.classifyDrop({ x: 500, y: -200, width: 460, height: 259 }, displays), { type: "inside", x: 500, y: 0 });
  assert.equal(geometry.classifyDrop({ x: 500, y: 1040 - 100, width: 460, height: 259 }, displays).side, "bottom");
});

test("贴边探头（专用动作）：人物背线贴 workArea.x / waRight（含非 0 屏原点与缩放），下边仍裁切", () => {
  const wa = { x: 1920, y: 0, width: 1920, height: 1040 };
  const waRight = wa.x + wa.width;
  for (const scale of [0.5, 1, 1.5]) {
    const sw = geometry.spriteSize(scale).width;
    const lxBack = geometry.PEEK_BACK_RATIO * sw;
    const right = geometry.computePeekLayout({ side: "right", along: 500, workArea: wa, scale, peekAction: true });
    assert.equal(right.peek.mode, "action");
    assert.equal(right.peek.mirror, true);
    assert.ok(Math.abs((right.anchor.x + sw - lxBack) - waRight) <= 0.5, "右边镜像后人物背线贴屏幕右边缘");
    assert.equal(right.window.x + right.sprite.x, right.anchor.x);
    assert.ok(rectInside(right.window, wa));

    const left = geometry.computePeekLayout({ side: "left", along: 500, workArea: wa, scale, peekAction: true });
    assert.equal(left.peek.mode, "action");
    assert.equal(left.peek.mirror, false);
    assert.ok(Math.abs((left.anchor.x + lxBack) - wa.x) <= 0.5, "左边人物背线贴屏幕左边缘");
    assert.equal(left.window.x + left.sprite.x, left.anchor.x);
    assert.ok(rectInside(left.window, wa));
  }
  const bottom = geometry.computePeekLayout({ side: "bottom", along: 500, workArea: wa, scale: 1, peekAction: true });
  assert.equal(bottom.peek.mode, "clip");
  assert.equal(bottom.peek.visible.height, Math.round(259 * geometry.PEEK_HEAD_RATIO));
});

test("贴边探头缩放适配：任意缩放倍率下尺寸、背线贴边和窗口尺寸同步缩放", () => {
  const wa = { x: -1920, y: -120, width: 1920, height: 1080 }; // 左侧副屏、负坐标原点
  const waRight = wa.x + wa.width;
  for (const scale of [0.5, 0.75, 1, 1.25, 1.5, 2]) {
    const size = geometry.spriteSize(scale);
    for (const side of ["left", "right"]) {
      const layout = geometry.computePeekLayout({ side, along: 300, workArea: wa, scale, peekAction: true });
      assert.equal(layout.sprite.width, size.width);
      assert.equal(layout.sprite.height, size.height);
      assert.equal(layout.peek.mirror, side === "right");
      const lxBack = geometry.PEEK_BACK_RATIO * size.width;
      const edgeX = side === "left" ? (layout.anchor.x + lxBack) : (layout.anchor.x + size.width - lxBack);
      assert.ok(Math.abs(edgeX - (side === "left" ? wa.x : waRight)) <= 0.5, `${side} scale=${scale} 背线贴边`);
      // 元素背线朝向屏幕内的一侧（侧头露出部分）完整落在工作区内
      const visible = layout.peek.visible;
      assert.ok(visible.y >= wa.y && visible.y + visible.height <= wa.y + wa.height);
      assert.equal(visible.height, size.height);
    }
  }
});

test("贴边探头冒泡：左右探头时气泡对准头部中心、位于工作区与窗口内", () => {
  const wa = { x: 0, y: 0, width: 1920, height: 1040 };
  for (const side of ["left", "right"]) {
    const layout = geometry.computePeekLayout({
      side, along: 500, workArea: wa, scale: 1, peekAction: true, bubble: { w: 240, h: 60 },
    });
    assert.ok(layout.bubble, `${side} 探头有气泡布局`);
    const bubbleScreen = {
      x: layout.window.x + layout.bubble.x,
      y: layout.window.y + layout.bubble.y,
      width: layout.bubble.width,
      height: layout.bubble.height,
    };
    assert.ok(rectInside(bubbleScreen, wa), `${side} 气泡在工作区内`);
    assert.ok(rectInside(bubbleScreen, layout.window), `${side} 气泡被窗口包住`);
    const headSpan = (geometry.PEEK_FRONT_RATIO - geometry.PEEK_BACK_RATIO) * 460;
    const headCenter = side === "left" ? wa.x + headSpan / 2 : (wa.x + wa.width) - headSpan / 2;
    // 宽气泡贴屏边时会被夹回工作区，但头部中心仍应落在气泡水平覆盖范围内或紧邻气泡边缘
    assert.ok(headCenter >= bubbleScreen.x - 10 && headCenter <= bubbleScreen.x + bubbleScreen.width + 10, `${side} 头部在气泡附近`);
  }
  // 窄气泡完全容得下时，中心精确对准头部中心
  const narrow = geometry.computePeekLayout({
    side: "left", along: 500, workArea: wa, scale: 1, peekAction: true, bubble: { w: 100, h: 60 },
  });
  const narrowScreenX = narrow.window.x + narrow.bubble.x;
  const headCenterLeft = wa.x + (geometry.PEEK_FRONT_RATIO - geometry.PEEK_BACK_RATIO) * 460 / 2;
  assert.ok(Math.abs((narrowScreenX + narrow.bubble.width / 2) - headCenterLeft) <= 2);
});
