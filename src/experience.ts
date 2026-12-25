/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.13.0 P0-4：连续经历事实日志（experiences.jsonl）。
// 计划与事实分离；白名单事件、上限 2000 条、幂等 id、结构化摘要；
// 重启时把未确认结束的活动标为 activity.interrupted，不重放、不编造。
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const EVENT_TYPES = new Set([
  "system.started",
  "environment.locked",
  "environment.resumed",
  "activity.requested",
  "activity.started",
  "activity.completed",
  "activity.interrupted",
  "activity.failed",
  "activity.phase",
  "user.clicked",
  "user.touched",
  "user.dragged",
  "user.opened_menu",
  "user.opened_chat",
  "user.chatted",
  "user.position_settled",
  "reaction.hover_greeting",
  "reaction.head_pat",
  "reaction.window_peek",
  "capability.called",
]);

const ACTIVITY_NAMES: Record<string, string> = {
  quiet: "安静陪伴",
  observe: "观察",
  stretch: "舒展筋骨",
  play: "自己玩了一会儿",
  rest: "原地休息",
  nap: "打盹",
  stroll: "溜达",
  hover_greeting: "向鼠标挥手",
  head_pat: "被摸摸头",
  window_peek: "探看身边的窗口",
};

const FIXED_TEXT: Record<string, string> = {
  "system.started": "生活系统启动，旧动作不会自动重放",
  "environment.locked": "电脑锁屏或进入休眠",
  "environment.resumed": "系统恢复运行",
  "user.clicked": "你点击了我",
  "user.touched": "你摸了摸我的头",
  "user.dragged": "你拖动了我",
  "user.opened_menu": "桌宠动作菜单已打开",
  "user.opened_chat": "你打开了对话框",
  "user.chatted": "你发来了一条消息",
  "user.position_settled": "你把我放在了新位置",
  "reaction.hover_greeting": "你停在身旁时，我挥了挥手",
  "reaction.head_pat": "你揉了揉我的头，我害羞地笑了",
  "reaction.window_peek": "有窗口挪到身旁，我探头看了一眼",
};

export interface ExperienceDetails {
  runId?: string;
  activity?: string;
  phase?: string;
  reason?: string;
  decision?: string;
  interruptedBy?: string;
  source?: string;
  direction?: string;
  capabilityId?: string;
  code?: string;
  scene?: string;
}

export interface ExperienceEvent {
  id: string;
  petId: string;
  at: number;
  type: string;
  actor: "user" | "pet" | "system";
  details: Record<string, string>;
  text: string;
}

const DETAIL_KEYS = ["runId", "activity", "phase", "reason", "decision", "interruptedBy", "source", "direction", "capabilityId", "code", "scene"] as const;

function cleanText(value: unknown, max = 80): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max) : "";
}

function describe(event: ExperienceEvent): string {
  const d = event.details;
  if (FIXED_TEXT[event.type]) {
    return FIXED_TEXT[event.type] + (d.direction ? `（${d.direction}）` : "");
  }
  if (event.type === "capability.called") {
    return `尝试调用能力 ${d.capabilityId || "未知"}，结果：${d.code || "unknown"}`;
  }
  const name = ACTIVITY_NAMES[d.activity || ""] || "活动";
  if (event.type === "activity.requested") return `准备${name}，尚未确认开始`;
  if (event.type === "activity.started") return `实际开始${name}`;
  if (event.type === "activity.phase") return `${name}进入${d.phase || "下一阶段"}`;
  if (event.type === "activity.completed") return `${name}已结束`;
  if (event.type === "activity.failed") return `${name}未能执行：${d.reason || "未确认播放"}`;
  return `${name}被打断：${d.reason || "情境变化"}；后续策略：${d.decision || "重新安排"}`;
}

export class ExperienceLog {
  readonly file: string;
  private readonly maxEntries: number;
  private facts: ExperienceEvent[] = [];
  private ids = new Set<string>();
  private self = new Map<string, { runId?: string; activity?: string; phase?: string; status: string; at: number }>();
  private previous = new Map<string, { activity?: string; reason?: string; decision?: string; interruptedBy?: string; at: number }>();
  private seq = 0;
  private readonly sessionTag = `${Date.now()}-${process.pid}`;
  private writesSinceCompact = 0;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(file: string, maxEntries = 2000) {
    this.file = file;
    this.maxEntries = maxEntries;
  }

  private reduce(event: ExperienceEvent): void {
    const d = event.details;
    if (!event.type.startsWith("activity.")) return;
    const status: Record<string, string> = {
      "activity.requested": "preparing",
      "activity.started": "running",
      "activity.phase": "running",
      "activity.completed": "completed",
      "activity.interrupted": "interrupted",
      "activity.failed": "failed",
    };
    const next = status[event.type];
    const before = this.self.get(event.petId);
    if (before && before.runId && d.runId && before.runId !== d.runId
      && ["completed", "interrupted", "failed"].includes(next)) return;
    if (next || (before && before.runId === d.runId)) {
      this.self.set(event.petId, {
        ...before,
        ...(d.runId ? { runId: d.runId } : {}),
        ...(d.activity ? { activity: d.activity } : {}),
        ...(d.phase ? { phase: d.phase } : {}),
        status: next || before?.status || "preparing",
        at: event.at,
      });
    }
    if (event.type === "activity.interrupted" && !["quiet", "external"].includes(d.activity || "")) {
      this.previous.set(event.petId, {
        activity: d.activity,
        reason: d.reason,
        decision: d.decision,
        interruptedBy: d.interruptedBy,
        at: event.at,
      });
    }
    if (event.type === "user.dragged" && this.previous.has(event.petId)) {
      this.previous.set(event.petId, {
        ...this.previous.get(event.petId)!,
        decision: "留在用户选择的位置，放弃旧路线",
        interruptedBy: "用户拖动",
      });
    }
  }

  async load(): Promise<void> {
    let raw = "";
    try { raw = await readFile(this.file, "utf8"); }
    catch { return; }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const item = JSON.parse(line);
        if (typeof item?.id === "string" && EVENT_TYPES.has(item.type) && !this.ids.has(item.id)) {
          const event: ExperienceEvent = {
            id: item.id,
            petId: typeof item.petId === "string" && item.petId ? item.petId : "main",
            at: Number.isFinite(item.at) ? item.at : Date.now(),
            type: item.type,
            actor: item.type.startsWith("user.") ? "user" : item.type.startsWith("activity.") || item.type.startsWith("reaction.") ? "pet" : "system",
            details: item.details && typeof item.details === "object" ? item.details : {},
            text: typeof item.text === "string" ? item.text : "",
          };
          if (!event.text) event.text = describe(event);
          this.facts.push(event);
          this.ids.add(event.id);
          this.reduce(event);
        }
      } catch { /* 忽略损坏的单行，不整份丢弃 */ }
    }
    while (this.facts.length > this.maxEntries) {
      const dropped = this.facts.shift();
      if (dropped) this.ids.delete(dropped.id);
    }
    // 重启前未确认结束的活动只能标记中断，不能当作已完成或重放。
    for (const [petId, current] of this.self) {
      if (["running", "preparing", "paused"].includes(current.status)) {
        this.record(petId, "activity.interrupted", {
          ...current,
          reason: "应用重启，后续执行未确认",
          decision: "重新安排",
        });
      }
    }
  }

  append(raw: {
    id?: string;
    petId?: string;
    type: string;
    details?: ExperienceDetails;
    at?: number;
  }): boolean {
    if (!raw || !EVENT_TYPES.has(raw.type)) return false;
    const id = typeof raw.id === "string" && raw.id && raw.id.length <= 200
      ? raw.id : `${this.sessionTag}:${++this.seq}`;
    if (this.ids.has(id)) return false;
    const details: Record<string, string> = {};
    const src = raw.details && typeof raw.details === "object" ? raw.details as Record<string, unknown> : {};
    for (const key of DETAIL_KEYS) {
      const value = cleanText(src[key]);
      if (value) details[key] = value;
    }
    const event: ExperienceEvent = {
      id,
      petId: cleanText(raw.petId, 80) || "main",
      at: Number.isFinite(raw.at) ? Number(raw.at) : Date.now(),
      type: raw.type,
      actor: raw.type.startsWith("user.") ? "user" : raw.type.startsWith("activity.") || raw.type.startsWith("reaction.") ? "pet" : "system",
      details,
      text: "",
    };
    event.text = describe(event);
    this.facts.push(event);
    this.ids.add(id);
    this.reduce(event);
    while (this.facts.length > this.maxEntries) {
      const dropped = this.facts.shift();
      if (dropped) this.ids.delete(dropped.id);
    }
    // 串行化落盘，避免追加与压缩竞争导致行丢失或顺序错乱。
    this.writeChain = this.writeChain.then(() => this.persistLine(event)).catch(() => {});
    return true;
  }

  private async persistLine(event: ExperienceEvent): Promise<void> {
    try {
      await mkdir(dirname(this.file), { recursive: true });
      await appendFile(this.file, JSON.stringify(event) + "\n", "utf8");
      if (++this.writesSinceCompact >= 16 && this.facts.length > 0) {
        await this.compact();
        this.writesSinceCompact = 0;
      }
    } catch { /* 事实日志不可写不影响桌宠主流程 */ }
  }

  private async compact(): Promise<void> {
    try {
      const data = this.facts.map((item) => JSON.stringify(item)).join("\n") + "\n";
      const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(temp, data, "utf8");
      await rename(temp, this.file);
    } catch { /* 追加日志仍可读，压缩失败不丢事实 */ }
  }

  record(petId: string, type: string, details?: ExperienceDetails): boolean {
    return this.append({ petId, type, details, at: Date.now() });
  }

  view(petId = "main", query = "") {
    const rows = this.facts.filter((item) => item.petId === petId);
    const terms = String(query).match(/[\u3400-\u9fff]{2}|[a-zA-Z]{3,}/g) || [];
    const relevant = query
      ? rows.filter((item) => terms.some((term) => item.text.includes(term) || JSON.stringify(item.details).includes(term))).slice(-12)
      : [];
    return {
      current: this.self.get(petId) || null,
      previous: this.previous.get(petId) || null,
      recent: rows.slice(-24),
      relevant,
    };
  }

  /** 供「刚才你在干什么」使用：无相关事实返回空数组，由上层明确回答「无法确认」。 */
  recall(query = "", petId = "main", limit = 8): ExperienceEvent[] {
    return this.view(petId, query).relevant.slice(-limit);
  }

  get size(): number { return this.facts.length; }

  async flush(): Promise<void> {
    await this.writeChain;
    if (this.facts.length > this.maxEntries) await this.compact();
  }
}

export function describeExperience(event: Pick<ExperienceEvent, "type" | "details" | "text">): string {
  return event.text || describe({ ...event, id: "", petId: "main", at: 0, actor: "system", details: event.details || {} });
}
