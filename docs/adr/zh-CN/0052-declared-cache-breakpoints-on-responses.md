# ADR-0052 — 客户端声明的缓存断点跨越到 Responses 上游

- 状态: 已接受（已实现）
- 日期: 2026-12-13
- 关联: ADR-0033（厂商中立规范 IR）、ADR-0051（对话中途 system 指令）、ADR-0009（配额与成本词汇）、ADR-0024（schema 版本）

## §0 范围

一个声明了显式 prompt 缓存断点（Anthropic `cache_control`）的客户端，可能被路由到
Responses 上游。本记录决定这些标记在这一跳上的命运：哪些被翻译、落在哪里、哪些被拒绝。
它**不**重述缓存保真门禁（ADR-0033 §cache），不改变 Anthropic→Anthropic 或
chat→chat 的行为，也不决定路由策略。

## §1 来自生产的缺陷

会话 `06999470-fa86-4383-bf26-545cead9210b`（Claude Code 2.1.325，与 ADR-0051 同一份抓取），
对其 356 个不同的客户端请求体做离线重放：

| 拨出的 wire | 修改前拒绝数 | 修改后 |
| :--- | ---: | ---: |
| `openai-responses` | 200 `cache_item_breakpoint` + 54 `cache_part_breakpoint` | **0** |

Claude Code 几乎每个请求都会标记最后一次工具调用 / 工具结果（普查：358 个 system prompt
标记、278 个 `tool_call`、252 个 `tool_result`、210 个消息分片标记）。旧门禁只在目标**也**
说 Anthropic 时才理解 Anthropic 的标记形状
（`if (protocol === 'openai-responses' && cache.type && !cache.raw) fail(…)`，提示语是
"Use a Responses prompt_cache breakpoint"），而 Responses 编码器只从 `part.cache.raw`
输出断点。于是一个类型为 `ephemeral` 的标记——也就是每个 Anthropic 客户端都会发的形状——
两边都不匹配：既渲染不出来，请求也死在门禁上。356 个请求里 0 个能编码到 Responses。

这是一个**缓存控制**失败却表现为**能力**失败，而它正是缓存保真门禁禁止的取舍：标记是承载
语义的（它决定什么被缓存），所以静默丢弃不是选项，而拒绝它会让整个协议对主流客户端不可达。

## §2 一个标记，一个位置 —— 翻译表

**决定。** 声明的断点在 Responses 上保持精确的 token 位置。断点属于**在客户端标记的边界
处结束的那个 item**，因此标记骑在那个 wire item 上；绝不回退到前一个 item 的最后一个
文本分片。

| 规范形态 | Responses wire | 说明 |
| :--- | :--- | :--- |
| 分片标记（`content[i].cache`，`type: 'ephemeral'`） | 该内容分片上的 `prompt_cache_breakpoint: {mode:'explicit'}` | 位置与形状都不变 |
| item 标记（`tool_call`、`tool_result`、`message`） | wire item（`function_call`、`function_call_output`、`message`）上的 `prompt_cache_breakpoint` | **新增** —— 这就是 Responses 为显式断点声明的 item 槽位 |
| 不透明标记（`cache.raw`） | 原样透传 | Responses 原生客户端的标记本身就是目标词汇 |
| 每个断点的 `ttl` | 拒绝，`cache_ttl` | Responses 把生命周期放在**请求级**（`prompt_cache_retention`）；逐标记 TTL 会静默改变它 |
| 未知标记类型 | 拒绝，`cache_part_breakpoint`，提示语点名 `ephemeral` | 绝不臆造类型 |
| system prompt 标记（`vendor.anthropic.systemCache`） | 与其标记的文本一起折叠 | `instructions` 是一个没有断点槽位的字符串；该载体自动缓存前缀，而把标记钉在首个 item 上会缓存比声明**更长**的前缀 |
| 工具定义标记 | 拒绝，`cache_tool_breakpoint` | 没有工具断点槽位；生产流量不携带 |

为什么选 item 槽位、而不是先实现后否决的"锚定到前一个文本分片"：

1. **位置就是钱。** `tool_result` 上的 item 标记意味着"缓存到工具输出为止"。把它锚定到
   前一条消息的文本分片会缓存**更短**的前缀，于是工具输出——编码会话里最大、最值得缓存的
   部分——每一轮都要重写。一个悄悄买到比客户端要求更少缓存的翻译，与丢弃标记是同一类静默丢失。
2. **标记不得改变请求体形状。** 为了给标记找地方，就把字符串形态的
   `function_call_output.output` 变成内容分片数组，等于改变了发给厂商的请求体。item 槽位
   只增加一个可选字段，其余部分逐字节不变。

## §3 读方向认得写方向盖的槽位

只改编码器会让往返有损：一个原生说 Responses 的客户端，其 item 级标记在**入口**被读取，
而这个读取今天并不存在——标记在任何门禁看到它之前就被丢掉了，门禁连上报都做不到。

- `responsesInputToIR` 从 `message`、`function_call`、`function_call_output` 读取
  `prompt_cache_breakpoint`，写入 `item.cache = { raw }`。
- 没有规范 `cache` 槽位的 item 类型（`item_reference`、`reasoning`）把整个 item 原样保留
  为 `extension` 载荷，而不是被窄化后丢掉标记。在同一个载体上逐字节往返；换到别的载体时
  门禁上报 `extension_item` —— 可见，绝不静默。
- 回归钉子：`tests/ir/responses-cache.test.ts` 断言
  `canonicalToResponsesPayload(responsesRequestToIR(payload), model)` 与 `payload` 相等。

## §4 本记录不修复的部分

同一份重放仍会因真正无法表示的字段在 Responses 上被拒绝，而那些保持拒绝——拒绝是正确答案，
缺陷在于一个**可表示**的标记被拒绝了：

- `tool_result_error`（356 中的 94）：已由 ADR-0054 §1 废弃——Responses 与 chat 族一样
  把状态带内重编码（`[tool error] `，`ir/adapters/tool-error.ts`），该码已不在拒绝台账里。
- `cache_tool_breakpoint`、`cache_ttl`、未知标记类型：见上表。
- Gemini 继续拒绝一切标记（`capabilities.ts` 中 `cache: {}`）：`cachedContent` 是一个需要
  预置的资源，不是 in-prompt 标记，没有位置可翻译。

结构性拒绝上报在 `structuralSkips[]` 而不是消耗一次故障转移尝试（ADR-0033 §修订案），因此
一个无法表示的标记会让该成员让位，让候选池去试一条能承载该请求的 wire。
