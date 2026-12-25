/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.10 宿主侧薄桥 + 《完善与调整 v0.4》增量：
// 一个脑子（WhaleLife）、一个连接、一个气泡、不补发。
// 皮套不带模型；这里负责协议、路由、最终回答预览批处理、历史翻页、摸头句子池、设置页与宿主发起入口。
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "whalelife";
import { Bridge, DEFAULT_PORT_END, DEFAULT_PORT_START } from "./src/bridge.ts";
import {
  capabilityListView,
  checkCapability,
  normalizeGranted,
} from "./src/capabilities.ts";
import { launchDesktop, type LaunchedPet } from "./src/desktop.ts";
import { ELECTRON_VERSION, downloadElectronRuntime, electronTarget, resolveElectronExecutable } from "./src/electron-runtime.ts";
import { EVENT_TYPES, ExperienceLog } from "./src/experience.ts";
import { emptyHistoryPage, readHistoryPage } from "./src/history.ts";
import {
  DEFAULT_SETTINGS,
  SETTINGS_LIMITS,
  ensureSettingsFile,
  normalizeSettings,
  writeSettingsAtomic,
  type DesktopSettings,
} from "./src/settings.ts";
import { bubbleDurationSeconds, inlineCodeRanges, planFinalBatch, splitBubbleText } from "./src/text.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
// 桌面端程序与动作素材随发行包放在包内 desktop/ 目录，默认直接用包内目录（普通机器无本机绝对路径也能找到）。
const BUNDLED_DESKTOP_DIR = resolve(HERE, "desktop");
const DATA_DIR = process.env.DAFEIYU_DATA_DIR ? resolve(process.env.DAFEIYU_DATA_DIR) : resolve(HERE, "data");
const SETTINGS_FILE = join(DATA_DIR, "settings.json");
const CHANNEL_ID = "dafeiyu";
const ACCOUNT = "local";
const SENDER = "local-user";
const PERMISSION = "full";
const WEB_BASE = "/plugins/dafeiyu/";

// 场景句子池：宿主本地出，不调模型、不写会话历史，只走低优先级 reaction 气泡队列。
const SCENE_SENTENCES = {
  hover_greeting: [
    "嗨，这边这边～",
    "盯着我干嘛，想我啦？",
    "哎，找我呀？",
    "你停下来啦，挥个手～",
    "我在这里呢。",
  ],
  head_pat: [
    "嗯？摸摸头。",
    "诶嘿，被摸到了。",
    "再摸一下也可以啦。",
    "头发要乱啦——",
    "唔……这样很舒服。",
    "今天也辛苦啦。",
    "摸头收到，回你一个笑。",
    "好呀，我在这里呢。",
    "被摸得有点不好意思了。",
    "呼噜呼噜，继续摸吧。",
    "嘿嘿，心情变好了。",
    "别光摸头，也跟我说说话呀。",
  ],
  window_peek: [
    "谁把窗户挪到我鼻尖啦？",
    "借个窗沿，探个头。",
    "给我留个小角落呗。",
    "咦，窗户靠过来了。",
    "偷偷看一眼～",
  ],
} as const;
type ReactionScene = keyof typeof SCENE_SENTENCES;
const REACTION_SCENES = new Set<string>(Object.keys(SCENE_SENTENCES));
const REACTION_COOLDOWN_MS: Record<ReactionScene, number> = {
  hover_greeting: 45000,
  head_pat: 8000,
  window_peek: 35000,
};
const REACTION_DWELL_MS = 2100;
const SCENE_SETTING_KEY: Record<ReactionScene, "hoverGreeting" | "headPat" | "windowPeek"> = {
  hover_greeting: "hoverGreeting",
  head_pat: "headPat",
  window_peek: "windowPeek",
};

interface HostConfig {
  portStart: number;
  portEnd: number;
  desktopDir: string;
  electronPath: string;
  autoLaunch: boolean;
  openText: string;
}

const DEFAULTS: HostConfig = {
  portStart: DEFAULT_PORT_START,
  portEnd: DEFAULT_PORT_END,
  desktopDir: BUNDLED_DESKTOP_DIR,
  electronPath: "",
  autoLaunch: true,
  openText: "请用当前人格主动和对方说一句自然、简短的话，像平时聊天一样；不要解释这条指令。",
};

function numberInRange(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535 ? value : fallback;
}

function errorText(error: any): string {
  return String(error?.code ?? error?.message ?? error ?? "unknown").slice(0, 300);
}

function sendJson(res: any, status: number, value: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(value));
}

async function readJsonBody(req: any, limit = 65536): Promise<any> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += part.byteLength;
    if (size > limit) throw Error("请求过大");
    parts.push(part);
  }
  const text = Buffer.concat(parts).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text);
}

interface CatalogAction { id: string; name: string; category: string }
interface Catalog { packs: Array<{ id: string; name: string }>; actions: CatalogAction[] }

async function readCatalog(desktopDir: string, packId: string): Promise<Catalog> {
  const packsDir = join(desktopDir, "assets", "packs");
  const packs: Array<{ id: string; name: string }> = [];
  const actions: CatalogAction[] = [];
  let dirs: string[] = [];
  try {
    dirs = (await readdir(packsDir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch { /* 没有动作包目录 */ }
  const chosen = dirs.includes(packId) ? packId : dirs[0];
  for (const id of dirs) {
    try {
      const manifest = JSON.parse(await readFile(join(packsDir, id, "manifest.json"), "utf8"));
      packs.push({ id, name: typeof manifest?.name === "string" && manifest.name ? manifest.name : id });
      if (id !== chosen) continue;
      let list: any[] = [];
      try {
        const parsed = JSON.parse(await readFile(join(packsDir, id, "actions.json"), "utf8"));
        if (Array.isArray(parsed?.animations)) list = parsed.animations;
      } catch { /* 没有 actions.json 时退回 manifest.animations */ }
      if (!list.length && Array.isArray(manifest?.animations)) list = manifest.animations;
      for (const item of list) {
        if (!item || typeof item.id !== "string" || !item.id) continue;
        actions.push({
          id: item.id,
          name: typeof item.name === "string" && item.name ? item.name : item.id,
          category: typeof item.category === "string" && item.category ? item.category : "未分类",
        });
      }
    } catch { /* 跳过无效动作包 */ }
  }
  return { packs, actions };
}

async function readRoles(desktopDir: string, packId: string): Promise<Record<string, string>> {
  try {
    const parsed = JSON.parse(await readFile(join(desktopDir, "assets", "packs", packId, "roles.json"), "utf8"));
    const roles = parsed?.roles;
    if (!roles || typeof roles !== "object" || Array.isArray(roles)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(roles)) {
      if (typeof value === "string" && value) out[key] = value;
    }
    return out;
  } catch { return {}; }
}

export async function apply(ctx: Context) {
  let saved: Partial<HostConfig> = {};
  try { saved = await ctx.config.read<Partial<HostConfig>>("config.json"); } catch { saved = {}; }
  const config: HostConfig = {
    portStart: numberInRange(saved.portStart, DEFAULTS.portStart),
    portEnd: numberInRange(saved.portEnd, DEFAULTS.portEnd),
    desktopDir: typeof saved.desktopDir === "string" && saved.desktopDir.trim() ? saved.desktopDir : DEFAULTS.desktopDir,
    electronPath: typeof saved.electronPath === "string" ? saved.electronPath : DEFAULTS.electronPath,
    autoLaunch: typeof saved.autoLaunch === "boolean" ? saved.autoLaunch : DEFAULTS.autoLaunch,
    openText: typeof saved.openText === "string" && saved.openText.trim() ? saved.openText : DEFAULTS.openText,
  };

  // 设置：宿主是唯一写者；缺失/损坏时种下默认值。皮套只读。
  let settings: DesktopSettings = { ...DEFAULT_SETTINGS };
  try {
    settings = await ensureSettingsFile(SETTINGS_FILE);
  } catch (error) {
    ctx.logger.warn("settings.json 初始化失败，使用内置默认值", { error: errorText(error) });
    settings = normalizeSettings(undefined);
  }

  const hostBootId = `h-${randomUUID().replaceAll("-", "").slice(0, 8)}`;
  let seqCounter = 0;
  let batchCounter = 0;
  const seqMap = new Map<string, { sessionId: string; text: string; kind: "interim" | "final" }>();
  const ackCache = new Map<string, { ok: boolean; code: string }>();
  const acceptedInbound = new Map<string, { peer: string; sessionId: string; at: number; deliveryId?: string }>();
  const boundSessions = new Set<string>();
  const webDisposers: Array<() => void> = [];
  let stopped = false;
  let pet: LaunchedPet | undefined;
  let launchPromise: Promise<void> | null = null;
  const electronState: { status: "idle" | "downloading" | "extracting" | "ready" | "error"; progress: number; message: string } = {
    status: "idle",
    progress: 0,
    message: "",
  };
  const lastSceneSentence: Partial<Record<ReactionScene, string>> = {};
  const lastReactionAt: Partial<Record<ReactionScene, number>> = {};
  const expLog = new ExperienceLog(join(DATA_DIR, "experiences.jsonl"));
  await expLog.load();
  expLog.record("main", "system.started");

  // 沙箱授权集：宿主是唯一权威；ctx.sandbox 仅为占位适配层，以宿主最终 API 为准。
  let grantedCapabilities: string[] = [];
  let capabilityVersion = 1;
  let lifeState: Record<string, unknown> | null = null;
  const sendCapabilities = () => {
    return bridge.send({ type: "host.capabilities", granted: grantedCapabilities, version: capabilityVersion });
  };
  const setGrantedCapabilities = (raw: unknown): boolean => {
    const next = normalizeGranted(raw);
    if (next.length === grantedCapabilities.length && next.every((id, index) => id === grantedCapabilities[index])) return false;
    grantedCapabilities = next;
    capabilityVersion++;
    sendCapabilities();
    return true;
  };
  const readSandboxGranted = async (): Promise<string[]> => {
    const sandbox = (ctx as any).sandbox;
    if (!sandbox || typeof sandbox !== "object") return [];
    try {
      if (typeof sandbox.getGrantedCapabilities === "function") {
        return normalizeGranted(await sandbox.getGrantedCapabilities());
      }
      if (Array.isArray(sandbox.grantedCapabilities)) return normalizeGranted(sandbox.grantedCapabilities);
    } catch { /* 沙箱读取失败一律按未授权处理 */ }
    return [];
  };

  const rememberAck = (id: string, ack: { ok: boolean; code: string }) => {
    ackCache.set(id, ack);
    if (ackCache.size > 2000) {
      const oldest = ackCache.keys().next().value;
      if (oldest !== undefined) ackCache.delete(oldest);
    }
  };

  const rememberInbound = (id: string, value: { peer: string; sessionId: string; at: number }) => {
    acceptedInbound.set(id, value);
    if (acceptedInbound.size > 4000) {
      const oldest = acceptedInbound.keys().next().value;
      if (oldest !== undefined) acceptedInbound.delete(oldest);
    }
  };

  const nextSeq = () => `s-${++seqCounter}`;

  const sendAck = (id: string, ok: boolean, code: string) => {
    return bridge.send({ type: "user.ack", id, ok, code });
  };

  const bridge = new Bridge({
    dataDir: DATA_DIR,
    hostBootId,
    logger: ctx.logger,
    portStart: config.portStart,
    portEnd: config.portEnd,
    onReady: () => {
      // 重连或首次连接时下发当前授权集；旧皮套忽略未知 type。
      sendCapabilities();
    },
    onDisconnect: () => {
      // §5：断开即清 seq 映射与 user.ack 重复缓存；不补发、不猜会话。
      seqMap.clear();
      ackCache.clear();
    },
    onMessage: (message) => {
      if (stopped) return;
      if (message.type === "user") void handleUser(message);
      else if (message.type === "said") handleSaid(message);
      else if (message.type === "pet.touch") void handleTouch(message);
      else if (message.type === "pet.history.req") void handleHistoryRequest(message);
      else if (message.type === "pet.reaction") void handleReaction(message);
      else if (message.type === "pet.event") handleEvent(message);
      else if (message.type === "pet.life.state") handleLifeState(message);
      else if (message.type === "pet.capability.request") handleCapabilityRequest(message);
      // pet.drop / pet.desktop.event 仅协议占位，当前不处理、不落盘、不触发任何能力体。
    },
  });

  let channel: ReturnType<Context["channels"]["register"]> | undefined;

  const ensureBound = async (sessionId: string): Promise<string> => {
    if (!channel) throw Error("皮套渠道未启用");
    const peer = `session:${sessionId}`;
    if (boundSessions.has(sessionId)) return peer;
    await channel.bind(peer, sessionId);
    boundSessions.add(sessionId);
    return peer;
  };

  const sendInterim = (sessionId: string, text: string): { ok: true; seqs: string[] } | { ok: false; code: string } => {
    if (!bridge.isReady()) return { ok: false, code: "not_connected" };
    if (typeof text !== "string" || !text.trim()) return { ok: false, code: "bad_payload" };
    const raw = text.trim();
    const segments = splitBubbleText(raw, { protected: inlineCodeRanges(raw) });
    if (!segments.length) return { ok: false, code: "bad_payload" };
    const seqs: string[] = [];
    for (const segment of segments) {
      const seq = nextSeq();
      seqMap.set(seq, { sessionId, text: segment, kind: "interim" });
      const dwellMs = Math.round(bubbleDurationSeconds(segment, settings.dwellMultiplier) * 1000);
      if (!bridge.send({
        type: "say",
        seq,
        payload: { text: segment, kind: "interim", replyTo: null, dwellMs },
      })) {
        seqMap.delete(seq);
        return { ok: false, code: "not_connected" };
      }
      seqs.push(seq);
    }
    return { ok: true, seqs };
  };

  const sendFinal = (sessionId: string, text: string, replyTo: string | null):
    { ok: true; batchId: string; seqs: string[] } | { ok: false; code: string } => {
    if (!bridge.isReady()) return { ok: false, code: "not_connected" };
    const planned = planFinalBatch(text, {
      maxChars: settings.bubbleMaxChars,
      dwellMultiplier: settings.dwellMultiplier,
    });
    if (!planned.length) return { ok: true, batchId: "", seqs: [] };
    const batchId = `b-${++batchCounter}`;
    const total = planned.length;
    const seqs: string[] = [];
    for (let index = 0; index < total; index++) {
      const entry = planned[index];
      const seq = nextSeq();
      seqMap.set(seq, { sessionId, text: entry.text, kind: "final" });
      const sent = bridge.send({
        type: "say",
        seq,
        payload: {
          text: entry.text,
          kind: "final",
          batchId,
          index: index + 1,
          total,
          replyTo: replyTo ?? null,
          dwellMs: entry.dwellMs,
        },
      });
      if (!sent) {
        // 已经送入 socket 的片段无法撤回；连接已断时 onDisconnect 会清掉映射。
        seqMap.delete(seq);
        return { ok: false, code: "not_connected" };
      }
      seqs.push(seq);
    }
    return { ok: true, batchId, seqs };
  };

  const handleSaid = (message: Record<string, unknown>) => {
    const seq = typeof message.seq === "string" ? message.seq : "";
    if (!seq) return;
    if (message.ok !== true) {
      // 被丢或出错的气泡没有上屏，不应再作为可回复的原气泡。
      seqMap.delete(seq);
      ctx.logger.info("气泡未上屏", { seq, code: typeof message.code === "string" ? message.code : "unknown" });
    }
  };

  const handleUser = async (message: Record<string, unknown>) => {
    const id = typeof message.id === "string" ? message.id : "";
    if (!id) { ctx.logger.warn("user 消息缺少 id，已丢弃"); return; }
    const cached = ackCache.get(id);
    if (cached) { sendAck(id, cached.ok, cached.code); return; }
    const fail = (code: string) => {
      rememberAck(id, { ok: false, code });
      sendAck(id, false, code);
    };
    if (!channel) return fail("not_allowed");
    if (!bridge.isReady()) {
      // 来源连接已断开时，不能把“已接收”冒充成已受理。
      return fail("not_allowed");
    }
    const payload = message.payload && typeof message.payload === "object"
      ? message.payload as Record<string, unknown> : {};
    const text = typeof payload.text === "string" ? payload.text.trim() : "";
    const replyTo = typeof payload.replyTo === "string" ? payload.replyTo : "";
    if (!text || !replyTo) return fail("bad_payload");
    const target = seqMap.get(replyTo);
    if (!target) return fail("unknown_reply_to");

    let peer: string;
    try {
      // 原会话必须仍在；bind 可重复调用，同时确认这条 dafeiyu 路由可用于该会话。
      const sessions = await ctx.sessions.list();
      if (!sessions.some((session) => session.id === target.sessionId)) return fail("no_session");
      peer = await ensureBound(target.sessionId);
    } catch (error) {
      ctx.logger.warn("桌面回话的原会话不可用", { replyTo, sessionId: target.sessionId, error: errorText(error) });
      return fail("no_session");
    }

    // 校验通过后立刻回 ack，不等模型；重复 id 命中缓存时不会再次入站。
    rememberAck(id, { ok: true, code: "ok" });
    sendAck(id, true, "ok");
    rememberInbound(id, { peer, sessionId: target.sessionId, at: Date.now() });
    const inbound = acceptedInbound.get(id)!;
    // 引用原句压成单行，历史接口按前缀剥离时不会和用户输入混在一起。
    const quote = target.text.replace(/\s*\n+\s*/g, " ").trim();
    const composed = `[回复气泡 #${replyTo}] 原句：${quote}\n${text}`;
    void channel.receive({ peer, sender: SENDER, messageId: id, text: composed }, { signal: ctx.signal })
      .then((result) => {
        if (result && typeof result.deliveryId === "string") inbound.deliveryId = result.deliveryId;
        if (result?.status !== "sent") {
          ctx.logger.warn("桌面回话的最终回答未送达", { id, status: result?.status ?? "unknown" });
        }
      })
      .catch((error) => {
        ctx.logger.warn("桌面回话入站失败", { id, error: errorText(error) });
      });
  };

  // 反应气泡：低优先级 interim，不写 seqMap、不调模型、不写会话历史、不可作为回话目标。
  const sendReaction = (text: string): boolean => {
    if (!bridge.isReady()) return false;
    const clean = text.trim().slice(0, SETTINGS_LIMITS.lineMaxChars);
    if (!clean) return false;
    return bridge.send({
      type: "say",
      seq: nextSeq(),
      payload: { text: clean, kind: "reaction", replyTo: null, dwellMs: REACTION_DWELL_MS },
    });
  };

  const pickSceneSentence = (scene: ReactionScene, custom?: string): string => {
    if (custom) return custom.trim().slice(0, SETTINGS_LIMITS.lineMaxChars);
    const pool = SCENE_SENTENCES[scene];
    const candidates = pool.length > 1 ? pool.filter((item) => item !== lastSceneSentence[scene]) : pool;
    const choice = candidates[Math.floor(Math.random() * candidates.length)] ?? pool[0];
    lastSceneSentence[scene] = choice;
    return choice;
  };

  const reactionAllowed = (scene: ReactionScene, now = Date.now()): boolean => {
    if (!channel || !bridge.isReady()) return false;
    if (settings.life.quietMode) return false;
    if (!settings.touch && scene === "head_pat") return false;
    if (!settings.interactions[SCENE_SETTING_KEY[scene]]) return false;
    const cooldown = REACTION_COOLDOWN_MS[scene] * settings.interactions.cooldownScale;
    return now - (lastReactionAt[scene] ?? -Infinity) >= cooldown;
  };

  const emitReaction = async (scene: ReactionScene, custom?: string, recordFact = true) => {
    if (!reactionAllowed(scene)) return false;
    const now = Date.now();
    lastReactionAt[scene] = now;
    try {
      const current = await ctx.sessions.current();
      if (typeof current !== "string" || !current) return false;
      try { await ensureBound(current); }
      catch (error) {
        ctx.logger.warn("轻互动无法绑定当前会话，本次不冒泡", { scene, sessionId: current, error: errorText(error) });
        return false;
      }
      if (settings.interactions.speech && custom !== null) {
        const line = pickSceneSentence(scene, custom);
        if (!sendReaction(line)) return false;
      }
      if (recordFact) expLog.record("main", `reaction.${scene}` as any, { scene });
      return true;
    } catch (error) {
      ctx.logger.warn("轻互动处理失败", { scene, error: errorText(error) });
      return false;
    }
  };

  // 双击摸头：与揉头共用场景句子池与冷却，避免重复叠播。
  const handleTouch = async (_message: Record<string, unknown>) => {
    await emitReaction("head_pat", undefined, true);
  };

  // 鼠标停留 / 揉头 / 窗口偶遇：由皮套纯判定器触发，宿主只校验场景、冷却与台词。
  const handleReaction = async (message: Record<string, unknown>) => {
    const scene = typeof message.scene === "string" ? message.scene : "";
    if (!REACTION_SCENES.has(scene)) return;
    if (scene === "window_peek" && !grantedCapabilities.includes("window.geometry")) return;
    await emitReaction(scene as ReactionScene, undefined, true);
  };

  const handleEvent = (message: Record<string, unknown>) => {
    // pet.event 使用 eventType 避免与消息 type 字段冲突。
    const type = typeof message.eventType === "string" ? message.eventType : "";
    if (!EVENT_TYPES.has(type)) return;
    const rawDetails = message.details && typeof message.details === "object" && !Array.isArray(message.details)
      ? message.details as Record<string, unknown> : {};
    const allowed = ["runId", "activity", "phase", "reason", "decision", "interruptedBy", "source", "direction", "scene"];
    const details: Record<string, string> = {};
    for (const key of allowed) {
      if (typeof rawDetails[key] === "string") details[key] = rawDetails[key].slice(0, 80);
    }
    expLog.append({
      id: typeof message.id === "string" && message.id.length <= 200 ? message.id : undefined,
      petId: "main",
      type,
      details,
      at: typeof message.at === "number" && Number.isFinite(message.at) ? message.at : Date.now(),
    });
  };

  const handleLifeState = (message: Record<string, unknown>) => {
    const state = message.state && typeof message.state === "object" && !Array.isArray(message.state)
      ? message.state as Record<string, unknown> : null;
    if (state) lifeState = state;
  };

  const handleCapabilityRequest = (message: Record<string, unknown>) => {
    const id = typeof message.id === "string" ? message.id : "";
    if (!id) return;
    const code = checkCapability(id, grantedCapabilities).code;
    expLog.record("main", "capability.called", { capabilityId: id, code });
    // 只做 UI 提示，不自动提权、不执行能力体。
  };

  // 历史翻页：只读本会话原始事件；拿不准就回空表。
  const handleHistoryRequest = async (message: Record<string, unknown>) => {
    const reqId = typeof message.reqId === "string" ? message.reqId : "";
    if (!reqId || reqId.length > 80) return;
    const replyEmpty = () => {
      bridge.send({ type: "host.history.res", reqId, ...emptyHistoryPage() });
    };
    if (!channel || !bridge.isReady()) { replyEmpty(); return; }
    const replyTo = typeof message.replyTo === "string" ? message.replyTo : "";
    const target = replyTo ? seqMap.get(replyTo) : undefined;
    if (!target) { replyEmpty(); return; }
    const beforeRaw = message.before;
    if (beforeRaw !== null && beforeRaw !== undefined && typeof beforeRaw !== "string") { replyEmpty(); return; }
    const before = typeof beforeRaw === "string" && beforeRaw ? beforeRaw : null;
    try {
      const page = await readHistoryPage(
        { readSession: (sessionId, limit, beforeId) => ctx.memory.readSession(sessionId, limit, beforeId) },
        target.sessionId,
        { before, limit: message.limit },
      );
      bridge.send({ type: "host.history.res", reqId, items: page.items, hasMore: page.hasMore, nextBefore: page.nextBefore });
    } catch (error) {
      ctx.logger.warn("历史翻页失败，返回空表", { reqId, error: errorText(error) });
      replyEmpty();
    }
  };

  // 渠道固定：id=dafeiyu、account=local；人格跟随当前 Web 人格，权限固定 full。
  if (ctx.channels.supportsActivePersona === true) {
    try {
      channel = ctx.channels.register({
        id: CHANNEL_ID,
        name: "鲸语· 桌宠",
        account: ACCOUNT,
        personaMode: "active",
        permission: PERMISSION,
        async send(message) {
          const inbound = message.replyTo ? acceptedInbound.get(message.replyTo) : undefined;
          if (!inbound || inbound.peer !== message.peer || inbound.sessionId !== message.sessionId) {
            ctx.logger.warn("跳过未匹配入站的渠道最终回答", {
              peer: message.peer, replyTo: message.replyTo ?? null, deliveryId: message.deliveryId,
            });
            throw Error("皮套没有对应的已受理入站，最终回答未发送");
          }
          const result = sendFinal(message.sessionId, message.text, message.replyTo ?? null);
          if (!result.ok) throw Error(result.code === "not_connected" ? "皮套未连接，最终回答未发送" : result.code);
        },
      });
    } catch (error) {
      ctx.logger.warn("皮套渠道注册失败，已禁用回话渠道", { error: errorText(error) });
      channel = undefined;
    }
  } else {
    ctx.logger.warn("宿主不支持 active persona，皮套渠道未启用");
  }

  ctx.tools.register({
    name: "pet_say",
    description: "在鲸语· 桌宠上说一句主动话或中途补充。只用于当前 Web 会话主动开口/中途补一句，不用于最终回答；最终回答由宿主自动冒泡。",
    danger: "safe",
    schema: {
      type: "object",
      properties: {
        text: { type: "string", description: "要冒泡显示的文本；宿主会按约 50 字切分。" },
      },
      required: ["text"],
      additionalProperties: false,
    },
    async run(args, session) {
      try {
        if (!bridge.isReady()) {
          ctx.logger.info("pet_say 未连接", { sessionId: session?.id ?? null });
          return { ok: false, code: "not_connected" };
        }
        if (!channel) return { ok: false, code: "not_allowed" };
        const text = typeof args?.text === "string" ? args.text.trim() : "";
        if (!text) return { ok: false, code: "bad_payload" };
        if (typeof session?.id !== "string" || !session.id) return { ok: false, code: "not_allowed" };
        const current = await ctx.sessions.current();
        if (session.id !== current) return { ok: false, code: "not_allowed" };
        try {
          await ensureBound(session.id);
        } catch (error) {
          ctx.logger.warn("会话绑定失败，本次不发言", { sessionId: session.id, error: errorText(error) });
          return { ok: false, code: "no_session" };
        }
        // 绑定等待期间当前会话可能已切换；只放行仍在当前的会话。
        if (await ctx.sessions.current() !== session.id) return { ok: false, code: "not_allowed" };
        const result = sendInterim(session.id, text);
        if (!result.ok) {
          if (result.code === "not_connected") ctx.logger.info("pet_say 未连接", { sessionId: session.id });
          return result;
        }
        return {
          ok: true,
          status: "accepted",
          seq: result.seqs[0],
          ...(result.seqs.length > 1 ? { seqs: result.seqs } : {}),
        };
      } catch (error) {
        // 工具异常不应把插件整个切掉；记录后按“本轮未说成”返回。
        ctx.logger.warn("pet_say 执行失败", { error: errorText(error) });
        return { ok: false, code: "no_session" };
      }
    },
  });

  // 连续经历按需查询：普通聊天不自动检索，仅在用户明确问「刚才你在干什么 / 我做了什么」时由模型调用。
  ctx.tools.register({
    name: "pet_memory",
    description: "查询桌宠最近真实发生过的活动事实（如「刚才你在干什么」「我做了什么」）。普通聊天不要调用；只在用户明确询问近期经历时使用。事实不足时返回「无法确认」，不要补编。",
    danger: "safe",
    schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "用户的问题关键词，可留空查看最近事实。" },
      },
      additionalProperties: false,
    },
    async run(args) {
      const query = typeof args?.query === "string" ? args.query.trim().slice(0, 120) : "";
      const view = expLog.view("main", query);
      const rows = (query ? view.relevant : view.recent).slice(-8);
      if (!rows.length) {
        return { ok: true, confirmed: false, text: "无法确认：没有记录到可核对的近期经历。" };
      }
      const text = rows.map((item) => item.text).join("；");
      return { ok: true, confirmed: true, text, at: rows[rows.length - 1].at };
    },
  });

  // 宿主发起入口：由宿主或自主功能调用，插件自己不定时开场。
  ctx.provide("dafeiyu", {
    async open(options: { text?: string } = {}) {
      try {
        if (!bridge.isReady()) return { ok: false, code: "not_connected" };
        if (!channel) return { ok: false, code: "not_allowed" };
        if (typeof ctx.sessions.enqueueTransient !== "function") {
          ctx.logger.warn("宿主缺少 sessions.enqueueTransient，宿主发起入口已禁用");
          return { ok: false, code: "not_allowed" };
        }
        const current = await ctx.sessions.current();
        try {
          await ensureBound(current);
        } catch (error) {
          ctx.logger.warn("宿主发起无法绑定当前会话", { sessionId: current, error: errorText(error) });
          return { ok: false, code: "no_session" };
        }
        // 只有在发起时仍是当前 Web 会话、皮套已连接时才真正开一轮；否则不排队。
        if (await ctx.sessions.current() !== current) return { ok: false, code: "not_allowed" };
        if (!bridge.isReady()) return { ok: false, code: "not_connected" };
        const text = typeof options?.text === "string" && options.text.trim() ? options.text : config.openText;
        void (async () => {
          try {
            const reply = await ctx.sessions.enqueueTransient({
              sessionId: current,
              text,
              permission: PERMISSION,
              origin: { action: "桌宠主动开场" },
            });
            const result = sendFinal(current, reply, null);
            if (!result.ok) {
              ctx.logger.warn("宿主发起的最终回答未送达", { sessionId: current, code: result.code });
            }
          } catch (error) {
            ctx.logger.warn("宿主发起失败", { sessionId: current, error: errorText(error) });
          }
        })();
        return { ok: true, status: "accepted", sessionId: current };
      } catch (error) {
        ctx.logger.warn("宿主发起入口失败", { error: errorText(error) });
        return { ok: false, code: "no_session" };
      }
    },
  });

  // 设置页：挂在 WhaleLife 控制台（ctx.web.page 只挂 GET，ctx.web.api 只挂 POST）。
  const ensureDesktopLaunched = (forceRestart = false): Promise<void> => {
    if (launchPromise) return launchPromise;
    launchPromise = (async () => {
      try {
        if (process.env.DAFEIYU_NO_AUTOLAUNCH === "1") return;
        if (pet && pet.child.exitCode === null) {
          if (!forceRestart) return;
          try { pet.stop(); } catch { /* 忽略 */ }
          pet = undefined;
          // 皮套有单实例锁，重启时给旧进程留出退出时间再拉新实例。
          await new Promise((res) => setTimeout(res, 700));
        }
        if (!existsSync(join(config.desktopDir, "main.js"))) {
          electronState.status = "error";
          electronState.message = `未找到皮套入口 main.js：${config.desktopDir}`;
          ctx.logger.warn("未找到皮套入口 main.js，跳过桌面端拉起", { desktopDir: config.desktopDir });
          return;
        }
        let electronPath = resolveElectronExecutable({
          configElectronPath: config.electronPath,
          dataDir: DATA_DIR,
          desktopDir: config.desktopDir,
        });
        if (!electronPath) {
          electronState.status = "downloading";
          electronState.progress = 0;
          electronState.message = `正在下载 Electron ${ELECTRON_VERSION} 运行时${settings.electronMirror ? "（自定义镜像）" : "（官方 Release）"}…`;
          try {
            const mirror = settings.electronMirror;
            const urlOverride = mirror
              ? mirror.replaceAll("{version}", ELECTRON_VERSION).replaceAll("{zipName}", electronTarget().zipName)
              : undefined;
            const result = await downloadElectronRuntime({
              dataDir: DATA_DIR,
              logger: ctx.logger,
              urlOverride,
              onProgress: (p) => {
                if (p.phase === "downloading") {
                  electronState.status = "downloading";
                  electronState.progress = p.totalBytes > 0 ? Math.round((p.receivedBytes / p.totalBytes) * 1000) / 10 : 0;
                  electronState.message = `正在下载官方 Electron ${ELECTRON_VERSION} 运行时（${electronState.progress}%）`;
                } else if (p.phase === "extracting") {
                  electronState.status = "extracting";
                  electronState.message = "SHA-256 校验通过，正在解压 Electron 运行时…";
                } else {
                  electronState.status = "ready";
                  electronState.progress = 100;
                }
              },
            });
            electronPath = result.electronPath;
          } catch (error) {
            electronState.status = "error";
            electronState.message = `运行时下载/安装失败：${errorText(error)}；可点「安装运行时并启动」重试，或在「外观」页填写国内镜像模板（仍按固定 SHA-256 校验）。`;
            ctx.logger.warn("Electron 运行时获取失败", { error: errorText(error) });
            return;
          }
        }
        if (stopped) return;
        const created = launchDesktop({
          desktopDir: config.desktopDir,
          electronPath,
          dataDir: DATA_DIR,
          logger: ctx.logger,
          onExit: () => { if (pet === created) pet = undefined; },
        });
        pet = created;
        if (electronState.status !== "error") {
          electronState.status = "ready";
          electronState.progress = 100;
          electronState.message = "桌面端已尝试拉起";
        }
      } finally {
        launchPromise = null;
      }
    })();
    return launchPromise;
  };

  const aboutInfo = async () => {
    let version = "0.16.0";
    try {
      const pkg = JSON.parse(await readFile(join(HERE, "package.json"), "utf8"));
      if (typeof pkg?.version === "string") version = pkg.version;
    } catch { /* 保留内置版本号 */ }
    return {
      version,
      logPath: join(config.desktopDir, "logs", "desktop.log"),
      port: bridge.port || null,
      connected: bridge.isReady(),
      dataDir: DATA_DIR,
      desktopDir: config.desktopDir,
      electronVersion: ELECTRON_VERSION,
      electron: { ...electronState },
    };
  };

  const buildState = async () => {
    const catalog = await readCatalog(config.desktopDir, settings.pack);
    const view = expLog.view("main");
    return {
      settings,
      defaults: DEFAULT_SETTINGS,
      limits: SETTINGS_LIMITS,
      packs: catalog.packs,
      actions: catalog.actions,
      roles: await readRoles(config.desktopDir, settings.pack),
      capabilities: capabilityListView(grantedCapabilities),
      capabilityVersion,
      aiPlanSupported: false,
      lifeState,
      experience: { current: view.current, previous: view.previous, recent: view.recent },
      about: await aboutInfo(),
    };
  };

  const redactDiagnosticText = (input: string): string => input
    .replace(/\b[0-9a-f]{64}\b/gi, "[token]")
    .replace(/[A-Za-z]:\\[^\s"'<>]+|\/(?:Users|home|tmp|var)[^\s"'<>]+/g, "[path]")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "[ip]")
    .slice(0, 4000);

  const diagnosticInfo = async () => {
    const about = await aboutInfo();
    const view = expLog.view("main");
    let logTail = "";
    try {
      logTail = redactDiagnosticText((await readFile(about.logPath, "utf8")).split(/\r?\n/).slice(-40).join("\n"));
    } catch { /* 日志文件不可读时留空 */ }
    return {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      version: about.version,
      connected: about.connected,
      electronVersion: about.electronVersion,
      electron: about.electron,
      capabilities: capabilityListView(grantedCapabilities),
      capabilityVersion,
      aiPlanSupported: false,
      lifeState,
      experience: {
        current: view.current,
        previous: view.previous,
        recent: view.recent.slice(-20).map((item) => ({
          id: item.id, at: item.at, type: item.type, actor: item.actor, text: item.text, details: item.details,
        })),
      },
      logTail,
      privacy: "已移除 token、完整路径、IP 与聊天正文；仅含最近 20 条事实摘要与日志尾部 40 行。",
    };
  };

  const registerWeb = async () => {
    if (typeof ctx.web?.page !== "function" || typeof ctx.web?.api !== "function") {
      ctx.logger.warn("宿主缺少 ctx.web，设置页未注册");
      return;
    }
    const webDir = join(HERE, "src", "web");
    const readAsset = async (name: string, type: string, res: any) => {
      try {
        const body = await readFile(join(webDir, name));
        res.statusCode = 200;
        res.setHeader("Content-Type", type);
        res.setHeader("Cache-Control", "no-store");
        res.end(body);
      } catch {
        res.statusCode = 404;
        res.end("Not found");
      }
    };
    webDisposers.push(ctx.web.page(`${WEB_BASE}settings`, async (_req, res) => {
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'");
      res.end(await readFile(join(webDir, "settings.html"), "utf8"));
    }, { title: "鲸语· 桌宠", settings: true, navigation: true }));
    webDisposers.push(ctx.web.page(`${WEB_BASE}settings.css`, (_req, res) => readAsset("settings.css", "text/css; charset=utf-8", res)));
    webDisposers.push(ctx.web.page(`${WEB_BASE}settings.js`, (_req, res) => readAsset("settings.js", "text/javascript; charset=utf-8", res)));
    webDisposers.push(ctx.web.page(`${WEB_BASE}avatar`, async (_req, res) => {
      try {
        const catalog = await readCatalog(config.desktopDir, settings.pack);
        const packId = catalog.packs.some((item) => item.id === settings.pack) ? settings.pack : catalog.packs[0]?.id;
        if (!packId) throw Error("no pack");
        const body = await readFile(join(config.desktopDir, "assets", "packs", packId, "avatar.webp"));
        res.statusCode = 200;
        res.setHeader("Content-Type", "image/webp");
        res.setHeader("Cache-Control", "no-store");
        res.end(body);
      } catch {
        res.statusCode = 404;
        res.end("Not found");
      }
    }));
    webDisposers.push(ctx.web.page(`${WEB_BASE}api/state`, async (_req, res) => {
      try {
        sendJson(res, 200, await buildState());
      } catch (error) {
        sendJson(res, 500, { error: errorText(error) });
      }
    }));
    webDisposers.push(ctx.web.api(`${WEB_BASE}api/settings`, async (req, res) => {
      try {
        const input = await readJsonBody(req);
        if (!input || typeof input !== "object" || Array.isArray(input) || !input.settings || typeof input.settings !== "object" || Array.isArray(input.settings)) {
          sendJson(res, 400, { error: "请求缺少 settings 对象" });
          return;
        }
        const next = normalizeSettings(input.settings);
        await writeSettingsAtomic(SETTINGS_FILE, next);
        settings = next;
        ctx.logger.info("鲸语· 桌宠设置已保存", {
          pack: next.pack, scale: next.scale, bubbleMaxChars: next.bubbleMaxChars,
          dwellMultiplier: next.dwellMultiplier, historyFirstPage: next.historyFirstPage,
          featuredActions: next.featuredActions.length,
        });
        const catalog = await readCatalog(config.desktopDir, next.pack);
        sendJson(res, 200, {
          ok: true,
          settings: next,
          defaults: DEFAULT_SETTINGS,
          limits: SETTINGS_LIMITS,
          packs: catalog.packs,
          actions: catalog.actions,
          roles: await readRoles(config.desktopDir, next.pack),
          capabilities: capabilityListView(grantedCapabilities),
          capabilityVersion,
          aiPlanSupported: false,
          lifeState,
          experience: (() => { const view = expLog.view("main"); return { current: view.current, previous: view.previous, recent: view.recent }; })(),
          about: await aboutInfo(),
        });
      } catch (error) {
        ctx.logger.warn("保存设置失败", { error: errorText(error) });
        sendJson(res, 400, { error: errorText(error) });
      }
    }));
    webDisposers.push(ctx.web.page(`${WEB_BASE}api/diagnostic`, async (_req, res) => {
      try {
        sendJson(res, 200, await diagnosticInfo());
      } catch (error) {
        sendJson(res, 500, { error: errorText(error) });
      }
    }));
    webDisposers.push(ctx.web.api(`${WEB_BASE}api/preview`, async (req, res) => {
      try {
        const input = await readJsonBody(req);
        const scene = typeof input?.scene === "string" ? input.scene : "";
        if (!REACTION_SCENES.has(scene)) { sendJson(res, 400, { error: "不支持的互动场景" }); return; }
        const catalog = await readCatalog(config.desktopDir, settings.pack);
        const actionId = typeof input.actionId === "string" ? input.actionId : "";
        if (actionId && !catalog.actions.some((item) => item.id === actionId)) {
          sendJson(res, 400, { error: "动作不在当前动作包内" });
          return;
        }
        const rawLine = typeof input.line === "string" ? input.line.trim().slice(0, SETTINGS_LIMITS.lineMaxChars) : "";
        const line = rawLine || pickSceneSentence(scene as ReactionScene);
        const sent = bridge.send({ type: "host.preview", actionId, scene, line });
        sendJson(res, 200, { ok: sent, actionId, line, code: sent ? "ok" : "not_connected" });
      } catch (error) {
        sendJson(res, 400, { error: errorText(error) });
      }
    }));
    webDisposers.push(ctx.web.api(`${WEB_BASE}api/electron`, async (req, res) => {
      try {
        const input = await readJsonBody(req);
        const action = input && typeof input.action === "string" ? input.action : "install";
        if (action === "install") {
          void ensureDesktopLaunched(false);
        } else if (action === "restart") {
          void ensureDesktopLaunched(true);
        } else if (action === "stop") {
          if (pet) { try { pet.stop(); } catch { /* 忽略 */ } pet = undefined; }
        } else {
          sendJson(res, 400, { error: "不支持的 action（支持 install/restart/stop）" });
          return;
        }
        sendJson(res, 200, { ok: true, about: await aboutInfo() });
      } catch (error) {
        sendJson(res, 400, { error: errorText(error) });
      }
    }));
  };
  try {
    await registerWeb();
  } catch (error) {
    ctx.logger.warn("设置页注册失败", { error: errorText(error) });
  }

  try {
    await bridge.start();
    setGrantedCapabilities(await readSandboxGranted());
    if (config.autoLaunch) void ensureDesktopLaunched(false);
  } catch (error) {
    // 监听失败不能让 WhaleLife 卡住或反复刷错误；pet_say 会按未连接返回。
    ctx.logger.warn("皮套桥启动失败，桌面连接不可用", { error: errorText(error) });
  }

  ctx.effect(() => ({
    async dispose() {
      stopped = true;
      for (const dispose of webDisposers.splice(0)) {
        try { dispose(); } catch { /* 已清理 */ }
      }
      try { pet?.stop(); } catch { /* 已退出 */ }
      try { channel?.dispose(); } catch { /* 已清理 */ }
      try { await expLog.flush(); } catch { /* 已刷新 */ }
      try { await bridge.close(); } catch { /* 已关闭 */ }
    },
  }));

  ctx.logger.info("鲸语· 桌宠宿主插件已就绪", {
    channel: channel ? CHANNEL_ID : null,
    hostBootId,
    port: bridge.port || null,
    activePersona: ctx.channels.supportsActivePersona === true,
    dataDir: DATA_DIR,
  });
}
