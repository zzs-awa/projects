/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bubbleDurationSeconds,
  graphemes,
  markdownToPlain,
  previewFinal,
  splitBubbleText,
} from "../src/text.ts";

test("Markdown 去标记：强调、链接、标题、代码块和行内代码", () => {
  const md = [
    "# 标题",
    "",
    "这是**重点**和 `inline code`，还有 [链接](https://example.com)。",
    "",
    "```js",
    "console.log(1)",
    "```",
    "",
    "结尾。",
  ].join("\n");
  const plain = markdownToPlain(md);
  assert.equal(plain.text.includes("**"), false);
  assert.equal(plain.text.includes("```"), false);
  assert.equal(plain.text.includes("console.log"), false);
  assert.match(plain.text, /这是重点和 inline code，还有 链接。/);
  assert.match(plain.text, /（代码块已省略）/);
  assert.equal(graphemes(plain.text).includes("标"), true);
  const code = plain.text.slice(plain.protected[0].start, plain.protected[0].end);
  assert.equal(code, "inline code");
});

test("行内代码不拆开，emoji 序列不拆开", () => {
  const code = "this_is_a_very_long_inline_code_span_that_should_stay_together";
  const text = `前面 ${"甲".repeat(40)} \`${code}\` 后面 ${"乙".repeat(40)}`;
  const plain = markdownToPlain(text);
  const segments = splitBubbleText(plain.text, { protected: plain.protected });
  assert.ok(segments.some((segment) => segment.includes(code)), "inline code 必须完整出现在某一段");
  const family = "👨‍👩‍👧‍👦";
  const emojiText = `${"甲".repeat(49)}${family}${"乙".repeat(20)}`;
  const pieces = splitBubbleText(emojiText);
  assert.ok(pieces.some((segment) => segment.includes(family)), "emoji 序列不能被拆开");
  for (const piece of pieces) assert.equal(piece.includes("\u200d"), piece.includes(family));
});

test("约 50 字切段，优先在标点处断开", () => {
  const sentence = "这是一个很短的句子。";
  const text = sentence.repeat(12);
  const segments = splitBubbleText(text);
  assert.ok(segments.length > 1);
  for (const segment of segments.slice(0, -1)) {
    assert.ok(graphemes(segment).length <= 60, `段太长：${graphemes(segment).length}`);
    assert.equal(segment.endsWith("。"), true, "有标点时应在标点处断开");
  }
  assert.equal(segments.join(""), text);
});

test("找不到标点时才硬切", () => {
  const text = "甲".repeat(120);
  const segments = splitBubbleText(text);
  assert.deepEqual(segments.map((segment) => graphemes(segment).length), [50, 50, 20]);
  assert.equal(segments.join(""), text);
});

test("400 字预览在标点处收尾并附注全文位置", () => {
  const text = "这是一句用于测试预览收尾的话，".repeat(60);
  const preview = previewFinal(text);
  assert.equal(preview.truncated, true);
  assert.ok(preview.text.endsWith("\n（全文在 WhaleLife）"));
  const body = preview.text.slice(0, -"\n（全文在 WhaleLife）".length);
  assert.ok(graphemes(body).length <= 400);
  assert.match(body, /[，。！？；：]$/);
});

test("不超过 400 字不截断", () => {
  const text = "短回答。".repeat(10);
  const preview = previewFinal(text);
  assert.equal(preview.truncated, false);
  assert.equal(preview.text, text);
  assert.equal(preview.text.includes("全文在 WhaleLife"), false);
});

test("停留时间按字数 1 + 字数 × 0.12 计算并夹在 2.5–12 秒", () => {
  assert.equal(bubbleDurationSeconds("一".repeat(50)), 7);
  assert.equal(bubbleDurationSeconds(""), 2.5);
  assert.equal(bubbleDurationSeconds("一".repeat(200)), 12);
});
