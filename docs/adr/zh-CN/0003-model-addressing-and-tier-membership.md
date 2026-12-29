# ADR-0003: 模型寻址与梯队成员制——一条解析阶梯、一个成员权威

## 状态

已实现 — 2026-10-15（事实面语料重写），2026-12-29 修订（§1 决策面在一个模块内解析这套词汇，并接受 combo id；§1 被下架 id 的 404 归因——被刻意排除池的 id 绝不再静默落入 auto；§3 一条「绝不能花钱的读取」的不推进游标规则）。范围：请求 `model:` 字段允许点名的种类及其解析方式；谁决定池成员资格；combo；变体；按 key 的模型策略；思考级别词汇。成员编辑对会话的后果 = ADR-0002；池执行语义 = ADR-0004/0005。

## 决策

### 1. 寻址阶梯（一个名字，一个胜者）

解析顺序，精确（chat 路径 `providers/model-resolution.ts`，由 `orchestrator.ts` 调用；决策面镜像同一顺序 `surfaces/decision-pipeline.ts`）。2026-12-29 修订：**决策面**（路由判官 `judge.model`、控制台的决策器选择、`GET /api/admin/decider/resolve`）现在在**一个**模块——`providers/decider-candidates.ts`——内解析同一套词汇，并且既接受裸梯队别名也接受 combo id，而上面那张请求 `model` 面对后者的解析仍然不同：在一个 **chat** 请求里点名一个 combo 是选一个候选池，把一个 combo 点名为决策器则是选出那串回答判据问题的模型链：

1. trim 一次；`request.model` 原文上 wire（surface 契约——转发请求的 **model 字符串**永不改写；已文档化的唯一字节改写是工具关联 id，有字段预算的载体做确定性投影，见 ADR-0033）。
2. 裸梯队别名 `lite|plus|pro|ultra` → `force_tier`（显式预路由，ADR-0001）。这些 id 是 RESERVED——模型与 combo 都不得注册（`RESERVED_IDS`，`member-match.ts`）。历史备注：这些别名最初带前缀（`auto-lite`…`auto-ultra`）；同一次清理中去掉了前缀，并退役了裸 `default` 别名（它是 `auto` 的同义词）——不存在遗留兼容层：旧 id 直接解析失败。
3. 精确已注册 id → 透明直通：钉扎该模型并强制其梯队（`:364-373`）。
4. 变体兄弟 `base-variant` / `base#variant` → 路由到 BASE，钉扎变体的 `reasoningEffort`、压过客户端所发思考级别（`ModelVariant = {id, reasoningEffort}`；`:375-387`）。真实注册 id 永远赢过兄弟名；combo 赢过变体引用；`#` 无匹配变体 → **响亮 404，绝不静默转 auto**（`:388-398`）。
4a. **已知但被下架（withheld）的 id → 响亮 404，附归因**（2026-12-29 修订，`providers/withheld-models.ts`）。池构建器记录每一个它刻意留在池外的 id——provider 下架、模型在目录中被停用、无凭据、定义根本无法路由——注册表在每次应用池时安装这份记录，于是一个持续钉扎这种 id 的客户端会得到说明原因的 404，而不是像第 7 步那样被静默地换一个**不同**的模型服务（这正是第 4 步的 `#` 笔误分支与第 6 步的停用 combo 分支所要防范的同一类隐形漂移）。索引同时键入精确 id、两种变体兄弟形式与裸上游名；**活跃**的模型、变体、combo 或裸名命中永远赢过记录；瞬时存储故障（`db_unreadable`、`bind_failed`、`reconcile_push_failed`）绝不被记录——一次读取失败不能把每个钉扎请求变成 404。网关从未见过的 id 保留第 7 步的 `auto` 回退。
5. 裸上游名（无 provider 前缀——客户端按其自家目录点名模型的方式）：全部命中返回，按输入价、id 定序（`getModelsByUpstreamName`）；MITM 传输额外按被拦截 host 收窄（`upstreamHost` 取自客户端请求 host——原生传输刻意不信 Host，防伪冒；`:106-124,415-418`）。裸命中**绝不**抢占某个仍是活跃 combo id 的名字（`:425`）——该名字的网关自释义是它公布的 combo；同名物理模型仍可用带 provider 前缀的完整 id 直达。
6. combo id（在精确 id 与变体兄弟分支之后、`auto` 之前检查——且优先于裸名命中）：成员表**就是**候选池，梯队池/会话棘轮/结构断言升档全部旁路；成员全未注册的 combo **快速报错**——绝不静默降级成 `auto`（不可见的计费/模型漂移）（`:439-467`）。管线执行前的占位模型解析（思考档位机制）对 combo 与点名显式模型**不得**咨询梯队池——"无任何梯队规则认领模型"的 pool-less 部署下两条路径必须保持可调用（`:584-591, 705-722`——会话 resolver 与占位模型两处）。
7. 其余未注册名 → `auto`，由梯队池裁定。这就是智能路由本身（例如 Claude Code 内切模型后送来的原生 `claude-opus-*` 名落到 `auto` 池链）。

词汇事实：已解析的物理记录是 `ModelRegistration`（id + provider + wire + 派生归属梯队 + pricing…，`config/types.ts:56-190`）；`ComboModelRef {id, weight?, effortMap?}` 是未解析的配置句柄（`:192`）；`modelRef` **措辞**命名网关可见 id 命名空间 = auto 别名 ∪ combo id ∪ 注册 id ∪ 变体兄弟 id（`:131-148`）——即控制台目录为每行打的五种标签（`kind: 'auto'|'tier'|'combo'|'model'|'variant'`，`/api/admin/gateway-models`——同一词汇也驱动按 key 的有效模型视图 `/api/admin/api-keys/:id/models`，后者每行额外携带 `allowed` 策略判定与 `virtual` 标记；每行还携带 `tiers`——该模型的**完整**成员集合，不上报任何单一固定梯队）。注册行还额外携带 `name`：def 的人类可读名，读自 `providers.json`（ADR-0010 的唯一 def 真相），**原样**上报，连 id 派生的兜底值一并如实交出——判断某个 name 是否说出了 id 没说的事，只属于控制台那**一条**展示规则（`frontend/src/lib/model-options.ts` 的 `modelOption`），绝不交给任何读取路径。`name` 纯属展示元数据：它不可寻址、不被请求的 `model` 字段匹配，也没有任何路由决策读它。历史语料的 `ModelRef`/`ModelIdentity` **类型名从未落地代码**——不得复活；`AGENTS.md` 已改指本篇。

### 2. 梯队成员制——手动成员表或公开自动策略，按梯队投影

`tiers.<tier>.membershipMode` 选择**该梯队**的候选池来源（`config/types.ts`）。**手动**保持原契约：`tiers.<tier>.members` 是该梯队的唯一来源，确定性胜过零维护，新模型在规则认领前**不**入池。**自动**（出厂默认）在路由时忽略该梯队列表，把 `providers/tier-auto-policy.ts` 投影到当前模型宇宙；磁盘上的 `members` 休眠且不会被自动改写。某个梯队从自动切到手动时，把**该梯队**当前实时快照冻成精确 id 的 `members`。其他梯队保持各自模式。已删除的隐藏价格档/名称通配/能力标志分类器不会复活——自动模式是可见、可预览的规则表，不是 `tierMatch` 的静默回归。

- `TierMemberRule = {pattern, weight?≥1, effortMap?}`；pattern 语义：`*`/`?` 大小写不敏感 glob，**无通配符 = 子串匹配**，全量 id = 精确钉。这个钉由**投影**施加（`markExactFullIds`，`providers/member-match.ts`）：pattern 命中**已注册**模型 id 的规则在每个提交/预览/boot 读取点都被标记 `exact: true`，因此 `deepseek/v4-flash` 绝不会以子串方式认领更长的兄弟 `deepseek/v4-flash-vision-exp`。部分 pattern（`deepseek/v4`、`flash`）与未注册 id 保持子串语义——未注册且无通配符的 pattern 若是一个已注册 id 的子串，仍会认领它；只有什么都匹配不到时才作为孤立项上报。磁盘配置本身从不被重写。
- **成员资格是按梯队的投影**（`claimInTier`，`member-match.ts`）：梯队 T 列表里的每条规则各自独立认领它匹配到的东西，因此一个模型——或 combo 展开后的成员——**可以**同时加入多个梯队（规则重叠按契约合法，保存时**不**告警）。每个梯队的链序（权重降序、再该梯队的规则序号）、权重与内联 `effortMap` 都来自**该梯队自己**的认领规则，所以同一个模型在不同池里可以有不同的排名——以及不同的 effort 翻译。`matchingTiers` 返回完整成员集合（目录的 `tiers` 数组、按梯队展开的 model-access 检查）。
- 注册表只保留**一份**已提交成员视图（`committedMembers`，由 `reclassifyTiers` 设置——唯一的提交点；从 boot 配置初始化）：每次运行时池读取（`getCandidateModelsForTier`、权重、`effortMapFor`、`tiersOf`、无覆盖的实时预览）都把**那份**快照投影到模型宇宙上（`buildTierPoolEntries`）。带草稿覆盖的预览则改从草稿重新推导。
- **归属梯队（派生视图）**：`m.tier` = 按梯队序 lite→plus→pro→ultra 的首次认领（`claimModel`），并把该认领的 priority/列表代表标志与 effortMap 存到注册对象上。它**只**为需要单一梯队值的消费方存在——钉扎模型的 force_tier、按梯队的上报（`tierUsed` 回落到它，否则上报实际服务池的梯队）、model-access 的梯队展开，以及裸 auto 拓宽池的邻近排序。**池成员资格绝不读它**。
- `tier` 是**可选的**：`undefined` 是**第四态**，不是错误——没有任何梯队的成员表认领该模型，所以它不进任何候选池。它是一个普通的可选值，而不是被加宽的 `TierLevel` 联合，好让 `TIER_RANK` / failover 链 / 会话棘轮继续在严格四值词汇上运作；每个读取方自行声明「无归属梯队」对它意味着什么。
- 链序 = 权重降序、再认领序号（`buildTierPoolEntries`）——权重排序对**每一种**策略的链都生效，权重相同才按该梯队的规则序号。`priority` 取该链首（failover 沿用同一顺序），永不读取轮转游标。`weighted_round_robin` 是链上的平滑加权轮询（权重 w 的成员每轮被服务 w 次且均匀交错）；`round_robin` 走同一轮转内核但所有成员权重按 1 计——等权轮转、权重被忽略。任何其他值（含已退役的 `weighted` 加权随机抽取旧拼写）在读写两侧都归一化为 `priority`：只有三种拼写会被持久化，已有 `weighted` 与 `round_robin`（两者都是旧加权机制：加权随机抽取 / 连续加权槽位）由 v6→v7 迁移在升级时统一改写为 `weighted_round_robin`；新的等权 `round_robin` 是升级后的显式选择。代表（`tierDefaults`、空池回退链）就是各梯队的池首，每次提交都重算。
- **选主发生在哪里由会话模式决定，不由策略决定。** 有持久 pin 时（`session.enabled` + `monotonic`/`sticky`，默认值），策略选主只在 pin 诞生与重钉时发生一次；该会话后续每一轮都服务这个 pin（prompt-cache 亲和，ADR-0002），游标不再前进。强制梯队的轮次（ADR-0014）对同梯队的 pin 出于同一亲和理由照常跟随；pin 在强制梯队之外时既不跟随也不改写，该轮就在强制池里抽一次。`stateless` 或 `session.enabled: false` 下不存 pin，所以选主每请求发生一次，落在实际服务链的链首（auto 直连、lite 级联与升档调用都一样）。Combo 绕过会话、按请求轮转（见下 `ComboConfig`）。
- **可级联轮次只抽将要服务的阶段，不抽被丢弃的预选。** 当 lite 抢跑级联将决定路由时，orchestrator
  **跳过**执行前的 auto 抽取（否则会为一个请求根本不服务的模型推进游标，占位也终被丢弃）；用于
  effort 预览的占位取池首，永不抽取。级联随后按实际服务的每个阶段各抽一次（lite 先行、再升档梯队）。
  已持久化的会话 pin 本就提供执行前模型，且不会压制级联。
- **轮转游标以成员 id 与其声明权重为键。** 组成变化**或**权重变化（同 id、新份额）都会开启新的
  信用向量，池缩到单成员时同样重置，恢复后的池不会沿用变化前累积的信用。权重在每个边界都归一化到
  有限上限（`MAX_MEMBER_WEIGHT`）——YAML `.inf` / `1e309` 的 `Infinity` 被钳制而非毒化累加器。
- **出厂默认是自动成员，不是空池。** `DEFAULT_CONFIG.tiers` 在四个空成员壳上各自带 `membershipMode: auto`。全新安装在注册到合格的云端聊天模型后即可路由 `auto`。显式 `tiers: {}` 仍尊重为"无池"（手动）。schema v22 给已有文件的每个梯队写入 `membershipMode`：任一非空成员表让所有未声明模式的梯队保持 `manual`（空的兄弟梯队不会悄悄变成自动）；仍全空的池变为 `auto`。手动模式仍不内置成员、不自动播种。梯队可以自动与手动混用。
- **自动策略（公开、事件驱动）。** 准入：已注册云端聊天模型，排除 `tiers.exclude`、`local`、明确 `tool_call === false`、`status === deprecated`、`systemone`。defs 文件显式 `configTier` 仍是操作员钉扎，只进入该声明梯队。梯队可重叠：lite = 全部准入云端聊天模型；plus = 窗口未声明或 `>= 128K`；pro = 已知窗口 `>= 400K` 且（有推理或未声明无工具）；ultra = 已知窗口 `>= 1M` 且有推理梯子。lite 链序为价格再 id（未知价格排最后，绝不把缺失当成 `$0`）。plus/pro/ultra 链序为已声明窗口从大到小（未声明排最后），然后是推理梯子，再以价格和 id 作稳定决胜——这些梯队已经过能力门槛，再按价格排会把智能/质量路由变成“最便宜的合格模型”（ADR-0001 把价格序留在成本模式的选取投影里）。pro/ultra 为空合法。自动在 boot、池重建、目录事实漂移、exclude/模式保存时重算——不新增成员定时器。目录事实只按带供应商前缀的 id 查找，绝不借用其他供应商同名上游模型的事实。事实漂移在定时目录同步（默认周期 24 小时）和手动刷新目录时发现；签名只在池重建成功后推进，重建本身串行。立即重算会重建直连池，使注册价格和目录事实一起更新。未知的 `membershipMode` 加载时按 manual 处理，保存时拒绝。控制台若只写部分梯队，未点名的梯队保持当前文件里的状态；若用自动默认去填这些缺口，会重建操作员没有编辑的池，甚至把显式 `tiers: {}` 变成自动。本地模型注册带 `autoTier` 戳，手动成员表才能认领并重放 `local/<id>`；自动准入仍然排除供应商 `local`。指纹不变即空操作（不重置游标）。自动梯队的 `selection` 仍可编辑；成员资格本身保持只读。
- `unclassified` 是第四态**标记位**，不是梯队加宽（`types/router.ts:26`）：不被任何梯队认领、不进任何池、不得成为梯队代表，控制台以"未入池"视图呈现并可一键加入。它作为 `PoolMembership` 取值存在——即一个**认领结果**（`claimModel` / `resolveTierPool` 的返回值），而绝不是存在注册对象上的字段：没有归属梯队的注册对象就是 `tier: undefined`。
- 双轴活性：BOOT 快照拥有模型宇宙（provider/凭证/wire）；成员资格+链优先序+effortMap 是**文件派生的活投影**——控制台两条保存路径即时提交 `applyTierConfigNow`（+ `applyCombos`），另有 2 秒懒惰重放兜手改 YAML（`registry.ts` `maybeRefreshMembers`，`routes/console.ts` `handleSaveConfig`/`handleSaveRawYaml`）。懒惰重放同样重放 **combos**——绕过控制台保存路径的组合写入（手改 YAML、api-keys 路由等直调 `saveConfig` 的调用方）此前要等到下一次保存事件或重启才对路由可见。重放带指纹守卫：内容未变即空操作（不重建表、不清轮询游标、不重复告警）。
- 手工配置的模型（无 `autoTier` 戳记）永不重分类——其显式梯队是永久的，也正是它入池的依据（成员规则不动它；该梯队里一条匹配的规则仍可提供权重）。`tiersOf` 暴露的恰是它的显式梯队。戳记 `autoTier?: true` 只是来源凭证，**不携带任何载荷**：成员资格在每次提交时从成员表重新推导，价格、名称通配与能力标志都不再参与。
- 全局 denylist `tiers.exclude` 是唯一剩下的池否决——无条件，"连显式钉扎都压过"（`registry.ts:467-472`）。
- Combo 间接引用：成员规则 `pattern: 'combo:<id>'` 是**声明的引用**，不是 glob——每个提交/读取点（boot 认领、`applyTierConfigNow`、2 秒懒惰重放、`resolveTierPool` 预览、保存检查）都经 `expandComboRefs` **原位展开**为 combo 的已注册成员：配置序保留（引用所处的列表位置决定链序）、逐成员 weight 携带、引用级 `effortMap` 若声明则整块覆盖全部展开成员各自的表（引用未声明时每个成员回落到**自己**的 `effortMap`——**每个成员一张表说了算**，绝不按键合并）、重复与未注册 id 丢弃、与先前规则的精确 id 认领去重，且每个展开成员都是**精确钉**（`exact: true`——成员全 id 绝不子串认领更长的兄弟 id，如 `p/v4-pro`）。池永远是物理模型列表——请求路径**绝不**解析引用。一个 combo 可被**任意多个**梯队引用——每个梯队的池各自独立展开。这是唯一获准的自动跟随通道：此后 combo 的编辑在下一次提交时流入每个引用它的梯队，因为操作者已按引用逐个选择加入；死引用（未知 / 保留字 / 已停用 / 被遮蔽 / 零已注册成员）展开为空，以 `deadCombo` 保存检查警告呈现（boot 同样告警）。引用自身的 `weight` 字段无效——权重住在 combo 的成员条目上。

### 3. Combo

`ComboConfig = {id, disabled?, selection?, models:(string|ComboModelRef)[], note?}`（`ComboModelRef = {id, weight?, effortMap?}`）——`selection` 只决定 **leader**；failover 永远按配置序走；无跨梯升档（组合本身即契约）；尝试上限 = 链长（ADR-0005）。`priority` 取配置序链首；`weighted_round_robin` 与 `round_robin` 共用梯队池同一套 `WeightedRoundRobin` 内核（按 combo 作用域独立游标）：`weighted_round_robin` 把成员声明的权重当作轮转份额，`round_robin` 一律按 1——等权轮转、权重被忽略。任何其他值（含旧拼写 `weighted`）在读写两侧都归一化为 `priority`；已有 `weighted` 与 `round_robin`（旧加权随机 / 连续加权槽位）由 v6→v7 迁移在升级时统一改写为 `weighted_round_robin`，因此只有三种拼写会被持久化，新的等权 `round_robin` 是升级后的显式选择。梯队成员表可经 `combo:<id>` 规则引用 combo（§2）——组合保持自持，引用只在提交点镜像成员资格。`disabled: true` 是运维下线开关：combo 仍保持注册，好让请求路径区分「已禁用」与「未知名字」，但它从所有目录隐藏（`/v1/models` 列表与详情 404、控制台模型选择器），请求显式点名它则快速失败返回 404——与空成员场景同一条「绝不静默降级」契约，绝不回落池路由（`orchestrator.ts:866-896`）。`resolveCombo` 逐调用现场解析：配置序保留、未注册 id 丢弃、重复折叠到首次出现——迟到注册的模型自然加入（`registry.ts:1005-1020`）。**绝不能花钱的读取用 `resolveCombo`，绝不用 `pickComboLeader`**：选主会推进该 combo 的轮转游标（对一个 `*_round_robin` / `weighted_round_robin` combo，每次调用消耗一轮服务份额），所以任何预览、健康度读取或决策面链展开（`providers/decider-candidates.ts`，ADR-0001 §4）都改取配置序——也就是该 combo 的 failover 顺序。id 命名空间冲突单向且响亮：combo 撞已存在模型 id → combo 被忽略 + 告警；模型后注册盖住 combo → 遮蔽（告警 + 从 `/v1/models` 隐藏）（`:961-972`、`:279-281`）。`combos` 列表顺序即控制台展示顺序——可在 UI 中重排，按原顺序写回配置。
控制台自动创建只是创建时默认值：**新建**组合按控制台的 provider 顺序写入成员（这是显式的控制台本地偏好，越靠前越先消耗），同一 provider 内按注册 id 升序；已有组合保留其保存的成员顺序，只追加新成员。该偏好绝不从连通性、defs 文件键序或梯队排名推断——临时掉线不得被冻结进保存的路由配置。保存后的顺序仍可由操作者编辑，并以其为准。把该偏好应用到**已有**组合是单独的显式卡片动作（一次一个组合），保留权重/effortMap，绝不作为自动创建的副作用。成员资格本身在控制台决定：物理模型按显示名称归集（只重复 id 的名称视为未命名，改用 id 末段），但当一个模型精确对应某个 `opencode-go` catalog 条目（归一化 id 末段或归一化显示名唯一命中，或该条目自带 `canonical_model_id`）时，它并入整个 catalog 家族，并以家族的代表 catalog 名为名——命中有歧义或 id/name 两侧冲突时回落到该模型自身的 canonical 家族，再回落到名称/id。决策模型重分组（`/api/admin/combos/suggest-groups`）是**预览输入**，策略相同：后端把回答校验为所供给 id 的完整划分（未知、重复、缺失的 id 一律拒绝），不持久化任何内容；控制台对返回的分组重新执行同一套 id/冲突规则。在操作者创建组合之前，两条路径都不是路由配置。

`effortMap` 的解析随服务上下文而定，且**每个成员各带自己的表**。由梯队以 `combo:<id>` 引用时，以引用规则自身的整表覆盖每个展开成员（规则未声明时见 §2，每个成员回落到自己成员条目的表）。**直接**以组合 id 调用（无梯队）时，实际服务成员**自己的**表对其生效；仅当其缺省时，才回落到该成员的归属梯队翻译。两种情况都只决定发往上游的级别（能力钳制之前），绝不决定由哪个成员服务、其权重或 leader 选择。

#### 3a. 目录面形状（`/v1/models`）

`GET /v1/models` 是 OpenAI 兼容的（{object:'list', data:[{id, object, created, owned_by, metadata}]}），让通用 SDK 与聊天客户端能列举模型；行 id 是网关可见的 modelRef 词汇（注册 id / 变体兄弟 id / auto* 别名 / combo id）。能力目录——一个 models.dev 形状的 provider map（对齐 https://models.dev/api.json ——仅 schema 形状对齐，不复用数据），按 provider id 键控，每个 provider 携带 `models` 为按模型 id 键控的 models.dev 能力块 map（snake_case：`reasoning`/`tool_call`/`modalities`/`limit`/`cost`/`reasoning_options`）——住在 `GET /v1/catalog.json`，由**同一份**过滤数据构建（一个 builder，两种投影；OpenAI 列表的每一行都在 `metadata` 下携带其能力块）。每种 modelRef kind 的能力来源（`providers/virtual-meta.ts`）：具体模型原样透传其 catalog 记录；虚拟引用（auto*/combo）携带成员**包络**——成员间 `limit.context`/`limit.output` 取 MIN（任何成员溢出都会毁掉请求）、image input 仅当**每个**成员都声明才成立（`tool_call`/`temperature`/`structured_output` 同为交集标志）、`cost` 取链序 leader（`auto` 取梯级序首层，combo 取配置序首成员）——且 `reasoning: true` 带**完整**努力阶梯，因为梯队成员制是规则驱动的、随每次配置保存而漂移：包络只声明**限制**，绝不声明思考档位真相（网关按请求钳制，`X-OCR-Thinking-*` 如实上报）。变体兄弟以 `<upstream>-<variant>` 键挂在 base provider 下，`reasoning: false` 且只带钉扎的那个档位。两处防覆盖回退保证投影绝不抹掉可寻址条目：具体模型的 `upstreamModel` 键在其 provider 的模型 map 中已被占用时（联邦 `omnicell-router` 定义指向**另一个**实例，可能注册出 `upstreamModel` = `auto`/`lite`/…），改用其全局唯一的注册 id 作键——两条目从此共存、各以 `ocr.model` 寻址；变体兄弟的自然 `<upstream>-<variant>` 键被占用时同理回退到其注册兄弟 id（`<baseId>-<variantId>`）。OCR 路由扩展（kind/tier/selection/members/parent/variant/memberCount）住在每个模型的命名空间化 `ocr` 键下。按 key 策略过滤（§4）会剪除模型条目并丢弃模型 map 清空的 provider（两个面都如此）。同一套包络数学也喂客户端钩子写入（pi `models.json`——`cli/clients/model-meta.ts`）。

### 4. 按 key 的模型策略

`apiKeys[].modelAccess = {mode: 'allow'|'deny', models: string[]}`——条目 = 精确 id、`*` 通配、或**梯队虚拟条目** `lite|plus|pro|ultra`（整层规则）；缺省 = 不受限（`auth/model-access.ts`）。四层强制，无路可漏：接入面入口闸（进流水线前折叠所有间接：变体→base、combo→**每个**成员、梯队别名→梯队，`checkRequestedModel` :103-141）、编排器对显式模型的纵深防御（:452-467，403）、执行咽喉对所有候选过滤（`executeCandidatePool`，ADR-0005）含升档尾巴、以及 `/v1/models` + 详情列表（变体按 base 判；combo 仅当所有成员放行才展示）。裸 `auto` 在有策略时**跨层拓宽**到允许池（选层优先、梯队邻近次之）而非 403——"auto"承诺的是**某个**允许的模型，不是某个梯队。

### 5. 思考级别词汇

`EFFORT_LADDER = none|minimal|low|medium|high|xhigh|max`——`indexOf` **就是**秩（`types/router.ts:56-58`）。`'none'` 是客户端可显式发送的**真实档位**，与字段省略不同；"6 档 + none 开关"的说法已过时（唯一例外：System One vendor 枚举无 `none`——legacy `true` 在其上映射到六个非 none 档）。诚实规则（`pickModelForEffort`，`registry.ts:743-786`）：永不升过所求（翻译→能力钳制→降档或无果）；超配池（支持集全部高于所求）不算匹配——宁可换路也不静默掉到 none；跨梯回落允许、降序、如实上报实际模型；`degraded` = 实供秩 < 所求秩（经 `X-OCR-Thinking-*` 呈现，ADR-0004；三个值——`requestedEffort` / `actualEffort` / `reasoningDegraded`——同时作为可选增量字段逐轮记入 `ExecutionTrace.execution`：控制台会话明细由此读取，字段引入之前的旧行反序列化为缺失）。所求的**作者**是一等事实：`effortSource`（`'client' | 'l2-decision' | 'entry' | 'directive' | 'default'`，ADR-0012）把网关注入的级别与客户端自己的字段区分开——网关的决定同样受这些诚实规则约束（决策层决定的级别被能力钳制时与客户端所求同样记为 `degraded`）。成员规则内联 `effortMap`（`map?.[ask] ?? ask`）在**能力钳制之前**作用于全部四站（选择、钉扎模型路径、逐候选拷贝、failover 后重算）；`none→实档` 映射连省略思考请求也生效。`defaultEffort` 仅在客户端省略字段时钉入——显式值含 `none` 永远优先。

## 后果

- 成员资格、顺序、思考翻译 100% 显式、单处可审；目录动荡经由未入池/孤儿视图与保存期的孤儿 + `deadCombo` 告警变得可见，不再被静默吸收。**跨梯队重叠按设计合法且静默**——/tiers 上每个梯队的卡片展示它自己的规则产生的投影。/tiers 控制台是四档总览：每张卡片预览该档实况池（完整链留在池详情对话框）。成员对照抽屉把每个已注册模型列到四个梯队上，重叠与未入池第四态不必靠对读四份名单；页面保留入口并带上未入池数量；相邻两档池子不同时，卡片上的差额会打开该抽屉并只列出进入或离开的模型。自动规则与未准入名单在同一个弹框里打开；页头一行保留这两个入口，未准入入口继续带上数量。未入池行可一键写入**手动**梯队的精确 id 规则。自动梯队仍然不能手写成员。Combo 引用可两级审阅——config.yaml 里的引用本身、每个池预览 / 保存检查里的展开结果；请求路径内不做任何展开。
- 命名诚实：没有任何类型顶着代码从未落地的 `Identity`/`Ref` 契约；本篇的阶梯就是解析契约。
- 客户端挂接遵守同一套判定：控制台 clients 页的跟随模式按 key 作用域有效视图原样快照——具体行进 extras 列表，虚拟行经适配器的 `virtualModels` 载荷注入（`allowed` 判定决定 `auto`/档位别名注入哪些）。custom 模式经显式表单草稿范围化同一载荷（未改动的草稿 = 载荷缺省 = 适配器默认档位块：opencode/dsh/pi/omp 全量，grok 无），并存入控制台表单记忆。客户端切换器因此绝不宣传会被 key 策略 403 的条目，虚拟档位块也绝不同一词条出现第二个来源。
- 测试：`tier-membership`、`tier-combo-members`、`tier-pools*`、`combos`、`variants`、`model-access`、`boot-direct-autotier`，以及 `cli.test.ts` 中的 `virtualModels` 范围化测试（opencode/dsh/pi/grok）。
