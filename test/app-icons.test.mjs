import { test } from "node:test";
import assert from "node:assert/strict";
import { AppIcons } from "../src/apps/icons.js";
import { apply as applyClient } from "../src/client.js";

const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6WQAAAABJRU5ErkJggg==";

test("app windows and overlapping menu queries share one cached executable icon", async () => {
  const batches = [];
  const icons = new AppIcons({ read: async files => { batches.push(files); return { [files[0]]: png }; } });
  const apps = [{ path: "E:\\Apps\\Unity.exe", windowId: "1" }, { path: "e:\\apps\\unity.EXE", windowId: "2" }];
  const [first, second] = await Promise.all([icons.decorate(apps), icons.decorate(apps)]);
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].map(file => file.toLowerCase()), [apps[0].path.toLowerCase()]);
  assert.ok([...first, ...second].every(app => app.icon === png));
  await icons.decorate(apps);
  assert.equal(batches.length, 1);
  assert.equal(apps[0].icon, undefined, "UI decoration does not add image data to app identity/context");
});

test("failed icon reads retain app candidates without repeated extraction or remote image URLs", async () => {
  let reads = 0;
  const icons = new AppIcons({ read: async () => { reads++; throw new Error("unreadable executable"); } });
  const apps = [{ path: "E:\\Apps\\Editor.exe", name: "Editor" }];
  assert.equal((await icons.decorate(apps))[0].name, "Editor");
  assert.equal((await icons.decorate(apps))[0].icon, undefined);
  assert.equal(reads, 1);
  const invalid = new AppIcons({ read: async files => ({ [files[0]]: "https://example.com/icon.png" }) });
  assert.equal((await invalid.decorate(apps))[0].icon, undefined);
});

test("@ app candidates keep their program icon without registering DoYourWeb slash sources", async () => {
  const sources = [], generic = () => null, specific = () => null;
  const app = { ref: "dsh-app://00000000-0000-0000-0000-000000000000/123456789012345678901234", name: "Editor", title: "Window", icon: png };
  const remote = { apps: async () => ({ ok: true, value: { apps: [app] } }) };
  applyClient({ effect: fn => fn(), remote: { $mount() {} }, get: name => name === "connection" ? { isLoopback: true } : remote,
    inputTriggers: { registerSource: source => sources.push(source) } }, {
    browserIcon: () => null, appIcon: generic, applicationIcon: item => { assert.equal(item.icon, png); return specific; },
  });
  const source = sources.find(s => s.name === "desktop-apps");
  const [candidate] = await source.candidates({}, { query: "程序" });
  assert.equal(candidate.icon, specific);
  assert.equal(source.onPick({ candidate }).insert.source, "desktop-apps");
  assert.equal(candidate.value.includes(png), false);
  assert.equal(sources.some(s => s.trigger === "/"), false);
});

test("remote @ queries never fetch Host desktop apps and still list browser tabs", async () => {
  for (const connection of [{ isLoopback: false }, undefined]) {
    const sources = [];
    let appRequests = 0;
    const service = {
      async apps() { appRequests++; return { ok: true, value: { apps: [] } }; },
      async list() {
        return { ok: true, value: { connected: true, tabs: [
          { ref: "dsh-browser://web-fixture/1", title: "Remote browser tab", url: "https://example.test/", browser: "Chrome" },
        ] } };
      },
    };
    applyClient({
      effect: fn => fn(), remote: { $mount() {} },
      get: name => name === "connection" ? connection : service,
      inputTriggers: { registerSource: source => sources.push(source) },
    }, { browserIcon() {}, tabIcon() {} });
    const apps = sources.find(source => source.name === "desktop-apps");
    for (const query of ["", "应用", "Editor"]) {
      assert.deepEqual(await apps.candidates({}, { query }), []);
    }
    assert.equal(appRequests, 0);
    const [tab] = await sources.find(source => source.name === "browser-tabs").candidates({}, { query: "" });
    assert.equal(tab.name, "Remote browser tab");
  }
});

test("client applies the active browser link to discovery, focus and polling then disposes it", { timeout: 2000 }, async () => {
  const originalWindow = globalThis.window;
  const fakeWindow = Object.assign(new EventTarget(), { location: { origin: "https://dsh.example.test" } });
  globalThis.window = fakeWindow;
  const key = "f".repeat(64), sources = [], disposers = [], listCalls = [], focusCalls = [];
  const tab = { ref: "dsh-browser://web-test/1", title: "Remote", url: "https://example.com/", browser: "Edge" };
  const browserTabs = {
    async list(request) { listCalls.push(request); return { ok: true, value: { connected: true, tabs: [tab] } }; },
    async focus(request) { focusCalls.push(request); },
  };
  const channel = new MessageChannel();
  const stop = new AbortController();
  let stopped, connectSignal;
  const stream = {
    async *[Symbol.asyncIterator]() { yield { type: "ready", key }; await new Promise(resolve => { stopped = resolve; }); },
    dispose() { stopped?.(); },
  };
  const remoteLink = { connect(request, signal) { assert.deepEqual(request, {}); connectSignal = signal; return stream; } };
  try {
    const watchTabs = applyClient({
      effect(factory) { const dispose = factory(); if (typeof dispose === "function") disposers.push(dispose); },
      remote: { $mount() {} }, inputTriggers: { registerSource: source => sources.push(source) },
      get: name => ({ "remote.browserTabs": browserTabs, "remote.doyourwebLink": remoteLink }[name]),
    }, { browserIcon() {}, tabIcon() {} });
    const browser = sources.find(source => source.name === "browser-tabs");
    const changes = [];
    const linked = new Promise(resolve => browser.subscribeLexicon({}, () => resolve()));
    watchTabs.subscribeLink(() => changes.push(watchTabs.webScope().webKey));
    fakeWindow.dispatchEvent(Object.assign(new Event("message"), {
      source: fakeWindow, origin: fakeWindow.location.origin, ports: [channel.port1],
      data: { source: "doyourweb-extension", type: "connect", version: 1 },
    }));
    await linked;
    const [candidate] = await browser.candidates({ sessionId: "session-1" }, { query: "Remote", signal: stop.signal });
    assert.equal(candidate.name, "Remote");
    assert.deepEqual(listCalls, [{ webKey: key }, { query: "Remote", webKey: key, sessionId: "session-1" }]);
    assert.equal(browser.openReference({}, browser.onPick({ candidate }).insert), true);
    assert.deepEqual(focusCalls, [{ ref: tab.ref, webKey: key }]);
    assert.deepEqual(changes, [key]);
    assert.equal(connectSignal.aborted, false);
    for (const dispose of disposers.splice(0).reverse()) dispose();
    assert.deepEqual(changes, [key, undefined]);
    assert.equal(connectSignal.aborted, true);
  } finally {
    stop.abort();
    for (const dispose of disposers.reverse()) dispose();
    channel.port1.close(); channel.port2.close();
    globalThis.window = originalWindow;
  }
});
