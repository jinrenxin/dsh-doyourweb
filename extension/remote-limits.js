export const WEB_FRAME_LIMIT = 3 * 1024 * 1024;
export const LEGACY_WEB_FRAME_LIMIT = 192 * 1024;
export const WEB_FRAME_TOO_LARGE = "浏览器响应超出远程连接大小限制";
export const GATEWAY_RECOMMENDED_BYTES = 5 * 1024 * 1024;

const encoder = new TextEncoder();

export function uplinkLimits(window) {
  if (!Number.isSafeInteger(window?.maxBytes) || window.maxBytes < 1
    || !Number.isSafeInteger(window.frameOverheadBytes) || window.frameOverheadBytes < 0) {
    return { maxResponseBytes: LEGACY_WEB_FRAME_LIMIT };
  }
  return {
    gatewayInboxBytes: window.maxBytes,
    maxResponseBytes: Math.min(WEB_FRAME_LIMIT, Math.max(0, window.maxBytes - window.frameOverheadBytes - 16 * 1024)),
  };
}

export function responseBudget(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= WEB_FRAME_LIMIT ? value : LEGACY_WEB_FRAME_LIMIT;
}

export function responseFits(data, budget) {
  return data.length <= budget && encoder.encode(JSON.stringify(data)).length <= budget;
}

export function responseOverflow(data) {
  try {
    const { id } = JSON.parse(data);
    if (Number.isSafeInteger(id)) return JSON.stringify({ id, error: WEB_FRAME_TOO_LARGE });
  } catch { return undefined; }
}
