import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { build } from "esbuild";

/** The shipped template: no token, so the extension asks DSH to pair. */
const pairingBundle = await build({ entryPoints: ["extension/background.js"], bundle: true,
  write: false, platform: "browser", format: "iife", plugins: [{ name: "test-unpaired",
    setup(build) {
      build.onLoad({ filter: /[/\\]config\.js$/ }, () => ({
        contents: 'export const config = { port: 43188, token: "" };', loader: "js",
      }));
    },
  }] });
/** A token baked in by hand, which shipped configs before 0.1.3 carried. */
const bundle = await build({ entryPoints: ["extension/background.js"], bundle: true,
  write: false, platform: "browser", format: "iife", plugins: [{ name: "test-paired",
    setup(build) {
      build.onLoad({ filter: /[/\\]config\.js$/ }, () => ({
        contents: 'export const config = { port: 43188, token: "test-token" };', loader: "js",
      }));
    },
  }] });

function event() {
  const listeners = [];
  return { listeners, addListener: fn => listeners.push(fn),
    fire: (...args) => listeners.map(fn => fn(...args)) };
}

const flush = () => new Promise(resolve => setImmediate(resolve));
let uuidSequence = 0;

function worker(stored = {}, tabs = [], code = bundle.outputFiles[0].text, session = {}, probe = async () => {}) {
  let load;
  const pagePorts = [];
  const sockets = [], timers = new Map(), detached = [], fetched = [], badges = [], probes = [];
  let sequence = 0;
  class Socket {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSED = 3;
    constructor(url, protocols) { this.url = url; this.protocols = protocols; this.readyState = 0; this.messages = []; sockets.push(this); }
    open() { this.readyState = 1; this.onopen?.(); }
    send(value) { this.messages.push(JSON.parse(value)); }
    close() { this.readyState = 3; return this.onclose?.(); }
  }
  const noop = async () => {};
  const chrome = {
    extension: { isAllowedFileSchemeAccess: async () => stored.fileAccess === true },
    tabs: { query: async () => tabs, get: async id => tabs.find(tab => tab.id === id),
      connect(tabId, options) {
        const channel = { tabId, options, onDisconnect: event(), onMessage: event(), sent: [], closed: false,
          postMessage(message) { this.sent.push(message); }, disconnect() { this.closed = true; } };
        pagePorts.push(channel);
        return channel;
      },
      onUpdated: event(), onCreated: event(), onRemoved: event(), onActivated: event() },
    scripting: { executeScript: async () => [{ documentId: "doc", frameId: 0, result: "https://dsh.example" }] },
    debugger: { onEvent: event(), onDetach: event(), attach: noop, detach: async target => detached.push(target.tabId) },
    action: { setBadgeText: async options => badges.push(options.text), setBadgeBackgroundColor: noop, setTitle: noop },
    runtime: { id: "test", onStartup: event(), onInstalled: event(), onMessage: event(), getURL: path => `chrome-extension://test/${path}` },
    alarms: { onAlarm: event(), create: noop },
    storage: { local: { get: () => new Promise(resolve => { load = resolve; }),
      set: async values => Object.assign(stored, values),
      remove: async keys => { for (const key of [].concat(keys)) delete stored[key]; } },
      session: { get: async () => session, set: async values => Object.assign(session, values) } },
  };
  vm.runInNewContext(code, { chrome, WebSocket: Socket,
    navigator: { userAgent: "Edg/156" }, crypto: { randomUUID: () => `test-id-${++uuidSequence}` },
    setTimeout: (fn, delay) => { const id = ++sequence; timers.set(id, { fn, delay }); return id; },
    setInterval: (fn, delay) => { const id = ++sequence; timers.set(id, { fn, delay, interval: true }); return id; },
    clearTimeout: id => timers.delete(id), clearInterval: id => timers.delete(id), console, URL, AbortController, AbortSignal, TextEncoder,
    btoa, fetch: async (url, options) => {
      if (options?.method === "HEAD") {
        probes.push(String(url));
        return probe(url, options);
      }
      fetched.push(String(url));
      return new Response(Buffer.from("89504e470d0a1a0a", "hex"));
    },
  });
  const message = value => new Promise(resolve => chrome.runtime.onMessage.fire(value, { id: chrome.runtime.id }, resolve));
  return { chrome, sockets, timers, detached, fetched, badges, probes, stored, pagePorts, message, initialize: () => load(stored) };
}

test("browser startup and alarms wait for saved settings without opening the popup", async () => {
  const running = worker({ connectionMode: "local", profile: "saved-profile" });
  assert.equal(running.chrome.runtime.onStartup.listeners.length, 1);
  assert.equal(running.chrome.runtime.onInstalled.listeners.length, 1);
  running.chrome.runtime.onStartup.fire();
  running.chrome.alarms.onAlarm.fire({ name: "reconnect" });
  await flush();
  assert.equal(running.sockets.length, 0, "Connection must not race storage initialization");
  running.initialize();
  await flush();
  assert.equal(running.sockets.length, 1, "Startup must connect exactly once without a popup");
  running.sockets[0].open();
  await flush();
  const inventory = running.sockets[0].messages.find(message => message.method === "dsh.inventory");
  assert.equal(inventory.params.profile, "saved-profile");
  assert.ok([...running.timers.values()].some(timer => timer.interval && timer.delay === 20000));
});

test("local tabs require file access and still exclude incognito and internal pages", async () => {
  for (const allowed of [false, true]) {
    const running = worker({ connectionMode: "local", fileAccess: allowed }, [
      { id: 1, url: "file:///D:/weather.html" }, { id: 2, url: "file:///D:/private.html", incognito: true },
      { id: 3, url: "edge://settings" }, { id: 4, url: "http://localhost:8080" },
    ]);
    running.initialize(); await flush(); running.sockets[0].open(); await flush();
    const rows = running.sockets[0].messages.find(message => message.method === "dsh.inventory").params.tabs;
    assert.deepEqual(Array.from(rows, row => row.id), allowed ? [1, 4] : [4]);
  }
});

test("tab identity survives worker restart but changes with a new browser lifetime", async () => {
  const stored = { connectionMode: "local", profile: "saved-profile" };
  const session = {};
  async function identity(storage) {
    const running = worker(stored, [], bundle.outputFiles[0].text, storage);
    running.initialize();
    await flush();
    running.sockets[0].open();
    await flush();
    return running.sockets[0].messages.find(message => message.method === "dsh.inventory").params.browserSession;
  }
  const first = await identity(session);
  assert.equal(typeof first, "string");
  assert.equal(await identity(session), first, "service-worker restarts must not revoke open tabs");
  assert.notEqual(await identity({}), first, "tab ids may be reused after a full browser restart");
});

test("a saved pause survives startup and reconnect alarms", async () => {
  const paused = worker({ connectionMode: null });
  paused.chrome.alarms.onAlarm.fire({ name: "reconnect" });
  await flush();
  assert.equal(paused.sockets.length, 0);
  paused.initialize();
  await flush();
  paused.chrome.runtime.onStartup.fire();
  await flush();
  assert.equal(paused.sockets.length, 0);
});

test("tab icons come from the browser cache without fetching websites", async () => {
  const running = worker({ connectionMode: "local" }, [{ id: 1, url: "https://example.com/", title: "Example",
    favIconUrl: "https://example.com/favicon.ico" }]);
  running.initialize();
  await flush();
  running.sockets[0].open();
  await flush();
  const inventory = running.sockets[0].messages.filter(message => message.method === "dsh.inventory").at(-1);
  assert.match(inventory.params.tabs[0].favicon, /^data:image\/png;base64,/);
  assert.equal(running.fetched.length, 1);
  assert.match(running.fetched[0], /^chrome-extension:\/\/test\/_favicon\//);
  running.chrome.tabs.onUpdated.fire();
  const timer = [...running.timers.values()].find(timer => timer.delay === 150);
  timer.fn();
  await flush();
  assert.equal(running.fetched.length, 1, "Repeated inventory must reuse the cached icon");
});

test("disconnect releases control and reconnects without popup; pause remains respected", async () => {
  const running = worker({ connectionMode: "local", token: "paired-token" }, [{ id: 7, url: "https://example.com/" }]);
  running.initialize();
  await flush();
  const connection = running.sockets[0];
  assert.deepEqual([...connection.protocols], ["dsh-browser", "paired-token"]);
  connection.open();
  await connection.onmessage({ data: JSON.stringify({ id: 1, method: "chrome.debugger.attach", params: [{ tabId: 7 }] }) });
  await connection.close();
  assert.deepEqual(running.detached, [7]);
  const retry = [...running.timers.values()].find(timer => !timer.interval && timer.delay === 1000);
  assert.ok(retry, "Connection loss must schedule an automatic retry");
  retry.fn();
  await flush();
  assert.equal(running.sockets.length, 2);
  running.sockets[1].open();
  assert.equal([...running.timers.values()].filter(timer => timer.interval).length, 1);
  const listener = running.chrome.runtime.onMessage.listeners[0];
  await new Promise(resolve => { assert.equal(listener({ type: "set-mode", mode: null }, { id: "test" }, resolve), true); });
  running.chrome.alarms.onAlarm.fire({ name: "reconnect" });
  await flush();
  assert.equal(running.sockets.length, 2);
  const status = await new Promise(resolve => listener({ type: "status" }, { id: "test" }, resolve));
  assert.equal(status.connectionMode, null);
  assert.equal(status.connected, false);
  assert.equal(status.controlledTabs, 0);
  await new Promise(resolve => listener({ type: "set-mode", mode: "local" }, { id: "test" }, resolve));
  assert.equal(running.sockets.length, 3);
});

test("an unpaired extension shows its code, stores the handed token, and reconnects authenticated", async () => {
  const running = worker({ connectionMode: "local" }, [], pairingBundle.outputFiles[0].text);
  running.initialize();
  await flush();
  assert.equal(running.sockets.length, 1);
  const pairing = running.sockets[0];
  assert.deepEqual([...pairing.protocols], ["dsh-browser"], "no token means the socket asks to pair");
  pairing.open();
  await pairing.onmessage({ data: JSON.stringify({ method: "dsh.pairing",
    params: { id: "abc12345", code: "4821", expiresAt: Date.now() + 60000, port: 43188 } }) });
  await flush();
  assert.equal(running.badges.at(-1), "4821", "the badge carries the code the user compares");
  const listener = running.chrome.runtime.onMessage.listeners[0];
  const status = await new Promise(resolve => listener({ type: "status" }, { id: "test" }, resolve));
  assert.equal(status.paired, false);
  assert.equal(status.pairing.code, "4821");
  assert.equal(status.connected, false);
  await pairing.onmessage({ data: JSON.stringify({ method: "dsh.paired", params: { token: "fresh-token", port: 43188 } }) });
  await flush();
  assert.equal(running.stored.token, "fresh-token");
  assert.equal(pairing.readyState, 3, "the pairing socket is closed after handing over the token");
  [...running.timers.values()].find(timer => !timer.interval && timer.delay === 1000).fn();
  await flush();
  assert.equal(running.sockets.length, 2, "the extension reconnects with the stored token");
  assert.deepEqual([...running.sockets[1].protocols], ["dsh-browser", "fresh-token"]);
  running.sockets[1].open();
  await flush();
  assert.equal(running.badges.at(-1), "", "the pairing badge is cleared once paired and connected");
});

test("unpaired tab updates disclose no inventory and an expired socket requests a new code", async () => {
  const running = worker({ connectionMode: "local" }, [{ id: 7, title: "Private", url: "https://example.com" }], pairingBundle.outputFiles[0].text);
  running.initialize();
  await flush();
  const connection = running.sockets[0];
  connection.open();
  running.chrome.tabs.onUpdated.fire();
  [...running.timers.values()].find(timer => timer.delay === 150).fn();
  await flush();
  assert.equal(connection.messages.some(message => message.method === "dsh.inventory"), false);
  await connection.onmessage({ data: JSON.stringify({ method: "dsh.pairing",
    params: { code: "1234", expiresAt: Date.now() + 1000 } }) });
  await connection.close();
  const listener = running.chrome.runtime.onMessage.listeners[0];
  const status = await new Promise(resolve => listener({ type: "status" }, { id: "test" }, resolve));
  assert.equal(status.pairing, undefined);
  [...running.timers.values()].find(timer => !timer.interval && timer.delay === 1000).fn();
  await flush();
  assert.equal(running.sockets.length, 2);
  assert.deepEqual([...running.sockets[1].protocols], ["dsh-browser"]);
});

test("unpairing clears the stored token and returns the extension to pairing", async () => {
  const running = worker({ connectionMode: "local", token: "paired-token" });
  running.initialize();
  await flush();
  running.sockets[0].open();
  const listener = running.chrome.runtime.onMessage.listeners[0];
  await new Promise(resolve => listener({ type: "unpair" }, { id: "test" }, resolve));
  await flush();
  assert.equal(running.stored.token, undefined);
  assert.equal(running.sockets.length, 2);
  assert.deepEqual([...running.sockets[1].protocols], ["dsh-browser"]);
});

test("the port is configurable and a bad port is refused", async () => {
  const running = worker({ connectionMode: "local", token: "paired-token" });
  running.initialize();
  await flush();
  assert.match(running.sockets[0].url, /:43188\/extension$/);
  const listener = running.chrome.runtime.onMessage.listeners[0];
  const failed = await new Promise(resolve => listener({ type: "port", port: 70000 }, { id: "test" }, resolve));
  assert.match(failed.error, /1-65535/);
  await new Promise(resolve => listener({ type: "port", port: 43200 }, { id: "test" }, resolve));
  await flush();
  assert.equal(running.stored.port, 43200);
  assert.match(running.sockets.at(-1).url, /:43200\/extension$/);
});


test("a fresh install or an upgrade opens zero sockets until local mode is selected", async () => {
  for (const stored of [{}, { profile: "old-profile", token: "old-pairing", port: 43201, stopped: false }, { connectionMode: "invalid" }]) {
    const running = worker(stored);
    running.initialize();
    await flush();
    running.chrome.runtime.onInstalled.fire();
    running.chrome.runtime.onStartup.fire();
    running.chrome.alarms.onAlarm.fire({ name: "reconnect" });
    await flush();
    assert.equal(running.sockets.length, 0);
    assert.equal((await running.message({ type: "status" })).connectionMode, null);
    assert.equal((await running.message({ type: "set-mode", mode: "local" })).ok, true);
    assert.equal(running.sockets.length, 1);
    if (stored.token) {
      assert.match(running.sockets[0].url, /:43201\/extension$/);
      assert.deepEqual([...running.sockets[0].protocols], ["dsh-browser", "old-pairing"]);
    }
    await running.message({ type: "set-mode", mode: null });
    assert.equal(stored.connectionMode, null);
    assert.equal(running.sockets[0].readyState, 3);
  }
});

const webTab = { id: 1, url: "https://dsh.example/" };
const openWeb = { type: "connect-web", tabId: 1, origin: "https://dsh.example" };

test("remote mode survives a timeout, page closure and alarms with zero local connections", async () => {
  const running = worker({ connectionMode: "remote", token: "local-token" }, [webTab]);
  running.initialize();
  await flush();
  assert.equal((await running.message({ type: "port", port: 43200 })).error, "请先选择本地模式");
  assert.deepEqual(Object.keys(await running.message(openWeb)), ["ok"]);
  assert.equal(running.pagePorts.length, 1);
  const deadline = [...running.timers.values()].find(timer => timer.delay === 12000);
  assert.ok(deadline);
  deadline.fn();
  const failed = await running.message({ type: "status" });
  assert.equal(failed.connectionMode, "remote");
  assert.match(failed.webError, /没有响应/);
  await running.message(openWeb);
  const page = running.pagePorts[1];
  page.onMessage.fire({ type: "ready" });
  assert.equal((await running.message({ type: "status" })).connected, true);
  page.onDisconnect.fire();
  const closed = await running.message({ type: "status" });
  assert.equal(closed.connectionMode, "remote");
  assert.equal(closed.connected, false);
  running.chrome.runtime.onStartup.fire();
  running.chrome.alarms.onAlarm.fire({ name: "reconnect" });
  await flush();
  assert.equal(running.sockets.length, 0);
  assert.equal(running.stored.token, "local-token");
});

test("switching modes cancels an in-flight remote attach and stops the previous transport", async () => {
  const running = worker({ connectionMode: "local", token: "local-token" }, [webTab, { id: 7, url: "https://example.com/" }]);
  running.initialize();
  await flush();
  const local = running.sockets[0];
  local.open();
  await local.onmessage({ data: JSON.stringify({ id: 1, method: "chrome.debugger.attach", params: [{ tabId: 7 }] }) });
  await running.message({ type: "set-mode", mode: "remote" });
  assert.equal(local.readyState, 3);
  assert.deepEqual(running.detached, [7]);
  let complete;
  running.chrome.scripting.executeScript = () => new Promise(resolve => { complete = resolve; });
  const pending = running.message(openWeb);
  await flush();
  assert.equal(typeof complete, "function");
  await running.message({ type: "set-mode", mode: "local" });
  complete([{ documentId: "old-doc", frameId: 0, result: "https://dsh.example" }]);
  await pending;
  assert.equal(running.pagePorts.length, 0);
  assert.equal(running.sockets.length, 2);
  assert.equal((await running.message({ type: "status" })).connectionMode, "local");
  await running.message({ type: "set-mode", mode: "remote" });
  running.chrome.scripting.executeScript = async () => [{ documentId: "doc", frameId: 0, result: "https://dsh.example" }];
  await running.message(openWeb);
  const page = running.pagePorts[0];
  await running.message({ type: "set-mode", mode: "local" });
  assert.equal(page.closed, true);
  page.onMessage.fire({ type: "ready" });
  assert.equal((await running.message({ type: "status" })).webOrigin, undefined);
  assert.equal(running.sockets.length, 3);
});


test("offline local bridge is reported as status and retries without opening a WebSocket", async () => {
  let online = false;
  const running = worker({ connectionMode: "local" }, [], undefined, {}, async (_url, options) => {
    assert.equal(options.credentials, "omit");
    assert.equal(options.mode, "no-cors");
    if (!online) throw new TypeError("Failed to fetch");
    // A legacy Host answers HEAD with 405. A readable status is unnecessary.
    return new Response(null, { status: 405 });
  });
  running.initialize();
  await flush();
  assert.deepEqual(running.probes, ["http://127.0.0.1:43188/setup"]);
  assert.equal(running.sockets.length, 0);
  assert.equal((await running.message({ type: "status" })).localOffline, true);
  const retry = [...running.timers.values()].find(timer => timer.delay === 1000);
  assert.ok(retry);
  online = true;
  retry.fn();
  await flush();
  assert.equal(running.sockets.length, 1);
  running.sockets[0].open();
  assert.equal((await running.message({ type: "status" })).localOffline, false);
});

test("switching to remote cancels the local probe and an old probe cannot open a socket", async () => {
  let pending;
  const running = worker({ connectionMode: "local" }, [], undefined, {}, (_url, { signal }) =>
    new Promise(resolve => { pending = { resolve, signal }; }));
  running.initialize();
  await flush();
  running.chrome.alarms.onAlarm.fire({ name: "reconnect" });
  await flush();
  assert.equal(running.probes.length, 1);
  await running.message({ type: "set-mode", mode: "remote" });
  assert.equal(pending.signal.aborted, true);
  pending.resolve(new Response(null, { status: 405 }));
  await flush();
  assert.equal(running.sockets.length, 0);
  assert.equal((await running.message({ type: "status" })).connectionMode, "remote");
});
