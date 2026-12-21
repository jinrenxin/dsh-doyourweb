import { randomBytes } from "node:crypto";
import { GATEWAY_RECOMMENDED_BYTES } from "../extension/remote-limits.js";
import { approvalScript } from "./auth.js";

const MIB = 1024 * 1024;
const ACTIVE_FIBER = 2;
const MAX_MIB = 32;
const matchesGateway = entry => entry?.options?.id === "typert-gateway" && entry.options.name === "@deepseek-ai/dsh-api-gateway";

export function gatewaySettings(ctx) {
  const find = entries => {
    const matches = Array.from(entries || []).filter(matchesGateway);
    return matches.length === 1 && matches[0].fiber?.state === ACTIVE_FIBER ? matches[0] : undefined;
  };
  let saving = false;
  function status() {
    const editor = ctx.get?.("configEditor");
    const entry = find(ctx.get?.("loader")?.entries?.());
    const bytes = entry?.fiber.effectiveConfig?.streamInboxBytes;
    const valid = Number.isSafeInteger(bytes) && bytes > 0;
    return { ...(valid ? { gatewayInboxBytes: bytes } : {}), editable: valid && !saving && !!editor?.edit && find(editor.entries?.()) === entry };
  }
  async function save(bytes) {
    if (!Number.isSafeInteger(bytes) || bytes < MIB || bytes > MAX_MIB * MIB || bytes % MIB) {
      throw new Error(`请输入 1–${MAX_MIB} 之间的整数 MiB。`);
    }
    if (saving) throw new Error("Gateway 设置正在保存。");
    const editor = ctx.get?.("configEditor");
    const entry = find(editor?.entries?.());
    if (!entry || !status().editable) throw new Error("当前 DSH Gateway 配置暂不可编辑。");
    if (status().gatewayInboxBytes === bytes) return status();
    saving = true;
    try { await editor.edit(entry, current => ({ ...current, streamInboxBytes: bytes })); }
    finally { saving = false; }
    return status();
  }
  return { status, save };
}

export function gatewaySettingsPage() {
  const nonce = randomBytes(16).toString("base64");
  const script = `${approvalScript("transfer")}
const form=document.querySelector('form'), value=form.elements.mib, preset=document.querySelector('#preset');
const summary=document.querySelector('#effective'), notice=document.querySelector('#status');
let editable=false, busy=false;
function buttons(){value.disabled=form.elements.save.disabled=preset.disabled=busy||!editable}
async function api(action,data={}){
  const key=await approvalReady;
  const response=await fetch('/transfer/api',{method:'POST',headers:{'Content-Type':'application/json','X-DSH-Key':key},body:JSON.stringify({action,...data})});
  const result=await response.json();if(!response.ok)throw Error(result.error||response.status);return result;
}
function update(state){editable=state.editable;summary.textContent=Number.isSafeInteger(state.gatewayInboxBytes)?new Intl.NumberFormat('zh-CN').format(state.gatewayInboxBytes)+' 字节':'暂未读到生效值';buttons();}
async function load(){try{update(await api('gateway-status'));notice.textContent=editable?'':'当前 Gateway 暂不可编辑。'}catch(error){notice.textContent=error.message;}}
preset.onclick=()=>{value.value=${GATEWAY_RECOMMENDED_BYTES / MIB};value.focus()};
form.onsubmit=async event=>{
  event.preventDefault();if(busy||!editable||!form.reportValidity())return;
  if(!window.confirm('保存后 Gateway 可能重载，暂时断开所有远程连接。确认保存？'))return;
  busy=true;buttons();notice.textContent='正在保存…';
  try{
    const bytes=value.valueAsNumber*${MIB};const state=await api('gateway-save',{bytes});update(state);
    notice.textContent=state.gatewayInboxBytes===bytes?'已核验生效。请重新连接远程浏览器。':'已保存，尚未确认生效。请重新加载此页核验。';
  }catch(error){notice.textContent=error.message}finally{busy=false;buttons()}
};
load();`;
  return { nonce, html: `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DoYourWeb · 远程传输</title>
<style>:root{color-scheme:light dark}body{font:15px/1.6 system-ui,sans-serif;margin:0}main{max-width:640px;margin:36px auto;padding:0 20px}form{display:flex;flex-wrap:wrap;align-items:end;gap:8px}label,input{display:block}input,button{font:inherit;padding:6px 10px}input{width:90px}output{display:block;margin:14px 0}</style>
<main><h1>远程传输</h1><p>当前 Gateway 上行缓冲区：<strong id="effective">正在读取…</strong></p><p>此设置由本机 DSH 保存，影响所有远程流。保存时现有远程连接可能短暂中断。</p>
<form><label for="mib">缓冲区（MiB）<input id="mib" name="mib" type="number" min="1" max="${MAX_MIB}" step="1" required disabled></label><button id="preset" type="button" disabled>填入推荐 5 MiB</button><button name="save" type="submit" disabled>保存</button></form><output id="status" aria-live="polite"></output></main><script nonce="${nonce}">${script}</script></html>` };
}
