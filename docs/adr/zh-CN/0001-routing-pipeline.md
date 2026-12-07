# ADR-0001：路由管线——级联梯队决策、带决策缓存的决策层

## 状态

已实现 —— 2026-10-21（移除第 1 层微分类器与学习飞轮；事实侧语料重写）。范围：auto 请求如何选择梯队、昂贵一侧如何变便宜、决策层决策如何采样。请求 `model` 名称解析见 ADR-0003；会话策略见 ADR-0002；决策层协议面见 ADR-0008。

## 背景

自动路由必须逐轮在 `lite|plus|pro|ultra` 中选择——廉价、兜底确定、且绝不让会话抖动（会话棘轮建立在此决策之上，ADR-0002）。本仓库的创始边界：**禁止任何形式的响应缓存**——语义/响应缓存既污染路由（系统提示词权重主导）又污染答案（跨会话串扰），还破坏了本网关存在意义所系的上游 KV 缓存。决策路径可以缓存*决策*，绝不缓存*内容*（`decision-cache.ts:4-12` 申明了这条边界）。

已退役的第 1 层（由学习飞轮训练的本地微张量分类器）从未兑现收益：出厂 base scaffold 的置信度在所有请求上都低于阈值，每个决策本就级联而下——这一层白带着训练器、数据集管线和一个控制台页面，对路由结果的贡献为零。它是删除而非弃用：级联现在是 L0 规则 → L2 决策层 → 硬编码 plus 基线。

## 决策

### 1. 层词汇与级联

`layerUsed: 'layer0' | 'entry' | 'layer2'`（`types/router.ts`），reasonCode 集合随之一同锁定（`forced`、`mode`、`default`、`combo`、`entry.hit`、`l2.*`、`session.*`、`directive.*`；`directive` 归因走 reasonParams——见 ADR-0011）。

- **第 0 层 = 绝不咨询模型。** 显式选择即决策：`router_options.force_tier`、auto 梯队别名（`lite/plus/pro/ultra` 在路由前改写 `force_tier`）、组合（reasonCode `combo`）、以及全局模式杆 `routing.mode`：`cost`→lite、`quality`→pro、`smart`→级联；客户端点名模型或强制梯队永远压过模式（`routingModeForceTier`，`router/index.ts`）。mode 钉是服务端策略而非客户端契约：它以独立的 `modeTier` 输入抵达引擎并发出 reasonCode `mode`（reasonParams `{ mode, tier }`），因此 `routerOptions.forceTier` 保持「仅客户端」语义，同时 mode 钉仍享有结构化输出的质量下限（§2）。`cost` 钉还会对该梯队**内部**按价格排序（§2）——钉的是端到端的价格，而不只是进入哪个梯队。
- **经验查询 = 持久化的既有判定。** 咨询决策层之前，auto 请求先查 RouteEntry 表（ADR-0011）：命中即以 `layerUsed: 'entry'` 短路 L2。
- **第 2 层 = 远程决策层。** 任何判定失手（未启用、模型不可解析、超时、上游失败）都返回 null → 优雅兜底（`layer2-decision.ts`）。路由绝不因决策层失败而硬失败。
- **默认 = plus 基线。** 无判定结果时级联落在硬编码 `plus`，reasonCode `default`、`layerUsed: 'layer0'`（`router/index.ts`）——绝不瞎猜到 lite。

### 2. 结构化输出门（第 1 层的存活遗产）

`needsSchemaValidation = declaresJsonContract(request)`——对请求载荷的直接读取（`json_schema` / `json_object` 的 `response_format`），在 `router/request-traits.ts` 计算并随每个 `RoutingDecision` 携带。无论判定到哪个梯队，它都为 orchestrator 的 lite 先行 Schema 断言级联（5A）上膛——包括 `cost` 模式钉到 lite（服务端策略，只允许在失败之后升档，绝不预先升档）。

**成本 = 能跑通的最便宜梯队，且有天花板。** cost 模式下的升档（5A 兜底与 failover 尾部）最高只到 `COST_MODE_TIER_CEILING`（`types/router.ts`，`plus`）；运营者的 `fallback.escalateTier` 在 cost 钉下被向下夹紧，因此 cost 模式的请求永远不会花到 `pro`/`ultra`。`routing.costEscalation: 'to_fallback_tier' | 'never'`（默认 `'to_fallback_tier'`，热生效）在「有界升档」与「硬钉 lite」之间选择——客户端 `router_options.forceTier: 'lite'` 是单请求等价物。三个决策不会走 lite 冲锋阶段：客户端强制梯队（双向契约，§1）、`quality` 模式钉到 pro（lite 冲锋会降级它）、以及 `'never'` 下的 cost 钉。路由路径中不再存在任何习得特征。

**梯队内部，cost 钉同样按价格挑。** 若梯队随后仍按运营者权重取第一个成员，「能跑通的最便宜梯队」就只是半句真话，因此该请求的候选池读取本身按价格排序（`costOrder` → `buildTierPoolEntries(..., 'cheapest')`，`providers/registry.ts`）：成员按 `pricing.input` → `.output` → `.cacheRead` 升序，无定价者排最后（`Infinity`），轮转策略只在最便宜的价格**桶**内抽取，等价成员照旧轮流。采用字典序而非混合 token 配比估算——混合需要一个无人拥有的比例常量，并会扰动加权轮转。这一拆分位于 `providers/price-order.ts`：`comparePriceBucket`（仅三个价格轴）供候选池排序使用，因此运营者声明的顺序（权重降序，其次成员表位置）在桶**内**得以保留；`comparePriceThenId`（同上，再加按码元的 id 决先后——绝不用 `localeCompare`，其排序随 ICU 构建而变）是全序，仅用于裸名消歧。排序是**逐请求投影**，绝非注册表状态：`smart` 保留声明顺序（其权重即其质量声明）、`quality` 直接买 pro 梯队、客户端点名模型或强制梯队永不因价格改道，因为二者都使 `modeTier` 为 undefined，于是 `costOrder: false`。该投影同样覆盖**会话出生钉**：`cost` 请求的 ratchet/sticky 钉以 `costOrder` 解析，因此会话凭 KV 亲和终生沿用的模型是其最便宜成员，而非运营者权重首项。stateless 会话会丢弃该代表，所以仅在 stateless 上跑测试可以保持全绿，而生产默认（`monotonic`）曾持久化价格首项。该投影同样抵达努力感知挑选：`pickModelForEffort` 接收 `costOrder` 并传给每一次候选池读取，因此靠 `reasoning_effort` 选出服务模型的请求仍落在最便宜的可胜任成员，而非声明顺序首位。天花板同样约束该挑选的跨梯队搜索：`pickModelForEffort(..., maxTier)` 跳过一切排序高于 `maxTier` 的梯队（`TIER_RANK`），cost 钉传入 `COST_MODE_TIER_CEILING`，因此 lite 钉下、lite 成员无法胜任所请求档位的请求，最多由 `plus` 成员服务，绝不会花到 `pro`/`ultra`。该挑选不是元数据——直连路径把被挑中的模型置于链首，即使它不属于所咨询的梯队（链上其他成员永远不会执行到它）；lite 冲锋的级联则保留 lite 探针分支，因为那条分支**就是**成本决策，只允许在失败后才升档。天花板与 `'never'` 硬钉同样约束 `getModelForTier` 的空池降级链（lite 池为空时绝不会被修复到 `pro`/`ultra`）；直连路径的跨梯队尾链与级联使用同一个解析出的 `escalateTier` 而不再硬编码 `plus`；`tierCrossPolicy: 'same_tier_only'`（以及客户端 `forceTier`）使努力挑选的梯队成为硬边界而非偏好；负数或非有限价格按未知处理（绝不算最便宜）；且服务端**模式钉**仍遵守 tier/effort 指令——只有客户端自选才会压制它们。

仅凭 `tools` 不再上膛该级联。`SchemaAssertion.validate(content, response_format)` 只有一个可校验的契约——显式声明的 JSON 形状；工具调用答复本身没有 content，带 tools 的请求永远不可能通过，lite 冲锋阶段的整段生成被付费后又被丢弃（在仅带 tools 的 auto 请求上实测：lite 已执行、`fallbackReason` 为 `JSON SyntaxError …`、最终由 plus 服务）。以 `tools` 上膛因此让 agent 流量的上游延迟翻倍，却对答复毫无影响。`hasToolsOrSchema` 仅作为 trace 上的请求事实保留。

### 3. 出厂默认质量优先

开箱 `layer2.enabled: false` ⇒ auto 请求落在文档化的 plus 基线。零配置绝不会静默走便宜路线；启用决策层是有意识的自选动作。

### 4. Layer 2 决策层——共享执行器、诚实契约、决策缓存

- 决策层经网关自身的 System One 协议调用一个已注册模型（`runSystemoneDecision`；与 `/v1/systemone` 面共享执行器，ADR-0008）。模型取 `classifier.layer2.model`，缺省回落 `systemone.defaultModel`；超时 `timeoutMs` 默认 5000。
- 校准诚实：原生决策上游 → `l2.system_one`；聊天模型转换 → `l2.system_one_uncalibrated`，reason 中含「（未校准）」标注。
- 显式模型诚实：显式命名注册模型（完整 id / 变体 / 裸名）不渲染为梯队判定——解析器注入的 force_tier 改写为 `explicit.model`（「路由到所指定模型，无梯队判定」），控制台不会给注册表推导出的梯队加徽章。
- 决策层**绝不**看到路由模式或梯队价格。`routingModeForceTier` 在咨询 Layer 2 之前就把 `cost` → lite、`quality` → pro 解析掉，因此只有 `smart` 会抵达决策层；请求载荷为 `{ model, state, questions: { tier: { type: 'choice', … }, effort?: { … } } }`——没有模式字段，也没有价格事实。梯队级最小/最大定价根本不存在（价格是按注册逐模型记录），而注入价格会使 `sha256(state)` 决策缓存键失效——因此 cost/quality 是 Layer 2 之前的策略，L2 保持纯质量判断。
- 决策层是请求之下的内部调用：绝不经过候选池、熔断或限流拒绝——它自己的 HTTP 交换可并入外层 trace（`purpose:'l2-decision'`，ADR-0008）。
- 决策缓存（缓存决策，绝不缓存响应）：键 `systemone::<modelId>::sha256(state)`，state = 最近 4 轮 `role: content` 拼接、截至 4000 字符；内存 LRU+TTL，默认 500 条 / 1800 秒 / 开启（`decision-cache.ts`，配置 `classifier.layer2.decisionCache.*`）。只存成功决策；竞态胜者写入。命中标记：reason 前缀 `"[Decision Cache] "` + `reasonParams.cached=true`——不设独立 reasonCode，不加响应头。

### 5. 决策层数据集采样器（存活的采集侧）

- （`classifier.layer2.collectEnabled`，单键，默认 OFF——state 含用户对话内容）：(state, tier, confidence, latency, model, native/converted) → 固定路径 `data/layer2-decisions.jsonl`（相对**活动环境**根），64 MB 封顶后停写 + 每进程恰好一条告警，删除/轮转即恢复，热应用（`capture/decision-capture.ts`）。
- 护栏：`collectEnabled`（数据集采样）≠ requestCapture HTTP 交换审计日志（ADR-0008）——一个命名空间给日志，一个给训练数据；退役键（`capture:`、`decisionCapture`、`flywheel:`、`classifier.localModel`、`requestCapture.systemone` 双闸子树、决策层厂商键 `provider/baseUrl/apiKey`）在加载时剥离，保存时绝不重写。

## 后果

- 零配置质量可预期；智能路由是自选动作，每次失手都有确定性降级。
- 判定成本由缓存复用封顶；内容纯净受保护（除决策外无任何缓存）。
- 已退役飞轮的磁盘遗留（`data/flywheel.jsonl`、`models/layer1-classifier.json`）为惰性文件——没有任何代码读取，可随时删除。
- 测试：`router*`、`price-order`、`decision-cache`、`layer2-systemone`、`decision-capture`。
