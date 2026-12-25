# ADR-0053 — 无法放置的缓存断点或缓存键被丢弃

- Status: Accepted（已实现）——2026-12-25 修订：请求级缓存 key 在没有 key 寻址缓存的线路上同样丢弃
- 日期: 2026-12（2026-12-25 修订）
- 相关: ADR-0002（以请求体中的 `prompt_cache_key` 作为会话身份）、ADR-0033（厂商中立的规范 IR）、ADR-0052（Responses 上声明的缓存断点）、ADR-0054（无法表达的形态要成为一条被测试的决定）、`docs/design/protocol-matrix.md` §4

## §0 范围

客户端声明一个缓存控制：前缀缓存断点或请求级缓存 key。有些载体有这个槽位（Anthropic 的
`cache_control`、Responses 的 `prompt_cache_breakpoint` / `prompt_cache_key`），有些载体没有槽位
**因为它自动缓存整个前缀**（Gemini 的隐式 `cachedContent`，以及 Responses 对那个它并未建模的
工具定义槽位），还有些载体**完全没有 key 寻址缓存**（`anthropic-messages` 与 `google-gemini`）。
本记录决定第二种与第三种载体上被声明的控制该怎么办：**被丢弃**——不写入线上、在 trace 上计数、
永不拒绝——且仅在丢弃它不花任何代价时才如此。本记录不决定上游计费方式不同时的缓存策略，
不在任何地方新增断点槽位或 key 槽位，也不改动 ADR-0033 已钉住的用量记账。

## §1 缺陷：把一个冗余或不可用的字段当成不可能表达的字段来拒绝

最初的实现把所有外来控制都当成目标没有表示而拒绝。当**有东西丢失**时，这个拒绝是对的：Chat
自己没有前缀缓存，丢掉断点等于让客户端付两次钱；而具备 key 寻址缓存的线路丢掉 key 会改变它
触及的缓存条目。当载体本来就无法使用该控制、丢弃后不留下任何可达行为时，它就是错的：

- Gemini 拒绝所有标记（`cache_item_breakpoint`，以及 2026-12-25 修订前的 `cache_key`），而
  `usageMetadata.cachedContentTokenCount` 显示它一直在自动缓存。
- 会话 `06999470-fa86-4383-bf26-545cead9210b` 的归档回放中，ADR-0052 映射 part/item 槽位之前
  统计到 54 条 `cache_part_breakpoint` + 212 条 `cache_item_breakpoint` 拒绝；Responses 当时仍拒绝的
  那一部分是工具定义槽位（`cache_tool_breakpoint`），它在那里没有字段——而 Responses 那个前缀
  同样自动缓存。
- 2026-12-25 生产事故：一个 OpenAI 形状的客户端发送了 `prompt_cache_key`（OMP/pi 用它作为会话身份），
  路由到 `minimax-coding-plan/DeepSeek-Flash`，其声明的协议只有 `anthropic-messages`。准入拒绝了
  `cache.key` 并返回 `unsupported_parameter`，尽管 Anthropic 根本没有 key 寻址缓存槽位：key 无处可去、
  不能操控任何缓存条目，这次拒绝为了一个线路无法使用的提示牺牲了客户端的整条请求。

只有当**有东西丢失**时，拒绝才是诚实的答案。什么都没丢时，拒绝把一条无害请求变成客户端无法
应对的 400，而客户端无从知道控制是冗余或不可用，而不是致命的。

## §2 决定：第三档，不是新的拒绝，也不是翻译

`validateCache` 目前接收 `supported: boolean`，为 false 就拒绝。档位改为三值：

| 档位 | 含义 | 线上效果 |
|---|---|---|
| `native` | 载体在这个位置有槽位 | 控制被发到同一个 token 边界 |
| `dropped` | 载体没有槽位，且丢弃该控制不花代价：要么它自动缓存前缀（断点），要么它没有 key 寻址缓存可供操控（key） | 控制被**丢弃**并计数；请求准入 |
| `none` | 载体缓存的是另一个前缀、需要该控制（或没有它能用的缓存），或拥有会被丢弃缩短的生命周期 | 用现有 code 拒绝 |

丢弃 **不是** `translate`：线上不发明任何东西，不出现载体未定义的字段，编码后的正文与
「同一请求不带该控制」**逐字节相同**。这个字节一致性就是验收标准——它让这一档成为 no-op，
而不是一条静默的承诺。

丢弃一个控制等于声明「丢掉它不花代价」，因此逐线路按种类声明在 `cacheDroppable` 中，绝不通过
把 `cache` 变成非空来表达。只有两种情形成立：载体自己缓存整个稳定前缀时的断点；以及载体没有
key 寻址缓存可供操控时的请求级缓存 key。生命周期（`retention` / `ttl`）与未建模控制（`options`）
从不成立：丢掉生命周期会静默缩短客户端付钱买的缓存，未建模字段也不是边界提示。

丢弃会被计数，绝不静默：trace 带上每请求被丢弃的控制数量，会话聚合把它汇成一对 SUM + COUNT
（`droppedCacheMarkers` / `droppedCacheTurns`），`/sessions` 以独立的 `Cache markers` 行渲染
——因为客户端永远不会被告知，否则 operator 只能从账单里发现。它是唯一拿到控制台行的分档，理由是**代价**：
这是客户端付了钱去放、而被网关丢掉的一个提示，且没人回报给它。ADR-0051 §6 记下的姊妹判定
（`midConversationSystemPlacement`）只留在请求 trace 上，因为落位判定不花钱、看一条请求就能读到——
给它加一行会话列表，是多出来一块不回答任何 operator 问题的界面。`0` / `0` 不渲染任何东西：
一个从未带过标记的会话不能读成「丢弃了 0 个」。控制台这一段**不**在第一版实现里；是收尾审计发现
三份文档都在承诺它、而 `frontend/src` 一次都没出现这个字段名之后才补上的。
计数也让这一档保持诚实：一个会话里每条请求都被丢弃的
控制，是「客户端在问一个并不需要问的载体」的证据。

## §3 本记录不做什么——而这一点是承重的

**`capabilitiesFor('google-gemini').cache` 保持 `{}`，由 `cacheDroppable` 承载被丢弃的种类。**
不允许路由因为某条线路「声明了缓存」而选它：那会重排 operator 声明的线路顺序，而 ADR-0033 的修订案
与 ADR-0054 都禁止这么做，并且会把一个丢弃决定变成路由偏好。Anthropic 的 `cache` 保持仅断点，
其 `cacheDroppable` 只带 `key: true`。没有任何线路会为了躲开拒绝而声明虚假的原生槽位：档位住在
`cache` 对象**旁边**，是关于「外来控制如何被对待」的逐线路事实，而不是「这条线路原生接受它」的声明。

这也挡住了 topK 那类错误：一个「因为载体反正会缓存所以为真」的能力，与「载体接受这个字段」不是
同一个陈述；把两者合并会让那张表在另一个方向上说谎。

## §4 本记录退休的拒绝 code——以及实现纠正过来的行

随实现提交一起落地，并同步翻转它们的 ADR-0054 台账行：

- `cache_item_breakpoint`——在 Gemini 与 Responses 上不再拒绝，这两处的档位是 `dropped`。该 code 仍作为
  `planCacheMarkers` 的判定标签，以及适配器确实无法编码某个位置时的编码侧拒绝保留。
- `cache_tool_breakpoint`——在 Responses 上不再拒绝（档位为 `dropped`）。该 code 仍作为判定标签，以及
  无法表达工具断点的线路在门禁上的拒绝保留。
- `google-gemini` 上的 `cache_part_breakpoint`——在那里同样不拒绝（档位 `dropped`）；其余线路保持原检查。

实现纠正过的行留在这里而非悄悄删掉，因为一条在接触代码之后改变内容的决定必须说出来：

- **`cache_key` 在没有 key 寻址缓存的线路上丢弃，在具备该缓存的线路上保持原生（2026-12-25 修订）。**
  最初的实现把客户端缓存 key 当作**地址**，因此把所有线路上的 `key` 都排除在丢弃阶梯之外
  （`cache-markers.ts` 无条件把它判成 `none`）。这只对了一半：在 `openai-chat` 与 `openai-responses`
  上，key 确实命名这次请求的前缀住在哪一个缓存条目里，丢掉它会改变可达性，因此保持 `native`、绝不丢弃。
  在 Anthropic（仅断点缓存）与 Gemini（隐式前缀缓存）上，不存在 key 能够命名或操控的 key 寻址缓存条目：
  丢弃它不改变线路能兑现的任何地址、不改变任何前缀字节、也不改变边界。这两条线路现在声明
  `cacheDroppable: { key: true }`，`planCacheMarkers` 让 `key` 和其它种类一样走同一条 `cacheTierFor`
  阶梯，`cache_key` 从普查拒绝中退休。入站 key 仍留在规范 IR 与请求捕获里，仍用于网关会话身份
  （`session-manager.ts` 读取 `request.cache.key`），所以出站丢弃不会破坏会话，trace 计数也让丢弃可见。
- **`cache_retention` 在 `anthropic-messages` 与 `google-gemini` 上都被拒绝。** 一次带上全部标记点的普查
  case 把 Anthropic 这一侧暴露出来：Anthropic 把缓存寿命放在**每个标记**上（`cache_control.ttl`），没有请求级
  保留字段，所以一个请求级的窗口无处可去——而且与边界不同，寿命被丢掉之后不是冗余，而是比客户端
  付钱买的、更短的缓存。Gemini 那一侧是同一形状的反面：Gemini 隐式缓存且**完全没有任何寿命控制**，
  请求级窗口同样无处可落，丢弃它会静默缩短前缀保持缓存的时间。Responses 保持 `retention` 原生；
  Chat 随其它载体扩展一起剥离。Gemini 上的断点**类型**是另一件事：线路本来就按前缀自动缓存，
  所以那些断点仍然被丢弃——载体已经尊重的边界是冗余的，寿命从来不是。

其余一律不变：Responses 上的 `cache_ttl` 仍被拒绝，Anthropic 与 Gemini 上的 `cache.options` 仍被拒绝
（未建模且未声明可丢弃，由 `responses-prompt-cache-options` 普查 case 与其 `cache_options` 台账行钉住），
Chat 上的所有标记保持直通，因为 Chat 是直通载体而不是隐式缓存载体。
ADR-0054 普查中的 `cache_key` 行退休；`responses-prompt-cache-key` 在 key 旁保留其 retention 窗口，
现在在 Anthropic/Gemini 上报告 `cache_retention`，因为 key 本身已经被准入。

## §5 验收

确定性的、IR 层验收，加上为事故出站线路准备的本地 mock Anthropic 上游，因为本仓库没有任何目录
持有 Responses 或 Gemini 上游的凭据（ADR-0054 §1 量过：零）：

1. `pickDialWireDecision(['google-gemini'], 'anthropic-messages', requestWithMarker).admitted === true`
   ——标记不再让唯一的候选线路不可达。钉在 `backend/tests/providers/dial-wire.test.ts`，同时钉住
   `droppedCacheMarkers` 在该 pick 上存在、而在入站短路路径上**缺席**（没跑扫描，所以「未知」绝不
   能读成「零丢弃」）。同一文件钉住事故组合：
   `pickDialWireDecision(['anthropic-messages'], 'openai-responses', requestWithKey)` 准入且
   `droppedCacheMarkers: 1`（Gemini 同理），而同一 key 在 Chat 与 Responses 上不报丢弃。
2. 编码出的正文与「移除被丢弃控制后的同一请求」**逐字节相同**——`backend/tests/ir/cache-dropped.test.ts`
   （Gemini/Responses 上的断点，以及现在 Anthropic 与 Gemini 上、从两种 OpenAI 入站读取器来的 `cache.key`）
   与 `backend/tests/ir/ir-conformance.test.ts`。整条决定就在这一个断言里，也正是适配器不必改动的原因：
   丢弃是关于「编码器本来就忽略的控制」的准入判定。
3. 丢弃计数出现在拨号结果与 trace（`trace.request.droppedCacheMarkers`）上，且是对**实际服务的那条
   线路**计算的——`backend/tests/pipeline/structural-skip.test.ts` 证明端到端形态：带标记的请求现在
   会到达链上第一个成员而不是把它停下，并报出 `1`。其中的事故回归从两种 OpenAI 入站线路出发
   （`responsesRequestToIR` / `chatRequestToIR` 携带 `prompt_cache_key`），在缓冲与流式两条路径上
   路由到仅支持 Anthropic 的模型，确保 key 不出现在上游正文，`trace.sessionId` 仍等于 key，
   每轮报 `1` 且会话聚合计数求和。
4. 「没有任何线路拒绝的控制集合」是一条被记录的决定：
   `backend/tests/fixtures/ir/prod-encodability-census.json` 的 `every-cache-marker-at-once` 与
   `responses-prompt-cache-key` 逐线钉住判定（ADR-0054）；Chat 与 Responses 保持 `prompt_cache_key`
   原生，包括通用 OpenAI-compatible Chat 路径（`ir-conformance`、`cache-dropped`、`provider-tools`）。
5. 刻意**不**断言：被丢弃的断点被保留、`capabilitiesFor('google-gemini').cache` 变非空、创建了
   `cachedContents` 资源，或 `cache.key` 在没有 key 寻址缓存的线路上存活。任何一条都是在伪造载体
   并不具备的能力。

## §6 重开条件

- 出现一个自称 `google-gemini` 或 `openai-responses` 但**不**自动缓存的宿主。档位是关于载体系族
  的陈述，反例只对该宿主重开，不对整个族重开。
- 载体开始声明显式断点槽位。那么断点档位在那里变为 `native`，本记录对它的适用结束。
- 原本没有 key 寻址缓存的载体开始提供该缓存。那么 `key` 在那里变为 `native`，本记录对它的适用结束。
- 丢弃 key 或断点开始掩盖真实的成本差异——可度量为 operator 报告某客户端的控制在前缀缓存但非自动
  缓存的载体上不再有影响，或出现缓存未命中，因为客户端依赖 key 在目标线路上操控缓存条目。

## 顺序

作为 ADR-0052/0053 backlog 的第 S8 步实现，此前发现 ADR-0050 窗口可以绕开：这一档确实触及
`ir/validate.ts` 与 `ir/capabilities.ts`，但 `ir/adapters/*` 完全不需要改动——适配器本来就忽略它
放不下的标记，所以整条决定只是一个准入判定加一个计数。实现提交交付 `ir/cache-markers.ts`（判定档位
的唯一地点）、`cacheDroppable` 字段、`planCacheMarkers`、trace 字段、翻转的普查行、`ir-conformance` /
`ir-review-fixes` / `prod-replay-system-placement` / `dial-wire` / `pipeline/structural-skip` 里改写的
断言，以及本记录迁移为 `Accepted（已实现）`。

2026-12-25 修订：`anthropic-messages` 上的生产 400（`cache.key`）把 `key` 移入丢弃阶梯，但仅在不存在
key 寻址缓存的地方：Anthropic 与 Gemini 上的 `cacheDroppable.key`、`planCacheMarkers` 对所有请求级
种类统一使用 `cacheTierFor`，以及改写后的测试（`cache-dropped`、`ir-conformance`、
`encodability-census` 及其 fixture、`dial-wire`、`structural-skip`）。适配器再次无需改动：Anthropic 与
Gemini 从不读取 `ir.cache.key`，所以编码后的正文保持逐字节一致，而 Chat 与 Responses 仍然原生发送
`prompt_cache_key`。同一趟同步的文档：本 ADR 及其中文镜像、ADR 索引、ADR-0008、`protocol-matrix`、
`AGENTS.md` 与 `protocol-conversion-gates`。
