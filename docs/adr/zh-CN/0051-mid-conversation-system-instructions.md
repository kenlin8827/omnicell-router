# ADR-0051 — 对话中途的 system 指令保持其位置

- 状态: 已接受（已实现）
- 日期: 2026-12-12
- 关联: ADR-0033（厂商中立规范 IR）、ADR-0008（协议面与抓取）、ADR-0004（韧性与能力词汇）、ADR-0011（指令从不回写）、ADR-0024（schema 版本）、ADR-0050（Responses 压缩保真）

## §0 范围

客户端在对话**开始之后**发来的指令，与 prompt 级指令是两个不同的对象，而本网关过去把
这个差别抹掉了。本记录决定三件事：这类指令在每条出站 wire 上放在哪里、它的过期标记
（`clear_at`）如何被遵守、以及当一个宿主无法承载对话中途指令时存在哪个运营者旋钮。
它**不**决定 prompt 缓存策略（ADR-0033 §cache）、工具定义保真，也不决定入站门禁。

## §1 来自生产的缺陷

会话 `06999470-fa86-4383-bf26-545cead9210b`（Claude Code 2.1.325 →
`deepseek/deepseek-v4-pro`，194 次上游请求，抓取 174 MB）：

- **194 次请求中有 152 次**携带了一条被放到客户端从未放过的位置的指令。Claude Code 会注入
  一行 27 字符的当前日期，并在自动压缩之后注入一段 **43,999 字符**的摘要，二者都是对话中途的
  `role:"system"` 项。它们每一个都被移到了 prompt 最前面。
- 因此出站 system 文本从 **7,546 → 51,580 字符**，并不再是一段 prompt：它变成了所有"本应临时"
  的规则的完整记录。
- 固定请求开销实测 **~195 KB ≈ 45 K tokens**；最大 prompt 达到 **92,157 tokens**。prompt 缓存
  仍保持 **92.9 %**（8,511,227 prompt / 7,910,016 cached tokens），所以代价是上下文窗口耗尽与
  规则永久化，而不是缓存未命中。

搬移发生在编码器**上游的三处**，不在编码器里：`pipeline/prompt-optimizer.ts` 在快照之前把每一个
`system`/`developer` 项前置，`compression/index.ts` 在恢复 headroom 投影后的正文时又前置了两次
（`[...origSystemItems, ...restoredBody.input]`）。位置已经被流水线销毁的适配器，无法把它还原。

## §2 位置是 prompt 的一部分

**决定。** 规范请求把指令留在客户端放置的位置。切分点是结构性的，不是文本性的：第一个 user
轮次（一条 `user` 消息或一个 `tool_result`）结束 prompt 级前缀。它之前的项是 prompt 级的，
之后的项是轮次作用域的。这与 ADR-0024 对"一轮"的边界一致，并且只计算一次，位于
`ir/system-placement.ts:planSystemPlacement`，返回 `{ leading, midConversation, expired }`。
其他模块不再重新推导它。

为什么这个理由高于兼容性顾虑：把轮次作用域的规则提升到头部会改变模型行为，并且**在会话剩余
部分不可逆**——模型无法区分"这条只适用于一轮"和"这是你的永久角色"。丢掉这条规则同样错误
（客户端确实要求模型看到它）。搬移曾是旧代码唯一可行的选项，因为位置早已被销毁；一旦位置
能够存活，按客户端发送的位置发送它就是忠实的选择。

**所有决定点**（若另一层先做前置，单层的修复就是死代码）：

| 决定点 | 文件 | 规则 |
| :--- | :--- | :--- |
| 快照前的规范化 | `pipeline/prompt-optimizer.ts:normalizeMessages` | 只前置第一个 user 轮次之前的项；其余保持下标 |
| headroom 投影/回写 | `compression/index.ts:buildHeadroomProjection` + `applyCompression` | system/developer 项（leading、mid-conversation、expired）仅作不可写投影上下文；只有标记的纯文本项会按索引替换，消息数量与角色必须一致，任何不一致都失败开放并保留原请求 |
| OpenAI Chat | `ir/adapters/openai-chat.ts` | 就地发一条真正的 `system` 消息；`developer` 映射为 `system`，因为 `supportsDeveloperRole` 在文档中是 INERT 的（`config/types.ts`），而长尾 chat-compat 宿主会对 `developer` 返回 400 |
| Anthropic Messages | `ir/adapters/anthropic-messages.ts` | 一条独立的对话中途 `{role:'system', content:[…]}` 轮次；prompt 级的折叠不变 |
| Google Gemini | `ir/adapters/google-gemini.ts` | 只有 ONE `systemInstruction` 槽位 → 有文档的折叠 |
| OpenAI Responses | `ir/adapters/openai-responses.ts` | 一条 `input` 中 `role` 为 `system`/`developer` 的消息项，位于客户端给出的原下标（§7） |

`ir/capabilities.ts:midConversationSystem: boolean` 记录一个协议属于两种机制中的哪一种——
IR 级的事实（逐请求）仍由 `planSystemPlacement` 决定；这里是逐协议的能力，名字沿用厂商特性
本身，而不是自造词。

## §3 `clear_at` 只在计划时遵守一次

Claude Code 的 beta 成对出现：`mid-conversation-system-2026-04-07`（特性）与
`mid-conversation-system-clear-at-2026-08-21`（过期轴），并且客户端在被拒绝时会 sticky-reject
整个 beta——所以一个朴素的 400 不是降级一个特性，而是连带禁用
`mid-conversation-tool-changes-2026-07-01`、`inline-tools` 与 `tool_reference`。这就是无法放置的
指令被**折叠而非拒绝**的原因。

- 解码器把 `clear_at` 读入 `MessageItem.clearAt`（只有 `'next_user_message'` 是已知值；无法识别的
  值按缺失处理，绝不按永久处理）。两种厂商接受的写法都读：客户端把这个字段写在**消息**上——
  `{role:"system",content:[…],clear_at:"next_user_message"}`，在其 bundle 里可见原文——而它自己的
  400 文法把路径报成 `/^messages\.\d+(?:\.content\.\d+)?\.clear_at:/`，所以声明在内容块上同样
  作用于这条消息。编码始终输出消息级写法。
- `planSystemPlacement` 在作用域已经过时把该项标记为 **expired**——其后的 `user` 消息**或**
  `tool_result` 都会结束作用域，这与厂商的"下一条 user 或 tool 消息"一致。expired 项在**每一条**
  wire 上都不发送，包括两条折叠 wire，因为折叠一条已过期的指令恰恰是客户端要求移除的永久化。
- 该决定只在计划时作出，由读取方消费（ADR-0024 的写入时纪律）。没有任何地方从 prompt 文本或
  消息数量重新推导作用域边界。
- Anthropic 编码器**仅当**入站项携带 `clear_at` 时才回传它，且两个 beta token 由**编码后的载荷**
  推导（`requiredBetaTokens`），绝不来自配置表：既无对话中途指令也无过期标记的请求不声明任何
  一个 token。
- `clear_at_least` 是另一条厂商轴（tool-result 清除，`context-management-2025-06-27`），此处**不**
  实现；本记录的任何内容都不应被理解为覆盖它。

## §4 运营者旋钮，以及为什么默认关闭

`compatibility.foldMidConversationSystem?: boolean` 同时存在于 `ProviderConfig` **和**
`ModelRegistration`（model 覆盖 provider，`providers/executors/openai-chat.ts`；由
`providers/boot-direct.ts:normalizeCompatibility` 接受，它会丢弃未知键，因此陈旧定义无法把任意
字段偷渡到线上）。`ir/system-placement.ts:systemPlacementFor(protocol, compatibility)` 是唯一读取方：
能力决定，旋钮覆盖。没有任何适配器按自己的协议 id 分支。

默认是**保留位置**。旋钮存在，是因为某个 chat-compat 宿主可能对下标 > 0 的 `system` 消息返回
400，而 §6 又给出了一个接受该消息却不会因此行动的宿主。无论哪种，知道自己的宿主是谁的都是运营者，
不是网关。它用厂商自己的词（`mid-conversation-system`）命名，
而不是自造的 `hoist` / `fold` / `sticky`，因为它配置的是一个厂商能力。

这个旋钮也能够到**插件**线路：每一条插件线路都是 `PLUGIN_CHAT = OPENAI_CHAT`，因此继承保留默认，而 `providers/executors/plugin-adapter.ts` 会像每个核心执行器一样转发 `compatibility`（在收尾审计之前它并不转发——模型上的旋钮在插件路由上被静默丢弃，而插件路由恰恰是 vendor 最可能接受这个角色却不因此行动的那条线路）。本记录没有为此增加插件清单键：vendor 事实属于运营者的模型配置，而同一个决定的第二种写法就是漂移孪生。

## §5 诚实陈述缓存经济

保留位置并不能修复缓存：把同样的文本前置同样能让前缀保持字节稳定。位置买到的是**前置无法拥有的
稳定性**——被前置的头部会随着会话压缩而增长，而位于自身下标上的轮次作用域指令不会触碰 prompt 级
前缀（`instructions`、tools、leading system），因此对 prompt 打了断点的客户端能持续命中。折叠路径
与旧行为逐字节相同，这正是"对需要它的宿主而言关闭开关是安全的"的原因，也是
`tests/ir/cache-integrity.test.ts` 中每一条折叠断言都原样通过的原因。

## §6 证据及其边界

- **CI 中可采纳（确定性）：** `tests/ir/system-placement.test.ts`（planner 分桶、`tool_result`
  结束作用域、未知 `clearAt` 被忽略、leading 永不过期；逐协议放置；beta token 矩阵；折叠开关）、
  `tests/ir/cache-integrity.test.ts` 中重写的两条前缀规范化测试（旧的"从 `[user, system, developer]`
  得到 `['system','developer','user']`"断言钉住的正是缺陷本身）、`tests/providers/openai-chat.test.ts`
  （三个臂：默认、`supportsDeveloperRole`、折叠开关）、`tests/providers/provider-tools.test.ts`。
- **可作为决定依据、但不构成证明：** 每臂 k=5、`temperature: 0`、带对照臂（指令缺失），针对两个接受
  `system` 位于下标 2 的宿主（脚本 `D:/tmp/probe-k5.ts`，输出 `D:/tmp/probe-k5.out`）。
  - `xiaomi/mimo-v2.6-flash`——对照 **0/5** 服从（该任务**确实**对指令敏感），折叠 **5/5**，
    就地 **4/5**，每一个请求都是 HTTP 200。在这个宿主上保留位置没有可测量的代价。
  - `nvidia/minimaxai/minimax-m3.1-flash`——对照 **0/5**，折叠 **2/5**，就地 **0/5** 且补全
    为空。这个宿主接受下标 2 上的消息，但不会因此行动。这正是
    `compatibility.foldMidConversationSystem` 存在的情形，而且它是逐宿主的运营者判断，不是网关判断。
  - 边界：k=5 无法分辨这个量级的效应（一次面向第二个宿主的确认运行被放弃，因为同一凭证上一个无关
    模型超过 60 s 期限），两个宿主都不是生产目标，而且**行为主张并不是本决定的承重项**。承重的
    是结构性事实：被折叠的轮次作用域规则会在会话剩余部分永久生效，这正是 §1 测到的失效模式。
- **确定性验收（契约，不是行为主张）：** `backend/tests/ir/prod-replay-system-placement.test.ts`
  把 §1 的生产会话当作 mock 重放——一个脱敏 fixture
  （`backend/tests/fixtures/ir/prod-mid-system-replay.json`，从 307 个带中途指令的请求里抽出 9 个），
  外加网关当时真正发出的请求体的 `before` 摘要，那就是被测的缺陷记录。它断言 decode → plan →
  encode 覆盖四条 wire，**没有 provider、没有 fetch、也没有构造任何 HTTP 客户端**，因此不可能触达
  上游主机。它还钉住 capture 给不出的两种形状：`clear_at` 过期是合成的（该会话一个都没有），
  单槽位 wire 上的折叠臂是在剥掉载体扩展之后测量的，因为厂商缓存断点在 `openai-responses` 上是被
  **拒绝**而非转发的。这里没有任何断言说模型会听从指令——那个问题仍属于上面的受控探针及其自述边界。
- **已知缺口：** `api.deepseek.com`（生产目标）从未被探测——该 key 返回 `402 Insufficient Balance`。
  对该宿主的正确性主张建立在线路契约上，而非观测上。`verify:frozen-keys` 保护厂商字面量。要把本
  记录称为"行为上已证明"，需要在可用 key 上以 `temperature: 0` 跑 k=5 并带一个折叠对照臂。
- 不要在 `ir/validate.ts` 门禁放置：放置不丢任何内容，而那里的门禁会拒掉今天本可成功的流量。
  运营者可见性不需要新 UI——转录节点列表本来就忠实地展示了被前置后的输入；缺的是"不比对载荷就能
  判断某条路由跑在哪种机制下"的手段，因此在请求 trace 记录上加入 `midConversationSystemCount` + `midConversationSystemPlacement`
  （`'mid-conversation' | 'fold' | 'clear-at-expired'`）。

## §7 Responses 这条 wire 承载得了这个槽位，而能力表说它承载不了

`OPENAI_RESPONSES.midConversationSystem` 是 `false`（`ir/capabilities.ts:143`："ONE prompt-level
`instructions` field: no slot for a later instruction"）。**这个值对协议而言是错的，而且我们
自己的编码器就在反驳它**——所以这个缺口写进本节，而不是藏在一张表里：

- `backend/src/ir/adapters/openai-responses.ts:740`（HEAD）——入站解码器接受 `input[]` 中任意
  下标上 `role` 为 `system` 或 `developer` 的项。于是同一条 wire 的往返会**解码**一条中途指令，
  然后在出站时把它前置。
- `backend/src/ir/adapters/openai-responses.ts:422`（HEAD；ADR-0050 把这块挪到 `:486`）——出站
  编码器在项带缓存断点时，恰恰发出能力表否认的那个形状：`if (!hasCache) return null;` 把纯文本
  折进 `instructions`，而带标记的项则以 `{ type: 'message', role: 'system' }` 从**原位**发出。
  一条 wire、两条路径、相反的答案，而某次请求走哪一条取决于客户端有没有声明标记。
- `systemPlacementFor('openai-responses')` 在那里从未被调用，因此
  `compatibility.foldMidConversationSystem`（§4）在这条 wire 上够不着：旋钮只能把本来就
  默认关闭的行为再关一次。

后果就是§1 的缺陷换了个载体。在 Anthropic 入站 → Responses 出站的路由上，交接说明会落在头部并
享有系统级权威；而它每次压缩都会重新生成，于是提示级前缀从第一个字节起失效——项级
`prompt_cache_breakpoint`（ADR-0052）救不回断点之前的那段字节。

**已落地**（2026-12-13，在 ADR-0050 工作窗口内）。修法就是本节写下的那一个形状：能力翻成
`true`，`openai-responses.ts` 像 `openai-chat.ts:415` 与 `anthropic-messages.ts:450` 那样走
`systemPlacementFor`，折叠块从唯一的路径变成退出档——由
`compatibility.foldMidConversationSystem` 成为「上游接受这个角色却忽略它」（§6 的第二个宿主）的
显式逃生口。不新增旋钮 key：§4 的契约是「能力决定，旋钮覆盖」，同一个决定的第二种拼写就是漂移孪生。
默认仍是**保位**，理由与另外三条 wire 相同：前置是一次静默的位置改变，没有人要求过。

两个实现事实承重。`itemToWire(item, keepSystem)` 多出 `keepSystem` 参数，输入循环传
`midSystem.has(item)`。提示级折叠改走 `foldTargets`——折叠模式下是
`[...leading, ...midConversation]`，否则只有 `leading`——因为折叠模式只折 `leading` 会让退出档
**丢掉**指令，而不是搬走它，而那恰恰是本记录要防的失败。折叠里的 `hasCache` 守卫保留：为断点而
保留的项整份渲染，再折一次文本就会重复。

**顺序，实际情况是。** 本节原先判定对 ADR-0050 重写 `:479-497` 与 `:528-531` 有硬性文本依赖，
并要求在其后落地。ADR-0050 至今未提交，所以本次改动是从同一 base 开的临时分支
（`feat/adr0053-absorb`）上落的，而两块**确实**相撞：ADR-0050 的 `@@ -418,15 +479,17 @@`
正落在 ADR-0054 §1 替换掉的 `tool_result_error` 分支上。它是在 rebase 中手工重排的（ADR-0050 的
`compaction` 分支与本条 wire 的 `hasMessageMetadata` 守卫都保留；`hasMessageMetadata` 必须补回折叠
的跳过条件里，乐观的自动解会自动把它丢掉）。写在这里，免得下一位读者以为那个顺序成立过。

**没有带凭据宿主时的验收。** 本环境里没有任何 Responses 兼容上游有凭据（目录扫描显示
`concentrate / infer / meta / neosmith / openai / perplexity-agent / vivgrid` 全是 `key: no`），
所以验收标准是结构性的，两条断言都已落地：`tests/ir/system-placement.test.ts` 钉住发出的形状
（`{type:'message', role:'system'}` 在原位、`instructions` 不含中途文本、活跃文本只有一个载体、
已过期的那条整体不出现）以及退出档；`tests/ir/prod-replay-system-placement.test.ts` 把生产报文
重放过 Responses 编码器。这里没有任何一条主张宿主会听从指令。

**重开条件**——只有下列任一情形出现才把该值翻回 `fold`，绝不按票数：

1. 在 Responses wire 上观察到**第三个**属于「接受该角色但忽略它」这一类别的宿主（§6 在 chat 上
   记录了一个）。单个宿主是运营者旋钮的事；成为一类就是默认方向的问题。
2. ADR-0052 给 `instructions` 长出逐标记的 `prompt_cache_breakpoint` 槽位，那时 `:479-497` 的
   标记例外不再承重，整块可以按另一套条件重新论证。
3. 再发现任何「编码器发出、而本表否认」的形状——那是这张表的缺陷，不是宿主的缺陷。
