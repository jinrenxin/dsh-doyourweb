(() => {
  const origin = location.origin;
  const marker = Symbol.for("doyourweb.web-bridge.v1");
  if (globalThis[marker]) return origin;
  globalThis[marker] = true;
  let disconnect;
  chrome.runtime.onConnect.addListener(runtime => {
    if (runtime.name !== "doyourweb-web-bridge-v1" || runtime.sender?.id !== chrome.runtime.id) return;
    disconnect?.();
    const channel = new MessageChannel();
    const page = channel.port1;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      if (disconnect === close) disconnect = undefined;
      try { page.postMessage({ type: "close" }); } catch { /* The page unloaded. */ }
      page.close();
      try { runtime.disconnect(); } catch { /* The worker exited. */ }
    };
    disconnect = close;
    runtime.onDisconnect.addListener(close);
    runtime.onMessage.addListener(message => {
      if (message?.type === "close") close();
      else if (message?.type === "frame" && typeof message.data === "string") page.postMessage(message);
    });
    page.onmessage = event => {
      const message = event.data;
      if (message?.type === "ready" || message?.type === "close" || message?.type === "frame" && typeof message.data === "string") {
        try { runtime.postMessage(message); } catch { close(); }
      }
      if (message?.type === "close") close();
    };
    page.onmessageerror = close;
    page.addEventListener("close", close, { once: true });
    window.postMessage({ source: "doyourweb-extension", type: "connect", version: 1 }, origin, [channel.port2]);
  });
  window.addEventListener("pagehide", () => disconnect?.());
  return origin;
})();
