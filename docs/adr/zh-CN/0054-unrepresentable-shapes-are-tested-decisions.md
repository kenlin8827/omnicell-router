# ADR-0054 — 无法表达的形态要成为一条被测试的决定

- Status: Accepted (implemented)
- 日期: 2026-12
- 相关: ADR-0033（厂商中立的规范 IR）、ADR-0051（中段 system 指令）、ADR-0052（Responses 上声明的缓存断点）、ADR-0053（隐式缓存载体丢弃断点）、ADR-0050（Responses 压缩保真）、`docs/design/protocol-matrix.md` §2/§4/§5/§8

## §0 范围

规范 IR 能承载的每一种形态、以及能承载它的每一条**核心**线路，结局只有两种：线路接受，
或闸门带 code 拒绝。本记录决定的是**第二种结局**——它要变成一条已提交、被测试、有主人的
决定，而不是一句没人回看的散文。本记录**不**决定哪些形态应当变成可移植的（那些各有自己的
记录：ADR-0051 §7 打开 Responses 的中段槽位，ADR-0053 让隐式缓存载体丢弃断点），不改任何
编码器，不新增任何客户端可见字段，也不削弱任何一道闸门。

## §1 缺陷：一次没有主人的拒绝

`docs/design/protocol-matrix.md:23` 把 `backend/src/ir/capabilities.ts` 称作「可执行的功能
矩阵」。但没有任何东西在执行它。那张表是写编解码器的人在描述编码器，两边都没有被校验过，
于是双向漂移：

- `OPENAI_RESPONSES` 声明 `midConversationSystem: false`（ADR-0051 §7 已记录编码器其实能
  承载该槽位），以及 `toolResultError: 'none'`（它的内容通路对文本是无损的，只丢失败标志位）。
- `openai-chat` 在剥离外来缓存扩展之后**准入** `cache.retention`，随后 `irToChatRequest` 把
  同一个字段拒绝成 `cache_retention`。客户端因此拿到一个执行器异常，而它本该拿到一个带机器
  code 的 `400`。

缺口的生产代价是已知并且数过的，来自会话 `06999470-fa86-4383-bf26-545cead9210b`：96 条请求
在 `openai-responses` 上被拒为 `tool_result_error`、51 条为 `generation_stop`、ADR-0052 之前
54 + 212 条缓存断点拒绝、4 条 400 打在 `extension_part`（`tool_reference` 形状，拒绝本身是
对的）。一次拒绝是一个**决定**；没有记录的决定和 bug 无法区分，这就是同三条拒绝在本季度
每一轮评审里都被重新争论一遍的原因。

**§1 修订案 —— 翻转已落地。** `OPENAI_RESPONSES.toolResultError` 现为 `'inband'`：
`openai-responses` 给失败的 `function_call_output.output` 加上单一来源的 `[tool error] `
前缀（`ir/adapters/tool-error.ts`）；当输出带着非文本部分时，该标记单独成为一个 `input_text`
部分——于是一条既没有 `is_error` 字段、也没有厂商约定可模仿的线路，仍然保住了失败这一位事实。
今天已无任何核心线路处于 `'none'` 档。该 code 继续留在 `capabilities.ts` 里，供插件线路声明；
`refusals[]` 中的 `tool_result_error` 行已**删除**，而 `cases[]` 保留 `tool-result-error` 形态并
在四条线路上都期望 `null`——那个 `null` 正是防止该拒绝被悄悄重新引入的东西。钉子：
`tests/ir/ir-conformance`（Responses 与 Chat 渲染输出上的标记，载荷其余部分不变）与
`tests/providers/dial-wire`（候选被准入，绝不被让位）。

## §2 台账

一个 fixture，`backend/tests/fixtures/ir/prod-encodability-census.json`，分三部分：

- `cases[]` — `{ id, why, expected }`，值得钉住的形态。`why` 写明触发它的生产事实（请求数、
  ADR，或产生过 400 的那个形状），因为一条没人能解释的 case 也没人能退休。
- `refusals[]` — `{ code, wires, status, reason, adr }`，即**拒绝台账**。普查观察到的每个 code
  恰好一行：哪些线路拒它、状态、原因、属于哪份记录。
- `divergences[]` — `{ case, wire, code, reason }`，即准入说可以、编码器却仍然抛错的位置，见 §4。

`expected[wire]` 为 `null` 表示准入，否则就是 `IrUnsupportedError.code` 的**原字符串**——客户端
真正收到的那个 code，不是转述。

**状态词汇：两个值，没有第三个。** `temporary` 是已被某份记录认领、并指定了落地步骤的能力
缺口（「ADR-0053 决定丢弃；实现是 S8」）。`permanent` 是协议本身的事实，不存在忠实的对应表达，
因此不能作承诺——Responses 的 `generation_stop`、Gemini 的 `tool_strict`、任何外来线路的
`extension_part`、OpenAI 系之外的 `tool_type`。两者都不属于的行不成立：「我们还没决定」的表现
是**没有**这条 case，绝不是一条 `misc` 状态。

## §3 普查断言什么

`backend/tests/ir/encodability-census.test.ts` 用十七个形态跑四条核心线路（Chat 那一趟带执行
器自己的策略 `carrierExtensions: false`——准入函数读到的是 `stripCarrierExtensions`，这个区别
在 §4 有代价），断言：

1. **一致** — 每条 case × 线路的 `(admitted, code)` 都等于台账。任一方向的变化都是红的，直到
   台账在同一次提交里同步改。
2. **有主** — `cases[]` 里出现的每个拒绝 code 都有一行 `refusals[]`，且每行仍被观察。没有 case
   的 code 是没有测试的承诺；没人再产生的行是过时散文。
3. **有陈述** — 每行都带状态、至少 40 字符的原因、以及一份 ADR。40 字符是防 `"unsupported"`
   的 lint；后来人要的是机制。
4. **可编码，例外须登记** — 准入的组合必须要么编码成功，要么是一条 `divergences[]` 行。**新**的
   准入/编码器不一致是红的；**已登记**的必须仍然是不一致（否则那行没有随修复一起删除）。
5. **不要求为零** — 普查**刻意不**断言「没有拒绝」。把今天的缺口冻成规范正是本记录反对的事；
   当前 backlog 的完成判据是另一个显式数字（ADR-0053 的顺序以「372 条请求语料上零拒绝」收尾，
   那个数字是关于工作是否做完的声明，不是关于本 fixture 的）。

重生成是手动的：`OCR_CENSUS_UPDATE=1 bun --no-env-file scripts/test-isolated.ts
ir/encodability-census` 会重写判定并收集新 code。随后**人工评审** diff，并逐行补上状态 + 原因 +
ADR 再提交——没人读过的自动生成台账是快照，不是决定。

## §4 准入与编码器不一致是最坏的结局

准入说「可以」、编码器却抛错，比台账里任何一条拒绝都更糟：失败以执行器内部异常的形式抵达，
而不是一个带 code 的 `400`，归档里只留下一条没有出站正文的请求。普查第一次跑，恰好登记了一
条这样的不一致（`responses-prompt-cache-key` × `openai-chat` = `cache_retention`）——而它是
**错的**：测试的 `encode()` 传的是 `stripCarrierExtensions`，一个 `irToChatRequest` 从不读的
选项，于是普查测量的是比任何执行器都更严的 chat 线路。`providers/executors/openai-chat.ts`
与插件 chat 桥一律传 `carrierExtensions: false`，适配器把它翻成准入函数的剥离开关，带上它这个
形状是**准入的**。该行已删除，选项改成一个有自己断言的具名常量，因为真正可留下的教训是这个：
**测量一条没人执行的策略的普查，会报出客户端根本碰不到的拒绝；而一条登记过的豁免比缺失的更
糟——它悄悄为下一条真实的不一致背书。** `divergences[]` 数组继续留在台账里，理由和当初建它
一样：真的准入/编码器分裂必须有行，任何新的分裂在有行之前都是红的。

另有一个相关隐患**不是** divergence、也没有行，因为它是崩溃而非判定：canonical
`tool_call.id` 在 canonical 里是可选字段，而 `responsesToolItemId` 直接对它取索引
（`id.startsWith`），所以只带 `callId` 的调用会以 `undefined is not an object` 崩掉——
一个 500，而不是一个判定，恰好是本账本要排除的那类结果。
它**已关闭**，且关闭在编码器而不是某个铸造点：item id 由这一对本来就共享的关联 id 推导
（`responsesToolItemId(item.id || callId, custom)`），两个 id 都没有时回答的是同族
tool-RESULT 形状早已给出的同一个 `tool_call_id` 拒绝。之所以不逐点修铸造者，是因为今天每个
入站载体都会铸 `id`（`backend/src/providers/compat/tool-markup-recovery.ts:389` 与 `:779` 都是
`id` 与 `callId` 一起写）——可达的洞在**类型**上，而编码器是唯一一个能对现在与未来的所有调用方
都关掉它的投影点。由 `backend/tests/ir/ir-conformance.test.ts`
（「derives an absent tool-call item id from the correlation id instead of crashing」）钉住。

**§4 修订案 — 对象型请求 wire 上的历史非对象 `tool_call` 参数确定性包装（2026-12-25）。**
历史回放中可能合法地带有非 JSON 对象的 `tool_call.arguments`：例如 `degradePortableChatTools`
降级移除 `custom` 工具定义后历史里仍保留的 Responses `custom_tool_call`（如 Codex `apply_patch`
自由文本 diff）、上一轮模型输出截断/畸形或非对象 JSON 并附带报错 `tool_result` 的记录、或非严格客户端
在 `tool_use.input` 中传入的已序列化字符串。能力闸门对此全部准入，而 Anthropic 与 Gemini 请求编码器
却抛 `tool_arguments`（「Anthropic tool_use input requires a JSON object string」），构成典型的 §4
准入/编码器分裂并导致会话切模型后永久 400 死锁。现由共享模块 `ir/adapters/tool-arguments.ts` 统一收敛：
入站读取器规范化为字符串且不再对字符串双重编码；出站请求侧 `toolCallArgumentsForRequestObject` 对
Responses `custom_tool_call` 自由文本无条件包装为 `{ input: raw }`，对普通 `function_call` 的合法
JSON 对象字节原样透传（并无损解包双重编码的 JSON 对象与空/`null` 负载），对剩余非对象历史参数确定性包装为
`{ raw }`，保证 prompt 字节零丢失且前缀缓存字节稳定。
canonical IR 不变，字符串型 wire（`openai-chat`、`openai-responses`）字节不变；响应平面编码器
（`canonicalToAnthropicResponse`、`canonicalToGoogleResponseObject`、`GoogleGeminiEventEncoder`）继续对
畸形新工具调用保持严格的 `tool_arguments` 拒绝。由 `custom-tool-call-history` 与
`non-object-tool-call-arguments` 普查用例（四条线均为 `null`）、`tests/ir/model-switch-hardening.test.ts`
与 `tests/ir/ir-conformance.test.ts` 钉住。

## §5 为什么这不是 golden 字节快照

`ir-golden-fixtures.test.ts` 钉的是**字节**（一小份消毒语料），让渲染变化可见。本普查钉的是
**判定**。两者刻意以不同方式失败：字节变化可能是对的（ADR-0052 把断点移到更长的前缀上），而
判定变化永远是关于产品承诺的决定，必须在一份记录里被论证，而不是在 diff 里被发现。

## §6 本记录不决定什么

- 哪些被拒形态应当变成可移植。ADR-0051 §7（Responses 中段 system）与 ADR-0053（被丢弃的断点）
  已落地，`tool_result_error` 已由上方 §1 修订案退休。`audio_part` 继续**被拒**（状态 `permanent`、
  范围是模型），而这是**已决定的**答案，不是候诊室：Chat Completions 只在支持音频的端点上承载
  `input_audio`，那是关于**模型**的事实，而可编码性闸门裁决的是**协议**。一个逐模型音频档位会把
  模型事实变成线路承诺，并改变闸门存在的意义；在模型域能力轴出现之前，三条线路上拒绝都是诚实答案，
  即便 `google-gemini` 按自己的能力接受该分片。
- 客户端可见错误的措辞。闸门保持一种报文形状（`formatUnsupported`），本记录只钉 code。
- 插件线路。插件线路是 `OPENAI_CHAT` 的别名（`PLUGIN_CHAT = OPENAI_CHAT`），Chat 那一列已经
  覆盖它；插件包永远不在这里增加一列。这也正是「新能力」从不是一次无害局部改动的原因：
  `PLUGIN_CHAT = OPENAI_CHAT` 让它变成一条全局承诺。
- **响应面**的拒绝（`assertCanonicalResponseSupported`、`assertCanonicalStreamEventSupported`）。
  同样的纪律适用，第一次需要为响应面拒绝立主时，同一 fixture 会长出 `responseCases[]`。

## §7 重开条件

- 闸门新增一个拒绝 code。加 code 的那次提交同时加行——在它之前普查是红的，这正是「有主」断言
  的意义。
- 一条 `divergences[]` 行撑过两次 ADR-0050 量级的合并。到那时，台账是在记录缺陷而不是排期。
- 某条线路声明的档位与它的编码器（或反向）互相矛盾。这正是本普查存在的目的，把它记成一行是
  最低门槛。

## 顺序

台账 + 普查与本记录同批落地。此后在 ADR-0050 工作窗口内，ADR-0051 §7 的 Responses 中段 system
翻转、Responses 的 `toolResultError: 'inband'`（§1 修订案）与 ADR-0053 的丢弃各自落地，并且每次
提交在同一个 diff 里翻自己的台账行。错误分档的最后一条 `'none'` 线路随该翻转消失，也没有救援趟
需要删除：该分档从来没有过救援趟——声明顺序扫描本来就会跳过拒绝的线路，对这个形态而言它现在
就是全部规则。`audio_part` 是唯一因**模型域**而非协议域被拒的形态，这也是为什么关掉它需要一条新的
能力**轴**（逐模型音频）而不是一次 ADR 修改；在这样一条轴出现之前，它的普查行**永久**是该拒绝的主人。
