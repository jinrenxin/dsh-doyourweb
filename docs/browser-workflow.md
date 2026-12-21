# 浏览器工作流与诊断

本指南对应 `0.3.1-fork.1`，基于上游 `0.3.1`。

<a id="remote-workflow-zh"></a>

## 本地与远程连接

- **本地**：在扩展弹窗选「本地」，从同机 DSH 的「浏览器 → 连接设置」打开配对审批页，核对六位配对码。直接访问回环 URL 只能查看连接指引，审批须从 DSH 打开。配对完成后可以关闭弹窗和配对页，扩展会在后台重连。
- **远程**：在同一个 Chrome 或 Edge 中打开目标网页与已登录的 DSH Web。远程入口使用 HTTPS（回环地址也可使用 HTTP）。激活 DSH Web 页签，在扩展弹窗点「远程 → 连接此 DSH 网页」，核对站点地址并确认。此页签通过 DSH Remote 双向流承载连接；扩展弹窗可以关闭，承载页签须保持打开。关闭或刷新承载页会断开连接并使旧引用失效；重新连接后用 `@` 重新选页。
- **会话与文件边界**：在原 DSH Web 承载页的目标会话里用 `@` 选中并发送远程网页引用。仅该会话可在原连接在线期间使用它；本地会话浏览器访问开关不会授权远程浏览器窗口。远程模式只支持普通 HTTP(S) 标签页，承载页及与其同源的标签页不会列出。`file://`、基于本地文件路径的上传与投放均需本地配对。远程 DSH 的 `@` 不列出桌面应用；本机窗口引用、连接器和 DSH 原生自动电脑操作见[页面批注与应用控制](annotations-and-apps.md)。
- **传输容量与截图**：「浏览器 → 诊断日志」可查看远程传输容量。支持协商时，单条响应最高 **3 MiB**（含 Base64 和 JSON），还受 Gateway 上行缓冲区及协议开销限制；旧链路沿用旧容量。需要扩大缓冲区时，从 Host 本机打开「本机 Gateway 设置」，确认保存推荐的 **5 MiB**，然后重新连接；保存可能短暂中断其他远程连接。`browser_capture` 优先使用 PNG；远程响应超限时以 CSS 像素、JPEG 质量 80 重截一次，仍超限可只截当前视口。工具返回保存在 Host 的路径和媒体类型。

## 引用与批注

本机「浏览器 → 应用」提供连接器会话开关，可限制到一个窗口。关闭或更换目标后原开关授权失效；手动引用仍保留。右侧「开始」页的「使用程序 · DoYourWeb」也可进入应用页。「使用教程」说明 `@` 引用与浏览器、应用工具。

点击左导航“浏览器”，或选择右侧“开始”页的“浏览器 · DoYourWeb”，即可打开面板。点击面板上方的“连接设置”才会打开配对网页。“设置”可以隐藏左侧栏入口、修改其名称，保存后立即生效，并保留在当前 DSH 客户端；隐藏入口不影响开始页。

“使用教程”提供连接、引用、批注的示意图，并说明 CDP、WebMCP、MCP/CLI、DSH 自动电脑操作和诊断的工作方式。示意图不读取真实路径、配对码或用户页面。

点 DSH 左导航的“浏览器”，在当前会话右侧查看“网页”“应用”和“打开日志”。点击网页或应用会追加到当前输入草稿，保留已有文字、引用和附件；`@` 菜单仍可使用。写好任务后由你发送。没有打开会话时，可以查看列表和连接设置。

网页、应用、页面批注和主动引用的诊断日志在消息里显示为可展开引用。收纳只影响显示，发送给模型的原始内容不变。

批注面板打开时始终展开，Esc 退出元素选取。点击「收纳」会停止选择元素，让网页恢复正常的鼠标与键盘操作。点击距页面边缘 16 像素的「批注」按钮，即可恢复浮窗原位置、说明和截图选项。重新选择元素不会清空说明。“关闭”则清除未完成批注。

0.2.0 可将当前说明“暂存”到待加入队列；选择另一元素时也保留上一条未完成说明。队列中的“编辑”恢复该条，“删除”只移除本页暂存条目；收纳和连接重附着会保留队列。批注绑定选定时的会话，切到其他会话不能误加入；切回原会话后继续。确认“加入聊天草稿”后移出本页队列，聊天草稿中的内容由 DSH 编辑，不承诺从浮窗撤回。整个过程不自动发送。

网页搜索支持标题、网址和浏览器名。按 ↑↓ 聚焦结果，回车加入草稿，Esc 返回搜索框。仅一条匹配时可直接在搜索框按回车。侧栏页签支持方向键、Home 与 End；无搜索结果可清除搜索，载入失败可重试。长标题悬停可查看全文，图标加载失败使用统一的网页/应用图标。引用卡显示原文字符数，展开后保留完整内容；字符数是展示信息，不表示 token 数或节省量。

README 的浏览器面板图由当前组件使用已安装 DSH 的 React/UI 图元及示例数据渲染；它不是完整 DSH 宿主截图。批注图来自真实组件与本地测试页；连接页图来自真实页面与示例配对请求。

## DOM 读取与导航

默认读取真实文档的首个 `body`（兼容存在多个 `body` 节点的页面），保留其内部普通 Shadow DOM 和 iframe 内容。`scope: "main"` 仅在存在唯一可见 main 时使用该区域，否则回退至文档 body。显式 `selector` 必须得到一个唯一读取根；逗号选择器本身有效，但匹配多个根时会报歧义，不会静默取第一个。`query` 会先检查匹配数：0 条返回 `not_found`，多条返回带选择器与摘要的 `ambiguous` 候选列表，均不覆盖当前快照。

同一标签页在文档未变化（URL 与 epoch 不变）时默认保留最近 8 个 DOM 快照，上下文注入或再次读取不会使刚拿到的旧快照立即失效；保留版本均支持 `cursor` 分页与 `browser_act`（若引用元素未出现在最新窄范围快照中，会在派发前自动刷新该范围的 `aria-ref`）。动作派发、导航、页面重载、WebMCP 调用与空闲释放仍会立即使旧快照失效；读取其他标签页不影响当前标签页。同一会话授权多个标签页时，省略 `tab` 参数会默认选择最近活跃的在线已授权标签页。`omittedChars` 是当前快照文本尚未返回的字符数，不是整页遗漏字符数，也不是 token 数。例如返回 `cursor: "abcd1234:200"`、`omittedChars: 600` 时，用该 cursor 继续读剩余快照文本。

导航使用 `step.value`，例如先读取当前页，再调用：

```json
{"snapshot":"<latest snapshot ID>","steps":[{"op":"navigate","value":"https://example.com"}],"observe":"summary"}
```

`url` 和 `target` 不是目标 URL 的参数别名。缺少 value 或 URL 协议不受支持时，整个动作批次会在派发前拒绝，不执行前序动作。本地和远程均支持导航到 HTTP/HTTPS；`file://` URL 仅限本地模式。导航后先重新读取再执行其他动作。

在浏览器工具栏打开 DoYourWeb 扩展，点“停止当前页操作”。导航后等待验证时也可以停止。`expect` 在 `timeout` 毫秒内等待可见性、指定文本、输入值或完整 URL，默认 8000 ms。停止或超时后，下一次读取的 `lastAction` 仍保留已完成步骤及可能不确定的效果。

## 本地诊断

“打开日志”记录 `host_send → extension_receive → api_settle → extension_response → host_response` 阶段，包含关联编号、方法、时间、耗时、版本和归类错误码。最多保存 600 条，仅在本机内存保留；可停用、清空或导出。不记录命令参数、页面正文、URL、token、Cookie 或原始错误信息。重启插件后清空。

日志不会自动加入聊天。“引用到草稿”才会追加日志引用，发送后日志将进入你配置的模型上下文。阶段耗时为从主机投递到收到该阶段标记的累计时间，不应将它们相加解释为网络延迟。

## 拖拽、文件投放与网络请求

`browser_act` 在新鲜快照上支持：

```json
{"op":"drag","selector":"#card","toSelector":"#column"}
{"op":"drop","selector":"#upload-zone","files":["E:\\Work\\image.png"]}
{"op":"drop","selector":"#drop-zone","data":{"text/plain":"example"}}
```

`drag` 的源与目标必须在同一 frame，可使用 `ref/toRef` 或 `selector/toSelector`；iframe 用同一个 `frame` 指定。基于本地路径的投放与上传仅限本地配对，而且要求用户在会话中明确提供绝对路径；选择页面不代表授权披露本地文件。远程模式仍可使用同 frame 元素拖拽及仅含 MIME 数据的投放。失败或不确定结果不应自动重放。

`browser_network_requests` 必须先传 `action: "start"`，只记录之后的请求，不恢复历史、不自动刷新页面。省略 action 或传 `list` 返回默认 10 条、最多 20 条；用 `query`、`errorsOnly`、`includeStatic` 筛选，使用返回的 `nextAfterId` 作为下一页 `afterId`。默认略过成功的静态资源。`details` 加 `requestId` 查看单条时序和 MIME 类型；`clear` 清空，`stop` 移除监听器。

最多保留 200 条，超过后淘汰旧记录；空闲释放调试连接时清空。返回 `capturingSince`，明确起始时间。仅记录 HTTP(S) 请求方法、去掉查询/片段/凭据的 URL、资源类型、状态码和时序，不记录请求头、响应头或正文。URL 路径本身仍可能包含站点业务标识。

扩展断开、调试器脱离或空闲释放都会停止并丢弃本次采集。断线期间查询会报告页面不可用；恢复连接后查询返回未采集，不会恢复历史或自动继续，需要再次 `action: "start"`。当前侧栏没有网络采集面板，状态与记录通过 `browser_network_requests` 查询。

`browser_capture` 保存在 Host 默认目录中的截图通过归属索引保留 24 小时或最近 50 份，只在下次截图时清理。未被索引的旧截图、无关文件与编辑过的文件保留；长期使用的图片请复制保存。较小的 `snapshotChars` 若放不下初始快照，会明确返回 `readRequired`，按提示调用 `browser_read`。

<a id="english"></a>

## English

<a id="remote-workflow"></a>

### Local and Remote Connections

- **Local:** Select **本地** (Local) in the extension popup. On the same computer, open **Browser → Connection settings** in DSH and match the six-digit pairing code. The bare loopback URL only shows connection instructions; approval starts in DSH. Once paired, the extension reconnects with the popup and pairing page closed.
- **Remote:** In the browser with your target tabs, open and sign in to DSH Web. Use an HTTPS DSH Web entry (HTTP is accepted for loopback addresses). With the DSH Web tab active, select **远程** (Remote) → **连接此 DSH 网页** (Connect this DSH page) in the popup, verify the displayed origin and confirm. The DSH Web tab carries the link over DSH Remote's bidirectional stream. The popup can close, but keep the carrier tab open. Closing or refreshing it disconnects and invalidates existing references; reconnect and select the target again.
- **Session and file scope:** Select the target with `@` and send the reference from the intended conversation in the carrier tab. Its agent can use that remote tab only while the original link is live. Local window-level conversation access does not grant access to remote tabs. Remote mode lists regular HTTP(S) tabs, excluding the carrier tab and tabs on its origin. `file://`, uploads from local paths and file drops from local paths require local pairing. Remote DSH `@` does not list desktop apps. See the [app guide](annotations-and-apps.md#english) for local Windows app references, connectors and native DSH Computer Use.
- **Transfer and captures:** Check the remote transfer capacity under **Browser → Diagnostics**. A negotiated response can carry up to **3 MiB**, including Base64 and JSON, but the usable Gateway inbox and protocol overhead can reduce it; legacy links keep their earlier limit. To raise the inbox where supported, open **本机 Gateway 设置** (Local Gateway settings) on the Host, confirm saving the recommended **5 MiB** and reconnect. Saving may briefly interrupt other remote streams. `browser_capture` uses PNG first and retries an oversized remote response once as JPEG at quality 80 and CSS-pixel scale. If both exceed the limit, try capturing the viewport only. The result gives the Host-side file path and media type.

### Browser Tools and Diagnostics

DOM reads use the first actual document body (avoiding strict-mode failures when a page contains duplicate body nodes), preserving its normal shadow content and iframe content. `scope: "main"` selects a unique visible main landmark, otherwise falls back to the document body. Explicit `selector` must resolve to one root; comma selectors work with one match, while multiple matches produce an ambiguity error. `query` pre-checks the match count: 0 matches return `not_found`, and multiple matches return an `ambiguous` candidate list without overwriting saved snapshots.

Each tab retains up to 8 recent DOM snapshots for the same unchanged document (`url` and `epoch`), so additional reads or context injection do not immediately invalidate an earlier snapshot. Retained snapshots continue to work for `cursor` pagination and `browser_act` (automatically refreshing Playwright `aria-ref` mappings if a narrower read happened in between). Actions, navigation, reloads, WebMCP calls, and idle detach still invalidate prior snapshots; reading another tab never affects the current tab. When multiple tabs are authorized in a conversation, omitting `tab` defaults to the most recently active live authorized tab. `omittedChars` counts remaining characters in the already-generated snapshot text, not all unread page characters or tokens. For example, `cursor: "abcd1234:200"` and `omittedChars: 600` mean that cursor continues the remaining snapshot text.

For navigation, first read the current page, then use the JSON example above: the destination belongs in `step.value`. `url` and `target` are not aliases. A missing value or unsupported URL scheme rejects the entire batch before any preceding action is dispatched. HTTP/HTTPS works in both modes; `file://` URLs require Local mode. Read the new page before further actions.

Open DoYourWeb in the browser toolbar and select **Stop current page operation** to cancel the active tab's operation, including verification after navigation. `expect` waits up to `timeout` milliseconds for visibility, text, an input value or the exact full URL. The default is 8000 ms. A later read's `lastAction` retains completed steps and any uncertain effects after a stop or timeout.

Use **Browser** in DSH's left navigation or **浏览器 · DoYourWeb** on the right sidebar's start page to open the panel. **Pages**, **Apps**, **Diagnostics**, **Connection tutorial** and **Settings** share the panel. Selecting a page or app appends a reference to the current draft, preserving text, references and attachments. The `@` menu remains available; the human sends the draft. Without an open conversation, the panel can still list objects and open setup.

Open **Connection settings** from DSH to approve pairing. Settings can hide or rename the left navigation entry and persist in the current DSH client. Hiding the entry leaves the start page available. The tutorial uses authored illustrations without real paths or pairing information, and explains CDP, WebMCP, MCP/CLI, native DSH Computer Use and diagnostics.

Page/app context, annotations and explicitly referenced logs display as expandable chips. This changes presentation only; the original serialized model context remains intact.

The annotation panel stays expanded while open. Esc exits element picking. **Dock** leaves an edge button, preserves the draft and position, and stops picking so the page receives normal mouse and keyboard input. Restore from the edge button; selecting another element retains the comment. **Close** clears the unfinished annotation.

In 0.2.0, **Stage** keeps the current note in a pending queue; selecting another element also preserves the previous unfinished note. Edit restores a staged note, while delete removes only that pending item. Docking and reattachment retain the queue. Notes remain bound to their original conversation; switch back before adding them. Confirmed notes leave the page queue and enter the DSH chat draft, where they can be edited before sending. The toolbar does not retract content already added to chat and never sends the chat automatically.

Panel tabs support arrow keys, Home and End. Empty search results offer clear-search, and loading errors offer retry. Long titles expose their full text on hover; failed icons share page/app fallbacks. Context chips show their original character count and expand to full text. This count is presentation metadata, not a token count or saving.

The README panel preview renders the current component with the installed DSH React/UI primitives and sample data; it is not a full DSH host screenshot. The annotation preview uses the real component on a local fixture; the setup preview uses the real page with a sample pairing request.

Diagnostics keep up to 600 in-memory metadata events: correlated command stages, method, timestamp, elapsed time, version and categorized error code. They retain no command arguments, URLs, page text, tokens, cookies or raw errors. Disable, clear or export them from **Open logs**; restarting the plugin clears them. Logs enter a draft only when explicitly referenced, and enter model context only when that draft is sent. Stage timings are cumulative from host dispatch to receipt of each marker; adding them does not measure network latency.

`browser_act` supports the `drag` and `drop` examples above on a fresh snapshot. Drag source and destination share a frame; use `ref/toRef` or `selector/toSelector`, with `frame` for iframes. Uploads and drops that use local file paths require local pairing and exact absolute paths explicitly supplied by the user in the conversation. Same-frame element drags and MIME-only drops do not require local paths. Never replay failed or uncertain effects automatically.

Use `browser_network_requests` with `action: "start"` before the activity. Capture cannot recover past traffic and never reloads/replays requests. `list` (the default) returns 10 entries, up to 20, with `query`, `errorsOnly`, `includeStatic` and `afterId` filters. Use the returned `nextAfterId` for pagination. Successful static resources are hidden by default. `details` plus `requestId` returns timing/MIME metadata; `clear` removes entries and `stop` removes listeners.

Capture retains up to 200 entries, evicts older entries and clears on idle debugger detach. `capturingSince` states the start time. Only HTTP(S) methods, redacted URLs, resource types, statuses and timing are recorded. URL queries, fragments, credentials, headers and bodies are excluded; URL paths may still contain site-specific identifiers.

An extension disconnect, debugger detach or idle release stops and discards the capture. Queries while disconnected report that the page is unavailable. After reconnection, queries report that capture is stopped; reconnecting neither recovers traffic nor restarts recording. Send `action: "start"` again. There is currently no network panel in the sidebar; use `browser_network_requests` for status and records.

`browser_capture` results saved in the default directory on the Host have an ownership index and retain up to 24 hours or the latest 50 captures, cleaned only when the next screenshot is taken. Older unindexed, unrelated and edited files remain untouched; copy images elsewhere for long-term use. If `snapshotChars` cannot fit initial context, an explicit `readRequired` result directs the model to `browser_read`.
