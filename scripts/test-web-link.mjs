import assert from "node:assert/strict";
import { createServer } from "node:http";
import { PassThrough } from "node:stream";
import { mkdtemp, mkdir, readFile, writeFile, cp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { WebSocketServer, WebSocket } from "ws";
import { BrowserBridge } from "../src/bridge.js";
import { BrowserWebLinks } from "../src/web-link-host.js";
import { BrowserEngine } from "../src/engine.js";

const root = await mkdtemp(path.join(tmpdir(), "doyourweb-link-test-"));
const extension = path.join(root, "extension");
const home = path.join(root, "bridge");
const bridge = new BrowserBridge({ home, port: 0 });
const links = new BrowserWebLinks(bridge);
const engine = new BrowserEngine(bridge, { artifactDir: path.join(home, "captures") });
const sessionId = "web-link-smoke";
const peer = { principal: { kind: "owner" }, interactions: "answer", signal: new AbortController().signal };
const makeServer = async handler => {
  const server = createServer(handler);
  await promisify(server.listen.bind(server))(0, "127.0.0.1");
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
};
async function waitFor(read, label) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const result = await read();
    if (result) return result;
    await delay(125);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
const fixtureScript = (await build({ stdin: { resolveDir: process.cwd(), contents: `
  import { browserWebLink } from './src/web-link-client.js';
  window.testLink = browserWebLink(window, () => ({ connect() {
    const link = new WebSocket(location.origin.replace(/^http/, 'ws'));
    const inbox = [];
    let wake;
    link.onmessage = event => { inbox.push(JSON.parse(event.data)); wake?.(); };
    link.onclose = () => wake?.();
    return {
      async *[Symbol.asyncIterator]() {
        while (link.readyState !== WebSocket.CLOSED || inbox.length) {
          if (inbox.length) yield inbox.shift();
          else await new Promise(resolve => { wake = resolve; });
        }
      },
      send(frame) { link.send(frame); },
      dispose() { link.close(); },
    };
  } }), () => {});
` }, bundle: true, write: false })).outputFiles[0].text;
const fixture = await makeServer((_request, response) => response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
  .end(`<title>DSH Web fixture</title><script>${fixtureScript}</script>`));
const target = await makeServer((_request, response) => response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
  .end('<title>Playwright target</title><button onclick="this.textContent=\'Clicked through DoYourWeb\'">Click me</button>'));
let context;
const carrier = new WebSocketServer({ server: fixture.server });
carrier.on("connection", socket => {
  const controller = new AbortController();
  const uplink = new PassThrough({ objectMode: true });
  const iterator = links.connect({ peer, uplinkWindow: { maxBytes: 5 * 1024 * 1024, frameOverheadBytes: 72 }, uplink: () => uplink }, controller.signal);
  socket.on("message", data => uplink.write(data.toString()));
  socket.on("close", () => { controller.abort(); uplink.end(); });
  void (async () => {
    try {
      for await (const item of iterator) {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(item));
      }
    } finally { socket.close(); }
  })();
});
try {
  await mkdir(home);
  await cp("extension", extension, { recursive: true });
  await bridge.start();
  await writeFile(path.join(extension, "config.js"), `export const config = {port:${bridge.port}};`);
  const manifestPath = path.join(extension, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  // The automation opens the extension popup as a tab. Give only this isolated
  // test copy the fixture permission normally granted by opening the action.
  manifest.host_permissions = ["http://127.0.0.1/*"];
  await writeFile(manifestPath, JSON.stringify(manifest));
  context = await chromium.launchPersistentContext(path.join(root, "profile"), {
    executablePath: process.env.DSH_TEST_CHROME || undefined,
    headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker", { timeout: 12000 });
  const id = new URL(worker.url()).hostname;
  const webpage = await context.newPage();
  await webpage.goto(target.origin);
  const dsh = await context.newPage();
  await dsh.goto(fixture.origin);
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${id}/popup.html`);
  await popup.click("#mode-remote");
  await popup.locator("#remote-options").waitFor({ state: "visible" });
  const [annotateBox, connectBox] = await Promise.all([
    popup.locator("#annotate").boundingBox(), popup.locator("#connect-web").boundingBox(),
  ]);
  assert.ok(annotateBox && connectBox, "both popup buttons are visible");
  assert.equal(connectBox.x, annotateBox.x);
  assert.equal(connectBox.width, annotateBox.width, "remote connect fills the same row width as Annotate");
  await dsh.bringToFront();
  await popup.locator("#connect-web").evaluate(node => node.click());
  await popup.locator("#confirm-web").waitFor({ state: "visible" });
  assert.equal(await popup.locator("#web-origin").textContent(), fixture.origin);
  await popup.locator("#allow-web").evaluate(node => node.click());
  const key = await waitFor(() => dsh.evaluate(() => window.testLink.key), "web page to connect");
  const tab = await waitFor(() => links.list("Playwright target", key, sessionId).tabs[0], "target tab inventory");
  assert.deepEqual(links.list("", key, sessionId).tabs.map(row => new URL(row.url).origin), [target.origin]);
  assert.equal(links.authorize(tab.ref, sessionId), true);
  const read = await engine.read(tab.ref, { limit: 2400 });
  assert.match(JSON.stringify(read), /Click me/);
  const result = await engine.act(tab.ref, { snapshot: read.snapshot, steps: [{ op: "click", selector: "button" }], observe: "summary" });
  assert.equal(result.completed.length, 1);
  assert.equal(await webpage.locator("button").textContent(), "Clicked through DoYourWeb");
  assert.equal(links.scope(key).gatewayInboxBytes, 5 * 1024 * 1024);
  assert.equal(links.scope(key).maxResponseBytes, 3 * 1024 * 1024);
  const draw = ([width, height]) => {
    document.querySelector("canvas")?.remove();
    const canvas = document.createElement("canvas");
    canvas.width = width; canvas.height = height;
    document.body.append(canvas);
    const ctx = canvas.getContext("2d");
    const pixels = ctx.createImageData(width, height);
    let state = 42;
    for (let i = 0; i < pixels.data.length; i += 4) {
      state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
      pixels.data[i] = state & 255; pixels.data[i + 1] = (state >>> 8) & 255;
      pixels.data[i + 2] = (state >>> 16) & 255; pixels.data[i + 3] = 255;
    }
    ctx.putImageData(pixels, 0, 0);
  };
  await webpage.evaluate(draw, [800, 420]);
  const png = await engine.capture(tab.ref);
  assert.equal(png.mediaType, "image/png");
  assert.ok((await readFile(png.path)).length > 192 * 1024);
  await webpage.evaluate(draw, [1200, 820]);
  const jpeg = await engine.capture(tab.ref, { fullPage: true });
  assert.equal(jpeg.mediaType, "image/jpeg");
  assert.equal(jpeg.compressed, true);
  assert.equal((await readFile(jpeg.path)).subarray(0, 2).toString("hex"), "ffd8");
  assert.equal((await engine.read(tab.ref, { limit: 400 })).title, "Playwright target");
  console.log("PASS: large PNG at 3 MiB budget, oversized PNG fallback to JPEG, and the same connection remains usable.");
  await dsh.close();
  await waitFor(() => !links.list("", key, sessionId).connected, "connection cleanup");
  assert.throws(() => bridge.resolve(tab.ref), /offline/);
  console.log("PASS: browser extension popup, current-page transport, scoped inventory, Playwright read/click, and page-close cleanup.");
} finally {
  await context?.close();
  carrier.close();
  await engine.close();
  links.close();
  await bridge.close();
  fixture.server.close(); target.server.close();
  await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
}
