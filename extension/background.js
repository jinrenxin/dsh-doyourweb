import { config } from "./config.js";
import { bridgeProtocolRevision, pageOrigin, sessionWebUrl } from "./protocol.js";
import { LEGACY_WEB_FRAME_LIMIT, responseBudget, responseFits, responseOverflow } from "./remote-limits.js";

let socket;
let profile;
let browserSession;
let timer;
let retryTimer;
let ready;
let cleanup = Promise.resolve();
let retry = 1000;
let stopped = false;
let connectionMode = null;
let modeGeneration = 0;
let localProbe;
let localOffline = false;
let webError = "";
let openingWeb;
let inventoryTimer;
let availableTabs = 0;
let inventoryGeneration = 0;
let inventoryRead = Promise.resolve();
// Pairing state: the token is stored in browser storage, never in a shipped file,
// and is only accepted from the DSH setup page after the user compares its code.
let token = config.token || "";
let port = config.port || 43187;
let pairing;
let hostCompatibility;
const favicons = new Map();
const tabRevisions = new Map();
const popupBatches = new Map();
const attached = new Set();
const tabActivities = new Map();
let attachmentWrites = Promise.resolve();
const attaching = new Map();
function rememberAttachments() {
  const ownedTabs = [...attached];
  attachmentWrites = attachmentWrites.then(() => chrome.storage.session.set({ ownedTabs }));
  return attachmentWrites;
}
const popupRequests = new Map();
const browser = navigator.userAgent.includes("Edg/") ? "Edge" : "Chrome";
const WEB_PORT = "doyourweb-web-bridge-v1";
const WEB_COMMAND_LIMIT = 8 * 1024 * 1024;
const encoder = new TextEncoder();
const connected = () => !stopped && socket?.readyState === WebSocket.OPEN && (socket.web || socket.localAuthenticated && !pairing);
const displayVersion = () => chrome.runtime.getManifest().version_name || chrome.runtime.getManifest().version;

function send(message, connection = socket) {
  if (socket !== connection || connection?.readyState !== WebSocket.OPEN) return false;
  try { return connection.send(JSON.stringify(message)) !== false; }
  catch { return false; } // Disconnect can race a browser callback.
}

function popupRequest(connection, method, params, timeoutMs, timeout) {
  if (!connection || socket !== connection || connection.readyState !== WebSocket.OPEN) throw new Error("DSH 连接已断开");
  return new Promise(resolve => {
    const id = crypto.randomUUID();
    const deadline = setTimeout(() => finish({ error: timeout }), timeoutMs);
    const finish = result => { clearTimeout(deadline); popupRequests.delete(id); resolve(result); };
    popupRequests.set(id, finish);
    if (!send({ id, method, params }, connection)) finish({ error: "DSH 连接已断开或响应大小受限" });
  });
}
let fileAccess = false;
function remoteUrl(url, connection) {
  const parsed = sessionWebUrl(url, port);
  return !!parsed && parsed.origin !== connection.origin;
}

function supported(tab, connection = socket) {
  if (!tab || tab.incognito) return false;
  if (connection?.web) return tab.id !== connection.tabId && remoteUrl(tab.url, connection)
    && (!tab.pendingUrl || remoteUrl(tab.pendingUrl, connection));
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

async function inventory({ icons = true } = {}) {
  const connection = socket;
  if (!connected()) return;
  const published = inventoryRead.then(async () => {
    if (socket !== connection) return;
    const generation = ++inventoryGeneration;
    if (!connection.web) fileAccess = await chrome.extension.isAllowedFileSchemeAccess();
    const [allTabs, allWindows] = await Promise.all([chrome.tabs.query({}), connection.web ? [] : chrome.windows.getAll({ windowTypes: ["normal"] })]);
    let tabs = allTabs.filter(tab => supported(tab, connection));
    if (connection.web) tabs = tabs.filter(tab => tab.url.length <= 2048)
      .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0)).slice(0, 50);
    const windows = allWindows.filter(window => !window.incognito).map(window => ({ id: window.id }));
    if (socket !== connection) return;
    availableTabs = tabs.length;
    const liveKeys = new Set(tabs.map(faviconKey));
    for (const key of favicons.keys()) if (!liveKeys.has(key)) favicons.delete(key);
    const rows = tabs.map(tab => ({
      id: tab.id, title: connection.web ? tab.title?.slice(0, 384) : tab.title, url: tab.url, windowId: tab.windowId, active: tab.active,
      lastAccessed: tab.lastAccessed, incognito: false, discarded: tab.discarded === true,
      frozen: tab.frozen === true, status: tab.status, revision: tabRevisions.get(tab.id) || 0,
      favicon: connection.web ? undefined : favicons.get(faviconKey(tab))?.image,
    }));
    // Publish each metadata refresh before its caller can request an action on a new tab.
    const manifest = chrome.runtime.getManifest();
    const params = { profile, browserSession, browser, protocolRevision: bridgeProtocolRevision,
      extensionVersion: manifest.version, extensionVersionName: manifest.version_name, windows };
    const message = { method: "dsh.inventory", params: { ...params, tabs: rows } };
    // Keep recent tabs visible when metadata expands under JSON encoding.
    if (connection.web) {
      while (rows.length && !responseFits(JSON.stringify(message), connection.maxResponseBytes)) rows.pop();
      availableTabs = rows.length;
      connection.exposedTabs = new Set(rows.map(row => row.id));
    }
    if (!send(message, connection) && connection.web) {
      connection.exposedTabs.clear();
      availableTabs = 0;
    }
    return { generation, tabs, rows, params };
  });
  inventoryRead = published.catch(() => {});
  const metadata = await published;
  if (!icons || !metadata || connection.web) return;
  const { generation, tabs, rows, params } = metadata;
  const images = await Promise.all(tabs.map(cachedFavicon));
  if (socket !== connection || generation !== inventoryGeneration) return;
  if (images.some((image, index) => image !== rows[index].favicon)) {
    send({ method: "dsh.inventory", params: { ...params, tabs: rows.map((tab, index) => ({ ...tab, favicon: images[index] })) } }, connection);
  }
}

function scheduleInventory() {
  clearTimeout(inventoryTimer);
  inventoryTimer = setTimeout(() => void inventory().catch(console.warn), 150);
}

async function requestPageAction(type, tab) {
  if (!tab?.id || tab.incognito) throw new Error("请切换到普通浏览器窗口中的网页后再试");
  if (!connected()) throw new Error("请先连接 DSH");
  const connection = socket;
  if (connection.web && (!connection.exposedTabs.has(tab.id) || !supported(tab, connection))) throw new Error("此标签页不属于当前远程浏览器连接");
  if (type === "stop-operation") return popupRequest(connection, "dsh.activity.stop", { tabId: tab.id },
    3000, "未收到 DSH 的停止确认，请检查当前操作状态");

  if (tab.url?.startsWith("file:") && !await chrome.extension.isAllowedFileSchemeAccess()) {
    throw new Error("在浏览器扩展详情中开启“允许访问文件网址”后，再批注本地 HTML。");
  }
  if (!/^(https?|file):\/\//.test(tab.url || "") || /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore|microsoftedge\.microsoft\.com\/addons)(\/|$)/i.test(tab.url)) {
    throw new Error("浏览器设置、新标签页和扩展商店无法批注。请切换到普通网页或本地 HTML。");
  }
  await inventory({ icons: false });
  if (connection.web && !connection.exposedTabs.has(tab.id)) throw new Error("此标签页不属于当前远程浏览器连接");
  return popupRequest(connection, "dsh.annotation.start", { tabId: tab.id },
    20000, "DSH 尚未确认打开批注，请查看当前网页或稍后再试。");
}

async function command(message, connection) {
  const args = message.params || [];
  const target = args[0];
  let remoteTab;
  if (connection.web) {
    if (message.method === "dsh.openTab") throw new Error("Opening a new tab is available for locally paired browsers");
    if (message.method !== "chrome.debugger.detach") {
      const tabId = ["dsh.focus", "dsh.tabState"].includes(message.method) ? target : target?.tabId;
      if (!Number.isSafeInteger(tabId) || !connection.exposedTabs.has(tabId)) throw new Error("Tab is outside this DSH browser connection");
      remoteTab = await chrome.tabs.get(tabId);
      if (socket !== connection || !supported(remoteTab, connection)) throw new Error("Tab is outside this DSH browser connection");
    }
    if (message.method === "chrome.debugger.sendCommand") {
      const method = args[1];
      if (method === "DOM.setFileInputFiles" || /^(Browser|Page)\.setDownloadBehavior$/.test(method)
        || method === "Page.navigate" && !remoteUrl(args[2]?.url, connection)) {
        throw new Error("This action is available for locally paired browsers");
      }
    }
  }
  const debugTarget = connection.web && target && typeof target === "object"
    ? { tabId: target.tabId, ...(message.method === "chrome.debugger.sendCommand" && typeof target.sessionId === "string" ? { sessionId: target.sessionId } : {}) }
    : target;
  switch (message.method) {
    case "chrome.debugger.attach": {
      const tab = remoteTab ?? await chrome.tabs.get(target.tabId);
      if (!connection.web) fileAccess = await chrome.extension.isAllowedFileSchemeAccess();
      if (socket !== connection || !supported(tab, connection)) throw new Error("Use a regular web or local file tab; enable Allow access to file URLs in extension details for local pages");
      if (tab.discarded || tab.frozen || tab.status === "unloaded") throw new Error("This tab is asleep. Open it to wake it, then select it with @ again.");
      if (!attached.has(target.tabId)) {
        let pending = attaching.get(target.tabId);
        if (!pending) {
          pending = (async () => {
            await chrome.debugger.attach(debugTarget, "1.3");
            if (socket !== connection || stopped || connection.web && !connection.exposedTabs.has(target.tabId)) {
              await chrome.debugger.detach(debugTarget).catch(() => {});
              throw new Error("Browser bridge disconnected or the tab left its scope during attachment");
            }
            attached.add(target.tabId);
            await rememberAttachments();
            await chrome.action.setBadgeText({ tabId: target.tabId, text: "DSH" });
            await chrome.action.setBadgeBackgroundColor({ tabId: target.tabId, color: "#237841" });
          })().finally(() => attaching.delete(target.tabId));
          attaching.set(target.tabId, pending);
        }
        await pending;
      }
      return {};
    }
    case "chrome.debugger.detach":
      popupBatches.delete(target.tabId);
      if (attached.delete(target.tabId)) {
        await rememberAttachments();
        await chrome.debugger.detach(debugTarget).catch(() => {});
        await chrome.action.setBadgeText({ tabId: target.tabId, text: "" }).catch(() => {});
      }
      return {};
    case "chrome.debugger.sendCommand":
      if (!attached.has(target.tabId)) throw new Error("Tab is not attached");
      if (args[1] === "Input.dispatchMouseEvent" && args[2]?.type === "mousePressed"
        || args[1] === "Input.dispatchKeyEvent" && ["keyDown", "rawKeyDown"].includes(args[2]?.type)) {
        popupBatches.set(target.tabId, { started: Date.now(), children: new Map() });
      }
      return chrome.debugger.sendCommand(debugTarget, args[1], args[2]);
    case "dsh.collectPopups": {
      const batch = popupBatches.get(target);
      if (!batch || !attached.has(target)) return { ids: [], closed: 0 };
      const urls = args[1];
      if (batch.children.size < urls.length) await new Promise(resolve => {
        batch.ready = () => { if (batch.children.size >= urls.length) resolve(); };
        setTimeout(resolve, 250);
      });
      const source = await chrome.tabs.get(target);
      const ids = [];
      let closed = 0;
      const seen = new Set();
      for (const [id, child] of batch.children) {
        const tab = await chrome.tabs.get(id).catch(() => undefined);
        if (!tab || tab.openerTabId !== target || tab.windowId !== source.windowId || tab.incognito) continue;
        const url = tab.pendingUrl || tab.url;
        if (!sessionWebUrl(url, port) || !urls.includes(url)) continue;
        if (seen.has(url) && urls.filter(item => item === url).length > 1 && !child.activated
          && !tab.active && !tab.pinned && !tab.audible && !attached.has(id) && tab.status === "loading") {
          await chrome.tabs.remove(id);
          closed++;
        } else {
          seen.add(url);
          ids.push(id);
        }
      }
      popupBatches.delete(target);
      await inventory({ icons: false });
      return { ids, closed };
    }

    case "dsh.openTab": {
      const url = sessionWebUrl(args[1], port);
      if (!url) throw new Error("A regular HTTP/HTTPS URL without credentials is required");
      const window = await chrome.windows.get(target);
      if (window.incognito || window.type !== "normal") throw new Error("Select a normal browser window in DoYourWeb");
      if (socket !== connection || stopped) throw new Error("Browser extension disconnected");
      const tab = await chrome.tabs.create({ windowId: window.id, url: url.href, active: false });
      // Chrome can report only pendingUrl on creation. Publish the tab before
      // returning once a supported URL has been committed by the browser.
      if (!supported(tab)) {
        const load = new Promise((resolve, reject) => {
          const finish = callback => value => {
            clearTimeout(deadline);
            chrome.tabs.onUpdated.removeListener(updated);
            chrome.tabs.onRemoved.removeListener(removed);
            callback(value);
          };
          const complete = finish(resolve), fail = finish(reject);
          const committed = current => current.url && current.url !== "about:blank";
          const updated = (id, _changes, current) => { if (id === tab.id && committed(current)) complete(); };
          const removed = id => { if (id === tab.id) fail(new Error("The new browser tab was closed")); };
          const deadline = setTimeout(() => fail(new Error("The new tab did not become ready; it may still be open")), 10000);
          chrome.tabs.onUpdated.addListener(updated);
          chrome.tabs.onRemoved.addListener(removed);
          void chrome.tabs.get(tab.id).then(current => { if (committed(current)) complete(); }, fail);
        });
        await load;
      }
      await inventory({ icons: false });
      return { tabId: tab.id };
    }
    case "dsh.tabState": {
      const tab = remoteTab ?? await chrome.tabs.get(target).catch(() => undefined);
      if (!tab || tab.incognito || tab.pendingUrl) return {};
      return { title: tab.title, url: tab.url, windowId: tab.windowId, revision: tabRevisions.get(target) || 0 };
    }
    case "dsh.focus": {
      const tab = remoteTab ?? await chrome.tabs.get(target);
      if (socket !== connection || !supported(tab, connection)) throw new Error("Tab is unsupported");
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
  hostCompatibility = undefined;
  availableTabs = 0;
  const probe = localProbe;
  localProbe = undefined;
  probe?.abort();
  clearInterval(timer);
  clearTimeout(retryTimer);
  clearTimeout(inventoryTimer);
  inventoryRead = Promise.resolve();
  for (const finish of popupRequests.values()) finish({ error: "DSH 连接已断开" });
  connection?.close();
  const pendingAttachments = [...attaching.values()];
  const tabIds = [...attached];
  const badges = new Set([...tabIds, ...tabActivities.keys()]);
  attached.clear();
  tabActivities.clear();
  cleanup = cleanup.then(async () => {
    await Promise.allSettled(pendingAttachments);
    await rememberAttachments();
    await Promise.all(tabIds.map(tabId => chrome.debugger.detach({ tabId }).catch(() => {})));
    await Promise.all([...badges].map(tabId => chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {})));
  });
  void updateStatus();
  return cleanup;
}

async function updateStatus() {
  const online = connected();
  let title = stopped ? "已暂停" : "请选择本地或远程连接";
  if (!stopped && connectionMode === "local") {
    title = pairing ? `配对中 · ${pairing.code}` : online ? "本地已连接" : "等待本地 DSH";
  } else if (!stopped && connectionMode === "remote") {
    title = online ? "远程已连接" : socket?.web ? "正在连接远程 DSH" : "远程 · 未连接";
  }
  await chrome.action.setTitle({ title: `DSH DoYourWeb - ${title}` });
  // A badge holds about four characters; show the full code in the tooltip and popup.
  await chrome.action.setBadgeText({ text: pairing ? "PAIR" : connectionMode && !online && !stopped ? "OFF" : "" });
  await chrome.action.setBadgeBackgroundColor({ color: pairing ? "#b45309" : "#6b7280" });
}

function scheduleLocalRetry() {
  if (stopped || connectionMode !== "local" || localProbe || socket) return;
  clearTimeout(retryTimer);
  // Short pairing retries refresh expired codes without probing an offline host continuously.
  const cap = token || localOffline ? 30000 : 2500;
  retryTimer = setTimeout(reconnect, Math.min(retry, cap));
  retry = Math.min(cap, retry * 2);
}

async function connect() {
  await ready;
  await cleanup;
  if (stopped || connectionMode !== "local" || localProbe || socket) return;
  clearTimeout(retryTimer);
  const probe = new AbortController();
  localProbe = probe;
  const targetPort = port;
  let available = false;
  try {
    // Any HTTP response proves that the configured loopback port is listening.
    // Older hosts return 405 for HEAD. No response body or credentials are used.
    await fetch(`http://127.0.0.1:${targetPort}/setup`, {
      method: "HEAD", mode: "no-cors", cache: "no-store", credentials: "omit",
      referrerPolicy: "no-referrer", redirect: "manual",
      signal: AbortSignal.any([probe.signal, AbortSignal.timeout(1500)]),
    });
    available = true;
  } catch { /* An offline local bridge is an ordinary connection state. */ }
  if (localProbe !== probe) return;
  localProbe = undefined;
  if (stopped || connectionMode !== "local" || port !== targetPort) return;
  localOffline = !available;
  if (!available) return scheduleLocalRetry();
  // The WebSocket still performs the extension authentication.
  const protocols = token ? ["dsh-browser", token] : ["dsh-browser"];
  let connection;
  try { connection = new WebSocket(`ws://127.0.0.1:${targetPort}/extension`, protocols); }
  catch { localOffline = true; return scheduleLocalRetry(); }
  connection.localAuthenticated = !!token;
  socket = connection;
  connection.onopen = () => {
    if (socket !== connection) return connection.close();
    retry = 1000;
    localOffline = false;
    pairing = undefined;
    void updateStatus();
    if (connection.localAuthenticated) void inventory().catch(console.warn);
    timer = setInterval(() => send({ method: "dsh.ping" }, connection), 20000);
    if (connection.localAuthenticated) send({ method: "dsh.ping" }, connection);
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
    if (!connection.web && !connection.localAuthenticated) {
      if (message.method === "dsh.pairing" && typeof message.params?.code === "string") {
        pairing = message.params;
        void updateStatus();
      } else if (message.method === "dsh.paired" && typeof message.params?.token === "string" && message.params.token) {
        token = message.params.token;
        const pairedPort = message.params.port;
        if (Number.isSafeInteger(pairedPort) && pairedPort > 0 && pairedPort <= 65535) port = pairedPort;
        pairing = undefined;
        retry = 1000;
        await chrome.storage.local.set({ token, port });
        if (socket === connection) connection.close();
      }
      return;
    }
    if (message.method === "dsh.pong") {
      const version = typeof message.params?.version === "string" ? message.params.version.slice(0, 40) : "未知";
      hostCompatibility = { hostVersion: version, compatibilityWarning:
        message.params?.protocolRevision !== bridgeProtocolRevision ? "主机与扩展的协议修订不同或主机较旧，请同步更新。"
          : version !== displayVersion() ? "主机与扩展版本不同，请同步更新。" : "" };
      return;
    }
    if (message.method === "dsh.activity.state") {
      const params = message.params || {};
      if (Number.isSafeInteger(params.tabId) && (!connection.web || connection.exposedTabs.has(params.tabId))) {
        if (params.active) {
          tabActivities.set(params.tabId, {
            action: typeof params.action === "string" ? params.action : "正在操作页面",
            detail: typeof params.detail === "string" ? params.detail : "",
            stepIndex: Number.isSafeInteger(params.stepIndex) ? params.stepIndex : undefined,
            stepTotal: Number.isSafeInteger(params.stepTotal) ? params.stepTotal : undefined,
            progress: typeof params.progress === "number" && Number.isFinite(params.progress) ? params.progress : undefined,
            stoppable: params.stoppable === true,
          });
          void chrome.action.setBadgeText({ tabId: params.tabId, text: "ACT" }).catch(() => {});
          void chrome.action.setBadgeBackgroundColor({ tabId: params.tabId, color: "#325fc2" }).catch(() => {});
        } else {
          tabActivities.delete(params.tabId);
          void chrome.action.setBadgeText({ tabId: params.tabId, text: attached.has(params.tabId) ? "DSH" : "" }).catch(() => {});
          if (attached.has(params.tabId)) void chrome.action.setBadgeBackgroundColor({ tabId: params.tabId, color: "#237841" }).catch(() => {});
        }
      }
      return;
    }
    if (typeof message.id === "string" && !message.method) {
      const result = message.error ? { error: message.error } : message.result;
      const finish = popupRequests.get(message.id);
      if (finish) finish(result);
      return;
    }
    if (!Number.isSafeInteger(message.id)) return;
    const diagnostic = phase => { if (message.diagnostics === true) send({ method: "dsh.diagnostic",
      params: { id: message.id, phase, version: displayVersion() } }, connection); };
    diagnostic("extension_receive");
    // finally also reports API rejection; raw errors stay in the existing command response only.
    let result;
    try { result = await command(message, connection); }
    finally { diagnostic("api_settle"); }
    diagnostic("extension_response");
    send({ id: message.id, result: result ?? {} }, connection);
  } catch (error) { if (Number.isSafeInteger(message?.id)) send({ id: message.id, error: error.message }, connection); }
}

async function connectWeb({ tabId, origin }) {
  if (stopped || connectionMode !== "remote") throw new Error("请先启用远程模式");
  const generation = modeGeneration;
  if (openingWeb === generation || socket?.web) throw new Error("远程连接已打开或正在连接");
  openingWeb = generation;
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (modeGeneration !== generation) return;
    if (!tab || tab.id !== tabId || tab.incognito || tab.pendingUrl || !origin || pageOrigin(tab.url) !== origin) {
      throw new Error("当前页签已变化，请在 DSH Web 页面打开扩展重试");
    }
    const [injected] = await chrome.scripting.executeScript({ target: { tabId }, files: ["web-bridge.js"] });
    if (modeGeneration !== generation) return;
    if (!injected?.documentId || injected.frameId !== 0 || injected.result !== origin) {
      throw new Error("DSH Web 页面已变化，请重新连接");
    }
    await cleanup;
    if (modeGeneration !== generation) return;
    const channel = chrome.tabs.connect(tabId, { name: WEB_PORT, documentId: injected.documentId });
    webError = "";
    const connection = {
      web: true, tabId, origin, readyState: WebSocket.CONNECTING, maxResponseBytes: LEGACY_WEB_FRAME_LIMIT, exposedTabs: new Set(),
      send(data) {
        const frame = responseFits(data, this.maxResponseBytes) ? data : responseOverflow(data);
        if (!frame || !responseFits(frame, this.maxResponseBytes)) return false;
        channel.postMessage({ type: "frame", data: frame });
        return true;
      },
      close() {
        this.readyState = WebSocket.CLOSED;
        clearTimeout(deadline);
        try { channel.postMessage({ type: "close" }); } catch { /* Document left. */ }
        try { channel.disconnect(); } catch { /* Port already closed. */ }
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
        send({ method: "dsh.ping" }, connection);
        timer = setInterval(() => send({ method: "dsh.ping" }, connection), 18000);
      } else if (connection.readyState === WebSocket.OPEN && message?.type === "frame" && typeof message.data === "string"
        && message.data.length <= WEB_COMMAND_LIMIT && encoder.encode(message.data).length <= WEB_COMMAND_LIMIT) {
        void receive(message.data, connection).catch(console.warn);
      }
    });
    await updateStatus();
  } finally { if (openingWeb === generation) openingWeb = undefined; }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (attached.has(source.tabId) && (!socket?.web || socket.exposedTabs.has(source.tabId))) {
    send({ method: "chrome.debugger.onEvent", params: [source, method, params] });
  }
});
chrome.debugger.onDetach.addListener((source, reason) => {
  popupBatches.delete(source.tabId);
  const controlled = attached.delete(source.tabId);
  tabActivities.delete(source.tabId);
  if (controlled) void rememberAttachments().catch(console.warn);
  void chrome.action.setBadgeText({ tabId: source.tabId, text: "" }).catch(() => {});
  if (controlled) send({ method: "chrome.debugger.onDetach", params: [source, reason] });
});
chrome.tabs.onUpdated.addListener((tabId, change = {}, tab) => {
  if (change.status === "loading" || change.url) tabRevisions.set(tabId, (tabRevisions.get(tabId) || 0) + 1);
  const connection = socket;
  if (connection?.web && tab && !supported(tab, connection)) {
    connection.exposedTabs.delete(tabId);
    tabActivities.delete(tabId);
    void chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
  }
  scheduleInventory();
});
chrome.tabs.onCreated.addListener(tab => {
  for (const [opener, batch] of popupBatches) {
    if (Date.now() - batch.started >= 3000) popupBatches.delete(opener);
    else if (tab.openerTabId === opener || tab.openerTabId === undefined) {
      batch.children.set(tab.id, { activated: tab.active });
      batch.ready?.();
    }
  }
  scheduleInventory();
});
chrome.tabs.onRemoved.addListener(tabId => { popupBatches.delete(tabId); tabRevisions.delete(tabId); tabActivities.delete(tabId); scheduleInventory(); });
chrome.tabs.onActivated.addListener(({ tabId }) => {
  for (const batch of popupBatches.values()) {
    const child = batch.children.get(tabId);
    if (child) child.activated = true;
  }
  scheduleInventory();
});
chrome.tabs.onRemoved.addListener(tabId => {
  socket?.exposedTabs?.delete(tabId);
  if (socket?.web && socket.tabId === tabId) { webError = "DSH Web 页面已断开"; void disconnect().catch(console.warn); }
  popupBatches.delete(tabId); tabRevisions.delete(tabId); tabActivities.delete(tabId); scheduleInventory();
});

chrome.tabs.onAttached.addListener(scheduleInventory);
chrome.tabs.onDetached.addListener(scheduleInventory);
chrome.windows.onCreated.addListener(scheduleInventory);
chrome.windows.onRemoved.addListener(scheduleInventory);
const reconnect = () => { void connect().catch(console.warn); };
chrome.runtime.onStartup.addListener(reconnect);
chrome.runtime.onInstalled.addListener(() => { retry = 1000; reconnect(); });
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === "reconnect") reconnect(); });
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (_sender.id !== chrome.runtime.id || _sender.url !== chrome.runtime.getURL("popup.html")) return;
  if (!["status", "toggle", "set-mode", "unpair", "port", "annotate", "stop-operation", "connect-web", "disconnect-web"].includes(message?.type)) return;
  void (async () => {
    await ready;
    if (message.type === "set-mode" || message.type === "toggle") {
      const next = message.type === "set-mode" ? message.mode : connectionMode || (message.stopped === true ? null : "local");
      if (next !== null && next !== "local" && next !== "remote") throw new Error("请选择本地或远程模式");
      const paused = message.type === "toggle" && message.stopped === true;
      if (connectionMode !== next || stopped !== paused) {
        const generation = ++modeGeneration;
        connectionMode = next;
        stopped = paused;
        localOffline = false;
        retry = 1000;
        webError = "";
        const closing = disconnect();
        await chrome.storage.local.set({ connectionMode, stopped });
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
    if (message.type === "annotate" || message.type === "stop-operation") {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      respond(await requestPageAction(message.type, tab));
      return;
    }
    if (message.type === "status") {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
      const currentActivity = activeTab?.id ? tabActivities.get(activeTab.id) : undefined;
      const online = connected();
      respond({ connected: online, availableTabs, controlledTabs: attached.size, activeOperations: tabActivities.size,
        connectionMode, webOrigin: socket?.web ? socket.origin : undefined, webError, localOffline,
        ...(socket?.web ? { currentPageAvailable: socket.exposedTabs.has(activeTab?.id) && supported(activeTab, socket) } : {}),
        ...(currentActivity ? { currentActivity } : {}),
        stopped, paired: !!token,
        extensionVersion: displayVersion(),
        ...(online ? hostCompatibility : {}),
        pairing: pairing === undefined ? undefined : { code: pairing.code, expiresAt: pairing.expiresAt }, port });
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
  const stored = await chrome.storage.local.get(["profile", "stopped", "connectionMode", "token", "port"]);
  profile = stored.profile || crypto.randomUUID();
  // Session storage survives worker suspension, but never a full browser restart.
  const session = await chrome.storage.session.get(["browserSession", "ownedTabs"]);
  browserSession = session.browserSession || crypto.randomUUID();
  await chrome.storage.session.set({ browserSession });
  // A worker restart loses its relay and event consumers. Release only sessions
  // this extension recorded AND still owns; attached alone includes DevTools and
  // other extensions. sendCommand fails when this extension has no session.
  const targets = await chrome.debugger.getTargets();
  const previouslyOwned = new Set(Array.isArray(session.ownedTabs) ? session.ownedTabs.filter(Number.isSafeInteger) : []);
  for (const target of targets) {
    if (!target.attached || !previouslyOwned.has(target.tabId)) continue;
    const ours = await chrome.debugger.sendCommand({ tabId: target.tabId }, "Target.getTargetInfo").then(() => true, () => false);
    if (ours) await chrome.debugger.detach({ tabId: target.tabId });
    await chrome.action.setBadgeText({ tabId: target.tabId, text: "" });
  }
  await rememberAttachments();
  stopped = stored.stopped === true;
  connectionMode = ["local", "remote"].includes(stored.connectionMode) ? stored.connectionMode : null;
  token = stored.token || config.token || "";
  port = stored.port || config.port || 43187;
  await chrome.storage.local.set({ profile });
  if (!await chrome.alarms.get("reconnect")) await chrome.alarms.create("reconnect", { periodInMinutes: 0.5 });
  await updateStatus();
})();
reconnect();
