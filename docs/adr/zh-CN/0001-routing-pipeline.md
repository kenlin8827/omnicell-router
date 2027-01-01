# ADR-0001：路由流水线——默认兜底梯队与路由判官

## 状态

已实现 —— 2026-10-21，2026-12-12 修订（移除数字决策层与本地微分类器；事实侧语料重写；§2b 为 plus 默认兜底梯队 + judge 采纳；schema v15 退役 starter 开关，schema v16 删除梯队选择学习层），2026-12-25 修订（§4a 判据变体——`routing.auto.workProfile` 选择判官读取哪一套判据；判据只存在于一个模块，控制台经 admin API 读取；习得的路由条目按学到的变体划域——每个「prompt × 变体」一行，人工行对所有变体生效），2026-12-29 修订（§4 判官的决策器是一条链：`judge.model` 的取值域扩展到注册 id、combo、梯队别名或空/auto，整条链在同一个共享的 `timeoutMs` 预算内串行走完，健康度只排序、绝不准入，combo 解析绝不推进轮转游标，判官开销记录在凭据面，`reasonParams.judgeAttempts` 标示一次回退）。范围：auto 请求如何选择梯队、昂贵一侧如何变便宜、路由判官的决策如何采样。请求 `model` 名称解析见 ADR-0003；会话策略见 ADR-0002；判官协议面见 ADR-0008。

## 背景

自动路由必须逐轮在 `lite|plus|pro|ultra` 中选择——廉价、兜底确定、且绝不让会话抖动（会话棘轮建立在此决策之上，ADR-0002）。本仓库的创始边界：**禁止任何形式的响应缓存**——语义/响应缓存既污染路由（系统提示词权重主导）又污染答案（跨会话串扰），还破坏了本网关存在意义所系的上游 KV 缓存。决策路径可以缓存*决策*，绝不缓存*内容*（`decision-cache.ts:4-12` 申明了这条边界）。

已退役的第 1 层（由学习飞轮训练的本地微张量分类器）从未兑现收益：出厂 base scaffold 的置信度在所有请求上都低于阈值，每个决策本就级联而下——这一层白带着训练器、数据集管线和一个控制台页面，对路由结果的贡献为零。它是删除而非弃用：级联现在是 plus 默认兜底梯队 → 可选路由判官采纳。

## 决策

### 1. 路由来源与级联

`decisionSource?: 'forced' | 'mode' | 'route_entry' | 'combo' | 'judge_prior' | 'default' | 'session_pinned'`（`types/router.ts`）是路由决策上唯一的来源字段，不再有数字层级字段；reasonCode 集合随之一同锁定（`forced`、`mode`、`default`、`combo`、`entry.hit`、`judge.*`、`session.*`、`directive.*`、`auto.*`；`directive` 归因走 reasonParams——见 ADR-0011）。

- **显式选择绝不咨询模型。** 显式选择即决策：`router_options.force_tier`、auto 梯队别名（`lite/plus/pro/ultra` 在路由前改写 `force_tier`）、组合（reasonCode `combo`）、以及全局模式杆 `routing.mode`：`cost`→lite、`quality`→pro、`smart`→判官级联；客户端点名模型或强制梯队永远压过模式（`routingModeForceTier`，`router/index.ts`）。mode 钉是服务端策略而非客户端契约：它以独立的 `modeTier` 输入抵达引擎并发出 reasonCode `mode`（reasonParams `{ mode, tier }`），因此 `routerOptions.forceTier` 保持「仅客户端」语义，同时 mode 钉仍享有结构化输出的质量下限（§2）。`cost` 钉还会对该梯队**内部**按价格排序（§2）——钉的是端到端的价格，而不只是进入哪个梯队。
- **续轮按用户轮次锁定。** 一个用户提示之后的每个 HTTP 交换都先复用会话钉，再评估全局模式钉；只有客户端 `force_tier`（含点名模型注入的那个）可为该交换指定不同梯队。因此模式切换只对**下一个**用户提示生效，绝不在单轮 loop 中改换梯队。
- **经验查询 = 持久化的既有判定。** 咨询判官之前，auto 请求先查 RouteEntry 表（ADR-0011）：命中即以 `decisionSource: 'route_entry'` 短路判官与策略。
- **路由判官 = 可选的已注册模型调用。** 任何失手（未启用、模型不可解析、超时、上游失败）都返回 null → 优雅兜底（`judge.ts`）。路由绝不因判官失败而硬失败。
- **没有学习策略。** 判官之后不存在证据账本，也不存在反事实档位：答案要么是判官被采纳的档位，要么是默认兜底梯队。
- **默认 = plus 兜底梯队。** 无判官采纳时级联落在硬编码 `plus`，reasonCode `auto.default`——绝不瞎猜到 lite。

### 2. 结构化输出门

`needsSchemaValidation = declaresJsonContract(request)`——对请求载荷的直接读取（`json_schema` / `json_object` 的 `response_format`），在 `router/request-traits.ts` 计算并随每个 `RoutingDecision` 携带。对于判定档位不超过 `fallback.escalateTier`（`TIER_RANK[actualTier] <= TIER_RANK[escalateTier]`）的 auto 请求，它会触发 orchestrator 的 lite 先行 Schema 断言级联（5A）——包括 `cost` 模式钉到 lite（服务端策略，只允许在失败之后升档，绝不预先升档）。已经路由到高于 `escalateTier` 档位（如判官、经验表或会话棘轮选出 `pro`/`ultra`）的轮次会跳过 lite 先行阶段，避免被降级。已生效的梯队指令（钉住，或确实移动了梯队的步进）在当轮抑制该级联（ADR-0011 §5）。5A 探针只执行 `lite`（当 `tierCrossPolicy` 允许升档时仅保留有界上下文溢出跳过），避免在 5B 之前缓冲式双拨 `escalateTier`；若 5A 返回的输出未通过 `SchemaAssertion.validate`，其 token 开销会立即记入 `FinOpsTracker` 与 `RateLimiter`，且 5B 仅在 `fallback.injectErrorContext` 不为 `false` 且 5A 返回了非空文本时才注入失败上下文（不改写 `request.model`，也不强行写入 `temperature`）。

**成本 = 能跑通的最便宜梯队，且有天花板。** cost 模式下的升档（5A 兜底与 failover 尾部）最高只到 `COST_MODE_TIER_CEILING`（`types/router.ts`，`plus`）；运营者的 `fallback.escalateTier` 在 cost 钉下被向下夹紧，因此 cost 模式的请求永远不会花到 `pro`/`ultra`。`routing.costEscalation: 'to_fallback_tier' | 'never'`（默认 `'to_fallback_tier'`，热生效）在「有界升档」与「硬钉 lite」之间选择——客户端 `router_options.forceTier: 'lite'` 是单请求等价物。三个决策不会走 lite 先行阶段：客户端强制梯队（双向契约，§1）、`quality` 模式钉到 pro（lite 先行段会降级它）、以及 `'never'` 下的 cost 钉。上下文窗口溢出在本规则下算作 lite 失败：当 auto/cost 的 lite 先行请求装不下 lite 候选（已知窗口/网关预算，或流提交前上游返回上下文窗口拒绝）时，该候选记为结构跳过，由现有有界升档尾部接手（受 cost 天花板限制的 `plus`）；压缩优先执行，显式模型、`forceTier`、已生效的梯队指令（钉住或移动后的步进，ADR-0011 §5）与 `'never'` 钉永不被替换。升级尾部与 5B 级联池同步梯队池的健康回退：升级梯队全部熔断打开时，其完整池仍进入候选链，以便候选池的末位强制尝试规则继续生效。这样 `auto` 才能声明 200K（ADR-0041），同时 cost 模式仍把小请求留在 lite。路由路径中不再存在任何习得特征。

**梯队内部，cost 钉同样按价格挑。** 若梯队随后仍按运营者权重取第一个成员，「能跑通的最便宜梯队」就只是半句真话，因此该请求的候选池读取本身按价格排序（`costOrder` → `buildTierPoolEntries(..., 'cheapest')`，`providers/registry.ts`）：成员按 `pricing.input` → `.output` → `.cacheRead` 升序，无定价者排最后（`Infinity`），轮转策略只在最便宜的价格**桶**内抽取，等价成员照旧轮流。采用字典序而非混合 token 配比估算——混合需要一个无人拥有的比例常量，并会扰动加权轮转。这一拆分位于 `providers/price-order.ts`：`comparePriceBucket`（仅三个价格轴）供候选池排序使用，因此运营者声明的顺序（权重降序，其次成员表位置）在桶**内**得以保留；`comparePriceThenId`（同上，再加按码元的 id 决先后——绝不用 `localeCompare`，其排序随 ICU 构建而变）是全序，仅用于裸名消歧。排序是**逐请求投影**，绝非注册表状态：`smart` 保留声明顺序（其权重即其质量声明）、`quality` 直接买 pro 梯队、客户端点名模型或强制梯队永不因价格改道，因为二者都使 `modeTier` 为 undefined，于是 `costOrder: false`。该投影同样覆盖**会话出生钉**：`cost` 请求的 ratchet/sticky 钉以 `costOrder` 解析，因此会话凭 KV 亲和终生沿用的模型是其最便宜成员，而非运营者权重首项。stateless 会话会丢弃该代表，所以仅在 stateless 上跑测试可以保持全绿，而生产默认（`monotonic`）曾持久化价格首项。该投影同样抵达努力感知挑选：`pickModelForEffort` 接收 `costOrder` 并传给每一次候选池读取，因此靠 `reasoning_effort` 选出服务模型的请求仍落在最便宜的可胜任成员，而非声明顺序首位。天花板同样约束该挑选的跨梯队搜索：`pickModelForEffort(..., maxTier)` 跳过一切排序高于 `maxTier` 的梯队（`TIER_RANK`），cost 钉传入 `COST_MODE_TIER_CEILING`，因此 lite 钉下、lite 成员无法胜任所请求档位的请求，最多由 `plus` 成员服务，绝不会花到 `pro`/`ultra`。该挑选不是元数据——直连路径把被挑中的模型置于链首，即使它不属于所咨询的梯队（链上其他成员永远不会执行到它）；lite 先行的级联则保留 lite 探针分支，因为那条分支**就是**成本决策，只允许在失败后才升档。天花板与 `'never'` 硬钉同样约束 `getModelForTier` 的空池降级链（lite 池为空时绝不会被修复到 `pro`/`ultra`）；直连路径的跨梯队尾链与级联使用同一个解析出的 `escalateTier` 而不再硬编码 `plus`；`tierCrossPolicy: 'same_tier_only'`（以及客户端 `forceTier`）使努力挑选的梯队成为硬边界而非偏好；负数或非有限价格按未知处理（绝不算最便宜）；且服务端**模式钉**仍遵守 tier/effort 指令——只有客户端自选才会压制它们。

仅凭 `tools` 不再触发该级联。`SchemaAssertion.validate(content, response_format)` 只有一个可校验的契约——显式声明的 JSON 形状；工具调用答复本身没有 content，带 tools 的请求永远不可能通过，lite 先行阶段的整段生成被付费后又被丢弃（在仅带 tools 的 auto 请求上实测：lite 已执行、`fallbackReason` 为 `JSON Syntax Error …`、最终由 plus 服务）。因此，把 `tools` 当作触发条件会让 agent 流量的上游延迟翻倍，却对答复毫无影响。`hasToolsOrSchema` 仅作为 trace 上的请求事实保留。

### 2b. 自适应 Auto 策略——默认兜底梯队 + judge 采纳

零配置策略是硬编码的基线兜底梯队，不是分类器、规则表，也不是学习模型。所有没有 judge 采纳的 auto 轮次都服务基线梯队——`plus`（除非 `allowedTiers` 将其排除）：

- 提示词长度、模式与结构桶都不会移动默认兜底梯队：`cost` / `quality` 在策略之前就作为模式钉解析（§1）。
- 判官只是提示，绝非神谕：置信度达到 `judge.adoptThreshold`（默认 0.65）才服务它的档位。低于门槛时答案只以 `priorSignal` 留痕，默认兜底梯队回答；不存在伪观测折算，也没有别的证据消费者。
- `routing.auto` 只剩 `allowedTiers`，用于限定 auto/judge 的可选梯队（例如让 `ultra` 仅手动可用）；显式空列表表示不采纳任何 judge 答案（基线梯队仍然服务），省略该键则视为全部四个。没有开关，因为「关闭」过去的意思就是这条默认兜底梯队。基线是 `plus`；若 `plus` 被排除，则为高于 `plus` 的最低允许档位（否则为最低允许档位）。当高置信判官答案高于基线且其选中档位不在 `allowedTiers` 内时，`decideAutoTier` 会将其夹紧至不超过它的最高允许档位、且绝不低于基线（例如 `['plus', 'pro']` 且判官选 `ultra` → 采纳 `pro`），而不是直接退回基线；若该范围内没有允许档位，则退回基线。已保存的 `starter: false` 在 schema v15 迁移为 `judge.adoptThreshold: 0`——正是它当年实际产生的行为。
- schema v16 移除梯队选择学习层（ADR-0016）：`routing.learning` 与 `routing.judge.priorWeight` 被删除，`data/routing.db` 永不再打开，也不存在 shadow/exploration 反事实。低于 plus 的档位只能由显式选择抵达（客户端梯队钉、经验表、指令、cost 模式）——自动策略永不抵达。

梯队学习被删除，是因为它从未有一条值得其成本的 serving 路径：选择需要按桶结算的观测，出厂 `shadow` 模式什么都不服务，账本却为每个轮次写一行决策，而那个决策本来就是硬编码默认值确定性给出的。判官仍是唯一可选的「近似学习」组件，且是运营者显式开启的一次决策器调用——一个名字可以代表一串模型（§4）。

### 3. 出厂默认质量优先

`judge.enabled: false` 出厂关闭 ⇒ 每个 auto 请求都服务 plus 默认兜底梯队（cost 钉下为 lite）；启用判官是另一个独立选择，且即便启用，也只有落在 `allowedTiers` 内且足够自信的答案才覆盖默认。落盘时判官节点物化为 `routing.judge`（schema v14 及以后，ADR-0016）；运行时读取为 `config.judge`。

### 4. 路由判官——共享执行器、诚实契约、决策缓存

- 判官经网关自身的 System One 协议调用一个已注册模型（`runSystemoneDecision`；与 `/v1/systemone` 面共享执行器，ADR-0008）。模型取 `judge.model`，缺省回落 `systemone.defaultModel`；超时 `timeoutMs` 默认 5000。
- **2026-12-29 修订——判官的决策器是一条链，不是一个模型。** `judge.model` 保持单字符串形状，取值域扩展到 `providers/decider-candidates.ts` 会展开成有序候选列表的四种决策面拼写：一个注册模型 id（就只有该模型）、一个 combo id（其已注册成员，按配置序）、一个裸梯队别名 `lite|plus|pro|ultra`（该档位的**决策面**候选池，也就是把 `systemone` wire 的决策模型留在视野里的那次读取，ADR-0008 §7），以及空 / `auto`（`systemone.defaultModel`）。梯队别名是保留 id（`providers/member-match.ts` 的 `RESERVED_IDS`），因此一个名字绝不会在模型、combo 与档位之间产生歧义。没有新增配置键，schema 版本也没有推进：变的是键的取值域，不是它的存储。
- **整条链共用一个 deadline。** `judge.timeoutMs` 现在是整条链的总预算，不再是逐个模型的等待时长。链首之后的候选只在剩余预算至少还有 `JUDGE_MIN_ATTEMPT_MS`（1000 ms，`config/defaults.ts`）时才被启动，因此一条链耗费的墙钟时间不会超过它所替换掉的那一个模型，请求为一个回退等待的时间也绝不超过它原先为一个已死模型等待的时间。预算耗尽而仍无答案时，判官和以前一样返回 `null`，由 plus 默认兜底梯队服务。
- **健康度只排序，绝不准入。** 熔断/凭据读取为不可用的候选被移到链**尾**，绝不丢弃：路由仍必须硬退化到默认梯队而不是失败，而首选决策器上一次短暂故障，绝不能在一个可用模型只隔一个槽位时把自动路由变成默认梯队。判官咨询健康度只为了决定**先拨谁**——它绝不为了准入而咨询或写入熔断状态。
- **combo 解析绝不推进轮转游标。** 这条链来自 `registry.resolveCombo`（配置序——即该 combo 的 failover 顺序，ADR-0003 §3），绝不来自 `pickComboLeader`：后者是 **chat** 的选主，每次调用消耗一个服务槽位。`GET /api/admin/decider/resolve` 曾承诺一次「不花钱」的解析，却在控制台每次刷新一个 `*_round_robin` combo 时悄悄偷走运营者自己流量的一轮；这个泄漏在此关闭，且该模块的头部把这条规则写给未来的调用方。
- **判官开销记录在凭据面上。** 下面那条（「绝不经准入走候选池、熔断门或限流拒绝」）讲的是**准入**，依然成立；token 仍然是真实发生的。每次决策调用都会向 `admitExecution` 传入新的逐次随机种子，在多凭据链上分散至健康且未被本地限流的凭据，而不是把所有判官调用固定到同一把 key。`registry.execute` 不会为一次决策调用写 usage，因此判官把 `usage.input_tokens + output_tokens` 与算出的成本记到实际准入凭据的 `credentialSubject(provider, keyHashPrefix)` 上。它**绝不**记到调用方的 api-key 主体上：一次路由决策是网关自身的开销，把它算到调用方头上会让网关机制触发该调用方自己的限额。`recordUsage` 对一个没有声明规则的主体是空操作，因此一套没有凭据预算的安装与之前逐字节一致。
- **回退可见。** 由非首选候选服务的决策携带 `reasonParams.judgeAttempts = <index + 1>`；普通的单候选答案不带这个键，因此关于决策形状的每条链前断言仍逐字节一致。决策缓存按候选分别建键，并在该候选自己拨号之前立刻检查，因此一个曾经答过一次的回退会被直接重放，而不会再去拨那个已死的链首。
- **控制台显示设置所命名的那条链。** `/auto` 的决策器选择器接受 `model | combo | tier` 行，状态条按 `GET /api/admin/decider/resolve` 解析出的顺序从头渲染该链（`a → b → c`，被排到链尾的不健康候选会加上标注），而该接口如今返回整个 `candidates` 列表，不再只返回一个头部。那一行**最多只点名六个节点**，其余折成一个数量——一个梯队别名可能代表三十余个候选池成员，一堵 id 墙对运营者毫无意义。这个上限只在显示：`deciderCandidates` 返回完整候选链，判官会把整条走完。
- **面向客户端的决策面走的是同一条链**（ADR-0008 §7，2026-12-29 修订）。`POST /v1/systemone` 用 `deciderCandidates` 解析请求里的 `model`——调用方发 `auto` 或不发时解析 `systemone.defaultModel`——所以那个设置里写 combo id 或梯队别名时，得到的是一条故障转移链而不是 404，答不上的候选把决策交给自己的后继。让这个调用方区别于路由判官的是两条规则：其一，这次行走受一个**网关欠客户端**的预算约束（`systemone.timeoutMs`，两侧唯一的新键——判官的预算属于 `judge.timeoutMs`，一个运维旋钮不得悄悄挪动另一个面）；其二，显式点名的模型不会被替换，除非请求用 `failover: true` 明确同意。第 4 种写法（`auto` → `systemone.defaultModel`）只向下一层解析：默认模型指向 combo 或梯队会被展开，而默认模型写成 `auto` 什么都不可路由——绝不自我引用。
- 校准诚实：原生决策上游 → `judge.system_one`；聊天模型转换 → `judge.system_one_uncalibrated`，reason 中含「（未校准）」标注。
- 显式模型诚实：显式命名注册模型（完整 id / 变体 / 裸名）不渲染为梯队判定——解析器注入的 force_tier 改写为 `explicit.model`（「路由到所指定模型，无梯队判定」），控制台不会给注册表推导出的梯队加徽章。
- 判官**绝不**看到路由模式或梯队价格。`routingModeForceTier` 在咨询路由判官之前就把 `cost` → lite、`quality` → pro 解析掉，因此只有 `smart` 会抵达判官；请求载荷为 `{ model, state, questions: { tier: { type: 'choice', … }, effort?: { … } } }`——没有模式字段，也没有价格事实。梯队级最小/最大定价根本不存在（价格是按注册逐模型记录），而注入价格会使 `sha256(state + 原始当前提示词)` 决策缓存键失效——因此 cost/quality 是路由判官之前的策略，判官保持纯质量判断。
- 判官输入是紧凑摘要，不是整段对话：头部（工具名列表 + system 提示词前 100 字符 + 图片标记）、**当前** user 提示词（预留约 1500 token，超限保留头+尾，永不丢弃）、再往前最多 3 个已完成轮次（最新优先，每条消息约 300 token 封顶，工具结果折叠为 `[tool_result <name>, N chars]`）。system/developer 只在头部摘要，绝不在历史里重复。总量约 3000 token（`judge-input.ts`）。
- 判官是请求之下的内部调用：绝不经准入走候选池、熔断门或限流拒绝（其开销仍照记，§4）——它自己的 HTTP 交换可并入外层 trace（`purpose:'judge'`，ADR-0008）。
- 决策缓存（缓存决策，绝不缓存响应）：键 `systemone[+effort][+coding|+general]::<modelId>::sha256(state + "\n---\n" + 原始当前提示词)`——命名空间后缀是 effort 门（ADR-0012 §3）加上解析出的判据变体（§4a）；渲染后的 `state` 可能被截断，因此必须附加原始当前提示词——两个不同问题若折叠成同一摘要，绝不能共享决策。内存 LRU+TTL，默认 500 条 / 1800 秒 / 开启（`decision-cache.ts`，配置 `judge.decisionCache.*`）。只存成功决策；竞态胜者写入。命中标记：reason 前缀 `"[Decision Cache] "` + `reasonParams.cached=true`——不设独立 reasonCode，不加响应头。

### 4a. 判据变体——单一判据来源，三套变体

判官读取的文本只存在于**一个**模块（`router/judge-criteria.ts`）：梯队问题说明、三套变体阶梯、effort 问题说明与 7 档 effort 阶梯。控制台不持有任何副本——决策 Playground 的路由预设由 `GET /api/admin/decider/criteria` 构建，这正是 §4 诚实契约从另一侧读回来的样子：运营者绝不能去调一个早已不描述实际路由的预设。

- **按「能力 / 错答代价」塑形，绝不按主题或体量塑形。** 每一档描述的是「回答模型必须具备什么能力」与「答错的代价」，说明中明确禁止以提示词长度、格式，或粘贴了多少代码/数据/日志来判断（一句话的提问可能是前沿难度，500 行堆栈可能只是琐事）。相邻档平局按失败模式决断：沉默失败或难以回滚 → 取**更高**档；报错明显且修复便宜 → 取**更低**档。正因如此，一套阶梯同时覆盖编程与知识工作，而两者都不会读成「真正的那个」。
- **梯队与 effort 是正交两轴**，且 effort 说明在提示词里就写明：梯队决定回答模型必须多强，effort 决定它该为这个具体问题思考多久（ADR-0012 §1）。所有变体共用**同一套**中性 effort 阶梯。
- **`routing.auto.workProfile: auto | coding | general`（默认 `auto`，schema v24）只决定判官读哪一套变体**（`router/work-profile.ts`）：显式钉优先；其次是封闭的客户端家族注册表（`utils/client-families.ts` `CLIENT_WORK_KINDS`）；再次是请求形态（带 tools / 工具历史 → `coding`）；最后落到中性 `balanced` 阶梯。未知家族、缺失的请求头、以及配置里的非法值一律退化为 `balanced`——解析器绝不抛错，也绝不返回 `auto`。该键刻意**不**叫「mode」：`routing.mode` 是钉位杆，这个键绝不能读成第二个。
- **作用范围限制——只改判据文本，另加「哪些已学行算先验」。** 该 profile 绝不移动 plus 默认兜底梯队、`judge.adoptThreshold`、`routing.auto.allowedTiers`、`forceTier`、`routing.mode` 钉、组合或成本天花板。它**会**划定经验表的范围（ADR-0011 §1）：已学行属于学得它的那套变体，只在本请求解析出的变体与之一致时才被服务；因此切换 `routing.auto.workProfile` 不再回放在另一套判据下做出的判断——这些行仍在，切回该变体即重新生效。人工行不带变体，对所有变体生效。
- **决策缓存命名空间按解析出的变体拆分**（`systemone[+effort][+coding|+general]`；`balanced` 保持裸命名空间）：同一份 state 经不同阶梯读出的是不同决策。
- **来源留痕。** 非 balanced 的判官答案在决策上携带 `reasonParams.criteriaProfile`——无论被采纳，还是仅留痕未服务；balanced 答案与本次变更之前逐字节一致。
- **习得的路由条目按学到的变体划域**（`RouteEntry.criteriaProfile`，ADR-0011 §1）：解析出的变体是行键的一部分（`promptHash#变体`），因此命中只服务在本请求所读的那套判据下做出的判断。§4a 之前写入的行是 `balanced` 行（当时只有这一套阶梯）；人工编辑会替换该 prompt 的已学行且不带变体；控制台显示每一行的适用域。
- **可伪造的 User-Agent 只是策略提示，绝非授权。** 客户端家族表的全部影响半径就是「判官读哪一套阶梯」：它不授予任何梯队、任何模型、任何凭据。
- 控制台默认预览**已配置** profile 的变体（`auto` 预览中性阶梯，因为逐请求解析在控制台侧不可知），并在运营者改动阶梯时如实说明，而不是声称一个它已不再拥有的实时匹配。
- **决策 Playground 可以**预览**三套变体中的任意一套。** 读取模型本就携带全部三套，因此预览只是控制台能力、对网关零影响：它绝不写入 `routing.auto.workProfile`（那是「自动」页的旋钮），未被改动的草稿会按所选阶梯重新播种，已改动的草稿原样保留，预览与已配置变体不一致时会说明本机实际用哪一套路由。effort 问题没有变体可选——三套变体共用同一条中性阶梯。

### 5. 判官决策数据集采样器（存活的采集侧）

- （`judge.collectEnabled`，单键，默认 OFF——state 含用户对话内容）：(state, tier, confidence, latency, model, native/converted) → 固定路径 `data/judge-decisions.jsonl`（相对**活动环境**根）。该文件是**本机**训练材料，**不是**环境归档的 payload 条目（ADR-0007）：上限因此是它自己的语料界限（512 MB），而不是归档的单条目解压上限——值得蒸馏的语料，其价值远高于一个书集条目所能携带的尺寸；且语料再大也绝不能让书集无法导入。容量判定带上每条记录自身的字节数。封顶后停写 + 每进程恰好一条告警；控制台显示用量与停写状态，并可把文件**归档搬走**（重命名，绝不截断——每行都含用户对话内容，且归档名落在归档导入白名单之外）。热应用（`capture/decision-capture.ts`）。
- 护栏：`collectEnabled`（数据集采样）≠ requestCapture HTTP 交换审计日志（ADR-0008）——一个命名空间给日志，一个给训练数据；退役键（`capture:`、`decisionCapture`、`flywheel:`、`classifier.localModel`、`requestCapture.systemone` 双闸子树、已退役的判官厂商键 `provider/baseUrl/apiKey`）在加载时剥离，保存时绝不重写。

## 后果

- 线上来源头是 `X-OCR-Routing-Source`（旧的数字 `X-OCR-Layer` 头已删除）；`X-OCR-Tier` 表示实际服务的梯队。已退役的 `X-OCR-Shadow-Tier` / `X-OCR-Exploration` 头不再存在。
- 零配置质量可预期；智能路由是自选动作，每次失手都有确定性降级。默认兜底梯队是弃权答案。
- 判定成本由缓存复用封顶；内容纯净受保护（除决策外无任何缓存）。
- 已退役飞轮的磁盘遗留（`data/flywheel.jsonl`、`models/layer1-classifier.json`）与已退役的学习账本（`data/routing.db`）都是惰性文件——没有任何代码读取，可随时删除。
- 测试：`router*`、`price-order`、`decision-cache`、`judge-systemone`、`judge-criteria`、`work-profile`、`decision-capture`、`config-routing-work-profile`、`decider-candidates`。
