/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 《完善与调整 v0.4》§3.4：历史翻页。只读宿主会话原始事件，不自存一份。
// - 只保留 type=message 且 role 为 user/assistant 的非空正文（排除工具、回执、系统、背景、transient）
// - before 是原始档案事件 id，开区间；单页最多回溯 500 个原始事件
// - 只对 channel === "dafeiyu" 的 user 行剥引用前缀
// - 单条 8000 字封顶并置 truncated:true

export interface HistoryItem {
  role: "user" | "assistant";
  text: string;
  truncated?: true;
}

export interface HistoryPage {
  items: HistoryItem[];
  hasMore: boolean;
  nextBefore: string | null;
}

export interface HistoryDeps {
  readSession(sessionId: string, limit?: number, beforeId?: string): Promise<any[]>;
}

export const MAX_HISTORY_RAW_EVENTS = 500;
export const HISTORY_READ_CHUNK = 100;
export const MAX_HISTORY_ITEM_CHARS = 8000;
export const HISTORY_LIMIT_DEFAULT = 20;
export const HISTORY_LIMIT_MAX = 50;

const QUOTE_PREFIX = /^\[回复气泡 #s-\d+\] 原句：[^\n]*\n/;

export function stripQuotePrefix(text: string): string {
  return text.replace(QUOTE_PREFIX, "");
}

export function isHistoryRow(row: any): boolean {
  if (!row || row.type !== "message") return false;
  if (row.role !== "user" && row.role !== "assistant") return false;
  if (row.transient === true) return false;
  return typeof row.text === "string" && row.text.trim().length > 0;
}

function makeItem(row: any): HistoryItem {
  let text: string = row.text;
  if (row.role === "user" && row.channel === "dafeiyu") text = stripQuotePrefix(text);
  text = text.trim();
  const chars = Array.from(text);
  if (chars.length > MAX_HISTORY_ITEM_CHARS) {
    return { role: row.role, text: chars.slice(0, MAX_HISTORY_ITEM_CHARS).join(""), truncated: true };
  }
  return { role: row.role, text };
}

export function clampHistoryLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return HISTORY_LIMIT_DEFAULT;
  return Math.min(HISTORY_LIMIT_MAX, Math.max(1, Math.trunc(value)));
}

export function emptyHistoryPage(): HistoryPage {
  return { items: [], hasMore: false, nextBefore: null };
}

/**
 * 从 before 之前（不含）向前回溯，取最近 limit 条过滤后的消息。
 * 返回 items 按时间正序（早 → 晚）；nextBefore 是本页最旧一条的事件 id。
 */
export async function readHistoryPage(
  deps: HistoryDeps,
  sessionId: string,
  options: { before?: string | null; limit?: unknown } = {},
): Promise<HistoryPage> {
  const limit = clampHistoryLimit(options.limit);
  const before = typeof options.before === "string" && options.before ? options.before : undefined;

  const collected: Array<{ id: string; item: HistoryItem }> = []; // 新 → 旧
  let cursor: string | undefined = before;
  let rawSeen = 0;
  let exhausted = false;
  let foundExtra = false;

  while (true) {
    const needMoreItems = collected.length < limit;
    if (!needMoreItems && (foundExtra || exhausted)) break;
    if (rawSeen >= MAX_HISTORY_RAW_EVENTS) break;

    const want = Math.min(HISTORY_READ_CHUNK, MAX_HISTORY_RAW_EVENTS - rawSeen);
    let rows: any[];
    try {
      rows = await deps.readSession(sessionId, want, cursor);
    } catch {
      // 会话不在、before 游标失效等：拿不准就回空表。
      return emptyHistoryPage();
    }
    if (!Array.isArray(rows) || rows.length === 0) { exhausted = true; break; }
    rawSeen += rows.length;

    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (!isHistoryRow(row)) continue;
      if (collected.length < limit) {
        const id = typeof row.id === "string" && row.id ? row.id : "";
        if (!id) { exhausted = true; break; }
        collected.push({ id, item: makeItem(row) });
      } else {
        foundExtra = true;
        break;
      }
    }
    if (foundExtra || exhausted) break;
    if (rows.length < want) { exhausted = true; break; }

    const oldestId = typeof rows[0]?.id === "string" ? rows[0].id : "";
    if (!oldestId || oldestId === cursor) { exhausted = true; break; }
    cursor = oldestId;
  }

  if (collected.length === 0) {
    // 一页里一个有效消息都没有时不声明 hasMore，避免皮套用空 nextBefore 反复请求。
    return emptyHistoryPage();
  }
  const oldest = collected[collected.length - 1];
  const hasMore = foundExtra || (!exhausted && rawSeen >= MAX_HISTORY_RAW_EVENTS);
  return {
    items: collected.slice().reverse().map((entry) => entry.item),
    hasMore,
    nextBefore: oldest.id,
  };
}
