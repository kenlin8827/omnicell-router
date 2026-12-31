# Canonical IR 协议与执行矩阵

状态：本文列出的内置协议已实现。可执行测试与 `ir/capabilities.ts` 是事实源；本文解释矩阵维度，不另维护一份容易漂移的逐 case 手工清单。

## 1. 转换覆盖

北向：OpenAI Chat Completions（`openai-chat`）、OpenAI Responses（`openai-responses`）、Anthropic Messages（`anthropic-messages`）以及按路径寻址的 Google Gemini 协议面（`google-gemini`；路由 `/v1beta/models/*`，`<model>` 支持单段或原始／百分号编码的多段 `provider/model`，`:generateContent`／`:streamGenerateContent`、`alt=sse`）。南向：同样这四种协议。每一跳都是“客户端协议 → Canonical IR → provider 协议”；响应与流沿反向路径经过同一 IR。

| 维度 | 完整组合 | 数量 | 可执行证明 |
| --- | --- | ---: | --- |
| 请求转换 | 4 北向 × 4 南向 | 16 | `backend/tests/ir/ir-matrix.test.ts` |
| 缓冲响应转换 | 4 南向 × 4 北向 | 16 | `backend/tests/ir/ir-matrix.test.ts` |
| 流式转换 | 4 客户端协议 × 4 上游协议 × 2 客户端形态（JSON／SSE）× 2 上游形态（缓冲／原生） | 64 | `backend/tests/ir/ir-matrix.test.ts` |
| 流式 posture | 客户端 `allow/deny/always` × 上游 `follow/stream/buffered` | 9 | `backend/tests/ir/ir-matrix.test.ts` |
| 原生链连续性 | 4 客户端协议 × 4 上游协议，覆盖核心、工具调用、指令、工具定义与压缩矩阵 | 每矩阵 16 | `backend/tests/pipeline/native-chain-e2e.test.ts` 与 `backend/tests/surfaces/surface-gemini.test.ts` |
| 原生 transport 与 JSON fallback | 四个 provider 实现 | 全部 | `backend/tests/providers/provider-native-streams.test.ts` |
| 脱敏持久化流语料 | Chat／Responses／Anthropic／Gemini golden JSON | 4 | `backend/tests/ir/ir-golden-fixtures.test.ts` 与 `backend/tests/fixtures/ir/` |
| 脱敏生产会话重放（对话中途 system） | Anthropic 输入 → Chat／Responses／Anthropic／Gemini，仅 mock（无 provider、无 HTTP 客户端） | 9 | `backend/tests/ir/prod-replay-system-placement.test.ts` 与 `backend/tests/fixtures/ir/prod-mid-system-replay.json` |

公共 fixture 只包含所有目标均可表达的语义：instructions、有序对话输入、函数定义与调用、工具结果、助手正文、终态与缓存 usage。它不意味着所有厂商特性都能移植。特性专项负例证明：不支持的映射必须显式失败，不得静默消失。

## 2. 能力与保真维度

`backend/src/ir/capabilities.ts` 是可执行特性矩阵。`ir-gates.test.ts`、`ir-conformance.test.ts`、`cache-integrity.test.ts` 与各协议面套件同时覆盖正向映射和拒绝路径。

| 维度 | Chat | Responses | Anthropic | Gemini |
| --- | --- | --- | --- | --- |
| 原生上游 SSE | 支持 | 支持 | 支持 | 支持 |
| 缓冲 JSON／流请求 JSON fallback | 支持 | 支持 | 支持 | 支持 |
| content parts | text、image、refusal | text、image、file、refusal | text、image、file | text、image、file、audio |
| 工具定义 | 仅 function（可移植） | function、custom、builtin | function | function |
| 结构化输出 | JSON object／schema | JSON object／schema | JSON schema 映射 | JSON object／schema |
| 推理控制 | effort 映射 | effort、budget、summary、签名 | budget、签名 | budget、thought 签名 |
| 工具结果错误状态 | 带内文本前缀（`[tool error] `） | 带内文本前缀（`[tool error] `） | `is_error` 字段 | `functionResponse` 中的 `error` 键 |
| 多候选 | 支持 | 不支持 | 不支持 | 支持 |
| 响应 annotations | 不支持 | 支持 | 支持 | 仅 opaque 载体扩展 |
| 请求缓存控制 | key 与载体自有断点；通用上游剥离异载体标记 | key、retention、options、part／item 断点 | system／part／tool／item `cache_control`，支持单个标记的 `ttl`，拒绝请求级 retention | 未声明支持 |
| item reference／有状态上游 | 不支持 | 支持 | 不支持 | 不支持 |

其他门禁覆盖媒体 source 类型、strict 工具 schema、allowed tool choice、并行工具调用、generation 字段、verbosity、logprobs、service tier、归因、metadata、item reference 与 stream options。同载体 opaque 扩展可以往返；异载体 opaque item／part 或无法忠实表达的关键特性抛 `unsupported_parameter`。客户端可见的 `error.message` 会点名特性、拨号出站协议、经 registry 拨号时的模型及其声明的 `protocols[]`，以及简短修复提示——不再是一句光秃秃的 “Protocol cannot…”。适配器不会把未知内容字符串化进 prompt，也不会静默丢弃签名推理、引用、工具定义或 usage 明细。

**插件 Chat 边界降级。** 插件兼容不是协议矩阵的能力。插件 wire 的 canonical 请求先经插件 Chat 边界（`toPluginChatRequest`）降级，再跑**同一套严格的** `openai-chat` 闸门：推理 item 的 `summary` 折入它本就渲染进 `reasoning_content` 的 item 文本（承载 prompt 的内容绝不丢弃），Chat 契约无法承载的输出塑形偏好（`text.verbosity`、`reasoning.summary`、`reasoning.include`、Responses 的 `include` 列表）在此丢弃而非让整个请求失败，无法承载的 builtin／custom 工具定义也被丢弃而 function 工具保留（复用下方共享的 `ir/portable-chat-compat.ts` 规则）。其余无法表达的特性（异载体 extension 工具定义、签名推理、缓存标记）仍到达闸门并显式失败。因此四大核心协议与 canonical IR 不会为插件放宽。

**Chat 输出方向剥离签名条目（ADR-0033 修订案）。** chat 客户端既无法渲染也无法回放不透明的推理 `signature` / `encrypted` 数据块，或带签名的工具调用——请求方向的门禁会拒绝它们，所以在这条线路上这些 token 按构造就是死重。为它们在中途拒绝整个轮次，会杀掉一个本来完美的答案（历史上 chat 表面客户端被 responses 线路模型服务时出现的 `Signed or encrypted reasoning replay` 错误）。因此 chat 表面边界（`surfaces/chat.ts` → `ir/portable-chat-compat.ts` 中的 `stripSignedOutputItemsForChat` / `stripSignedResponseForChat`）在**输出方向**剥离这个不透明字段：推理文本／summary 继续以 `reasoning_content` 输出，带签名的工具调用保留 name 与 arguments，而一个没有任何可渲染内容、只剩不透明字段的推理 item 会被丢弃。这绝不静默：计数会出现在 `ExecutionResult.strippedSignatures`、trace 的 `execution.strippedSignatures` 以及 `X-OCR-Stripped-Signatures` 响应头（以及末尾的 `ocr-summary` 帧）上；会话汇总携带 `strippedSignatures`／`strippedSignatureTurns`，控制台在有关键剥离的轮次时展示对应行。canonical 响应是拷贝而非就地修改——capture、历史与同 provider 回放继续保留签名——而**请求方向**保持严格：客户端把签名回放给 chat 线路仍会被拒绝（`reasoning_signature`）。原始的 `ChatEventEncoder` 同样保持严格；剥离只发生在它**之前**，且仅在表面边界。

**Chat 工具种类。** `openai-chat` 只宣称 **function** 工具。该 id 是 OCR 的可移植 OpenAI 兼容 Chat Completions 契约（小米／DeepSeek／Kimi 一类端点）。OpenAI 平台 Chat Completions 在 2025-08 增加了 `type:"custom"`（自由文本／Lark 或正则 grammar）；该方言**不属于**通用 `openai-chat` 线——若在全局矩阵打开，会把仅 OpenAI 支持的载荷转发给会拒绝或过滤它的兼容上游。Responses 继续承载 `custom` 与 `builtin`。直接调用严格闸门与适配器时仍会拒绝这些种类。可移植 Chat **边界**（`degradePortableChatTools`，由 `openai-chat` 执行器、插件 Chat 桥和拨号线扫描共享）则会对无法以其他方式服务的请求做降级：丢弃 builtin／hosted 与 custom 工具定义，保留 function 工具及其 schema，移除指向被丢弃工具的 tool_choice 引用（若已无任何工具则整个 tool_choice 丢弃），capture 与历史所见的 canonical 请求保持不变。`trace.request.droppedToolDefs` 记录被服务请求丢失的定义数，`trace.request.droppedTools` 记录具体 `{ type, name }`；会话汇总暴露 `droppedToolDefs`／`droppedToolTurns`／`droppedTools` 并在会话观测控制台展示数量与工具名。Codex／ChatGPT Desktop（Responses 的 `web_search` 与 `apply_patch`）因此能打到仅 chat 的上游；当模型同时声明了严格准入该请求的线（例如 `openai-responses`）时，那条线仍优先于降级 chat。异载体 extension 工具定义、签名推理与缓存标记仍是显式拒绝。

**对话中途的 system 指令。** 在第一个 user 轮次**之后**发来的 `system` / `developer` 项是轮次作用域的，不是 prompt 级的，它保持自己的下标（ADR-0051）。边界只在**一个**地方计算：`ir/system-placement.ts:planSystemPlacement` → `{ leading, midConversation, expired }`，切分点是第一个 `user` 消息或 `tool_result`；`prompt-optimizer.ts:normalizeMessages` 只可前置 `leading` 桶里的项；`compression/index.ts:buildHeadroomProjection` 仅把该桶投影为不可写上下文，并按索引只回写标记的纯文本项，因此 system/developer 指令永远不会被改写。`capabilities.ts:midConversationSystem` 是逐协议事实——`openai-chat` 就地渲染一条真正的 `system` 消息，`anthropic-messages` 渲染一条独立的对话中途 `{role:'system'}` 轮次（回传厂商的 `clear_at`，并由**编码后的载荷**推导 `mid-conversation-system-2026-04-07` / `mid-conversation-system-clear-at-2026-08-21` 两个 beta token，绝不来自配置表）；`openai-responses` 则渲染一条 `input` 中 `role` 为 `system`/`developer` 的消息项，位于客户端给出的原下标（项级缓存断点必须搭车时，该载体本来就会发出这么一个），而只有一个 prompt 槽位的 `google-gemini`（`systemInstruction`）保持**有文档的折叠**，且只合并纯文本项，于是客户端断点绝不会被重新锚定到改写后的文本上。`compatibility.foldMidConversationSystem`（provider 与 model 两级，默认关闭，只由 `systemPlacementFor` 读取）是给无法承载下标 > 0 的 `system` 消息的 chat-compat 宿主的运营者退路；无法放置的指令被折叠而非拒绝，因为 Claude Code 在被拒绝时会 sticky-reject 整个 beta 家族，一次 400 会连带禁用 `mid-conversation-tool-changes-2026-07-01`、`inline-tools` 与 `tool_reference`。作域已过的项（`clearAt: 'next_user_message'` 且其后有 user 或 tool 轮次）在**每一条** wire 上都不发送，折叠线也不例外——折叠一条已过期的规则恰恰是客户端要求移除的永久化。`clear_at_least` 属于 `context-management-2025-06-27`，不在此范围。

**工具结果错误状态。** `tool_result.isError` 是分档能力（`capabilities.ts` 中的
`toolResultError: 'field' | 'inband' | 'none'`）。Anthropic 拥有无损的 `is_error`
字段。chat 族线（openai-chat、systemone、所有插件线）将该状态带内重编码：渲染出的
工具消息文本携带单一来源的 `[tool error] ` 前缀（`ir/adapters/tool-error.ts`），
Gemini 则渲染错误形状的 `functionResponse`（`{ error: <text> }`），绝不落入
`{result:'ok'}` 兜底。规范 IR 与反向适配器不受影响——该编码只存在于南向渲染线上，
回显该标记的 chat 客户端仍会重放出普通成功结果。Responses 同样既无字段也无厂商约定，
因此也带内重编码：`function_call_output.output` 携带同一个 `[tool error] ` 前缀。
ADR-0054 §1 废弃了 `tool_result_error` 拒绝——它在一次生产会话里的代价是 96 条请求，
一次工具失败属于普通的 agent 流量，不值得为它让整轮失败。选线尊重**声明顺序**，该分档
不是超越声明顺序的择线权重：一条已准入请求的线保持拨号，即便后面的线能无损承载失败
标记——中途换载体等于重写渲染后的 prompt，并双向冷启动前缀缓存（工具失败时切一次，
下一轮重放一段没有该标记的历史时再切一次）。今天已无任何核心线声明 `'none'`，故该分档
不改变任何拨号；若某条线处于该档，它会像其他结构性拒绝一样被声明顺序扫描跳过，`field`
档不再享有额外优先权。

**工具关联标识。** 没有任何载体拥有工具关联 id 的**形状**：chat 客户端控制 `tool_calls[].id`，而 cursor-gateway 插件的 agent 循环（插件树不受 git 跟踪，在源码之外）会把**上一个上游**铸造的 id 重新注入历史——于是从冗长提供方起、落进 Responses 提供方的级联，会把一个新上游从未发过的字符串递回给它。严格的 Responses 上游会字段校验该串并返回 400。因此**出站请求侧**通过一个确定性映射渲染 `call_id`（`responsesCallId`，预算 `RESPONSES_CALL_ID_MAX_LEN`）：已在字符集与长度预算内的 id **逐字节原样**离开——按 `call_` / `toolu_` 形状取键的载体仍看到原值——其余变成 `call_` 加上按预算截短的 SHA-256 摘要（59 位十六进制 = 236 bit），形状也因此保住。该映射是幂等投影（`f(f(x)) === f(x)`），客户端重放网关已改写过的 id 会拿回同一个名字，调用与结果不会跨轮错位；确定性同样是重放前缀能被缓存的原因。**截断原文不是退路**——共享前缀的 id 会把两次调用悄悄合并成同一个关联 id，任何一侧都不报错；空白字符同理是哈希而不是剥离。工具**结果**的空关联 id 抛 `unsupported_parameter`，机器码为 `tool_call_id`，绝不铸造所有无标签调用共用的占位串；而 tool **call** 的空 `call_id` 不会被拒——它有 item id 可退；两者都没有时，`mintToolCallId`（`call_` 加 24 位十六进制，沿用 `syntheticId` 的命名空间）在读侧把它补上，而不是留一个空标签。映射**只存在于预算被强制执行的那一侧，且只作用于 `call_id` 字段**：canonical 状态、`store: true` 链路重放所用的会话存档、以及记录下的 canonical 响应都保留原 id，出站**响应侧不对 `call_id` 做投影**——把摘要交回客户端，它会与下一轮历史里的原值互不相认而成为 orphan，进而让配对修复用合成的“cancelled”占位结果覆盖客户端真正的工具结果。命名只发生在**响应**平面上。请求平面照抄客户端写下的名字，空也照抄：harness 每轮都会重发整段历史，若在读客户端请求体时造名，每次重发都会得到不同名字，出站前缀每轮都在变字节——这是客户端看不见也修不掉的冷缓存。所以把无名配对拒掉才是对无法往返数据的诚实结论，这也是有意不再把 `""` 转发给上游（它会在更晚、更不清楚的地方拒绝）。归档里**上游请求**的正文则是**渲染后**的形态，因为那才是真正发出去的字节。item `id` 是**另一张映射**（`responsesToolItemId`），预算更窄：`RESPONSES_TOOL_ITEM_ID_MAX_LEN` 约束的是 id **正文**，`fc_` / `ctc_` 的 item 类型前缀再加在前面（因此摘要型 item id 为 48 位十六进制 + 3 = 51 字符）。 上游没给 tool call 任何 id 时，锚点在**读到上游响应的那一刻**铸进 canonical 状态（`mintToolCallId`），于是 canonical 状态、`store: true` 重放的会话存档、归档与每个出站载体都只认**同一个名字**；wire 侧只为该规则之前存档的节点补槽位——若在渲染时才铸造，客户端会拿到一个存档里从未有过的锚点，`store: true` 的下一轮就会被本网关自己的 `tool_call_id` 门拒绝，而客户端什么都没做错。这个锚点同时填 `id` 与 `call_id`——空串的摘要是个常量，会把所有无 id 调用并成同一个名字——且流式编码器缓存该锚点，`output_item.added`、`output_item.done` 与终态响应绝不会给同一条目两个称呼。入站流式解码器遵守同一条规则：一个没带 id 的 Responses `function_call` 每帧都会被**独立读一次**，所以 `OpenAIResponsesStreamDecoder` 会记住它为该 output index 造过的名字，`output_item.done` 不会把客户端在流中拿到的锚点换成第二个；Anthropic 与 Gemini 的流式路径也按其缓冲路径的同一命名空间给无名调用命名。`extension` 条目的名字在**自己的 payload 里**，故编码器先读 payload id 再铸造（按类型取 `msg_` / `rs_` / `item_`，tool call 取 `fc_` / `ctc_`），且透传是**复制**——铸造出的名字不会就被写进记录下来的上游 payload。

## 3. 流式、背压与终态

| 关注点 | 契约 |
| --- | --- |
| 客户端 JSON + 原生上游 SSE | 排空上游事件并聚合为一个 IR 响应，再发送单个 JSON。客户端没有字节提交，重试／failover 仍合法。 |
| 客户端 SSE + 缓冲上游 | 把最终 IR 响应展开为规范事件，再编码成客户端原生 SSE 生命周期。 |
| 客户端 SSE + 原生上游 SSE | 上游只解码一次，逐 IR 事件中继，再为客户端编码一次。注册表累积同一批事件对象完成 usage／记账。 |
| 慢客户端 | 两种 node transport 都等待 `drain`，生产路径不建立无界帧历史队列。 |
| 取消 | 迭代器提前退出取消上游 body；正常断连处理按中继契约继续排空终态 usage。 |
| 提交点 | 响应头／首个 SSE 字节提交后，不重试，也不追加 JSON 错误终态；发送保留规范错误码的协议原生 SSE 错误帧（由 encode 顶部终态闩锁保护），随后关闭流且不附带 `[DONE]` 或合成的 `finish_reason`。 |
| 总超时／idle 超时 | 默认：缓冲 30 分钟；流式总时长 60 分钟；流式 idle 5 分钟。provider 配置可覆盖。 |
| 语义累积 | 正文／工具／推理等累积文本合计 32 MiB 字符上限。 |
| SSE 解析器 | 单个未终止帧／data 载荷限制 32 MiB；包含大量完整小帧的大网络 chunk 合法。 |
| 原始流抓包 | 独立 256 KiB 上限，不影响语义事件投递。 |

## 4. 缓存计费与请求控制

| 载体 | 缓存输入 usage 来源 | 其他保留的 usage |
| --- | --- | --- |
| Chat | `usage.prompt_tokens_details.cached_tokens` | reasoning、audio、prediction token 明细 |
| Responses | `usage.input_tokens_details.cached_tokens` | reasoning、audio、prediction token 明细 |
| Anthropic | `cache_read_input_tokens` | cache creation 总量与 5m／1h 分桶 |
| Gemini | `usageMetadata.cachedContentTokenCount` | reasoning／thought token 数 |

缓冲与原生流式两条路径都映射为 `CanonicalResponse.usage.cachedInputTokens`；北向 JSON 与 SSE 编码器输出对应载体的等效字段。Prompt cache key、retention／options 与客户端缓存断点保留在规范请求类型中。有槽位的载体原生消费该控制；无法使用的控制按 ADR-0053 处理：丢弃不花代价时丢弃（隐式缓存线路上的断点、没有 key 寻址缓存的线路上的 `cache.key`），否则拒绝（生命周期、未建模的 options）。通用 OpenAI-compatible 上游渲染前剥离异载体扩展，但保留 `prompt_cache_key`。

客户端**声明**的断点在目标声明该槽位时被翻译、绝不窄化（ADR-0052）：Anthropic 的 `cache_control` 在同一个位置变成 Responses 的 `prompt_cache_breakpoint`——part 标记落在内容 part，item 标记落在 `function_call` / `function_call_output` / `message` item，因此缓存的正是客户端要求的前缀。逐断点的 `ttl` 与未知标记种类被拒绝（`cache_ttl`、`cache_part_breakpoint`）而不是窄化——且 ttl 的拒绝与档位无关：丢弃边界的线路不能因此把生命周期一并吞掉，因为丢弃用字节论证，生命周期按时间计价。system-prompt 标记沿命名它的种类（`system_breakpoint`）：线路有槽位时**原生放置**（Anthropic `system[].cache_control`、合并后的 chat `system` 消息），既无槽位也无隐式缓存时拒绝，载体自动缓存整个前缀时**丢弃**（Responses、Gemini）——与指令文本折叠是槽位的实现细节，绝不是判定。线路无法使用的已声明断点或请求级缓存 key，在丢弃不花代价时被丢弃（ADR-0053，2026-12-25 修订）：不写入线上并计入 `trace.request.droppedCacheMarkers`，永不拒绝。有两种情形成立，且编码正文与不带该控制的同一请求逐字节相同（`tests/ir/cache-dropped.test.ts`）：自动缓存整个前缀的载体（Responses、Gemini）上的断点；以及没有 key 寻址缓存的载体（`anthropic-messages`、`google-gemini`）上的 `cache.key`——入站 `prompt_cache_key` 仍用于网关会话身份与捕获，但它在出站线路上没有可操控的缓存条目。`openai-chat` 与 `openai-responses` 按 key 寻址缓存条目，因此 `cache.key` 在那里保持原生、绝不丢弃。每条线路在 `capabilities.cacheDroppable` 中按种类声明可丢弃项，绝不通过让 `cache` 非空来表达，因此被丢弃的控制绝不会被误认为路由可以偏好的槽位。因丢弃不花代价不成立而仍被拒绝的：请求级**生命周期**（`cache_retention`——Anthropic 没有请求级字段，Gemini 完全没有寿命控制，窗口在两边都无处可落；Responses 上的 `cache_ttl`）以及线路无槽位时的未建模控制（`cache.options`）。Responses **读取器**识别同一个 item 槽位，因此 item 级标记能往返，而不是在任何门禁报告它之前就消失。

## 5. 压缩管线

压缩在路由与上游渲染前执行，不会变成第二套执行 IR。

| 阶段 | 修改边界 | 完整性契约 |
| --- | --- | --- |
| RTK | 仅 `tool_result` item 的 text part | 不重写 assistant tool-call arguments、工具定义、缓存标记、签名或 extension part。确定性转换保持前缀稳定；有损压缩器必须带自己的标记。 |
| Headroom | 可选外部 Chat `/v1/compress` 投影 | 投影／转换失败、非 200、messages 数量不匹配与 `compression_skipped` 全部 fail-open 到原 IR；投影失败暴露 `headroomSkippedReason`。 |
| Caveman | 仅追加 system instructions | 原前缀顺序与内容不变；重复注入确定且幂等。 |

`backend/tests/ir/compression-integrity.test.ts` 同时钉住上述规则和抓包顺序：客户端方向记录压缩前的客户端协议 body，上游方向记录实际压缩后的 provider payload。

实际运行的每个阶段都记录在 `trace.request.compression`（RTK 节省字节与改写类型、headroom token 减少与会话前缀重放、caveman 级别，以及 fail-open 时的 `headroomSkippedReason`），并汇总到会话级 `compression` 聚合；会话观测 UI 以计数展示，悬停或展开才列出明细，确保成功响应不会掩盖跳过或降级的压缩轮次（`backend/tests/pipeline/compression-observability.test.ts`）。

## 6. 抓包保真

抓包留在两条物理 HTTP 交换上，不落在 IR：客户端事件保留客户端协议 envelope，上游事件保留实际 provider wire body。因此经过 IR 转换不会把任何一侧替换成规范调试载荷。

“原始 wire”是运维表述，不承诺逐字节归档：JSON 可能重序列化，执行路径移除指令时抓包也同步清理，凭证默认脱敏，并存在体积上限／截断。上游流式响应原始抓包明确限制为 256 KiB，但不截断语义 delta。

## 7. 验证入口

- `bun run test`——隔离、无外网供应商调用的完整测试。
- `bun run test -- ir-matrix ir-golden-fixtures provider-native-streams compression-integrity system-placement prod-replay-system-placement stream-resource-boundaries`——聚焦转换／资源套件。
- `bun run bench:ir`——本地确定性基线：四种请求渲染、四种原生解码、长上下文、10k delta、64 种流式组合、慢客户端背压与并发堆使用。结果是机器测量，不是可移植的 CI 时间阈值。
- `bun run test:live`——只有显式设置 `OCR_LIVE_TEST=1` 和 `OCR_LIVE_PROVIDERS` 才执行。每个选中 provider 需要独立的 `OCR_LIVE_<PROTOCOL>_API_KEY` 与 `_MODEL`；可选 `_BASE_URL`、`_TIMEOUT_MS` 和 Chat `_ORGANIZATION`。运行缓冲／原生流的文本与工具调用契约，返回缓存 usage 时如实报告，不打印凭证，缺配置标记 `skipped`，绝不计作 `pass`。

实网检查没有真正对相应账号与模型运行前，不能算入普通 CI 的兼容性证据。

## 8. 明确边界与后续工作

- Gemini 既可作为上游载体，也可作为网关入站协议面：按路径寻址的 `/v1beta/models/*` 路由接受 `:generateContent` 与 `:streamGenerateContent`（动作大小写不敏感，支持 `alt=sse` 与请求体 `stream`），`<model>` 支持单段或原始／百分号编码的多段 `provider/model`，并注册在协议面表中用于检测与计量；畸形的 `<model>:<action>` 尾部（空段、尾斜杠）返回 400 `unsupported_parameter`。其它 Gemini API（token 计数、上下文缓存管理）以及网关协议面之外的显式代理透传仍按各自的路由策略处理。
- Responses 北向 Conversations、background 执行／轮询与自动 truncation 均显式拒绝，不是已实现的网关功能。
- 插件 model-service API v1 仍是有版本的 Chat 执行器边界；未宣称也未实现插件原生 IR v2。
- System One 是决策协议，不是另一种 chat item 协议面。
- 同载体 opaque 扩展可往返，不等于具备跨厂商可移植语义。新方言需要忠实适配器映射和一致性 fixture，否则必须可见地拒绝。
- Golden fixture 与本地模拟证明网关行为，不能替代每个 provider／model 组合的实网账号互操作测试。
- OpenAI 平台 Chat `custom` 工具暂缓：该方言的编解码应挂在**默认关闭的 provider 级能力**之后，而不是全局 `OPENAI_CHAT` 矩阵。在相应 ADR 落地前，把 custom／builtin 的 agent 流量路由到具备 Responses 能力的上游可保留完整工具集；打到仅 chat 的模型时，边界会按上文规则丢弃无法承载的工具定义（`droppedToolDefs` 数量与 `droppedTools` 列表）而不是让整轮失败；会话控制台会展示该损失及被丢弃的工具名。
- Anthropic `clear_at_least`（`context-management-2025-06-27`）未实现；ADR-0051 只覆盖对话中途指令上的 `clear_at: 'next_user_message'`，该记录的任何内容都不应被理解为清除工具结果。
