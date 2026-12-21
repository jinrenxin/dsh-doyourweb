import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserBridge } from "../src/bridge.js";
import { gatewaySettings, gatewaySettingsPage } from "../src/gateway-settings.js";
import { uplinkLimits, responseFits, WEB_FRAME_LIMIT } from "../extension/remote-limits.js";

const MIB = 1024 * 1024;

test("Gateway settings verify the running value and preserve other settings when writing", async () => {
  const entry = { options: { id: "typert-gateway", name: "@deepseek-ai/dsh-api-gateway" },
    fiber: { state: 2, effectiveConfig: { streamInboxBytes: 256 * 1024 } } };
  const loader = { entries: () => [entry] };
  let config = { websocketCompression: "none", websocketHeartbeatIntervalMs: 30000 };
  let writes = 0;
  const editor = { entries: () => [entry], async edit(target, patch) {
    assert.equal(target, entry);
    config = patch(config);
    entry.fiber.effectiveConfig = config;
    writes++;
  } };
  const service = gatewaySettings({ get: key => ({ loader, configEditor: editor })[key] });
  assert.deepEqual(service.status(), { gatewayInboxBytes: 256 * 1024, editable: true });
  await assert.rejects(service.save(5 * MIB + 1), /整数 MiB/);
  assert.deepEqual(await service.save(5 * MIB), { gatewayInboxBytes: 5 * MIB, editable: true });
  assert.deepEqual(config, { websocketCompression: "none", websocketHeartbeatIntervalMs: 30000, streamInboxBytes: 5 * MIB });
  await service.save(5 * MIB);
  assert.equal(writes, 1);
  entry.fiber.state = 0;
  assert.deepEqual(service.status(), { editable: false });
  await assert.rejects(service.save(6 * MIB), /暂不可编辑/);
  const { html, nonce } = gatewaySettingsPage();
  new vm.Script(html.split(`<script nonce="${nonce}">`)[1].split("</script>")[0]);
});

test("advertised frame budget leaves room for escaped JSON and adapts to the Gateway", () => {
  const overhead = 43;
  assert.equal(uplinkLimits(undefined).maxResponseBytes, 192 * 1024);
  const low = uplinkLimits({ maxBytes: 256 * 1024, frameOverheadBytes: overhead });
  assert.ok(low.maxResponseBytes > 192 * 1024 && low.maxResponseBytes < 256 * 1024 - overhead);
  const high = uplinkLimits({ maxBytes: 5 * MIB, frameOverheadBytes: overhead });
  assert.equal(high.maxResponseBytes, WEB_FRAME_LIMIT);
  assert.equal(WEB_FRAME_LIMIT, 3 * MIB);
  assert.equal(responseFits(JSON.stringify({ id: 1, result: { data: "A".repeat(2 * MIB) } }), high.maxResponseBytes), true);
  assert.equal(responseFits('"'.repeat(2 * MIB), high.maxResponseBytes), false);
});

test("Gateway settings use a separate local approval scope", async t => {
  const home = await mkdtemp(join(tmpdir(), "doyourweb-transfer-test-"));
  const bridge = new BrowserBridge({ home, port: 0 });
  t.after(async () => { await bridge.close(); await rm(home, { recursive: true, force: true }); });
  await bridge.start();
  const calls = [];
  bridge.management = request => { calls.push(request); return { editable: true }; };
  const url = new URL(bridge.approvalUrl("transfer"));
  const secret = new URLSearchParams(url.hash.slice(1)).get("approve");
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /script-src 'nonce-/);
  assert.equal((await page.text()).includes(secret), false);
  const post = (route, data, key) => fetch(new URL(route, url), { method: "POST",
    headers: { Origin: url.origin, "Content-Type": "application/json", ...(key ? { "X-DSH-Key": key } : {}) }, body: JSON.stringify(data) });
  const save = { action: "gateway-save", bytes: 5 * MIB };
  assert.equal((await post("/transfer/api", save)).status, 403);
  assert.equal((await post("/auth/session", { secret, scope: "manage" })).status, 403);
  const { key } = await (await post("/auth/session", { secret, scope: "transfer" })).json();
  assert.ok(key);
  const manager = bridge.approval.exchange(bridge.approval.invite("manage"), "manage");
  assert.equal((await post("/transfer/api", save, manager)).status, 403);
  assert.equal((await post("/manage/api", save, manager)).status, 403);
  assert.equal((await post("/transfer/api", { action: "state" }, key)).status, 403);
  assert.deepEqual(calls, []);
  assert.deepEqual(await (await post("/transfer/api", save, key)).json(), { editable: true });
  assert.deepEqual(calls, [save]);
});
