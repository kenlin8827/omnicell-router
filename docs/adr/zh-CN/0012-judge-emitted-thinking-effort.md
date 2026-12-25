# ADR-0012：路由判官产出的思考级别（决策完整性）

## 状态

已实现 —— 2026-10-21，2026-12-12 修订（决策缓存身份追加原始当前 prompt；判官输入摘要契约见 ADR-0001 §4），2026-12-25 修订（提示词现在**写明** tier/effort 正交；中性 effort 阶梯由三套判据变体共用；缓存命名空间额外按解析出的变体分裂——见 ADR-0001 §4a）。范围：路由判官的决策输出从 `{tier}` 扩展为 `{tier, effort}`，trace/结果契约新增级别来源（`effortSource`）。路由级联 = ADR-0001；级别词汇与诚实规则 = ADR-0003；经验表 = ADR-0011；会话棘轮 = ADR-0002。

## 背景

auto 路由判官此前只决定提示词「去哪」（tier），从不决定所供模型「想多深」（effort）——决策只做了一半：一个被判为足以进入 pro 梯队的难题，仍可能以厂商默认（常常完全不思考）运行，路由决策的价值被悄悄浪费。与此同时，级别词汇（ADR-0003）恰好有四个获取途径，而这四个——客户端字段、经验表命中、`@ocr-effort-*` 指令、模型 `defaultEffort`——都是在编排器读取**之前**通过改写 `request.reasoning_effort` 注入的。trace 的 `requestedEffort` 因此无法区分「客户端所求」与「网关决定」：一个诚实性缺口（网关的决定伪装成了客户端的要求）。

评审中浮现的设计约束：

1. **成本**——判官决定的级别会花掉客户端从未要求花费的思考 token；该功能必须可选开启（opt-in）。
2. **缓存卫生**——决策缓存键（`provider::model::sha256(state + "\n---\n" + raw current prompt)`）绝不能在运营者关闭功能后复活旧的判官级别。
3. **反馈回路**——判官级别经现有 `judge_confident` 写回流入经验表；修订必须双向，否则经验表退化为单向成本棘轮。
4. **降档语义**——`reasoningDegraded` 比较的是实供秩与**有效所求**秩；当所求由网关作出时，trace 也必须如实说明。

## 决策

### 1. 路由判官在一次调用中回答两个问题

System One 的 `questions` 是 map（`protocols/systemone/types.ts`）：路由判官现在于同一次判官调用中询问 `tier`（现有）与 `effort`（覆盖完整 7 级 `EFFORT_LADDER` 的 `choice`，含 `none`——「不思考」是合法判断）——零额外上游延迟，原生与转换两条路径本就会遍历整个 map。effort 问题**仅在客户端省略 `reasoning_effort` 时**提出：客户端显式值永不被复核，省略问题也保持了答案空间最小。effort 解析失败绝不拖垮一个好的 tier 答案（部分成功：保留 tier，丢弃 effort）。

两个问题是**正交**两轴，且提示词里写明了这一点（`EFFORT_INSTRUCTIONS`）：tier 决定回答模型必须多强，effort 决定它该为这个具体问题思考多久——因此一个琐碎提问可以配强模型 + `none`，一个难题也可以配便宜模型 + `high`。effort 阶梯保持**一套**中性阶梯、由所有判据变体共用：profile（ADR-0001 §4a）只选择 **tier** 阶梯——判官的 effort 提问与阶梯在每套变体下完全相同。习得行所服务的 `effort`（ADR-0011 §2）随该行，而习得行按变体划域（ADR-0011 §1），因此切换工作模式可能换到另一行的 effort（或未命中而重新问判官），但绝不会用另一套判据重问 effort。

### 2. `effortSource`——所求的来源是一等事实

`EffortSource = 'client' | 'judge' | 'entry' | 'directive' | 'default'`。编排器在任何注入发生前快照客户端的线上值，并把此后的每次改写归因到其发生点。该值随 `ExecutionResult.effortSource`（呈现为 `X-OCR-Thinking-Source` 头）、`ExecutionTrace.execution.effortSource` 与路由 `reasonParams` 传播。`requestedEffort` 保持其既定语义——级别机制实际对照服务的**有效所求**——而 `effortSource` 说明这是**谁的**所求。`reasoningDegraded` = 实供秩 < 有效所求秩，与来源无关：判官决定的级别被能力钳制时与客户端所求同样记为降档（ADR-0003 诚实规则同样约束网关自己的决定）。只要有实供可报，Thinking 块就会发出：`none` 所求未被按 `none` 服务时（always-think 地板或成员 `effortMap` 抬升了它）仍会报出这一对，地板在线上绝不静默。

### 3. 配置开关——`judge.effortDecision`（默认 FALSE）

判官决定的级别会花掉无人显式订购的思考 token，因此该功能默认关闭、显式开启。决策缓存命名空间随开关分裂（`systemone` 与 `systemone+effort`），并在判据变体修订之后额外按解析出的判据变体分裂（`systemone[+effort][+coding|+general]`；ADR-0001 §4a）：切换开关——或用另一套 tier 阶梯读取同一份 state——绝不可能从另一模式下记录的缓存条目里复活陈旧答案。编排器只在判官档位被**采纳**（`decisionSource: 'judge_prior'`）时注入该答案；未被采纳的判官答案不注入。磁盘上该节点为 `routing.judge`（schema v14），运行时读取 `config.judge`。

### 4. effort 逐轮浮动——永不进棘轮

会话棘轮钉住的是 tier（模型身份一致性，ADR-0002）；effort 保持逐轮判断，无单调下限。一个被钉在 pro 的会话收到琐碎追问时，由被钉住的 pro 模型以低级别服务——**谁回答**保持一致，**想多深**逐轮自由。判官 effort 的置信度仅作 trace 元数据；它永不喂给棘轮、任何指令结果或任何阈值。

### 5. 经验表双向学习 effort

现有 `judge_confident` 写回本就会记录实际服务的 `actualEffort`（ADR-0011 §2）——判官级别接入后，条目经由**同一条**路径获得 effort；白名单不新增写入者。同源覆盖使条目向下修订与向上同样容易（新的高置信判断替换陈旧判断），因此经验表不会因判官误判而退化为单向成本棘轮。人工编辑仍是逃生舱（ADR-0011 §2）。ADR-0011 修订后自动路径受两条边界约束：`effortDecision` 可以把级别定在模型 `defaultEffort` 之下，但不得低于 `judge.effortFloor`（默认 `low`，钳制记 `effort_change`）；自动机制只升不降——不存在自动降档（ADR-0011 §6），逐轮降档仍是用户显式的 `@ocr-tier-down`。

## 后果

- `auto` + `effortDecision: true` = 网关对每个提示词决定「去哪、想多深」；控制台「思考」列与 `X-OCR-Thinking-Source` 头会把每个实供级别归因到其作者。
- 默认关闭 = 运营者不动作则行为与成本零变化；客户端显式请求在任何模式下逐字节一致。
- 优雅降级：判官省略或答错 effort 时得到 `effort: undefined`——本轮行为与本 ADR 之前完全一致。
- 测试：`judge-systemone`（双问题契约、解析容错、缓存命名空间分裂）、`judge-criteria` + `work-profile`（变体命名空间后缀与中性 effort 阶梯）、`reasoning-effort-e2e`（判官注入、客户端优先、trace 来源归因）、`trace-persistence`（来源字段磁盘往返存活）、`ocr-headers`（新响应头）。
