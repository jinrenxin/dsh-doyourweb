import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocket } from "ws";
import { parseRef } from "./protocol.js";

import { uplinkLimits, responseFits } from "../extension/remote-limits.js";

export { WEB_FRAME_LIMIT } from "../extension/remote-limits.js";
const WEB_DOWNLINK_LIMIT = 8 * 1024 * 1024;
const MAX_LINKS = 12;
const IDLE_MS = 65000;

class ExtensionStream extends EventEmitter {
  readyState = WebSocket.OPEN;
  #outbox = [];
  #wake;

  send(data) {
    if (this.readyState !== WebSocket.OPEN) throw new Error("Browser page link closed");
    if (Buffer.byteLength(data) > WEB_DOWNLINK_LIMIT || this.#outbox.length >= 16) {
      this.close(1009, "Browser page link frame limit exceeded");
      throw new Error("Browser page link frame limit exceeded");
    }
    this.#outbox.push(data);
    this.#wake?.();
  }

  close() {
    if (this.readyState !== WebSocket.OPEN) return;
    this.readyState = WebSocket.CLOSED;
    this.#outbox.length = 0;
    this.#wake?.();
    this.emit("close");
  }

  async *frames() {
    while (this.readyState === WebSocket.OPEN) {
      if (this.#outbox.length) yield { type: "frame", data: this.#outbox.shift() };
      else await new Promise(resolve => { this.#wake = resolve; });
    }
  }
}

/** Own the streams, their page-local keys, and the sessions offered remote references. */
export class BrowserWebLinks {
  #links = new Map();
  constructor(bridge) { this.bridge = bridge; }

  close() { for (const link of this.#links.values()) link.socket.close(); }

  async *connect(invocation, signal) {
    const peer = invocation?.peer;
    if (peer?.principal?.kind !== "owner" || peer.interactions !== "answer" || peer.signal?.aborted || !signal) {
      throw new Error("Open Browser Connect from a signed-in DSH Web page");
    }
    if (this.#links.size >= MAX_LINKS) throw new Error("Too many browser page connections");
    signal.throwIfAborted();
    const key = randomBytes(32).toString("hex");
    const limits = uplinkLimits(invocation.uplinkWindow);
    const scope = { profileId: `web-${randomBytes(24).toString("hex")}`, offered: new Map(), allowed: new Map(), ...limits };
    const socket = new ExtensionStream();
    this.#links.set(key, { scope, socket });
    const close = () => socket.close();
    signal.addEventListener("abort", close, { once: true });
    peer.signal?.addEventListener("abort", close, { once: true });
    socket.once("close", () => this.#links.delete(key));
    const timer = setTimeout(close, IDLE_MS);
    timer.unref();
    try {
      this.bridge.acceptExtension(socket, { webProfile: scope.profileId });
      void (async () => {
        for await (const frame of invocation.uplink()) {
          if (socket.readyState !== WebSocket.OPEN) break;
          if (typeof frame !== "string" || !responseFits(frame, limits.maxResponseBytes)) throw new Error("Invalid browser page frame");
          timer.refresh();
          socket.emit("message", frame);
        }
      })().catch(close).finally(close);
      yield { type: "ready", key, maxResponseBytes: limits.maxResponseBytes };
      yield* socket.frames();
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", close);
      peer.signal?.removeEventListener("abort", close);
      close();
    }
  }

  scope(key) {
    if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)) return undefined;
    return this.#links.get(key)?.scope;
  }

  list(query, key, sessionId) {
    const scope = this.scope(key);
    if (key && !scope) return { tabs: [], connected: false };
    const tabs = this.bridge.list(query, scope?.profileId);
    if (scope && typeof sessionId === "string" && /^[a-z0-9_-]{1,128}$/i.test(sessionId)) {
      const offered = scope.offered.get(sessionId) || new Set();
      for (const tab of tabs) offered.add(tab.ref);
      while (offered.size > 300) offered.delete(offered.values().next().value);
      if (!scope.offered.has(sessionId) && scope.offered.size >= 64) {
        const first = scope.offered.keys().next().value;
        scope.offered.delete(first);
        scope.allowed.delete(first);
      }
      scope.offered.set(sessionId, offered);
    }
    return { tabs, connected: !!scope || this.bridge.hasLocalProfiles() };
  }

  authorize(ref, sessionId) {
    const { profile } = parseRef(ref);
    for (const { scope } of this.#links.values()) {
      if (scope.profileId !== profile || !scope.offered.get(sessionId)?.has(ref)) continue;
      const allowed = scope.allowed.get(sessionId) || new Set();
      allowed.add(ref);
      while (allowed.size > 64) allowed.delete(allowed.values().next().value);
      scope.allowed.set(sessionId, allowed);
      return true;
    }
    return false;
  }

  allowed(sessionId) {
    return [...this.#links.values()].flatMap(({ scope }) => [...scope.allowed.get(sessionId) || []]);
  }
}

export const isWebRef = ref => /^dsh-browser:\/\/web-[a-f0-9]{48}\//i.test(ref);

/** Use the running Host's Cordis service class so the gateway supplies this.ctx.invocation. */
export async function registerWebLinkService(ctx, links) {
  const anchor = ctx.get?.("profileContext")?.installAnchor;
  if (typeof anchor !== "string" || !isAbsolute(anchor)) return;
  const { TypertRemoteService } = await import(pathToFileURL(createRequire(anchor).resolve("@deepseek-ai/dsh-typert-protocol")).href);
  class BrowserWebLinkService extends TypertRemoteService {
    constructor() { super(ctx, "doyourwebLink"); }
    connect(_request, signal) { return links.connect(this.ctx.invocation, signal); }
  }
  new BrowserWebLinkService();
}
