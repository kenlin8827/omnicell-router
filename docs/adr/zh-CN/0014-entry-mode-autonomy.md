# ADR-0014: 入口模式自治权——梯队与思考级别切换矩阵

- **状态**：已实现
- **日期**：2026-10-21
- **关联**：ADR-0001（路由管线）、ADR-0002（会话/棘轮）、ADR-0003（模型寻址）、ADR-0011（升档指令）、ADR-0012（路由判官思考级别）

## 背景

网关在同一条线路上服务多种入口模式：`auto` 级联、强制梯队别名（`lite/plus/pro/ultra`）、
全局路由模式杠杆（`routing.mode: cost|quality`）、客户端 `router_options.force_tier`、显式命名
模型（完整 id / `#变体` / 裸上游名）以及配置的组合（combo）。每种模式携带不同的客户端意图——但
网关能执行的每一次梯队/思考级别变更（会话棘轮、升档指令、schema 断言级联、跨级池尾）都必须知道
**哪些意图授权它**。2026-10-21 的审计发现三处强制梯队被静默跨越的路径（详见 §历史）；本 ADR 将
修正后的矩阵固化为契约。

## 决策——自治权矩阵

| 入口模式 | 梯队可被网关判定移动？ | 思考级别可被推断？ | 会话交互 |
| :--- | :--- | :--- | :--- |
| `auto`（裸别名）/ 未注册名（按 ADR-0003 §1 第 7 步落至 `auto`） | **可以**——完全自治 | 可以（路由判官、经验表、`@ocr-*` 指令） | `'ratchet'`——升级、降级拦截、pin 读写 |
| 强制梯队：梯队别名（`lite/plus/pro/ultra`）、`routing.mode` 杠杆、`router_options.force_tier` | **不可以**——强制梯队即契约 | 不推断（仅客户端值 / 变体钉扎 / 模型规格） | `'explicit'`——记录轮次、提案**绝不向下改写**；强制梯队**高于**峰值时是合法的天花板上调（与其他升级一样重钉会话）；不高于峰值时，仅当 pin 位于强制梯队的实时 `tierPool` 中（`costOrder` 生效时还须位于最便宜价格桶）才跟随，绝不按归属梯队 `m.tier` 相等判定；不在池内的 pin 既不跟随也不改写（留给后续 auto 轮次）；全局黑名单（`tiers.exclude`）剔除与僵尸 id 修复为强制梯队的健康头；空梯队降级落点仍然跟随 |
| 显式模型（完整 id / `#变体` / 裸名） | **不可以**——所命名模型执行或报错；绝不跨模型替换（无跨模型故障转移，保留同模型原地重试与凭证重分散；客户端可按请求以 `router_options.failover: true` 开启） | 不推断（同强制梯队） | `'explicit'`——所命名模型执行成功时回写 pin |
| 组合（combo） | **不可以**——组合即权威 | 不可以 | `'bypass'`——无会话实体、无 pin、无天花板 |

### 什么算梯队移动（全部门禁在 auto 家族内）

- **会话单调棘轮拦截**——`session.sticky` / `session.ratchet` / `session.preserved` 改写
  （session-manager `applyRatchet`，`allowIntercept`）。
- **升档指令**——`directive.tier_up` / `directive.tier_down` / `directive.effort_up` /
  `directive.effort_down`（ADR-0011）：只对 auto 家族适用（`sessionMode === 'ratchet'`）；显式
  客户端选择优先于指令，并在台账中留痕。它们也是唯一合法的降档来源。
- **schema 断言 lite 抢跑级联**——5A/5B：lite 先行、断言、失败升入 `fallback.escalateTier`。
  仅 auto 家族启用；两个方向都是梯队移动（lite 抢跑会服务到强制 plus 之下；升级调用会服务到
  强制 lite 之上）。可级联的轮次会**跳过**执行前的 auto 抽取：级联按实际服务的每个阶段各抽
  一次，绝不为请求最终丢弃的模型抽签。会话 pin 不会压制级联。在 `cost` 模式钉下，升档目标被
  向下夹紧到 `COST_MODE_TIER_CEILING`（`plus`，ADR-0001 §2）；`routing.costEscalation: 'never'`
  则直接拒绝 lite 抢跑。
- **跨级池升级尾**——`executeCandidatePool({ allowEscalate })` 在 lite 链耗尽后追加 plus 候选。
  仅 auto 家族启用（`!explicitModel ∧ !force_tier ∧ tierCrossPolicy='allow_escalate' ∧ tier='lite'`）。
  在 cost 钉下它的追加目标是夹紧后的 `plus` 天花板，`routing.costEscalation: 'never'` 会完全压制
  这条尾（ADR-0001 §2）。

### 什么不算自治（所有模式一致适用）

- **能力钳制**——effort 映射与 `resolveServedEffort` 把请求翻译成服务模型实际支持的级别
  （`reasoningDegraded` 诚实降级，ADR-0012）。是翻译，不是判定。
- **模型 `defaultEffort`**——按模型自身声明的默认级别服务（ADR-0012 `effortSource: 'default'`）
  是模型规格，不是对请求的推断。
- **梯队内故障转移**——熔断驱动的候选遍历永不离开梯队池；链走边界按模式（auto：共享的
  failover 窗口 `retry.failover.windowMs`，默认 180 s；combo：链长；explicit：链长恒为 1——指定
  模型永不被替换，`router_options.failover` 是唯一按请求开启的选项）。

## 理由

1. **强制选择是客户端已经做出的路由决策。** 静默跨越它与 combo 快速失败契约所禁止的「不可见
   计费/模型漂移」是同一件事（ADR-0003）——且**双向成立**：强制 plus 不得被 lite 抢跑降级，
   强制 lite 不得在断供或 schema 失败时逃逸进 plus。应当响亮失败。
2. **棘轮保护的是 auto 会话，不是客户端 authored 的选择。** 会话中途的强制别名是一次单轮覆盖：
   不高于会话峰值时绝不降级、绝不改写任何状态（随后的裸 `auto` 轮仍 ride 峰值）；强制梯队**高于**
   峰值时是合法的天花板上调（与其他升级一样重钉）。
3. **观测保持诚实。** 强制轮次携带 `explicit.model` / `forced` reason 词汇——绝不出现带徽章的
   梯队判定码（ADR-0001 §4 显式模型诚实）。

## 实现锚点

- `orchestrator.ts` §4A `directivesApplicable`（显式选择门禁）；`routeAutoDecision` 经验表门禁（`!force_tier`）；
  `RouterEngine.routeAsync` forced 早退（强制梯队到不了路由判官）。
- `orchestrator.ts` §4 `sessionMode` 决议——`explicitModel || force_tier → 'explicit'`。
- `orchestrator.ts` §5 级联门禁（`!explicitModel ∧ !comboId ∧ !force_tier`）；直连路径
  `allowEscalate` 尾门禁；combo `needsSchemaValidation: false`。
- `session-manager.ts` `applyRatchet({ allowIntercept })`——explicit 模式记录不改写；bypass
  根本不调用。

## 历史

- 2026-10-21：审计发现强制梯队被 schema 级联（双向）、plus 池尾、棘轮拦截三条路径跨越；
  三处门禁全部关闭，`retry.test.ts` 改写为契约测试（auto 经验命中 lite 保留升级尾；强制
  lite 响亮失败）。
- 2026-10-21：pin 跟随细化——强制轮次仅在 pin 位于强制梯队的实时 `tierPool` 中
  （`costOrder` 生效时须位于最便宜价格桶；绝不按 `m.tier` 相等判定，避免 `cost` 模式锁死
  多归属旗舰）时跟随会话 pin（KV 亲和），将全局黑名单（`tiers.exclude`）剔除与僵尸 id
  修复为强制梯队的健康头，空梯队降级落点保留；池外 pin 既不跟随也不改写
  （`pin-eviction.test.ts` 的跨梯队移动断言已同步更新）。
- 2026-11-28：可级联轮次现在**跳过**执行前的 auto 抽取——此前该占位抽取会为级联随后丢弃的
  模型推进轮转游标，`round_robin` 池因此每隔一次抽签才服务一次（`cascade-single-draw.test.ts`）。
