/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.10 §6：最终回答转纯文本、400 字预览、约 50 字一段。
// 这里只做确定性的文本处理，不调用模型，也不另存原文。
export interface PlainText {
  text: string;
  /** inline code 的字符区间（UTF-16 偏移），切段时不能从区间内部切开。 */
  protected: Array<{ start: number; end: number }>;
}

export interface PreviewText extends PlainText {
  truncated: boolean;
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function graphemes(text: string): string[] {
  return Array.from(graphemeSegmenter.segment(text), (part) => part.segment);
}

function normalizeCodeSpan(content: string): string {
  let value = content.replace(/\r\n?/g, "\n").replace(/\n/g, " ");
  // Markdown 代码片段可以为了转义而在两端各留一个空格；成对出现的才去掉。
  if (value.length >= 2 && value.startsWith(" ") && value.endsWith(" ") && value.trim())
    value = value.slice(1, -1);
  return value.trim();
}

const SENTENCE_PUNCT = /[。！？!?；;…]/;
const CLAUSE_PUNCT = /[，,、：:]/;
const CLOSING = /[”’」』）】》)\]"']/;
const BREAK_PUNCT = /[，。！？；：、,.!?;:…]/;

function isBreakable(atom: string, atomic: boolean): boolean {
  if (atomic) return true;
  if (!atom) return false;
  if (/^\s+$/.test(atom)) return true;
  const last = atom[atom.length - 1] ?? "";
  return BREAK_PUNCT.test(last) || CLOSING.test(last);
}

/** Markdown → 纯文本。代码块只留一行说明；行内代码保留内容并记录为不可拆区间。 */
export function markdownToPlain(input: string): PlainText {
  if (typeof input !== "string") return { text: "", protected: [] };
  let text = input.replace(/[\uE000\uE001]/g, "").replace(/\r\n?/g, "\n");

  // 代码块：只保留一行说明，不进入气泡正文。
  text = text.replace(
    /^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm,
    "（代码块已省略）",
  );
  // 未闭合的围栏也按代码块处理，避免整段围栏语法进气泡。
  text = text.replace(/^[ \t]*(```|~~~)[\s\S]*$/m, "（代码块已省略）");

  // 先保护行内代码，后面的强调/链接/标签规则不会改动其中内容。
  const codes: string[] = [];
  text = text.replace(/(`+)([^`\n]+?)\1/g, (_match, _ticks, content: string) => {
    codes.push(content);
    return `\uE000${codes.length - 1}\uE001`;
  });

  // 自动链接、图片、链接、HTML 标签。
  text = text.replace(/<(https?:\/\/[^>\s]+)>/g, "$1");
  text = text.replace(/<([^\s@<>]+@[^\s@<>]+)>/g, "$1");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<[^>\n]+>/g, "");
  text = text.replace(/!\[([^\]]*)\]\(([^)]*)\)/g, (_m, alt: string) => alt.trim() || "图片");
  text = text.replace(/\[([^\]]*)\]\(([^)]*)\)/g, (_m, label: string, url: string) =>
    label.trim() || url.trim());

  // 行首 Markdown 结构。
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, "");
  text = text.replace(/[ \t]+#+[ \t]*$/gm, "");
  text = text.replace(/^[ \t]*>[ \t]?/gm, "");
  text = text.replace(/^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]+/gm, "");
  text = text.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, "");
  text = text.replace(/^[ \t]*-{3,}[ \t]*$/gm, "");
  text = text.replace(/^[ \t]*\*{3,}[ \t]*$/gm, "");
  text = text.replace(/^[ \t]*_{3,}[ \t]*$/gm, "");
  text = text.replace(/^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(?:\|[ \t]*:?-{2,}:?[ \t]*)+\|?[ \t]*$/gm, "");

  // 强调与删除线。单下划线不处理单词内部的标识符。
  text = text.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "$1");
  text = text.replace(/__(?=\S)([\s\S]*?\S)__/g, "$1");
  text = text.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1");
  text = text.replace(/(?<![A-Za-z0-9])\*(?=\S)([^*\n]*?\S)\*(?![A-Za-z0-9])/g, "$1");
  text = text.replace(/(?<![A-Za-z0-9])_(?=\S)([^_\n]*?\S)_(?![A-Za-z0-9])/g, "$1");

  // 反斜杠转义与漏掉的行内代码反引号。
  text = text.replace(/\\([\\`*_{}\[\]()#+\-.!>~|])/g, "$1");
  text = text.replace(/`+/g, "");

  text = text.replace(/[ \t]+/g, " ");
  text = text.replace(/[ \t]*\n[ \t]*/g, "\n");
  text = text.replace(/\n{3,}/g, "\n\n");
  text = text.trim();

  // 还原行内代码并记录区间。
  let out = "";
  let last = 0;
  const protectedRanges: Array<{ start: number; end: number }> = [];
  for (const match of text.matchAll(/\uE000(\d+)\uE001/g)) {
    const index = match.index ?? 0;
    out += text.slice(last, index);
    const content = normalizeCodeSpan(codes[Number(match[1])] ?? "");
    if (content) {
      const start = out.length;
      out += content;
      protectedRanges.push({ start, end: out.length });
    }
    last = index + match[0].length;
  }
  out += text.slice(last);
  return { text: out.trim(), protected: protectedRanges };
}

interface Cluster {
  text: string;
  start: number;
  end: number;
}

function clusterText(text: string, withOffsets = false): Cluster[] {
  const result: Cluster[] = [];
  let offset = 0;
  for (const segment of graphemeSegmenter.segment(text)) {
    const value = segment.segment;
    result.push(withOffsets ? { text: value, start: offset, end: offset + value.length } : { text: value, start: 0, end: 0 });
    offset += value.length;
  }
  return result;
}

function protectedIndexAt(clusters: Cluster[], ranges: Array<{ start: number; end: number }>, index: number): number {
  const cluster = clusters[index];
  if (!cluster) return -1;
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    if (cluster.start >= range.start && cluster.start < range.end) return i;
  }
  return -1;
}

/** 超过 max 字时在 max 以内找标点收尾，并附注全文位置。 */
export function previewFinal(input: string, max = 400, note = "\n（全文在 WhaleLife）"): PreviewText {
  const plain = markdownToPlain(input);
  const clusters = clusterText(plain.text, true);
  if (clusters.length <= max) return { ...plain, truncated: false };

  let cut = -1; // 段末在 clusters 中的下标 + 1
  for (let i = max - 1; i >= 0; i--) {
    if (SENTENCE_PUNCT.test(clusters[i].text)) { cut = i + 1; break; }
  }
  if (cut < 0) {
    for (let i = max - 1; i >= 0; i--) {
      if (CLAUSE_PUNCT.test(clusters[i].text)) { cut = i + 1; break; }
    }
  }
  if (cut < 0) {
    for (let i = max - 1; i >= 0; i--) {
      if (/\s/.test(clusters[i].text)) { cut = i + 1; break; }
    }
  }
  if (cut < 0) cut = max;

  // 句末标点后紧跟的引号/括号和空白一并保留，但不越过 max。
  while (cut < max && cut > 0 && (CLOSING.test(clusters[cut]?.text ?? "") || /^\s+$/.test(clusters[cut]?.text ?? ""))) cut++;

  // 不切开行内代码；若 400 字边界落在其中，退到该代码片段之前。
  let offset = cut > 0 ? clusters[cut - 1].end : 0;
  for (const range of plain.protected) {
    if (offset > range.start && offset < range.end) {
      let before = 0;
      while (before < clusters.length && clusters[before].start < range.start) before++;
      offset = before > 0 ? clusters[before - 1].end : 0;
      break;
    }
  }
  // 重新按最终 offset 计算保留区间。
  const protectedRanges = plain.protected
    .filter((range) => range.start < offset)
    .map((range) => ({ start: range.start, end: Math.min(range.end, offset) }))
    .filter((range) => range.end > range.start);
  const body = plain.text.slice(0, offset).trimEnd();
  return { text: body + note, protected: protectedRanges, truncated: true };
}

/** 给未经过 Markdown 转换的 interim 文本找行内代码范围（连反引号一起保护）。 */
export function inlineCodeRanges(input: string): Array<{ start: number; end: number }> {
  if (typeof input !== "string") return [];
  const ranges: Array<{ start: number; end: number }> = [];
  for (const match of input.matchAll(/(`+)([^`\n]+?)\1/g)) {
    const start = match.index ?? 0;
    ranges.push({ start, end: start + match[0].length });
  }
  return ranges;
}

export interface SplitOptions {
  target?: number;
  protected?: Array<{ start: number; end: number }>;
}

/** 按约 target 字切段；优先在标点/空白处断开，emoji 与行内代码不拆开。 */
export function splitBubbleText(input: string, options: SplitOptions = {}): string[] {
  const target = Math.max(1, options.target ?? 50);
  const ranges = (options.protected ?? []).slice().sort((a, b) => a.start - b.start);
  const clusters = clusterText(input, true);

  const atoms: Array<{ text: string; count: number; atomic: boolean }> = [];
  let index = 0;
  while (index < clusters.length) {
    const protectedIndex = protectedIndexAt(clusters, ranges, index);
    if (protectedIndex >= 0) {
      const range = ranges[protectedIndex];
      const start = index;
      while (index < clusters.length && clusters[index].start < range.end) index++;
      atoms.push({
        text: clusters.slice(start, index).map((c) => c.text).join(""),
        count: index - start,
        atomic: true,
      });
    } else {
      atoms.push({ text: clusters[index].text, count: 1, atomic: false });
      index++;
    }
  }

  const segments: string[] = [];
  let start = 0;
  while (start < atoms.length) {
    while (start < atoms.length && /^\s+$/.test(atoms[start].text)) start++;
    if (start >= atoms.length) break;

    let count = 0;
    let end = start;
    while (end < atoms.length) {
      const next = atoms[end].count;
      if (count > 0 && count + next > target) break;
      count += next;
      end++;
      if (count >= target) break;
    }

    if (end < atoms.length) {
      let cumulative = 0;
      let best = -1;
      let bestDistance = Infinity;
      for (let j = start; j < atoms.length; j++) {
        cumulative += atoms[j].count;
        if (cumulative > target + 10) break;
        if (cumulative < Math.max(1, target - 10)) continue;
        if (isBreakable(atoms[j].text, atoms[j].atomic)) {
          const distance = Math.abs(cumulative - target);
          if (distance < bestDistance) { bestDistance = distance; best = j; }
        }
      }
      if (best >= 0) end = best + 1;
    }

    // end 至少前进一格，避免因异常输入卡死。
    if (end <= start) end = start + 1;
    const text = atoms.slice(start, end).map((atom) => atom.text).join("").trim();
    if (text) segments.push(text);
    start = end;
  }
  return segments;
}

/** 皮套消失计时使用：按字素计字数，空白也算。倍率乘基线公式，最终仍夹在 2.5–12 秒。 */
export function bubbleDurationSeconds(text: string, multiplier = 1): number {
  const chars = graphemes(text).length;
  const factor = typeof multiplier === "number" && Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
  const seconds = (1 + chars * 0.12) * factor;
  return Math.min(12, Math.max(2.5, seconds));
}

// 《完善与调整 v0.4》§3.1：单批次累计停留不超过 60 秒，超出部分以收尾气泡替代（固定 2.5 秒）。
export const FINAL_BATCH_BUDGET_SECONDS = 60;
export const CLOSING_BUBBLE_TEXT = "（以下略，全文在 WhaleLife）";
export const CLOSING_BUBBLE_SECONDS = 2.5;

export interface PlannedBubble {
  text: string;
  /** 实际生效的停留毫秒数；皮套优先按它计时。 */
  dwellMs: number;
  closing?: true;
}

export interface FinalBatchOptions {
  /** 预览总字数上限（settings.bubbleMaxChars，默认 400）。 */
  maxChars?: number;
  /** 停留倍率（settings.dwellMultiplier，默认 1）。 */
  dwellMultiplier?: number;
  /** 单批次停留预算（秒），默认 60。 */
  budgetSeconds?: number;
  /** 切段目标字数，默认 50。 */
  segmentChars?: number;
}

/**
 * 最终回答 → 纯文本预览 → 切段 → 按实际生效停留时长累加预算。
 * 装不下的部分不再下发，改为一条固定 2.5 秒的收尾气泡；批次内任何一条都不丢。
 */
export function planFinalBatch(input: string, options: FinalBatchOptions = {}): PlannedBubble[] {
  const maxChars = Math.max(1, Math.trunc(options.maxChars ?? 400));
  const multiplier = typeof options.dwellMultiplier === "number" && Number.isFinite(options.dwellMultiplier)
    && options.dwellMultiplier > 0 ? options.dwellMultiplier : 1;
  const budget = typeof options.budgetSeconds === "number" && options.budgetSeconds > 0
    ? options.budgetSeconds : FINAL_BATCH_BUDGET_SECONDS;
  const segmentChars = Math.max(1, Math.trunc(options.segmentChars ?? 50));

  const preview = previewFinal(input, maxChars);
  if (!preview.text) return [];
  const segments = splitBubbleText(preview.text, { target: segmentChars, protected: preview.protected });
  if (!segments.length) return [];

  const planned: PlannedBubble[] = [];
  let elapsed = 0;
  let truncated = false;
  for (let index = 0; index < segments.length; index++) {
    const text = segments[index];
    const dwell = bubbleDurationSeconds(text, multiplier);
    if (elapsed + dwell > budget + 1e-9) {
      truncated = true;
      break;
    }
    elapsed += dwell;
    planned.push({ text, dwellMs: Math.round(dwell * 1000) });
  }
  if (truncated) {
    planned.push({
      text: CLOSING_BUBBLE_TEXT,
      dwellMs: Math.round(CLOSING_BUBBLE_SECONDS * 1000),
      closing: true,
    });
  }
  return planned;
}
