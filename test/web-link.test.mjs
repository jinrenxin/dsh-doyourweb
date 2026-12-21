import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { BrowserBridge } from "../src/bridge.js";
import { BrowserWebLinks, WEB_FRAME_LIMIT } from "../src/web-link-host.js";
import { browserWebLink } from "../src/web-link-client.js";
import { setImmediate as settle } from "node:timers/promises";

async function connect(links, kind = "owner") {
  const source = new PassThrough({ objectMode: true });
  const controller = new AbortController();
  const peer = { principal: { kind }, interactions: "answer", signal: new AbortController().signal };
  const connection = links.connect({ peer, uplink: () => source }, controller.signal);
  const { value } = await connection.next();
  return { key: value.key, source, connection, controller,
    async send(message) { source.write(JSON.stringify(message)); await settle(); },
    async close() { controller.abort(); source.end(); await connection.return(); } };
}

function inventory(url, extras = []) {
  return { method: "dsh.inventory", params: { profile: "persisted", browserSession: "same-extension-session", browser: "Chrome", windows: [{ id: 9 }],
    tabs: [{ id: 42, title: "Fixture", url }, ...extras] } };
}

test("web relay isolates inventories, pins commands and grants to the selected connection, then revokes on close", async t => {
  const bridge = new BrowserBridge();
  const links = new BrowserWebLinks(bridge);
  const a = await connect(links), b = await connect(links);
  t.after(() => Promise.all([a.close(), b.close()]));
  await a.send(inventory("https://example.com/first", [{ id: 11, url: "file:///private.html" }, { id: 12, url: "https://example.com/private", incognito: true }]));
  await b.send(inventory("https://example.net/second"));
  assert.deepEqual(links.list(""), { connected: false, tabs: [] });
  assert.deepEqual(links.list("", "invalid"), { connected: false, tabs: [] });
  const resultA = links.list("", a.key, "session-a"), resultB = links.list("", b.key, "session-b");
  assert.deepEqual(resultA.tabs.map(tab => tab.url), ["https://example.com/first"]);
  assert.deepEqual(resultB.tabs.map(tab => tab.url), ["https://example.net/second"]);
  assert.deepEqual(bridge.accessWindows(), [], "a page link never grants direct access to a browser window");
  assert.equal(bridge.hasLocalProfiles(), false);
  const [first] = resultA.tabs, [second] = resultB.tabs;
  assert.notEqual(first.ref, second.ref, "same reported tab ID remains distinct across browsers");
  assert.equal(links.authorize(first.ref, "session-b"), false);
  assert.equal(links.authorize(second.ref, "session-a"), false);
  assert.equal(links.authorize(first.ref, "session-a"), true);
  assert.deepEqual(links.allowed("session-a"), [first.ref]);
  const focused = bridge.focus(first.ref);
  const request = JSON.parse((await a.connection.next()).value.data);
  assert.equal(request.method, "dsh.focus");
  assert.deepEqual(request.params, [42]);
  await a.send({ id: request.id, result: {} });
  await focused;
  await a.close();
  assert.deepEqual(links.list("", a.key, "session-a"), { connected: false, tabs: [] });
  assert.deepEqual(links.allowed("session-a"), []);
  assert.throws(() => bridge.resolve(first.ref), /offline/);
  assert.equal(links.list("", b.key).tabs[0].ref, second.ref);
});

test("web relay rejects untrusted peers and closes on an oversized browser frame", async () => {
  const links = new BrowserWebLinks(new BrowserBridge());
  await assert.rejects(connect(links, "token"), /signed-in/);
  const link = await connect(links);
  link.source.write("你".repeat(WEB_FRAME_LIMIT / 2));
  assert.equal((await link.connection.next()).done, true);
  assert.deepEqual(links.list("", link.key), { connected: false, tabs: [] });
  await link.close();
});

test("web client relays one same-window MessagePort and disposes its stream on pagehide", async t => {
  const page = new EventTarget();
  page.location = { origin: "https://dsh.example" };
  const incoming = new PassThrough({ objectMode: true });
  const sent = [];
  let opened = 0, disposed = 0;
  const link = browserWebLink(page, () => ({ connect(_request, signal) {
    opened++;
    assert.equal(signal.aborted, false);
    return { [Symbol.asyncIterator]: () => incoming[Symbol.asyncIterator](), send: item => sent.push(item), dispose() { disposed++; incoming.end(); } };
  } }), () => {});
  const { port1, port2 } = new MessageChannel();
  t.after(() => { link.dispose(); port1.close(); port2.close(); });
  const hello = (source, origin) => Object.assign(new Event("message"), { source, origin, ports: [port1],
    data: { source: "doyourweb-extension", type: "connect", version: 1 } });
  page.dispatchEvent(hello({}, page.location.origin));
  page.dispatchEvent(hello(page, "https://external.example"));
  assert.equal(opened, 0);
  page.dispatchEvent(hello(page, page.location.origin));
  const read = () => new Promise(resolve => port2.addEventListener("message", ({ data }) => resolve(data), { once: true }));
  port2.start();
  const key = "c".repeat(64);
  incoming.write({ type: "ready", key });
  assert.deepEqual(await read(), { type: "ready" });
  assert.equal(link.key, key);
  port2.postMessage({ type: "frame", data: '{"method":"dsh.ping"}' });
  await new Promise(resolve => port1.addEventListener("message", resolve, { once: true }));
  incoming.write({ type: "frame", data: '{"method":"dsh.pong"}' });
  assert.deepEqual(await read(), { type: "frame", data: '{"method":"dsh.pong"}' });
  assert.deepEqual(sent, ['{"method":"dsh.ping"}']);
  const closed = read();
  page.dispatchEvent(new Event("pagehide"));
  assert.equal((await closed).type, "close");
  assert.equal(disposed, 1);
  assert.equal(link.key, undefined);
  link.dispose();
  port2.close();
});
