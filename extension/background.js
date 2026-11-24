import { config } from "./config.js";
import { LEGACY_WEB_FRAME_LIMIT, responseBudget, responseFits, responseOverflow } from "./remote-limits.js";

let socket;
let profile;
let browserSession;
let timer;
let retryTimer;
let ready;
let cleanup = Promise.resolve();
let retry = 1000;
let localProbe;
let localOffline = false;
let connectionMode = null;
let modeGeneration = 0;
let inventoryTimer;
let availableTabs = 0;
let inventoryGeneration = 0;
// Pairing state: the token is stored in browser storage, never in a shipped file,
// and is only accepted from the DSH setup page after the user compares its code.
let token = config.token || "";
let port = config.port || 43187;
let pairing;
const favicons = new Map();
const attached = new Set();
const browser = navigator.userAgent.includes("Edg/") ? "Edge" : "Chrome";
const WEB_PORT = "doyourweb-web-bridge-v1";
const WEB_COMMAND_LIMIT = 8 * 1024 * 1024;
const encoder = new TextEncoder();
const connected = () => (socket?.web ? socket.readyState === WebSocket.OPEN : !!token && socket?.readyState === WebSocket.OPEN && !pairing);
let webError = "";
let openingWeb;

function pageOrigin(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" || parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) return parsed.origin;
  } catch { /* No usable page origin. */ }
  return undefined;
}

function send(message, connection = socket) {
  if (socket !== connection || connection?.readyState !== WebSocket.OPEN) return;
  try { connection.send(JSON.stringify(message)); } catch { /* Disconnect can race a browser callback. */ }
}
let fileAccess = false;
function supported(tab, connection = socket) {
  if (tab.incognito) return false;
  if (connection?.web) {
    if (tab.id === connection.tabId || !/^https?:\/\//.test(tab.url || "")) return false;
    return new URL(tab.url).origin !== connection.origin;
  }
  return /^https?:\/\//.test(tab.url || "") || (fileAccess && /^file:\/\//.test(tab.url || ""));
}

function faviconKey(tab) { return `${tab.url}\n${tab.favIconUrl || ""}`; }

async function cachedFavicon(tab) {
  const key = faviconKey(tab);
  if (favicons.has(key)) return favicons.get(key).pending;
  const entry = {};
  entry.pending = (async () => {
    try {
      const url = new URL(chrome.runtime.getURL("_favicon/"));
      url.searchParams.set("pageUrl", tab.url);
      url.searchParams.set("size", "16");
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (!response.ok) return;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > 8192) return;
      // Chromium's cached favicon endpoint can omit Content-Type.
      if ([137, 80, 78, 71, 13, 10, 26, 10].some((byte, index) => bytes[index] !== byte)) return;
      entry.image = `data:image/png;base64,${btoa(String.fromCharCode(...bytes))}`;
      return entry.image;
    } catch { /* Sites without a cached favicon use the DSH globe icon. */ }
  })();
  favicons.set(key, entry);
  return entry.pending;
}

async function inventory() {
  const connection = socket;
  if (!connected()) return;
  const generation = ++inventoryGeneration;
  fileAccess = await chrome.extension.isAllowedFileSchemeAccess();
  let tabs = (await chrome.tabs.query({})).filter(tab => supported(tab, connection));
  if (connection.web) tabs = tabs.filter(tab => tab.url.length <= 2048)
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0)).slice(0, 50);
  if (socket !== connection || generation !== inventoryGeneration) return;
  availableTabs = tabs.length;
  const liveKeys = new Set(tabs.map(faviconKey));
  for (const key of favicons.keys()) if (!liveKeys.has(key)) favicons.delete(key);
  const rows = tabs.map(tab => ({
    id: tab.id, title: connection.web ? tab.title?.slice(0, 384) : tab.title, url: tab.url, windowId: tab.windowId, active: tab.active,
    lastAccessed: tab.lastAccessed, incognito: false, favicon: connection.web ? undefined : favicons.get(faviconKey(tab))?.image,
  }));
  // Publish metadata immediately; local icon reads must not delay tab discovery.
  send({ method: "dsh.inventory", params: { profile, browserSession, browser, tabs: rows } }, connection);
  if (connection.web) return;
  const images = await Promise.all(tabs.map(cachedFavicon));
  if (socket !== connection || generation !== inventoryGeneration) return;
  if (images.some((image, index) => image !== rows[index].favicon)) {
    send({ method: "dsh.inventory", params: { profile, browserSession, browser,
      tabs: rows.map((tab, index) => ({ ...tab, favicon: images[index] })) } }, connection);
  }
}

function scheduleInventory() {
  clearTimeout(inventoryTimer);
  inventoryTimer = setTimeout(() => void inventory().catch(console.warn), 150);
}

async function command(message, connection) {
  const args = message.params || [];
  const target = args[0];
  if (connection.web && message.method !== "chrome.debugger.detach") {
    const tab = await chrome.tabs.get(message.method === "dsh.focus" ? target : target?.tabId);
    if (connection !== socket || !supported(tab, connection)) throw new Error("Tab is outside this DSH browser connection");
    if (message.method === "chrome.debugger.sendCommand") {
      const method = args[1];
      if (method === "DOM.setFileInputFiles" || /^(Browser|Page)\.setDownloadBehavior$/.test(method)
        || method === "Page.navigate" && !/^https?:\/\//i.test(args[2]?.url || "")) {
        throw new Error("This action is available for locally paired browsers");
      }
    }
  }
  switch (message.method) {
    case "chrome.debugger.attach": {
      const tab = await chrome.tabs.get(target.tabId);
      fileAccess = await chrome.extension.isAllowedFileSchemeAccess();
      if (!supported(tab)) throw new Error("Use a regular web or local file tab; enable Allow access to file URLs in extension details for local pages");
      if (!attached.has(target.tabId)) {
        await chrome.debugger.attach(target, "1.3");
        if (socket !== connection) {
          await chrome.debugger.detach(target).catch(() => {});
          throw new Error("Browser bridge disconnected during attachment");
        }
        attached.add(target.tabId);
        await chrome.action.setBadgeText({ tabId: target.tabId, text: "DSH" });
        await chrome.action.setBadgeBackgroundColor({ tabId: target.tabId, color: "#237841" });
      }
      return {};
    }
    case "chrome.debugger.detach":
      if (attached.delete(target.tabId)) {
        await chrome.debugger.detach(target).catch(() => {});
        await chrome.action.setBadgeText({ tabId: target.tabId, text: "" }).catch(() => {});
      }
      return {};
    case "chrome.debugger.sendCommand":
      if (!attached.has(target.tabId)) throw new Error("Tab is not attached");
      return chrome.debugger.sendCommand(target, args[1], args[2]);
    case "dsh.focus": {
      const tab = await chrome.tabs.get(target);
      if (!supported(tab)) throw new Error("Tab is unsupported");
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return {};
    }
    default: throw new Error("Unsupported browser bridge command");
  }
}

function disconnect() {
  const connection = socket;
  socket = undefined;
  pairing = undefined;
  availableTabs = 0;
  clearInterval(timer);
  clearTimeout(retryTimer);
  clearTimeout(inventoryTimer);
  const probe = localProbe;
  localProbe = undefined;
  probe?.abort();
  connection?.close();
  const tabIds = [...attached];
  attached.clear();
  cleanup = cleanup.then(() => Promise.all(tabIds.map(async tabId => {
    await chrome.debugger.detach({ tabId }).catch(() => {});
    await chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
  })));
  void updateStatus();
  return cleanup;
}

async function updateStatus() {
  const online = connected();
  let title = "请选择本地或远程连接";
  if (connectionMode === "local") {
    title = pairing ? `配对中 · ${pairing.code}` : online ? "本地已连接" : "等待本地 DSH";
  } else if (connectionMode === "remote") {
    title = online ? "远程已连接" : socket?.web ? "正在连接远程 DSH" : "远程 · 未连接";
  }
  await chrome.action.setTitle({ title: `DSH DoYourWeb - ${title}` });
  await chrome.action.setBadgeText({ text: pairing ? pairing.code : connectionMode && !online ? "OFF" : "" });
  await chrome.action.setBadgeBackgroundColor({ color: pairing ? "#b45309" : "#6b7280" });
}

function scheduleLocalRetry() {
  if (connectionMode !== "local" || localProbe || socket) return;
  clearTimeout(retryTimer);
  retryTimer = setTimeout(reconnect, retry);
  retry = Math.min(30000, retry * 2);
}

async function connect() {
  await ready;
  await cleanup;
  if (connectionMode !== "local" || localProbe || socket) return;
  clearTimeout(retryTimer);
  const probe = new AbortController();
  localProbe = probe;
  const targetPort = port;
  let available = false;
  try {
    // Any HTTP response proves that the port is listening. Older hosts return
    // 405 for HEAD. This check deliberately reads no response body or credentials.
    await fetch(`http://127.0.0.1:${targetPort}/setup`, {
      method: "HEAD", mode: "no-cors", cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer",
      signal: AbortSignal.any([probe.signal, AbortSignal.timeout(1500)]),
    });
    available = true;
  } catch { /* An offline local bridge is an ordinary connection state. */ }
  if (localProbe !== probe) return;
  localProbe = undefined;
  if (connectionMode !== "local" || port !== targetPort) return;
  localOffline = !available;
  if (!available) {
    scheduleLocalRetry();
    return;
  }
  // The WebSocket still performs the original extension authentication.
  const protocols = token ? ["dsh-browser", token] : ["dsh-browser"];
  let connection;
  try { connection = new WebSocket(`ws://127.0.0.1:${targetPort}/extension`, protocols); }
  catch {
    localOffline = true;
    scheduleLocalRetry();
    return;
  }
  socket = connection;
  connection.onopen = () => {
    if (socket !== connection) return connection.close();
    retry = 1000;
    localOffline = false;
    pairing = undefined;
    void updateStatus();
    if (token) void inventory().catch(console.warn);
    timer = setInterval(() => send({ method: "dsh.ping" }, connection), 20000);
  };
  connection.onmessage = event => receive(event.data, connection);
  connection.onerror = () => { if (socket === connection) localOffline = true; };
  connection.onclose = async () => {
    if (socket !== connection) return;
    await disconnect();
    scheduleLocalRetry();
  };
}

async function receive(data, connection) {
    if (socket !== connection) return;
    let message;
    try {
      message = JSON.parse(data);
      if (!connection.web && message.method === "dsh.pairing") {
        pairing = message.params;
        void updateStatus();
        return;
      }
      if (!connection.web && message.method === "dsh.paired") {
        token = message.params.token;
        port = message.params.port || port;
        pairing = undefined;
        retry = 1000;
        await chrome.storage.local.set({ token, port });
        if (socket !== connection || connectionMode !== "local") return;
        void updateStatus();
        connection.close();
        return;
      }
      if (!Number.isSafeInteger(message.id)) return;
      const diagnostic = phase => { if (message.diagnostics === true) send({ method: "dsh.diagnostic",
        params: { id: message.id, phase, version: chrome.runtime.getManifest().version } }, connection); };
      diagnostic("extension_receive");
      // finally also reports API rejection; raw errors stay in the existing command response only.
      let result;
      try { result = await command(message, connection); }
      finally { diagnostic("api_settle"); }
      diagnostic("extension_response");
      send({ id: message.id, result: result ?? {} }, connection);
    } catch (error) { if (message?.id) send({ id: message.id, error: error.message }, connection); }
}

async function connectWeb({ tabId, origin }) {
  if (connectionMode !== "remote") throw new Error("请先选择远程模式");
  const generation = modeGeneration;
  if (openingWeb === generation || socket?.web) throw new Error("远程连接已打开或正在连接");
  openingWeb = generation;
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (modeGeneration !== generation) return;
    if (!tab || tab.id !== tabId || tab.incognito || !origin || pageOrigin(tab.url) !== origin) {
      throw new Error("当前页签已变化，请在 DSH Web 页面打开扩展重试");
    }
    const [injected] = await chrome.scripting.executeScript({ target: { tabId }, files: ["web-bridge.js"] });
    if (modeGeneration !== generation) return;
    if (!injected?.documentId || injected.frameId !== 0 || injected.result !== origin) {
      throw new Error("DSH Web 页面已变化，请重新连接");
    }
    const channel = chrome.tabs.connect(tabId, { name: WEB_PORT, documentId: injected.documentId });
    const previous = disconnect();
    webError = "";
    const connection = {
      web: true, tabId, origin, readyState: WebSocket.CONNECTING, maxResponseBytes: LEGACY_WEB_FRAME_LIMIT,
      send(data) {
        const frame = responseFits(data, this.maxResponseBytes) ? data : responseOverflow(data);
        if (frame && responseFits(frame, this.maxResponseBytes)) channel.postMessage({ type: "frame", data: frame });
      },
      close() {
        this.readyState = WebSocket.CLOSED;
        clearTimeout(deadline);
        try { channel.postMessage({ type: "close" }); } catch { /* Document left. */ }
        channel.disconnect();
      },
    };
    socket = connection;
    const closeWeb = reason => {
      if (socket !== connection) return;
      webError = reason;
      void disconnect().catch(console.warn);
    };
    const deadline = setTimeout(() => closeWeb("当前页面没有响应，请确认它是已打开的 DSH Web"), 12000);
    channel.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      closeWeb("DSH Web 页面已断开");
    });
    channel.onMessage.addListener(message => {
      if (socket !== connection) return;
      if (message?.type === "close") return closeWeb(String(message.reason || "DSH Web 页面已断开").slice(0, 240));
      if (message?.type === "ready" && connection.readyState === WebSocket.CONNECTING) {
        connection.maxResponseBytes = responseBudget(message.maxResponseBytes);
        clearTimeout(deadline);
        connection.readyState = WebSocket.OPEN;
        void updateStatus();
        void inventory().catch(console.warn);
        timer = setInterval(() => send({ method: "dsh.ping" }, connection), 18000);
      } else if (connection.readyState === WebSocket.OPEN && message?.type === "frame" && typeof message.data === "string"
        && encoder.encode(message.data).length <= WEB_COMMAND_LIMIT) {
        void previous.then(() => receive(message.data, connection));
      }
    });
    await updateStatus();
  } finally { if (openingWeb === generation) openingWeb = undefined; }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (attached.has(source.tabId)) send({ method: "chrome.debugger.onEvent", params: [source, method, params] });
});
chrome.debugger.onDetach.addListener((source, reason) => {
  const controlled = attached.delete(source.tabId);
  void chrome.action.setBadgeText({ tabId: source.tabId, text: "" }).catch(() => {});
  if (controlled) send({ method: "chrome.debugger.onDetach", params: [source, reason] });
});
chrome.tabs.onUpdated.addListener(scheduleInventory);
chrome.tabs.onCreated.addListener(scheduleInventory);
chrome.tabs.onRemoved.addListener(scheduleInventory);
chrome.tabs.onActivated.addListener(scheduleInventory);
const reconnect = () => { void connect().catch(console.warn); };
chrome.runtime.onStartup.addListener(reconnect);
chrome.runtime.onInstalled.addListener(reconnect);
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === "reconnect") reconnect(); });
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (_sender.id !== chrome.runtime.id || (_sender.url && _sender.url !== chrome.runtime.getURL("popup.html"))) return;
  if (!["status", "set-mode", "unpair", "port", "annotate", "connect-web", "disconnect-web"].includes(message.type)) return;
  void (async () => {
    await ready;
    if (message.type === "set-mode") {
      const next = message.mode;
      if (next !== null && next !== "local" && next !== "remote") throw new Error("请选择本地或远程模式");
      if (connectionMode !== next) {
        const generation = ++modeGeneration;
        connectionMode = next;
        localOffline = false;
        retry = 1000;
        webError = "";
        const closing = disconnect();
        await chrome.storage.local.set({ connectionMode });
        await closing;
        if (modeGeneration === generation) await connect();
      }
      respond({ ok: true });
      return;
    }
    if (message.type === "connect-web") {
      await connectWeb(message);
      respond({ ok: true });
      return;
    }
    if (message.type === "disconnect-web") {
      if (connectionMode !== "remote") throw new Error("请先选择远程模式");
      modeGeneration++;
      webError = "";
      if (socket?.web) await disconnect();
      respond({ ok: true });
      return;
    }
    if (message.type === "annotate") {
      if (!connected()) throw new Error("请先连接 DSH");
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      fileAccess = await chrome.extension.isAllowedFileSchemeAccess();
      if (!tab || !supported(tab)) throw new Error("请选择网页或本地 HTML；本地页面需在扩展详情中开启“允许访问文件网址”");
      send({ method: "dsh.annotation.start", params: { tabId: tab.id } }); respond({ ok: true }); return;
    }
    if (message.type === "status") {
      respond({ connected: connected(),
        webOrigin: socket?.web ? socket.origin : undefined, webError, localOffline,
        availableTabs, controlledTabs: attached.size, connectionMode, paired: !!token,
        pairing: pairing === undefined ? undefined : { code: pairing.code, expiresAt: pairing.expiresAt },
        port });
      return;
    }
    if (message.type === "unpair") {
      if (connectionMode !== "local") throw new Error("请先选择本地模式");
      token = "";
      pairing = undefined;
      const closing = disconnect();
      await chrome.storage.local.remove(["token"]);
      await closing;
      await connect();
      await updateStatus();
      respond({ ok: true });
      return;
    }
    if (message.type === "port") {
      if (connectionMode !== "local") throw new Error("请先选择本地模式");
      const next = Number(message.port);
      if (!Number.isSafeInteger(next) || next < 1 || next > 65535) throw new Error("端口必须是 1-65535 之间的整数");
      port = next;
      localOffline = false;
      retry = 1000;
      const closing = disconnect();
      await chrome.storage.local.set({ port });
      await closing;
      await connect();
      respond({ ok: true });
      return;
    }
  })().catch(error => respond({ error: error.message }));
  return true;
});

// MV3 service workers register listeners synchronously and cannot use top-level await.
ready = (async () => {
  const stored = await chrome.storage.local.get(["profile", "connectionMode", "token", "port"]);
  profile = stored.profile || crypto.randomUUID();
  // Session storage survives worker suspension, but never a full browser restart.
  const session = await chrome.storage.session.get(["browserSession"]);
  browserSession = session.browserSession || crypto.randomUUID();
  await chrome.storage.session.set({ browserSession });
  connectionMode = ["local", "remote"].includes(stored.connectionMode) ? stored.connectionMode : null;
  token = stored.token || config.token || "";
  port = stored.port || config.port || 43187;
  await chrome.storage.local.set({ profile });
  await chrome.alarms.create("reconnect", { periodInMinutes: 0.5 });
  await updateStatus();
})();
reconnect();
