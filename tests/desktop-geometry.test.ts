/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 桌面端对话框布局：手动钉住（拖标题栏 / 拉右下角）后的位置与夹回。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const geometry = require("../desktop/lib/geometry.js");

const WA = { x: 0, y: 0, width: 1920, height: 1040 };
const ANCHOR = { x: 700, y: 400 };
const base = { anchor: ANCHOR, workArea: WA, scale: 1, dialog: { w: 420, h: 260 } };

function screenDialog(layout: any) {
  assert.ok(layout.dialog, "应当有对话框");
  return {
    x: layout.window.x + layout.dialog.x,
    y: layout.window.y + layout.dialog.y,
    w: layout.dialog.width,
    h: layout.dialog.height,
  };
}

test("没给 pin：仍按立绘自动选方位（下方放得下就放下面）", () => {
  const layout = geometry.computeLayout(base);
  assert.equal(layout.direction, "down");
  assert.equal(screenDialog(layout).w, 420);
  assert.equal(screenDialog(layout).h, 260);
});

test("没给 pin：下方放不下时仍会换方位", () => {
  const layout = geometry.computeLayout({ ...base, anchor: { x: 700, y: 900 } });
  assert.notEqual(layout.direction, "down");
  assert.notEqual(layout.direction, "pinned");
});

test("给了 pin：对话框屏幕左上角就是 pin", () => {
  const layout = geometry.computeLayout({ ...base, dialogPin: { x: 300, y: 120 } });
  assert.equal(layout.direction, "pinned");
  assert.deepEqual(screenDialog(layout), { x: 300, y: 120, w: 420, h: 260 });
});

test("给了 pin：把右下角往右下拉，左上角不动（不再居中/换方位）", () => {
  const before = screenDialog(geometry.computeLayout({ ...base, dialogPin: { x: 300, y: 120 } }));
  const after = screenDialog(geometry.computeLayout({
    ...base,
    dialog: { w: 640, h: 420 },
    dialogPin: { x: 300, y: 120 },
  }));
  assert.deepEqual({ x: after.x, y: after.y }, { x: before.x, y: before.y });
  assert.equal(after.w, 640);
  assert.equal(after.h, 420);
});

test("给了 pin：pin 在工作区外时夹回工作区", () => {
  const low = geometry.computeLayout({ ...base, dialogPin: { x: -500, y: -500 } });
  assert.deepEqual(screenDialog(low), { x: 0, y: 0, w: 420, h: 260 });

  const high = geometry.computeLayout({ ...base, dialogPin: { x: 99999, y: 99999 } });
  const rect = screenDialog(high);
  assert.equal(rect.x, WA.width - 420);
  assert.equal(rect.y, WA.height - 260);
});

test("给了 pin：对话框比工作区宽时先缩到工作区、再夹位置", () => {
  const small = { x: 0, y: 0, width: 800, height: 600 };
  const layout = geometry.computeLayout({
    ...base,
    workArea: small,
    dialog: { w: 900, h: 700 },
    dialogPin: { x: 600, y: 500 },
  });
  const rect = screenDialog(layout);
  assert.equal(rect.w, 800);
  assert.equal(rect.h, 600);
  assert.equal(rect.x, 0);
  assert.equal(rect.y, 0);
});

test("坏 pin（NaN / 非数值）回退自动布局", () => {
  for (const pin of [{ x: NaN, y: 10 }, { x: "abc", y: "def" }, { x: null, y: undefined }]) {
    const layout = geometry.computeLayout({ ...base, dialogPin: pin });
    assert.equal(layout.direction, "down");
  }
  for (const pin of [null, undefined, "pinned", 42]) {
    const layout = geometry.computeLayout({ ...base, dialogPin: pin });
    assert.equal(layout.direction, "down");
  }
});

test("给了 pin 时窗口照样包住立绘与对话框", () => {
  const layout = geometry.computeLayout({ ...base, dialogPin: { x: 60, y: 40 } });
  const dlg = screenDialog(layout);
  assert.ok(layout.window.x <= dlg.x && layout.window.x + layout.window.width >= dlg.x + dlg.w);
  assert.ok(layout.window.y <= dlg.y && layout.window.y + layout.window.height >= dlg.y + dlg.h);
  // 立绘的相对位置仍是它该在的地方（屏幕上的 anchor 不变）
  assert.equal(layout.window.x + layout.sprite.x, ANCHOR.x);
  assert.equal(layout.window.y + layout.sprite.y, ANCHOR.y);
});
