const $ = selector => document.querySelector(selector);
const status = $("#status");
const port = $("#port");
const confirmWeb = $("#confirm-web");
const modeButtons = [["local", $("#mode-local")], ["remote", $("#mode-remote")]];
let webPage;
let changingMode = false;

function cancelConfirmation() {
  confirmWeb.hidden = true;
  webPage = undefined;
}

async function request(message) {
  const result = await chrome.runtime.sendMessage(message);
  if (result.error) throw new Error(result.error);
  return result;
}

function reportError(error) {
  status.dataset.state = "error";
  status.textContent = error.message;
}

async function send(message) {
  await request(message);
  await refresh();
}

async function changeMode(mode) {
  if (changingMode) return;
  changingMode = true;
  cancelConfirmation();
  for (const [, button] of modeButtons) button.disabled = true;
  try { await request({ type: "set-mode", mode }); }
  catch (error) { reportError(error); }
  finally { changingMode = false; }
  await refresh().catch(reportError);
}

for (const [mode, button] of modeButtons) button.addEventListener("click", () => void changeMode(mode));
$("#stop-local").addEventListener("click", () => void changeMode(null));
$("#connect-web").addEventListener("click", async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const url = new URL(tab?.url);
    if (tab.incognito || !(url.protocol === "https:" || url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
      throw new Error("请先打开 HTTPS DSH Web 页面或本机 DSH 页面");
    }
    webPage = { tabId: tab.id, origin: url.origin };
    $("#web-origin").textContent = url.origin;
    confirmWeb.hidden = false;
  } catch (error) { reportError(error); }
});
$("#cancel-web").addEventListener("click", cancelConfirmation);
$("#allow-web").addEventListener("click", () => {
  const page = webPage;
  cancelConfirmation();
  if (page) void send({ type: "connect-web", ...page }).catch(reportError);
});
$("#disconnect-web").addEventListener("click", () => void send({ type: "disconnect-web" }).catch(reportError));
$("#annotate").addEventListener("click", () => void send({ type: "annotate" }).catch(reportError));
$("#setup").addEventListener("click", async () => {
  try {
    const state = await request({ type: "status" });
    if (state.connectionMode !== "local") return;
    const selectedPort = state.port;
    if (!Number.isSafeInteger(selectedPort) || selectedPort < 1 || selectedPort > 65535) throw new Error("连接端口无效");
    await chrome.tabs.create({ url: `http://127.0.0.1:${selectedPort}/setup` });
  } catch (error) { reportError(error); }
});
$("#save-port").addEventListener("click", () => {
  if (port.reportValidity()) void send({ type: "port", port: Number(port.value) }).catch(reportError);
});
$("#unpair").addEventListener("click", () => void send({ type: "unpair" }).catch(reportError));
$("#file-access").textContent = await chrome.extension.isAllowedFileSchemeAccess()
  ? "已允许引用本地 HTML 页面" : "引用本地 HTML：请在浏览器扩展详情中开启「允许访问文件网址」。";

async function refresh() {
  if (changingMode) return;
  const state = await request({ type: "status" });
  if (changingMode) return;
  const local = state.connectionMode === "local";
  const remote = state.connectionMode === "remote";
  const waiting = local && !!state.pairing;
  for (const [mode, button] of modeButtons) {
    button.disabled = false;
    button.setAttribute("aria-pressed", String(state.connectionMode === mode));
  }
  $("#local-options").hidden = !local;
  $("#remote-options").hidden = !remote;
  $("#connect-web").hidden = !!state.webOrigin;
  $("#disconnect-web").hidden = !state.webOrigin;
  if (!remote || state.webOrigin) cancelConfirmation();
  $("#pairing").hidden = !waiting;
  $("#code").textContent = waiting ? state.pairing.code : "";
  if (document.activeElement !== port) port.value = String(state.port ?? 43187);
  $("#unpair").hidden = !state.paired;
  $("#annotate").disabled = !state.connected;
  status.dataset.state = state.connected ? "connected" : waiting || state.webOrigin ? "waiting" : "offline";
  if (local) {
    if (state.connected) status.textContent = `本地已连接 · ${state.availableTabs} 个标签页`;
    else if (waiting) status.textContent = "等待 DSH 确认验证码";
    else status.textContent = state.localOffline ? "本地 DSH 暂未响应，正在等待重连" : "等待本地 DSH · 请确认 Host 已运行";
  } else if (remote) {
    if (state.connected) status.textContent = `远程已连接 · ${state.webOrigin} · ${state.availableTabs} 个标签页`;
    else if (state.webOrigin) status.textContent = `正在连接 ${state.webOrigin}`;
    else status.textContent = state.webError || "请在当前 DSH Web 页签发起连接";
  } else status.textContent = "选择本地或远程连接";
}

await refresh().catch(reportError);
const timer = setInterval(() => void refresh().catch(reportError), 2000);
window.addEventListener("pagehide", () => clearInterval(timer), { once: true });
