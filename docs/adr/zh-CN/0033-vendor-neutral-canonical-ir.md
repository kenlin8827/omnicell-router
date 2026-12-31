# ADR-0033 — 协议面与 wire 之间的厂商中立规范 IR

- 状态：已接受（已实现）
- 日期：2026-11-18；完成于 2026-11-19
- 取代：ADR-0008 §9 中“规范 chat 链”的表述

## 背景

ADR-0008 曾把所有转换统一到 `ChatCompletionRequest`。那是务实的桥，不是中立模型：chat 没有 typed items、item 生命周期、签名推理、多段工具结果和中立的缓存控制对象。旧链因此会丢弃 Anthropic document、签名／隐去思考与多模态工具结果，压平 Responses typed items，并不得不在 Chat 中间形态上叠加厂商补丁。

以转换为产品的网关，不能拿某个厂商的 API 形状当语义模型。模型必须在它们之上。

## 决定

1. **Canonical IR 是唯一语义模型**，位于 `backend/src/ir/`，采用 item 语义而非 Chat message 语义：
   - `instructions` 是一等字段，与对话 `input[]` 分离；
   - typed `input[]` / `output[]`（`message`、`tool_call`、`tool_result`、`reasoning`、`item_reference`、`extension`）保留 item id、状态与顺序；
   - typed content parts（`text`、`image`、`file`、`audio`、`refusal`、`extension`）保留媒体来源、引用、签名与缓存断点；
   - 工具是 typed union：`function`、`custom`、`builtin`、`extension`；`tool_choice` 包含 Responses `allowed_tools`；
   - tool call 同时保留 item `id` 与关联 `callId`；在响应平面上，目标要求对象（`anthropic-messages`、
     `google-gemini`）时非法参数 JSON 仍显式失败（`tool_arguments`），绝不编造可执行参数；在请求平面的
     历史回放上，对象型 wire 经 `ir/adapters/tool-arguments.ts` 无损解包双重编码的 JSON 对象，并对剩余
     非对象历史参数（如 Responses `custom_tool_call` 自由文本或上一轮截断/畸形 JSON）做确定性包装
     （`custom_tool_call` 为 `{ input: raw }`，其余为 `{ raw }`），既保留全部字节与前缀缓存稳定，又关闭
     准入/编码器分裂（ADR-0054 §4）。
     没有 item id 的载体（Chat、Anthropic、Gemini）把 tool-call id 同时填进两个槽位，而 Responses wire
     拒绝不以 `fc_` / `ctc_` 开头的 `function_call` / `custom_tool_call` item id（“Expected an ID that
     begins with 'fc'”，参数 `input[n].id`）。因此 Responses 适配器由传入的 tool-call id 确定性派生 item id
     （`responsesToolItemId`）；`call_id` 只要落在自身字段预算内**且**在共用字符集 `[A-Za-z0-9_-]` 内就保持原值（字符集与长度是两条规则，只测字符集会放过 120 字符的 id），否则换成确定性的 `call_` 前缀 SHA-256 摘要
     （`responsesCallId`，预算 `RESPONSES_CALL_ID_MAX_LEN`）——上游 Responses 接口字段校验该串长度，超长直接 400，而带进来的
     id 不由我们塑造（chat 拥有 `tool_calls[].id`，插件 agent 循环会把上一个上游铸造的 id 重新注入）。两张映射都不许清洗或截尾
     **原文**：同一段历史每轮必须派生出同一个 id，否则重放的 prompt 前缀翻篇、上游 prompt cache 失效；共享前缀的两个 id
     也绝不能合并成同一个关联 id。投影**只作用在出站请求侧的 `call_id` 字段**——canonical 状态、`store: true` 链路重放的会话存档、记录下来的 canonical 响应
     都保留原 id（**上游请求**的归档记录的是真正发出的字节，即渲染后的形态），因为把摘要交回客户端会在下一轮历史里与原值互不相认、被判为孤儿，随后配对修复会用合成的“cancelled”占位
     覆盖客户端真正的工具结果。已带正确前缀的 item id（真正的 Responses 重放）原样透传，
     缓冲编码器与流式编码器共用同一派生逻辑，因此同一 item 在 `output_item.added` 与终态响应之间不会换 id；
     上游**没给 id** 的 tool call（宽松的 OpenAI 兼容服务器返回不带 `id` 的 `tool_calls[]`）只取
     **一个**铸造锚点，同时填进 item id 与 `call_id`：绝不用空串的摘要——那是个常量，会让同一响应里
     所有无 id 调用并成一个客户端无法区分的 item id——也绝不留空 `call_id`，那是任何回复都无法指名的串，
     客户端拿它重放时还会被出站预算拒掉。铸造前缀按 item **类型**取（tool call 用 `fc_` / `ctc_`，其余用 `msg_` / `rs_` / `item_`）；
     `extension` 条目的名字先读它**自己的 payload**，再决定要不要铸造，否则缓冲路径与流式路径会给出两个名字；透传也是**复制**——
     把铸造出的名字写回 payload，就等于写进了记录下来的上游 item；
     锚点由**读侧**铸进 **canonical 状态**，且所有适配器共用**同一个命名空间**（`ir/tool-identity.ts`）——canonical 状态正是会话存档记录、
     捕获归档、以及每个载体渲染所依据的那一层；若在渲染时才造名，存档里那一轮就没有名字，`store: true` 的下一轮会被本网关自己的闸门拒绝。
     入站流式解码器对同一条目会**读不止一次**（`output_item.added`，再 `output_item.done`，且累加器让后一帧替换前一帧），所以它必须记住为该
     output index 造过的名字；没有这份记忆，流中交给客户端的锚点就不是工具结果所配对的那个。命名只发生在**响应**平面：请求平面照抄客户端写下的
     名字（空也照抄），因为 harness 每轮重发整段历史，读请求体时造名会让出站前缀每次重发都变字节。因此对**什么都没命名**的配对，结论是在出站闸门
     拒绝（`tool_call_id`），而不是改名；
   - 推理正文、摘要 part、签名与加密内容是不同字段——正文绝不改标为摘要；
   - generation、结构化输出、推理、缓存、有状态请求与归因控制都有显式规范字段；
   - usage 保留缓存输入、缓存写入、推理、音频与预测 token 明细；
   - 流式使用厂商中立的 item 生命周期（`StreamEvent`），包含 text／refusal／reasoning／summary 完成事件与终态事件。

2. **每个北向协议面直接解析为 IR**。Chat Completions、Responses、Anthropic Messages 与路径寻址的 Gemini `generateContent` 保持各自外部线协议。Gemini 同时也是**出站** provider 协议。System One 仍是独立决策协议，不是 chat item 模型。

3. **每个南向 provider 都消费并返回 IR**。OpenAI Chat、OpenAI Responses、Anthropic Messages 与 Gemini `generateContent` 各有独立适配器。编排器、路由、会话历史、RespStore、usage 计费与协议面编码器都不需要 Chat 中间形态。

   Chat 只留在明确边界：Chat 协议面／provider 适配器、有版本的插件 Chat 契约、外部 Headroom API、旧磁盘数据迁移，以及显式测试这些边界的测试。

   物理布局与此一致：中立流工具在 `ir/stream.ts`（`createEventAccumulator`、`canonicalResponseToEvents`）；Chat SSE 编解码在 `ir/adapters/openai-chat-stream.ts`，与 `adapters/openai-chat.ts` 同级；端点作用域的 tool-markup 恢复（ADR-0034）在 `providers/`，不进 IR 核心。

4. **厂商知识命名空间化，丢失必须可见**。载体自有数据放在 `VendorBag` 或 `extension` item／part。同载体转换可原样回放；异载体 opaque item、不支持的媒体来源、工具种类、引用、签名或缓存控制抛 `IrUnsupportedError`，映射为 `400 unsupported_parameter`，绝不置空或 JSON 字符串化成另一种含义。Gemini grounding／logprob 响应元数据在存在忠实目标映射前，保留为 opaque extension 输出。
   客户端显式传入的 `safetySettings`、`thinkingConfig.includeThoughts`、`imageConfig` 与非纯音色 `speechConfig` 保存在请求的 Gemini 厂商数据中。Gemini 出站在流式和非流式请求中均回放这些设置，即使客户端仅指定是否返回思考内容而省略预算。`thinkingConfig.includeThoughts` 是**输出塑形偏好**（只决定响应是否展示思考摘要，绝不进入 prompt）：Gemini wire 原样回放，其余协议在可移植边界丢弃（`gemini.include_thoughts`），Gemini 协议面仍把上游推理渲染为 thought 片段。其他协议拒绝其余 Gemini 参数（`safety_settings`、`image_config`、`speech_config`）；仅裸 `speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName` 通过 `audioOutput.voice` 无损桥接至支持音频的 Chat。未知 `responseModalities` 以 `output_modality` 拒绝，`responseLogprobs` / `logprobs` 映射至规范字段 `logprobs` / `topLogprobs`（无槽位协议拒绝）。

5. **渲染 payload 前经过同一能力闸门**。每个南向适配器调用 `assertCanonicalRequestSupported`，依据 `ir/capabilities.ts` 的可执行矩阵检查。矩阵覆盖 content／source 种类、工具、结构化输出、推理、状态、generation、归因与缓存断点。客户端专用的 `stream_options` 由北向 Chat 编码器消费，不误报为上游能力缺失。插件兼容**不是**该矩阵的能力：插件 wire 的 canonical 请求先经插件 Chat 边界（`providers/executors/plugin-adapter.ts` 的 `toPluginChatRequest`）降级，再跑**同一套严格的** `openai-chat` 闸门。该边界按目标 wire 能力投影：把推理 item 的 `summary` 折入目标本就渲染进 `reasoning_content` 的 item 文本（仅当目标不支持结构化摘要），保留目标原生支持的控件与工具种类，并丢弃目标无法承载的**输出塑形偏好**（`text.verbosity`、`reasoning.summary`、`reasoning.include`、Responses 的 `include` 列表，以及非 Gemini wire 上的 Gemini `thinkingConfig.includeThoughts`）。承载 prompt 的内容只折叠、绝不丢弃，其余无法表达的特性仍然显式失败，因此该边界不会放宽四大核心协议或 canonical IR。

6. **payload 使用显式白名单**。provider 不把客户端请求对象 spread 进上游正文。通用 OpenAI-compatible Chat 仍按缓存完整性闸门要求，在自身边界剥离载体专属缓存标记；这是刻意的适配器策略，不是第二套规范模型或跨协议转换链。

7. **流式能力如实声明**。四个内置 provider——OpenAI Chat、Responses、Anthropic 与 Gemini——都把原生上游 SSE 解码为 IR 事件。上游返回 JSON 仍是受支持的 fallback，通过同一套规范事件与终态语义展开。客户端与上游的流式轴相互独立：JSON 客户端可以把原生上游 SSE 聚合成单个响应，SSE 客户端也可以接收由缓冲上游结果合成的事件。Responses 流式期间分配的 item id，在 item 完成事件与终态响应中原样复用。

8. **转换工作与缓冲均有界**。每个边界只解析或渲染一次；流式逐事件中继。单个未终止 SSE 帧与累积语义文本各有 32 MiB 上限；上游流式原始抓包独立限制为 256 KiB，不截断语义 delta；客户端写入等待 drain，不为慢客户端建立无界队列。迭代器提前退出会取消上游 body；正常客户端断连的计费路径仍会排空终态 usage。核心路径不再有全对全转换器矩阵或重复 Chat 往返。一致性与资源套件覆盖长上下文、高频 delta、超大帧、取消、超时和背压；`bun run bench:ir` 记录机器相关的延迟与堆测量，不设置脆弱的通用时间阈值。

## 命名

- **协议 id = wire id**（落盘、控制台、插件 manifest 的 `protocol`、内部执行器键——只有一套词汇，2026-11-19 / 2026-11-20 修订）：`openai-chat`、`openai-responses`、`anthropic-messages`、`google-gemini`、`systemone`，以及任何 model-service 插件声明的协议 id（裸协议名，绝不是 SDK npm 包）。一个 `WireKind` 值就是它的协议 id——没有第二套“短 wire”拼写。插件侧的清单由已加载的插件 manifest 推导得出，不在这里穷举——见下。
- **旧输入别名**（只读，永不写出）：退休的 `openai-compatible` / `openai` / `responses` / `anthropic` / `google`，以及入站面 `chat` / `responses`，在每个读取边界（`wireFor`、`protocolForWire`、probe、dispatch trace、`trace/persist.ts` 回放）由 `providers/protocol.ts` 归一化，因此改名前的归档与 def 保持同样的路由与展示。不重写任何落盘数据。
- **无歧义展示**（2026-11-20 修订）：控制台各处（徽标、tooltip、编辑表单）统一展示完整规范 id（`openai-chat`、`openai-responses`、`anthropic-messages`、`google-gemini`、`systemone`），消除短别名（`chat`/`responses`/`messages`）可能带来的归属歧义。
- **IR 类型**：`CanonicalRequest`、`CanonicalResponse`、`InputItem`、`OutputItem`、`StreamEvent`。

> 修订（2026-11-20）：将 `openai-compatible` 更名为 `openai-chat`，使所有内置协议统一遵循 `<vendor>-<api>` 命名范式（`openai-chat`、`openai-responses`、`anthropic-messages`、`google-gemini`），并移除短徽标别名表以消除歧义；`openai-compatible` 保留为只读历史输入别名。

## 修订（2026-12）——wire 词汇由注册表驱动

插件宿主是“存在哪些 wire”的唯一权威：model-service manifest 声明 `wires: []`，`getModelServicePlugin(wire)` 匹配已加载插件的 `PluginView.wires`。此前所有靠“点名厂商”来回答“这是不是插件协议”的地方都犯了同一个错——一个没人点名的插件协议会掉进 OpenAI 兼容 chat wire，随之而来的 `400` 被归咎于上游。

- `backend/src/providers/plugin-wires.ts` 是唯一的桥：宿主在每次注册表重建的尾部 PUSH 当前认领的 wire 集合（`claimPluginWires`），每个决策点 ASK（`isPluginWire`）。核心文件不再列举任何插件协议，新插件协议无需改核心。
- 消费者及其推导来源：`wireFor`（`providers/wire.ts`）在核心形态之后把插件 wire 解析为自身（插件不得吞并核心 wire）；`DispatchingProvider`（`providers/executors/dispatch.ts`）与 `ProviderRegistry`（`providers/registry.ts`）通过注册表构建插件执行器，插件缺席时该 wire 保持 UNSET，于是 dispatch 以 wire id 报错而不是转到 chat 执行器；控制台词表（`providers/vocabulary.ts`）仅在已安装插件认领时追加插件 wire；`CLIENT_PACKAGE_FALLBACK`（`opencode/credentials/def-materialize.ts`）对每个插件 wire 都替换为 `openai-chat`（自带传输的插件按定义没有客户端 SDK 段），而不是逐个列举厂商。
- 因此 `WireKind` / `ProbeKind` / `ProviderConfig.type` / `ModelRegistration.wire` 都是开放的：核心字面量供读者阅读，插件 id 为 `string & {}`。此处写成封闭枚举就是插件注册表的漂移双胞胎。
- 引导下限：`plugin-wires.ts` 的 `NATIVE_WIRES`（`qoder`、`workbuddy`）是身份表而非分发表——OCR 原生协议 id 的 wire 就是它自身，携带它的 def 必须在插件缺席时也能解析到该 wire（def 可能早于安装存在，而 wire 在启动时就已决定，远早于缺失的执行器有机会报错）。

## 实现状态

- 核心执行与观测链只使用 IR；旧 route 级 Chat 转换库与 Chat chunk 累积器已删除。
- Responses 续接节点保存规范 input／output items（`v: 2`）；只有回放旧恢复记录时才进行 Chat 转换。
- `backend/tests/ir/ir-conformance.test.ts` 钉住跨协议顺序、工具与媒体保真、推理、缓存控制、usage、显式失败、流式生命周期／id 稳定性与有界转换工作。
- `backend/tests/ir/ir-matrix.test.ts` 执行 16 项请求、16 项缓冲响应、64 项流式与 9 项 posture 组合。脱敏 golden 流 fixture、压缩／缓存完整性与资源边界套件列于 `docs/design/protocol-matrix.zh-CN.md`。
- `bun run test:live` 是显式 opt-in 的真实账号契约入口，不进入隔离测试；跳过配置绝不是 provider 兼容性证据。`bun run bench:ir` 提供本地性能基线。
- ADR-0008 §9 现在陈述 IR 不变量，不再描述规范 Chat 链。

## 后果

- 用更多显式类型与适配器替换隐式丢失和两两补丁。
- 每个新载体必须声明能力并通过一致性语料。
- “缓冲上游 + 合成客户端 SSE”不得描述为原生 provider 流式。
- 不支持的厂商方言不得静默接受：要么实现忠实映射，要么显式失败。

## 修订案 —— 从 `protocols[]` 做保真南向拨号

OCR 自有模型携带 `protocols: string[]`（ADR-0010）。北向转入 Canonical IR 不变。南向拨号按请求选择：

1. 解析模型有序协议集（模型覆盖 → 目录模型 → 服务商 def → 目录服务商）。
2. 若入站面协议 id 在集合中，拨它（同载体保真）。
3. 否则按声明顺序试用其余 id；第一条 `assertCanonicalRequestSupported` 放行的胜出（能力升线）。
4. 若无一明确放行，尝试首个裁决未知的协议。全部明确拒绝时，报告 `protocols[0]` 的拒绝原因。若已有上游调用失败，后续跳过保留该错误。

一次尝试仍只说一条线。多协议是拨号集合，不是并行扇出。插件 wire 与 `systemone` 仅在被列出时参与；拨号器从不臆造。

## 修订案 —— 结构性拒绝与故障转移分开上报

`assertCanonicalRequestSupported` 的裁决是关于「（候选所拨 wire × 本次请求形状）这一对」的事实。对同一候选重试不会改变它，因此候选池对它的处理与「失败的尝试」不同：

- 被拒候选**不消耗故障转移名额**：`failoverAttempts` 不递增、不进入 `failoverPath`、不占用出站限流名额，也不触发熔断探测（先检查协议兼容性，再申请半开探针）。因此，三成员组合里若首位成员的 wire 无法承载该请求，剩余链仍有三份尝试额度，而不是两份。
- 拒绝记录在 `structuralSkips[]`（`{ model, wire, code, message }`，为空时该字段缺席）上，使 trace 与控制台能说明某成员为何从未服务，而不是与「根本没轮到」混为一谈。
- `failoverPath` 保持原义：真正被拨号并被拒绝的成员。「剩余可用」的计算同时扣掉两种集合。
- 若**所有**候选都被结构性拒绝，候选池抛出门禁自身的错误——模型 id、声明的 `protocols[]`、不受支持的字段——客户端看到的拒绝与真正拨号时一致；泛化的「no available models」会掩盖真实原因。
- 两类拒绝即使看似结构性，仍按「尝试绑定」处理：`reasoning_signature`（跨协议签名剥离在链已故障转移后执行）与通用 Chat 拨号会剥离的缓存断点码（`carrierExtensions: false`）。因此扫描使用与拨号执行器相同的剥离策略——会剥离标记的 wire 不等于无法承载该请求。
- **未知**裁决（入站命中短路、能力矩阵未描述的插件/决策 wire、或非门禁异常）绝不授权跳过：只有门禁自身抛出的带类型 `IrUnsupportedError` 才可以。
- 控制台从 trace 读取同一字段（`execution.structuralSkips`）并渲染在当轮的模型单元格上，与故障转移路径分开显示：「未发出请求即被排除」与「试过被拒」是两种事件；否则一条悄悄失去成员的链路与一条更慢的链路无从区分。

## 修订案 —— 声明顺序不会为「保真」让位

`pickDialWireDecision` 曾在声明顺序扫描**之前**跑一趟保真倾向：带失败工具结果（`tool_result.isError`）的请求优先拨错误档为无损 `field` 的 wire，理由是「开放 Chat 的行内档不得悄悄降级掉一条声明过的 Anthropic 线本可无损承载的流量」。这一趟已删除——它没有买到扫描本来买不到的东西，却要前缀缓存付账：

- 它覆盖了一条**已经准入**该请求的 wire。档次只是一个退化的偏好，不是拒绝：Chat 的 `toolResultError` 是 `'inband'`，会渲染 `[tool error] ` 标记，请求在本就是 operator 声明在前的 wire 上可服务，却仍被换走。
- 这个属性会在会话中途翻转。一次工具调用失败，当轮的拨号集合就被重排；下一轮重放的是一段没有该标记的历史，顺序又弹回去。历史首个差异之后的每一个提示词字节都会变两次，本来在命中前缀缓存的会话于是白白冷启动两次。
- 「救援」本来就有归宿：扫描跳过**拒绝**的 wire 并继续往下。所以一条链走到带错误的 wire 上仍会落上去，而首条 wire 准入的链则永不移动。`field` 恰在它是唯一剩下的档次时才被选中——那正是它值钱的时刻。

留下的规则本就是隐含的那条：**wire 由它「做不到什么」决定，而不是由它「做得更好什么」决定。** 声明顺序是路由契约；保真只决定某个成员是否被跳过。待拒绝台账（ADR-0054）把 `openai-responses` 从 `toolResultError: 'none'` 移开之后，核心 wire 里不再有哪条会拒绝带错误标记的工具结果，跳过路径只为真正的结构性缺口而存在。

## 修订案 —— 可移植 Chat 丢弃非 function 工具定义（2026-12-18）

Codex、ChatGPT Desktop 这类 Responses 客户端每轮都会发送宿主内置工具（`web_search`）与自定义自由格式工具（`apply_patch`）。仅声明可移植 `openai-chat` 契约的模型过去会在闸门处以 `400 unsupported_parameter` 让整轮失败。可移植 Chat 边界现在共用一条降级规则（`ir/portable-chat-compat.ts` 的 `degradePortableChatTools`），由 `openai-chat` 执行器、插件 Chat 桥与拨号线扫描共同应用：丢弃 builtin 与 custom 工具定义，保留 function 工具及其 schema，移除指向被丢弃工具的 `tool_choice` 引用（若已无任何工具则整个 choice 丢弃），capture、历史、会话状态所见的 canonical 请求保持不变；丢失数量记录在 `trace.request.droppedToolDefs`，具体名称记录在 `trace.request.droppedTools`（`DroppedToolDef[]`：`{ type: 'builtin' | 'custom', name }`），使成功响应不会掩盖损失。会话汇总携带 `droppedToolDefs`、`droppedToolTurns` 与按工具归组的 `droppedTools` 列表；控制台在会话观测的行、卡片、会话摘要与逐请求行中展示数量与工具名。

严格闸门本身不放宽：`assertCanonicalRequestSupported` 与直接调用 `irToChatRequest` 仍拒绝 `openai-chat` 上的 builtin／custom 工具。降级是边界策略（与插件兼容折叠同类），不是协议矩阵的能力。选线仍先跑严格准入扫描，因此同时声明了可承载该请求的线（`openai-responses`）的模型仍会走那条线；只有在没有任何声明线严格准入时才选降级 chat。异载体 extension 工具定义、签名推理与缓存标记仍是显式拒绝。这是对第 4 条「绝不置空」规则的一个有意、狭窄的例外：上游根本无法表达这些工具种类，丢弃它们能让普通 function 工具与对话继续，且 trace 会记录损失。

## 修订案 —— Chat 表面在输出方向剥离签名条目（2026-12-20）

chat 表面的客户端由 responses 线的模型服务时，只要上游发出携带不透明 `signature`／`encrypted` 的推理条目（或带签名的工具调用），流就会以 `400 unsupported_parameter: Signed or encrypted reasoning replay` 中途死亡。这些字节在该线上**按其构造就是死重**：请求方向的闸门同样拒绝它们，chat 客户端永远无法回放——为一个客户端用不上的数据掐断本已完美的回答，是更糟的失败。

chat 表面边界（`surfaces/chat.ts`，经由 `ir/portable-chat-compat.ts` 的 `stripSignedOutputItemsForChat`／`stripSignedResponseForChat`）现在只在**输出方向**剥离不透明字段：推理文本／摘要继续以 `reasoning_content` 流动，带签名的工具调用保留其名称与参数，毫无可渲染内容的纯不透明推理条目则被丢弃。canonical 响应只做拷贝、绝不原地修改——capture、历史与同载体回放完整保留签名（提示词完整性）。损失绝不沉默：数量记录于 `ExecutionResult.strippedSignatures`、`trace.execution.strippedSignatures` 与 `X-OCR-Stripped-Signatures` 头（缓冲响应与尾部 `ocr-summary` 帧皆然）；会话汇总以 `strippedSignatures`／`strippedSignatureTurns` 镜像它，控制台在有关键剥离的轮次时在会话行与卡片展示。

刻意保持严格的部分：**请求方向**（客户端向 chat 线回放签名仍以 `reasoning_signature` 拒绝）、原始 `ChatEventEncoder`／`irToChatResponse` 闸门（剥离发生在它们之前、仅在表面边界），以及其余一切无法表达的输出特性。这覆盖上一修订案结尾那句的一半适用范围——「签名推理」仅在**请求方向**仍是显式拒绝。

## 修订案 —— 输出上限按目标模型目录声明夹取（2026-12-21）

客户端按自己的模型行发言：antigravity gateway 插件为 `gemini-4-neon-high` 转发 `maxOutputTokens = 262144`，该 tier 解析到的物理模型目录行声明 `limit.output = 131072`，上游于是以 `400 ... Range of max_tokens should be [1, 131072]` 拒绝整轮，而不是给出更短的回答。`limit.output` 现在以 `ModelRegistration.maxOutputTokens` 随注册走（`providers/boot-direct.ts` 读取 `catModel.limit.output`，缺失时回退到 provider def 的 `limit.output`），共享助手 `ir/generation-limit.ts:clampMaxOutputTokens` 在请求值更大时把 `generation.maxOutputTokens` 降到该候选的声明上限。夹取同时施加于编排器的逐候选派发（先于任何上下文预算计算，因此所有派生请求、压缩预留与 effort 阶梯都继承夹取值）与 provider registry 的 execute 入口——所有拨号必经的单一收口——从而 SystemOne 决策调用与任何直接执行也被覆盖。它只会降低：未超上限的请求、或目录行未声明 `limit.output` 的模型，请求保持字节不变。

该上限在所有能重新抬高请求值的线上都被执行：Anthropic 适配器夹取 `max_tokens`（包括 thinking 的 `budget + 1024` 余量；客户端省略 `max_tokens` 时先使用所服务模型声明的 `limit.output`，仅当注册未声明输出上限时才回退 4096，避免客户端省略时被静默压到 4096 而低于模型容量；Anthropic 入站适配器同样不把缺失的 `max_tokens` 伪造成上限写入 canonical IR，以免污染跨协议路由；thinking 预算随上限收缩，上限容不下 Anthropic 1024 下限时丢弃 thinking），OpenAI-Chat 执行器在 operator `body` 覆盖合并后夹取 `max_tokens` / `max_completion_tokens`。夹取可见而非静默：`trace.request.maxOutputTokensClamped = { requested, applied }` 在发生夹取时记录，否则缺席（可选 trace 字段，不跳 schema 版本，不加响应头）。这是对模型自身声明容量——客户端在投影目录里已经看到的那个上限——的约束，不是丢弃参数；严格能力闸门与 `400 unsupported_parameter` 拒绝面保持不变。

Anthropic 的 thinking 适配是单一纯函数（`ir/generation-limit.ts:fitAnthropicMaxTokens`），由适配器与 trace 共用，因此上报结果不会与实际线字节漂移：当上限迫使 `thinking.budget_tokens` 收缩或丢弃时，`trace.request.thinkingBudgetAdjusted = { requested, applied?, dropped }` 独立记录（与 `maxOutputTokensClamped` 可同时出现）。投影目录（`surfaces/gateway-catalog.ts`、`providers/virtual-meta.ts`）发布有效输出上限时优先采用注册的 `maxOutputTokens`，再回退到目录 `limit.output`（具体 id、tier/auto 与 combo envelope 同一规则）；`registrySignature` 纳入 `maxOutputTokens`，使上限变更触发投影重建。

## 修订案 —— 不透明签名携带签发方（2026-12-21）

推理项与工具调用的 `signature` 字段承载的不是同一种东西，而是四种互相
无法读懂的格式（Anthropic thinking 签名、Gemini `thoughtSignature`，加上
`encrypted` 里的 Anthropic redacted 密文或 OpenAI `encrypted_content`）。
此前 IR 只保留字节与字段名，各边界只能凭字段名猜来源，猜错的代价是双向的：
Anthropic 签名被当 Gemini `thoughtSignature` 回传、Anthropic redacted 密文被
当 `encrypted_content` 发给 Responses、OpenAI 密文被还原成 Anthropic
`redacted_thinking` 块。

- `ir/types.ts` 新增 `SignatureIssuer = 'anthropic' | 'openai' | 'google'`，
  `ReasoningItem.issuer?` / `ToolCallItem.issuer?` 承载它；三个可回放协议到
  签发方的映射在 `ir/signature-issuer.ts`（`PROTOCOL_ISSUER`、
  `signatureIssuerOf`）。
- 入站在**确实存在不透明字节**时才打标：裸 `thinking` 块、既无 `signature`
  也无 `encrypted` 的推理项不声明来源，因而不带 issuer。缺省 issuer = 来源
  未知，此时仍由旧字段规则单独判定（Anthropic `signature` 打 Responses、
  `encrypted` 打 Gemini），历史记录与手工构造的规范态不受影响。
- 请求闸在编码前就拒掉任何**已声明**的错配：`ir/validate.ts` 报
  `reasoning_signature` 或 `tool_call_signature`，提示语取自
  `foreignSignatureMessage`（`<issuer> signature is not replayable to
  <protocol>`）。没有新增能力标志——签名来源是溯源信息而非目标模型能力，
  `capabilities.ts` 未改动。
- 编码器复检同一规则（`reasoningToWire`、`reasoningStart`、Gemini 的推理与
  工具调用分支、Responses 的推理与工具调用分支），使跳过闸的调用方也无法
  泄露字节。
- 北向路径把 issuer 与字节一起丢弃：`stripSignedOutputItemsForChat` 在解构
  `signature` / `encrypted` 时一并去掉 `issuer`；Anthropic 形状的 handoff
  转录只在 issuer 为 Anthropic（或未知）时才写入 `thinkingSignature`；
  `session/session-manager.ts` 把 issuer 折进序列化键，避免两种格式塌缩成
  同一条目。
- 此处不在范围：**part 级** `signature`（`ContentPart` 上 Gemini 的
  `thoughtSignature`）不带 issuer。part 级签名的跨协议回放由协议原生消息链
  快照设计承载（见下方修订案与 ADR-0062）；请求直达方向仍由字段规则
  （`content_signature`）把关。

## 修订案 —— 输出平面的签发方剥离与转换闸门修复（2026-12-22）

协议转换闸门审计补齐了响应面与请求面的四处静默缺口：

- **工具调用签名拥有独立能力位。** `reasoningSignature` 描述的是思考块；带签名的
  工具调用此前因 Anthropic / Responses 支持签名推理而被放行。新增
  `capabilities.toolCallSignature`，仅 `google-gemini` 为 `true`（工具调用上的
  `thoughtSignature`）。来源校验仍先执行，已声明的外部错配仍报
  `Foreign tool-call signatures`；无该槽位的载体上的自有或未知签名报
  `Signed tool-call replay`。
- **Anthropic 与 Responses 输出平面同样剥离外部字节。**
  `ir/signature-issuer.ts` 新增 `stripForeignOutputSignatures` /
  `stripForeignSignatureResponse` / `stripForeignSignatureEvent`：推理项的已声明
  签发方不是当前载体时去掉 `signature` / `encrypted` / `issuer`，载体无法承载的
  工具调用签名也一并去掉。Anthropic 丢弃剥离后无可渲染内容的推理项；Responses
  保留空条目，使流式与缓冲的 output 索引一致。规范响应只做拷贝、绝不原地修改
  （capture 与历史仍保留签名），`pipeline/orchestrator.ts` 用同一套表面规则统计
  `strippedSignatures`。
- **停止原因在两条路径上忠实映射。** Anthropic 的
  `model_context_window_exceeded` 在缓冲与流式解码器中都映射为规范 `length`；
  Gemini 的 `BLOCKLIST` / `SPII` / `IMAGE_SAFETY` 通过共享
  `googleFinishReason` 归入 content-filter；Responses 通过共享的解码/编码助手
  （`responsesIncompleteReason` / `responseIncompleteDetailReason`）保留具体的
  `incomplete_details.reason`（如 `model_context_window_exceeded`），不再折叠为
  `length`；仅规范 `length` 映射回 `max_output_tokens`。Anthropic 输出请求的
  `output_config.format` 保留 `name`、`description`、`strict` 与 `schema`。
- **严格响应格式按载体设闸。** `capabilities.responseFormatStrict`（在无严格
  槽位的 `google-gemini` 上为 `false`）使
  `text.format.json_schema.strict: true` 在任何编码器丢失该标志前以
  `response_format_strict` 拒绝；Chat、Responses 与 Anthropic 保留它。

## 修订案 —— 协议原生消息链快照（2026-12-22）

跨协议边界丢失的不透明上游状态（推理签名、加密内容、工具调用签名以及其他协议
原生不透明字段）现在由协议原生上游消息链快照承载，不再使用表面可见锚点束。完整
设计、持久化与生命周期契约见 [ADR-0062](0062-native-chain-snapshot.md)；本修订案
完整取代此前的签名回放桥。


## 修订案 —— 协议矩阵级 schema 方言层（2026-12-31）

规范 IR 持有 JSON Schema（draft 2020-12）；每种协议有自己的 schema 方言，
`ir/schema-dialect.ts` 为全部四个协议面统一负责入站与出站两个边界：

- 入站规范化（`canonicalJsonSchema`）：每个协议面在进入 IR 前规范化函数工具
  `parameters`/`input_schema` 以及响应格式 schema。Gemini 的 Schema 是 ProtoJSON
  渲染的 OpenAPI 3.0 子集 —— `type` 枚举名大写（`OBJECT` → `object`），int64 约束
  被序列化为字符串（`"maxItems": "12"` → `12`），`nullable` 为 OpenAPI 专有关键字
  （折叠为 JSON Schema 类型联合 `type: ['string', 'null']`，节点带 `anyOf`/`oneOf`
  时追加 `{ type: 'null' }` 分支）。只遍历 schema 关键字；属性名和字面值（`enum`、
  `const`、`default`）保持逐字节不变，且该过程对规范 JSON Schema 幂等。
- 出站投影（`wireSchemaFor`）：OpenAI Chat、OpenAI Responses 与 Anthropic Messages
  原样得到规范 JSON Schema；Gemini 得到其 OpenAPI 3.0 schema 子集（解析本地 `$ref`、
  空值联合折叠为 `nullable`、`const` → `enum`、丢弃不支持的关键字）。

出站协议因此总能得到其校验器接受的 schema（MiniMax 的 Anthropic 端点对含大写类型或
字符串化整数约束的请求返回 400 `invalid params (2013)`）；JSON Schema 协议面上的
非 schema 字段原样保留（提示完整性 —— 网关从不裁剪客户端 schema）。
