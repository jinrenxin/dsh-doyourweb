import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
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
  const { html, nonce } = gatewaySettingsPage("fixture-key");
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
