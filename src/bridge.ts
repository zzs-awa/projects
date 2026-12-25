/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.10 §3/§4：只绑 127.0.0.1 的本地 WebSocket、token/端口文件、握手与心跳。
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { dirname } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { WebSocketServer, type WebSocket } from "ws";

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT_START = 17893;
export const DEFAULT_PORT_END = 17900;

export interface BridgeLogger {
  info(message: string, extra?: unknown): void;
  warn(message: string, extra?: unknown): void;
  debug?(message: string, extra?: unknown): void;
  error?(message: string, extra?: unknown): void;
}

export interface BridgeOptions {
  dataDir: string;
  hostBootId: string;
  logger: BridgeLogger;
  portStart?: number;
  portEnd?: number;
  tokenFile?: string;
  portFile?: string;
  onReady?: () => void;
  onDisconnect?: () => void;
  onMessage?: (message: Record<string, unknown>) => void;
  /** 测试时可能直接注入 token，正式运行由 data/token 生成/复用。 */
  token?: string;
}

interface Connection {
  id: number;
  ws: WebSocket;
  ready: boolean;
  handshakeTimer?: ReturnType<typeof setTimeout>;
}

const execFileAsync = promisify(execFile);

async function restrictTokenFile(file: string, logger: BridgeLogger): Promise<void> {
  try {
    if (process.platform !== "win32") {
      await chmod(file, 0o600);
      return;
    }
    if (process.env.DAFEIYU_SKIP_ACL === "1") return;
    const user = process.env.USERDOMAIN && process.env.USERNAME
      ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}`
      : process.env.USERNAME;
    if (!user) return;
    // 只给当前用户读写：去掉继承，仅保留当前用户的读写权限。失败不阻断启动。
    await execFileAsync("icacls.exe", [file, "/inheritance:r", "/grant:r", `${user}:(R,W)`], {
      windowsHide: true, timeout: 5000,
    });
  } catch (error: any) {
    logger.warn("token 文件权限收紧失败", { error: error?.code ?? error?.message ?? String(error) });
  }
}

export async function ensureToken(file: string, logger: BridgeLogger): Promise<string> {
  await mkdir(dirname(file), { recursive: true });
  try {
    const raw = (await readFile(file, "utf8")).trim();
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
      await restrictTokenFile(file, logger);
      return raw;
    }
    if (raw) logger.warn("token 文件格式无效，重新生成");
  } catch (error: any) {
    if (error?.code !== "ENOENT") logger.warn("token 文件读取失败，重新生成", { error: error?.code ?? error?.message });
  }
  const token = randomBytes(32).toString("hex");
  await writeFile(file, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  await restrictTokenFile(file, logger);
  return token;
}

function tokenEquals(actual: unknown, expected: string): boolean {
  if (typeof actual !== "string") return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export class Bridge {
  readonly tokenFile: string;
  readonly portFile: string;
  readonly hostBootId: string;
  private readonly dataDir: string;
  private readonly logger: BridgeLogger;
  private readonly portStart: number;
  private readonly portEnd: number;
  private readonly onReady?: () => void;
  private readonly onDisconnect?: () => void;
  private readonly onMessage?: (message: Record<string, unknown>) => void;
  private readonly injectedToken?: string;
  private token = "";
  private server?: Server;
  private wss?: WebSocketServer;
  private current?: Connection;
  private connectionCounter = 0;
  private actualPort = 0;
  private closing = false;
  private started = false;

  constructor(options: BridgeOptions) {
    this.dataDir = options.dataDir;
    this.logger = options.logger;
    this.hostBootId = options.hostBootId;
    this.portStart = options.portStart ?? DEFAULT_PORT_START;
    this.portEnd = options.portEnd ?? DEFAULT_PORT_END;
    this.tokenFile = options.tokenFile ?? `${options.dataDir}/token`;
    this.portFile = options.portFile ?? `${options.dataDir}/port`;
    this.onReady = options.onReady;
    this.onDisconnect = options.onDisconnect;
    this.onMessage = options.onMessage;
    this.injectedToken = options.token;
  }

  get port(): number { return this.actualPort; }

  isReady(): boolean {
    return !!this.current?.ready && this.current.ws.readyState === 1;
  }

  async start(): Promise<{ port: number }> {
    if (this.started) return { port: this.actualPort };
    this.started = true;
    await mkdir(this.dataDir, { recursive: true });
    this.token = this.injectedToken ?? await ensureToken(this.tokenFile, this.logger);
    if (!/^[0-9a-f]{64}$/i.test(this.token)) throw Error("token 必须是 32 字节随机值的十六进制表示");

    let lastError: any;
    const start = Math.max(1, Math.min(this.portStart, this.portEnd));
    const end = Math.max(1, Math.max(this.portStart, this.portEnd));
    for (let port = start; port <= end; port++) {
      const server = createServer((_req, res) => {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not found");
      });
      const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
      server.on("upgrade", (req, socket, head) => {
        if (this.closing) { socket.destroy(); return; }
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (error: any) => { server.off("listening", onListening); reject(error); };
          const onListening = () => { server.off("error", onError); resolve(); };
          server.once("error", onError);
          server.once("listening", onListening);
          server.listen(port, "127.0.0.1");
        });
      } catch (error: any) {
        lastError = error;
        try { wss.close(); } catch { /* 未启动的 wss */ }
        try { server.close(); } catch { /* 未监听的 server */ }
        if (["EADDRINUSE", "EACCES", "EPERM"].includes(error?.code)) continue;
        throw error;
      }
      this.server = server;
      this.wss = wss;
      this.actualPort = port;
      wss.on("connection", (ws) => this.accept(ws));
      await writeFile(this.portFile, `${port}\n`, "utf8");
      this.logger.info("皮套桥已监听", { host: "127.0.0.1", port });
      return { port };
    }
    throw Error(`端口 ${start}-${end} 都不可用：${lastError?.code ?? lastError?.message ?? "bind 失败"}`);
  }

  private accept(ws: WebSocket): void {
    const connection: Connection = { id: ++this.connectionCounter, ws, ready: false };
    connection.handshakeTimer = setTimeout(() => {
      if (!connection.ready && ws.readyState === 1) this.reject(connection, "handshake_timeout");
    }, 10_000);
    connection.handshakeTimer.unref?.();

    ws.on("message", (data, isBinary) => {
      if (isBinary) { this.logger.warn("皮套发来二进制消息，已丢弃"); return; }
      const text = typeof data === "string" ? data : data.toString("utf8");
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let message: any;
        try { message = JSON.parse(trimmed); }
        catch { this.logger.warn("皮套消息不是合法 JSON，已丢弃"); continue; }
        if (!message || typeof message !== "object" || Array.isArray(message)) {
          this.logger.warn("皮套消息格式无效，已丢弃");
          continue;
        }
        this.receive(connection, message);
      }
    });
    ws.on("close", () => this.closed(connection));
    ws.on("error", () => { /* close 事件负责清理 */ });
  }

  private receive(connection: Connection, message: Record<string, unknown>): void {
    if (this.closing) return;
    if (!connection.ready) {
      if (message.type !== "hello") return;
      if (message.protocol !== PROTOCOL_VERSION || !tokenEquals(message.token, this.token)) {
        this.logger.warn("皮套握手失败", { protocol: message.protocol, auth: tokenEquals(message.token, this.token) });
        try { connection.ws.close(4001, "unauthorized"); } catch { /* 已断开 */ }
        return;
      }
      // 只保留一个当前皮套连接；新连接握手成功时替换旧连接。
      if (this.current && this.current !== connection) this.dropCurrent("replaced");
      connection.ready = true;
      if (connection.handshakeTimer) clearTimeout(connection.handshakeTimer);
      this.current = connection;
      this.sendRaw({ type: "ready", protocol: PROTOCOL_VERSION, hostBootId: this.hostBootId });
      this.logger.info("皮套已连接", { hostBootId: this.hostBootId });
      this.onReady?.();
      return;
    }
    if (connection !== this.current) return;
    if (message.type === "ping") {
      this.sendRaw({ type: "pong" });
      return;
    }
    if (message.type === "pong" || message.type === "hello") return;
    // 方案 v0.10 的 user/said、《完善与调整 v0.4》的 pet.touch / pet.history.req，
    // 以及 v0.13.0/v0.16.0 的轻互动、事实与能力占位消息。
    // pet.drop / pet.desktop.event 仅做白名单校验，当前不发送、不注册监听。
    if (
      message.type === "user" || message.type === "said" ||
      message.type === "pet.touch" || message.type === "pet.history.req" ||
      message.type === "pet.reaction" || message.type === "pet.event" ||
      message.type === "pet.life.state" ||
      message.type === "pet.capability.request" ||
      message.type === "pet.drop" || message.type === "pet.desktop.event"
    ) {
      this.onMessage?.(message);
      return;
    }
    // 不认识的 type 直接丢，不回错。
  }

  private reject(connection: Connection, reason: string): void {
    if (connection.ready) return;
    this.logger.warn("皮套握手超时", { reason });
    try { connection.ws.close(4000, reason); } catch { /* 已断开 */ }
  }

  private closed(connection: Connection): void {
    if (connection.handshakeTimer) clearTimeout(connection.handshakeTimer);
    if (this.current === connection) {
      this.current = undefined;
      this.logger.info("皮套已断开");
      this.onDisconnect?.();
    }
  }

  private dropCurrent(reason: string): void {
    const old = this.current;
    if (!old) return;
    this.current = undefined;
    this.logger.info("替换旧的皮套连接", { reason });
    try { old.ws.close(4002, "replaced"); } catch { /* 已断开 */ }
    this.onDisconnect?.();
  }

  private sendRaw(message: unknown): boolean {
    if (!this.current?.ready || this.current.ws.readyState !== 1) return false;
    try {
      this.current.ws.send(JSON.stringify(message));
      return true;
    } catch (error: any) {
      this.logger.warn("向皮套发送失败", { code: error?.code ?? error?.message ?? String(error) });
      return false;
    }
  }

  /** 发送一条已构造好的协议消息；连接未就绪或写失败返回 false。 */
  send(message: unknown): boolean {
    if (!this.isReady()) return false;
    return this.sendRaw(message);
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    const current = this.current;
    this.current = undefined;
    if (current?.handshakeTimer) clearTimeout(current.handshakeTimer);
    if (current) {
      try { current.ws.close(1001, "host_stopping"); } catch { /* 已断开 */ }
    }
    try { this.wss?.close(); } catch { /* 已关闭 */ }
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server!.close(() => resolve());
        // 已连接的 keep-alive 连接不应无限阻塞退出。
        setTimeout(() => { try { this.server?.closeAllConnections?.(); } catch { /* 忽略 */ } resolve(); }, 1500).unref?.();
      });
    }
    this.server = undefined;
    this.wss = undefined;
  }
}
