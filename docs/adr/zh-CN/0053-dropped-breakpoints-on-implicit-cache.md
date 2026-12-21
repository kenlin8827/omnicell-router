# ADR-0053 — 隐式缓存载体上的断点被丢弃

- Status: Accepted（已实现）——能力表、准入、拨号扫描、trace 字段与 ADR-0054 台账在同一次提交里变更
- 日期: 2026-12
- 相关: ADR-0033（厂商中立的规范 IR）、ADR-0052（Responses 上声明的缓存断点）、ADR-0054（无法表达的形态要成为一条被测试的决定）、`docs/design/protocol-matrix.md` §4

## §0 范围

客户端声明了一个前缀缓存断点。有些载体有这个槽位（Anthropic 的 `cache_control`、Responses
的 `prompt_cache_breakpoint`），有些载体没有槽位**因为它自动缓存整个前缀**（Gemini 的隐式
`cachedContent`，以及 Responses 对那个它并未建模的工具定义槽位）。本记录决定第二种载体上
被声明的断点该怎么办：**被丢弃**——不写入线上、在 trace 上计数、永不拒绝。本记录不决定上游
计费方式不同时的缓存策略，不在任何地方新增断点槽位，也不改动 ADR-0033 已钉住的用量记账。

## §1 缺陷：把一个冗余字段当成不可能表达的字段来拒绝

今天所有外来断点都被拒绝。当载体在没有标记时缓存的是**另一个**前缀时，这个拒绝是对的（Chat
自己没有前缀缓存，丢掉标记等于让客户端付两次钱）。而当载体本来就缓存整个前缀时，它就是错的，
因为标记要求的东西载体已经在做了：

- Gemini 拒绝所有标记（`cache_item_breakpoint`、`cache_key`），而
  `usageMetadata.cachedContentTokenCount` 显示它一直在自动缓存。
- 会话 `06999470-fa86-4383-bf26-545cead9210b` 的归档回放中，ADR-0052 映射 part/item 槽位之前
  统计到 54 条 `cache_part_breakpoint` + 212 条 `cache_item_breakpoint` 拒绝；Responses 仍拒绝的
  那一部分是工具定义槽位（`cache_tool_breakpoint`），它在那里没有字段——而 Responses 那个前缀
  同样自动缓存。

只有当**有东西丢失**时，拒绝才是诚实的答案。什么都没丢时，拒绝把一条无害请求变成客户端无法
应对的 400，而客户端无从知道标记是冗余的还是致命的。

## §2 决定：第三档，不是新的拒绝，也不是翻译

`validateCache` 目前接收 `supported: boolean`，为 false 就拒绝。档位改为三值：

| 档位 | 含义 | 线上效果 |
|---|---|---|
| `native` | 载体在这个位置有槽位 | 标记被发到同一个 token 边界 |
| `dropped` | 载体没有槽位，因为它自动缓存该前缀 | 标记被**丢弃**并计数；请求准入 |
| `none` | 载体缓存的是另一个前缀（或不缓存） | 用现有 code 拒绝 |

丢弃 **不是** `translate`：线上不发明任何东西，不出现载体未定义的字段，编码后的正文与
「同一请求不带该标记」**逐字节相同**。这个字节一致性就是验收标准——它让这一档成为 no-op，
而不是一条静默的承诺。

丢弃会被计数，绝不静默：trace 带上每请求被丢弃的断点数量，会话聚合把它汇成一对 SUM + COUNT
（`droppedCacheMarkers` / `droppedCacheTurns`），`/sessions` 以独立的 `Cache markers` 行渲染
——因为客户端永远不会被告知，否则 operator 只能从账单里发现。它是唯一拿到控制台行的分档，理由是**代价**：
这是客户端付了钱去放、而被网关丢掉的一个提示，且没人回报给它。ADR-0051 §6 记下的姊妹判定
（`midConversationSystemPlacement`）只留在请求 trace 上，因为落位判定不花钱、看一条请求就能读到——
给它加一行会话列表，是多出来一块不回答任何 operator 问题的界面。`0` / `0` 不渲染任何东西：
一个从未带过标记的会话不能读成「丢弃了 0 个」。控制台这一段**不**在第一版实现里；是收尾审计发现
三份文档都在承诺它、而 `frontend/src` 一次都没出现这个字段名之后才补上的。
计数也让这一档保持诚实：一个会话里每条请求都被丢弃的
标记，是「客户端在问一个并不需要问的载体」的证据。

## §3 本记录不做什么——而这一点是承重的

**`capabilitiesFor('google-gemini').cache` 保持 `{}`。** 不允许路由因为某条线路「声明了缓存」
而选它：那会重排 operator 声明的线路顺序，而 ADR-0033 的修订案与 ADR-0054 都禁止这么做，并且
会把一个丢弃决定变成路由偏好。档位住在 `cache` 对象**旁边**，是关于「外来标记如何被对待」的
逐线路事实，而不是「这条线路接受断点」的声明。

这也挡住了 topK 那类错误：一个「因为载体反正会缓存所以为真」的能力，与「载体接受这个字段」不是
同一个陈述；把两者合并会让那张表在另一个方向上说谎。

## §4 本记录退休的拒绝 code——以及实现纠正过来的那两行

随实现提交一起落地，并同步翻转它们的 ADR-0054 台账行：

- `cache_item_breakpoint`——在 Gemini 与 Responses 上不再拒绝，这两处的档位是 `dropped`。该 code 仍作为
  `planCacheMarkers` 的判定标签，以及适配器确实无法编码某个位置时的编码侧拒绝保留。
- `cache_tool_breakpoint`——在 Responses 上不再拒绝（档位为 `dropped`）。该 code 仍作为判定标签，以及
  无法表达工具断点的线路在门禁上的拒绝保留。
- `google-gemini` 上的 `cache_part_breakpoint`——在那里同样不拒绝（档位 `dropped`）；其余线路保持原检查。

提案里有两行是错的，普查把它们都找了出来。这两行留在这里而不是悄悄删掉，因为一条在接触代码之后
改变了内容的决定必须说出来：

- **`cache_key` 在任何线路上都不丢弃。** 提案把客户端的缓存键当成又一个边界提示。它不是：键是
  **地址**——它命名这次请求的前缀住在哪一个缓存条目里。丢弃的含义是「丢掉它不花任何代价」，而
  「丢掉地址的代价无法推理」恰恰是这一档没有任何证据的情形。所以 `key` 被排除在丢弃阶梯之外，
  即便在线路本身隐式缓存时也一样（`cache-markers.ts` 无条件把它判成 `none`），而 `cache_key` 在
  `anthropic-messages` 与 `google-gemini` 上保持 `permanent`。丢弃 `part`/`item`/`tool` 标记是安全
  的，因为它们指名的那个边界仍然逐字节存在；前缀不保留任何关于地址的信息。
- **`cache_retention` 在 `anthropic-messages` 与 `google-gemini` 上都被拒绝。** 一次带上全部标记点的普查
  case 把 Anthropic 这一侧暴露出来：Anthropic 把缓存寿命放在**每个标记**上（`cache_control.ttl`），没有请求级
  保留字段，所以一个请求级的窗口无处可去——而且与边界不同，寿命被丢掉之后不是冗余，而是比客户端
  付钱买的、更短的缓存。Gemini 那一侧是同一形状的反面：Gemini 隐式缓存且**完全没有任何寿命控制**，
  请求级窗口同样无处可落，丢弃它会静默缩短前缀保持缓存的时间。Responses 保持 `retention` 原生；
  Chat 随其它载体扩展一起剥离。Gemini 上的断点**类型**是另一件事：线路本来就按前缀自动缓存，
  所以那些断点仍然被丢弃——载体已经尊重的边界是冗余的，寿命从来不是。

其余一律不变：Responses 上的 `cache_ttl` 仍被拒绝，Chat 上的所有标记保持直通，因为 Chat 是直通
载体而不是隐式缓存载体。

## §5 验收

确定性的、IR 层的验收，因为本仓库没有任何目录持有 Responses 或 Gemini 上游的凭据（ADR-0054 §1
量过：零）：（译注：以下测试路径均为代码标识，不翻译）

1. `pickDialWireDecision(['google-gemini'], 'anthropic-messages', requestWithMarker).admitted === true`
   ——标记不再让唯一的候选线路不可达。钉在 `backend/tests/providers/dial-wire.test.ts`，同时钉住
   `droppedCacheMarkers` 在该 pick 上存在、而在入站短路路径上**缺席**（没跑扫描，所以「未知」绝不
   能读成「零丢弃」）。
2. 编码出的 Gemini 正文与「移除标记后的同一请求」**逐字节相同**
   ——`backend/tests/ir/cache-dropped.test.ts`。整条决定就在这一个断言里，也正是适配器不必改动的原因：
   丢弃是关于「编码器本来就忽略的标记」的准入判定。
3. 丢弃计数出现在拨号结果与 trace（`trace.request.droppedCacheMarkers`）上，且是对**实际服务的那条
   线路**计算的——`backend/tests/pipeline/structural-skip.test.ts` 证明端到端形态：带标记的请求现在
   会到达链上第一个成员而不是把它停下，并报出 `1`。
4. 「没有任何线路拒绝的标记集合」是一条被记录的决定：
   `backend/tests/fixtures/ir/prod-encodability-census.json` 的 `every-cache-marker-at-once` 在每个
   标记点都带一个标记，逐线钉住判定（ADR-0054）。
5. 刻意**不**断言：标记被保留、`capabilitiesFor('google-gemini').cache` 变非空、或创建了
   `cachedContents` 资源。任何一条都是在伪造载体并不具备的能力。

## §6 重开条件

- 出现一个自称 `google-gemini` 或 `openai-responses` 但**不**自动缓存的宿主。档位是关于载体系族
  的陈述，反例只对该宿主重开，不对整个族重开。
- 某个载体开始声明显式断点槽位。那么档位变为 `native`，本记录对它的适用结束。
- 丢弃开始掩盖真实的成本差异——可度量为 operator 报告某客户端在「前缀缓存但不是自动缓存」的
  载体上，标记位置不再有影响。

## 顺序

作为 ADR-0052/0053 backlog 的第 S8 步实现，此前发现 ADR-0050 窗口可以绕开：这一档确实触及
`ir/validate.ts` 与 `ir/capabilities.ts`，但 `ir/adapters/*` 完全不需要改动——适配器本来就忽略它
放不下的标记，所以整条决定只是一个准入判定加一个计数。实现提交交付 `ir/cache-markers.ts`（判定档位
的唯一地点）、`cacheDroppable` 字段、`planCacheMarkers`、trace 字段、翻转的普查行、`ir-conformance` /
`ir-review-fixes` / `prod-replay-system-placement` / `dial-wire` / `pipeline/structural-skip` 里改写的
断言，以及本记录迁移为 `Accepted（已实现）`。
