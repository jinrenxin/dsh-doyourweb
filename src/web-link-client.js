import { responseBudget, responseFits, responseOverflow } from "../extension/remote-limits.js";

/** Join the extension's page-local port to one authenticated DSH Remote stream. */
export function browserWebLink(window, namespace, onChange) {
  let active;

  function close(link, reason) {
    if (active !== link) return;
    active = undefined;
    clearTimeout(link.timer);
    link.controller.abort();
    link.stream?.dispose();
    try { link.port.postMessage({ type: "close", reason }); } catch { /* Port unloaded. */ }
    link.port.close();
    onChange();
  }

  function receive(event) {
    const data = event.data;
    if (event.source !== window || event.origin !== window.location.origin || event.ports?.length !== 1
      || data?.source !== "doyourweb-extension" || data.type !== "connect" || data.version !== 1) return;
    if (active) close(active, "连接已替换");
    const link = { port: event.ports[0], controller: new AbortController() };
    active = link;
    link.timer = setTimeout(() => close(link, "DSH Host 连接超时"), 8000);
    link.port.onmessage = event => {
      if (active !== link) return;
      const frame = event.data;
      if (frame?.type === "close") return close(link, "扩展已断开");
      if (!link.key || frame?.type !== "frame" || typeof frame.data !== "string") return;
      const data = responseFits(frame.data, link.maxResponseBytes) ? frame.data : responseOverflow(frame.data);
      if (!data || !responseFits(data, link.maxResponseBytes)) return;
      try { link.stream.send(data); } catch { close(link, "DSH Host 已断开"); }
    };
    link.port.onmessageerror = () => close(link, "扩展消息异常");
    link.port.addEventListener("close", () => close(link, "扩展已断开"), { once: true });
    void (async () => {
      try {
        const service = namespace();
        if (!service?.connect) throw new Error("当前 DSH Host 尚未加载 DoYourWeb 远程连接功能");
        link.stream = service.connect({}, link.controller.signal);
        for await (const item of link.stream) {
          if (active !== link) break;
          if (!link.key && item?.type === "ready" && /^[a-f0-9]{64}$/.test(item.key)) {
            clearTimeout(link.timer);
            link.key = item.key;
            link.maxResponseBytes = responseBudget(item.maxResponseBytes);
            link.port.postMessage({ type: "ready", ...(item.maxResponseBytes === undefined ? {} : { maxResponseBytes: link.maxResponseBytes }) });
            onChange();
          } else if (link.key && item?.type === "frame" && typeof item.data === "string") {
            link.port.postMessage({ type: "frame", data: item.data });
          } else throw new Error("DSH Host 返回了无效连接消息");
        }
        close(link, "DSH Host 已断开");
      } catch (error) { close(link, error.message || "连接失败"); }
    })();
  }

  const onPageHide = () => { if (active) close(active, "DSH 页面已离开"); };
  window.addEventListener("message", receive);
  window.addEventListener("pagehide", onPageHide);
  return {
    get key() { return active?.key; },
    dispose() {
      window.removeEventListener("message", receive);
      window.removeEventListener("pagehide", onPageHide);
      onPageHide();
    },
  };
}
