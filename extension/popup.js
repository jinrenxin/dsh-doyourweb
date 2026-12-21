const enabled = document.querySelector("#enabled");
const status = document.querySelector("#status");
const pairing = document.querySelector("#pairing");
const code = document.querySelector("#code");
const port = document.querySelector("#port");
const savePort = document.querySelector("#save-port");
const unpair = document.querySelector("#unpair");
const stop = document.querySelector("#stop-operation");
const annotate = document.querySelector("#annotate");
const pageFeedback = document.querySelector("#page-feedback");
const liveActivity = document.querySelector("#live-activity");
const liveActivityText = document.querySelector("#live-activity-text");
const liveActivityStep = document.querySelector("#live-activity-step");
const liveActivityProgress = document.querySelector("#live-activity-progress");
let pageActionPending = false;
let pageActionsAvailable = false;
let refreshPending;
let modePending = false;
let webPending = false;
let webPage;
const confirmWeb = document.querySelector("#confirm-web");
const modeButtons = [["local", document.querySelector("#mode-local")], ["remote", document.querySelector("#mode-remote")]];

function cancelConfirmation() {
  confirmWeb.hidden = true;
  webPage = undefined;
}

for (const [mode, button] of modeButtons) button.addEventListener("click", async () => {
  if (modePending) return;
  modePending = true;
  cancelConfirmation();
  for (const [, item] of modeButtons) item.disabled = true;
  try { await send({ type: "set-mode", mode }); }
  catch (error) { showError(error); }
  finally { modePending = false; await refresh().catch(showError); }
});

document.querySelector("#connect-web").addEventListener("click", async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const url = new URL(tab?.url);
    if (tab.incognito || tab.pendingUrl || url.username || url.password
      || !(url.protocol === "https:" || url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
      throw new Error("请先打开 HTTPS DSH Web 页面或本机 DSH 页面");
    }
    webPage = { tabId: tab.id, origin: url.origin };
    document.querySelector("#web-origin").textContent = url.origin;
    confirmWeb.hidden = false;
  } catch (error) { showError(error); }
});
document.querySelector("#allow-web").addEventListener("click", () => {
  const page = webPage;
  cancelConfirmation();
  if (page) void webAction({ type: "connect-web", ...page });
});
document.querySelector("#cancel-web").addEventListener("click", cancelConfirmation);
document.querySelector("#disconnect-web").addEventListener("click", () => void webAction({ type: "disconnect-web" }));

async function webAction(message) {
  if (webPending) return;
  webPending = true;
  document.querySelector("#connect-web").disabled = true;
  document.querySelector("#disconnect-web").disabled = true;
  try { await send(message); }
  catch (error) { showError(error); }
  finally { webPending = false; await refresh().catch(showError); }
}
document.querySelector("#setup").addEventListener("click", async () => {
  try {
    const state = await chrome.runtime.sendMessage({ type: "status" });
    if (state.error) throw new Error(state.error);
    if (state.connectionMode !== "local" || state.stopped) return;
    const selectedPort = state.port ?? 43187;
    if (!Number.isSafeInteger(selectedPort) || selectedPort < 1 || selectedPort > 65535) throw new Error("连接端口无效");
    await chrome.tabs.create({ url: `http://127.0.0.1:${selectedPort}/setup` });
  } catch (error) { showError(error); }
});
// A rejected probe must not abort module evaluation: everything below this point
// is listener registration, and a top-level throw would leave every control inert.
chrome.extension.isAllowedFileSchemeAccess().catch(() => false).then(allowed => {
  document.querySelector("#file-access").textContent = allowed
    ? "已允许引用本地 HTML 页面" : "引用本地 HTML：请在浏览器扩展详情中开启“允许访问文件网址”。";
});

function refresh() {
  if (!refreshPending) refreshPending = readStatus().finally(() => { refreshPending = undefined; });
  return refreshPending;
}

async function readStatus() {
  const state = await chrome.runtime.sendMessage({ type: "status" });
  if (state.error) throw new Error(state.error);
  pageActionsAvailable = state.connected && state.currentPageAvailable !== false;
  const compatibility = document.querySelector("#compatibility");
  compatibility.hidden = !state.compatibilityWarning;
  compatibility.textContent = state.compatibilityWarning || "";
  const manifest = chrome.runtime.getManifest();
  document.querySelector("#version").textContent = `扩展 ${manifest.version_name || manifest.version} · 主机 ${state.connected ? state.hostVersion || "等待版本信息" : "未连接"}`;
  stop.disabled = annotate.disabled = pageActionPending || !pageActionsAvailable;
  const currentActivity = state.connected ? state.currentActivity : undefined;
  if (liveActivity) {
    liveActivity.hidden = !currentActivity;
    if (liveActivityText) liveActivityText.textContent = currentActivity ? currentActivity.action : "";
    const hasSteps = !!(currentActivity?.stepIndex && currentActivity?.stepTotal && currentActivity.stepTotal > 1);
    const pct = typeof currentActivity?.progress === "number"
      ? Math.round(Math.max(4, Math.min(100, currentActivity.progress * 100)))
      : hasSteps ? Math.round((currentActivity.stepIndex / currentActivity.stepTotal) * 100) : null;
    if (liveActivityStep) {
      liveActivityStep.hidden = !hasSteps;
      liveActivityStep.textContent = hasSteps ? `${currentActivity.stepIndex}/${currentActivity.stepTotal}${pct !== null ? ` · ${pct}%` : ""}` : "";
    }
    if (liveActivityProgress) {
      if (pct !== null) liveActivityProgress.value = pct;
      else liveActivityProgress.removeAttribute?.("value");
    }
  }
  stop.dataset.active = currentActivity ? "true" : "false";
  stop.textContent = currentActivity ? "停止并接管当前页操作" : "停止当前页操作";
  const mode = state.connectionMode;
  const local = mode === "local";
  const remote = mode === "remote" && !state.stopped;
  const waiting = local && !state.stopped && state.pairing !== undefined;
  for (const [name, button] of modeButtons) {
    button.disabled = modePending;
    button.setAttribute?.("aria-pressed", String(mode === name && !state.stopped));
  }
  if (!enabled.disabled) enabled.checked = !!mode && !state.stopped;
  if (document.activeElement !== port) port.value = String(state.port ?? 43187);
  unpair.hidden = !state.paired;
  pairing.hidden = !waiting;
  document.querySelector("#local-options").hidden = !local;
  document.querySelector("#setup").hidden = !local || state.stopped || state.connected;
  document.querySelector("#remote-options").hidden = !remote;
  document.querySelector("#connect-web").hidden = !!state.webOrigin;
  document.querySelector("#disconnect-web").hidden = !state.webOrigin;
  document.querySelector("#connect-web").disabled = document.querySelector("#disconnect-web").disabled = webPending;
  if (!remote || state.webOrigin) cancelConfirmation();
  code.textContent = state.pairing?.code ?? "";
  annotate.title = pageActionsAvailable ? "在当前标签页开始批注或恢复编辑"
    : state.connected ? "请切换到此连接可用的普通网页" : "连接 DSH 后即可批注当前页面";
  // A user action error stays visible across routine status polling.
  if (statusError) return;
  status.dataset.state = state.connected ? "connected" : waiting || state.webOrigin ? "waiting" : state.webError ? "error" : "offline";
  if (state.connected) {
    const label = mode === "remote" ? "远程已连接" : local ? "本地已连接" : "已连接";
    status.textContent = `${label} · ${state.availableTabs} 个标签页 · ${state.controlledTabs} 个受控${state.webOrigin ? ` · ${state.webOrigin}` : ""}`;
  } else if (waiting) status.textContent = "等待 DSH 确认验证码";
  else if (state.stopped) status.textContent = "已暂停";
  else if (local) status.textContent = state.localOffline ? "本地 DSH 未运行或端口未开启 · 正在重试" : "等待本地 DSH";
  else if (remote) status.textContent = state.webOrigin ? `正在连接 ${state.webOrigin}` : state.webError || "请打开 DSH Web 页面并确认连接";
  else status.textContent = "请选择本地或远程连接";
}

let statusError = false;
function showError(error) {
  statusError = true;
  status.dataset.state = "error"; status.textContent = error.message;
}
for (const [button, type] of [[annotate, "annotate"], [stop, "stop-operation"]]) button.addEventListener("click", async () => {
  const opening = button === annotate;
  pageActionPending = true;
  stop.disabled = annotate.disabled = true;
  pageFeedback.hidden = false;
  pageFeedback.textContent = opening ? "正在打开批注…" : "正在请求停止…";
  try {
    const result = await chrome.runtime.sendMessage({ type });
    if (result.error) throw new Error(result.error);
    pageFeedback.textContent = opening ? "批注工具已打开。" : result.stopped ? "已请求停止当前页操作" : "当前页没有正在运行的操作";
    if (opening) window.close();
  } catch (error) { pageFeedback.textContent = error.message; }
  finally { pageActionPending = false; stop.disabled = annotate.disabled = !pageActionsAvailable; }
});
async function send(message) {
  statusError = false;
  const result = await chrome.runtime.sendMessage(message);
  if (result.error) throw new Error(result.error);
  await refreshPending?.catch(() => {});
  await refresh();
}

enabled.addEventListener("change", async () => {
  enabled.disabled = true;
  try { await send({ type: "toggle", stopped: !enabled.checked }); }
  catch (error) { showError(error); }
  finally { enabled.disabled = false; await refresh().catch(showError); }
});
savePort.addEventListener("click", async () => {
  if (!port.reportValidity()) return;
  try { await send({ type: "port", port: Number(port.value) }); }
  catch (error) { showError(error); }
});
unpair.addEventListener("click", async () => {
  try { await send({ type: "unpair" }); }
  catch (error) { showError(error); }
});

await refresh().catch(showError);
// Each tick wakes the MV3 worker, so poll only while the popup is actually visible
// and stop as soon as it is hidden.
let timer;
const startPolling = () => { clearInterval(timer); timer = setInterval(() => void refresh().catch(showError), 1000); };
const stopPolling = () => clearInterval(timer);
document.addEventListener("visibilitychange", () => document.hidden ? stopPolling() : startPolling());
window.addEventListener("pagehide", stopPolling, { once: true });
if (!document.hidden) startPolling();
