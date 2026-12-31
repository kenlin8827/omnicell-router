# ADR-0004: 容错——错误分类、规则树下的断路器状态机、作用域跳闸、能力健康视图、整形与熔断之别

## 状态

已实现 — 2026-10-15（事实面语料重写；2026-12-29、2026-12-30、2026-12-31 修订）。范围：什么算失败、断路器如何跳闸与恢复、什么能熬过重启、健康向上如何用**词**、限流与熔断的分野。执行时序 = ADR-0005；健康视图的驱逐消费 = ADR-0002。

## 决策

### 1. 七类错误分类；分类器只诊断，管理器才裁定

`QUOTA_EXHAUSTED | AUTHENTICATION_ERROR | RATE_LIMITED | SERVICE_UNAVAILABLE | CLIENT_ERROR | MANUAL | UNKNOWN`（`resilience/types.ts:7-15`；5xx 与网络因——reset/超时/DNS——折入 SERVICE_UNAVAILABLE，附 `networkCause` 子词汇；声明了等待时间的 5xx 仍属故障类——该数值随诊断下发，只作冷却下限，绝不改类别）。状态码提取容忍数字、消息文本（`status: 429`）与 provider 码字符串诸形态；`Retry-After` 统一走 `utils/retry-after.ts:parseRetryAfterSeconds`（无符号延迟秒含小数，以及严格按 UTC 解析的三种 RFC 9110 §5.6.7 HTTP-date；声明 `0` 或已过期日期返回 `0`，与缺省/不可解析的 `undefined` 区分）。

默认处置（每一环都可被规则树覆写；共同偏向是"欠冷，勿过冷"）：

| 类别 | 触发码/措辞 | 默认作用域 | 冷却 | 副作用 |
| :--- | :--- | :--- | :--- | :--- |
| QUOTA | 402/`insufficient_quota`/余额/credit/欠费措辞——含以其他状态码到达的金钱上限（429 `billing_hard_limit_reached`、400 "credit balance is too low"、429 余额不足、400 code `Arrearage`、"balance is insufficient"、欠费停服） | provider_credential | `trip.quota.cooldownMs`（12h 档） | 从不 SUSPECT |
| AUTH | 401/`invalid_api_key`… | provider_credential | `trip.auth.cooldownMs` | `markSuspect:true` |
| RATE_LIMIT | 429——或未声明状态码、仅正文自称限流的响应 | model_credential——措辞从不扩半径（时间窗措辞对模型级上限与凭证级上限读起来一模一样，且只对一种语言成立）；provider_credential 半径只来自 `trip.rateLimit.escalate` 证据 | `clamp(RA·1000,[1s,maxCooldown])`；无 RA → `min(60s,initial)` | 短突发（RA ≤ `maxRateLimitWaitMs`）原地可重试；**长 RA 硬熔且以该时长为冷却——信任上游自报的等待**；没有声明等待的结论在仍有其他候选时永不原地重试（无论有没有声明等待，候选池都切换模型），但**最后的希望**（pin / 链尾）可以按 `rate_limit_burst` 白名单花一次有界猜测，而不是把 429 抛回让客户端重发 |
| SERVICE_UNAVAILABLE | 5xx/408/425/网络——任何**声明了状态码**的 5xx，无论正文怎么写（503 表示端点不可用，RFC 9110 §15.6.4；限流判定是 model_credential／provider_credential 半径且可能硬熔单个密钥，故障绝不能只冷却一个凭据） | 端点证据（5xx/超时/reset）→model；**主机级连接失败（DNS `ENOTFOUND`/`EAI_AGAIN`、TCP `ECONNREFUSED`、TLS/证书）→provider** | 阶梯（30s→×2→5h 顶） | 主机级证据只喂**统计**阶梯——从不硬熔（一次 DNS 抖动不得放倒整个 provider，阶梯阈值自会吸收）。本类任何状态码若声明了等待时间，该数值随诊断下发为 `retryAfterSeconds`：管理器把它变成冷却**下限**（`max(counting.serverErrors.minCooldownMs, min(该等待, maxCooldownMs))`）而非改类别；就地重试仅在等待不超 `retry.inplace.maxRateLimitWaitMs` 时取 max(退避, 该等待)——超出则走 fallback，且该次失败仍留在记账路径上 |
| CLIENT_ERROR | 请求 fault 类 4xx **按状态码**：400–499 中除 403/404/408/410/425 外的一切（401/402/429 已在前面归入各自类别）——无措辞白名单 | 永不跳闸 | — | 仅 `counting.clientErrors` ON 时计数（唯一的反转项） |
| UNKNOWN | 其余一切，含 403（权限）与 404/410（死模型地址），各带明确 reason | model_credential | 统计计数 | 绝不放宽：同一把 key 在别的模型上可能服务正常 |

作用域规则：仅当错误携带凭证归属（由 `registry.execute` 统一盖戳）才允许 scoped 跳闸；无归属错误永不带 `tripScope`（缺省 = model）。**唯一例外是主机级连接失败**：其半径是 PROVIDER——与凭证、模型无关——故 `tripScope:'provider'` 有无归属都随行（provider 由模型注册可知，扇出覆盖每一把凭证、含哨兵元组）。盖戳同时落在诊断自身（`ErrorDiagnosis.usedKeyHashPrefix`），调用方选择前缀缺席时管理器从它归因——退化选择（全不健康/全禁用/无会话）仍在默认凭证上执行，该次尝试的凭证级错误必须冷却真正服务它的那把凭证，而不是模型断路器。规则 per-class `scope` 覆写诊断——在归属**之后**生效，从不之前。熔断器实际施加的裁定（`FailureAttribution`：半径与依据 —— `classifier` 诊断、`rule` 覆写或 `escalation` 升级）由管理器**返回**并随 failure_events 行落地（`tripScope`/`tripBasis`，ADR-0013），使一个正在冷却的元组的来历可审计，而非只能从状态反推。

**控制台参考（只读）。** 上面这套分类器固定映射会在 `/admin/breaker-rules` 以只读参考弹窗呈现，由区块头部按钮唤起——不做内联块，因为页面的纵向流属于可配置规则树。它只回答一个问题：每条规则的 `auto` 作用域解析到什么、以及为什么请求类 415 永不跳闸而 403 会计数，因此只打印影响面：硬跳/计数/忽略这类处置是分类器在**任何覆写之前**给出的判定，真正生效的处置归 A 区所有，再只读地复述一遍会让页面出现两个真相。行为事实（默认作用域、硬跳/计数/忽略处置、是否有计数开关，以及主机级/限流升级/长 Retry-After/SUSPECT 等变体）单点来源于 `CLASSIFIER_TAXONOMY`（`resilience/error-classifier.ts`，与 `classify()` 同文件），经状态载荷的 `circuitBreakers.classifier` 暴露，并由 `classifier-taxonomy.test.ts` 钉死到真实 `classify()` 输出——描述符是行为的**摘要**，绝非第二份实现，该测试即防漂移守卫。触发条件文案是按稳定 category 键控的特许 i18n 拷贝；弹窗是参考而非配置（规则树**覆写**这些默认值，从不重定义映射）。旧网关省略该字段时头部按钮不渲染，参考也就无处可达。

### 2. (模型 × 凭证) 元组上的三态机；作用域即扇出写入

`CLOSED | HALF_OPEN | OPEN`（`CircuitBreakerState`）——这套词汇属于断路器组件，**永不**用于模型级聚合（见 §4）。唯一存在的状态机是键为 `modelId::keyHashPrefix` 的 (模型 × 凭证)**元组**断路器；`keyHashPrefix === ''` 是链外凭证（provider 配置内置 key）的**哨兵**元组，故一切 legacy 模型级路径恰好退化为一个元组。没有模型级断路器状态机：所谓"模型级"是这些元组的派生折叠（`getAllSnapshots`/`getSnapshot`）——最坏态胜出，仅为摘要/UI 兼容而留。

跳闸作用域是对元组的**扇出写入**，每个目标记录管理器盖的作用域标签（`tuple.lastScope`，在 model-credential 快照视图中以 `scope` 呈现）——**四级**粒度，由窄到宽：

- `model_credential` → 单个元组（provider + modelId + 凭证）；
- `provider_credential` → (provider, 凭证) 在该 provider 的全部模型上的每一个元组；
- `model` → 该 modelId 的**每一个**元组（等量扇出记账：每个元组的阶梯都吃到模型级失败，故一把 key 服务着垂死上游仍在阈值处拄倒整个模型）；编排层传入完整凭证链，故未服务过失败尝试的 key 也被覆盖——MANUAL 模型级跳闸同样贯通整条链（REST 入口经注册表解析 provider 链），操作员下架不会在无失败史的模型上退化成哨兵元组。
- `provider` → 该 provider 服务的**每个模型的每个元组**（已注册模型 ∪ 已携带其元组的模型——与 provider_credential 作用域同款幽灵覆盖契约）。自动入口**保留给**主机级连接失败（§1）：证据只喂统计阶梯、从不硬熔，且不带凭证归属。手动 provider 下架（控制台/REST）是普通手动跳闸，同款冷却钳位。provider 跳闸从不标 SUSPECT，也从不触其他 provider 的元组。

手动下架（model/provider 级）比失败扇出多一条保证：**未知凭证链**时哨兵元组必被纳入——它是 `modelAvailability(model, [])` 读取的链外执行路径，故游离 model-credential 元组（如此前一次 provider_credential 跳闸留下的）不能吸走整个扇出、让模型在未触动的哨兵上继续服务。已知非空链则恰好覆盖链上元组；那时运行时从不查哨兵，故不多造一行。

探测：per-class 连续失败阶梯 + 滑动失败率窗（默认阈值 3/窗 20/50%；`initialCooldownMs` 30s、×2 递增、`maxCooldownMs` 5h 顶；quota 固定 12h）。恢复试飞：`recovery.halfOpen.{maxProbes,successThreshold,maxWaitMs}` + `onCanaryFailure: backoff|initial|close`（MANUAL 强制 backoff；默认阈值 1 = 金丝雀一击即闭）。试飞是**按元组**的：模型级扇出跳闸后每个元组各自需要 `successThreshold` 次成功，故整模型恢复时延随凭证数增长（有意为之——元组只在其**自己的** key 再次服务成功时关闭）。每模型探针预算（每探测周期 `halfOpen.maxProbes`）在同一模型的诸元组间共享，扇出无法放大后台负载。

- **OPEN 吸收证据**：元组已 OPEN 期间观察到的失败会被分类并写入事件账，但**不**喂断路器的任何计数——阶梯、失败率窗、总量皆然（`recordFailure`/`recordHardTrip` 提前返回）：跳闸已为该次中断定价，冷却期内持续的流量不得把恢复后的阶梯顶高（否则一场 5h 中断会在恢复后第一次抖动就以阈值 3 重新触发）。
- **消耗门** `canExecuteScoped` 只在紧贴上游调用前被调——它是**那一个**元组的门（+SUSPECT）；`canExecute(modelId)` 是哨兵元组的门（链外路径）。**Peek** `peekExecute`（选择、池过滤、leader 挑选、控制台）永不占探针槽——查找会把恢复中的元组饿死在永久 HALF_OPEN。
- provider_credential 级裁定不触其他凭证的元组；元组状态才是控制台卡片的自身真相，派生的模型折叠只是展示背景，永不刷到健康的兄弟卡片上。
- 非惩罚结局（规则 drop、`shouldTripBreaker:false`）释放已消耗的探针槽；客户端侧 413/499 根本到不了断路器（无上游调用即无记录）。
- **提交点（流式轮次）。** failover 与原地重试仅在还没有任何字节抵达客户端时合法。一旦中继发出首帧，该轮即告提交：此后发生的上游中断仍按正常分类记入断路器（健康状态保持真实），但绝不再重发——重试会把客户端已消费一部分的生成再递交第二份。流直接结束且不发 `[DONE]`，同时告知客户端本轮未完成（ADR-0008 §1）。
- **记账单位是逻辑请求，不是尝试。** 一个候选位若原地重试，只在**最后一次**尝试上记一次失败（编排器在 `(isInPlaceRetriable || bareRateLimitLastHope) && attempt < inplaceAttemptLimit && !relay.committed && statedWait <= retry.inplace.maxRateLimitWaitMs && withinBudget && now + sleepMs <= poolDeadlineAt` 期间抑制逐次记录；存活下来的诊断带着 `usedCredentialKeyHashPrefix` 盖戳，故阶梯归因到真正出错的那把凭证）。原地重试从来不是新证据——对同一个垂死上游的三次尝试不得记成三级阶梯。原地重试睡眠监听 `opts.signal`，客户端中断会立即唤醒。带声明 `Retry-After` 的原地重试 429 仍以厂商声明的等待时间喂给整形 `penalize`；仅末位候选的裸 429（`willRetryInPlace && bareRateLimitLastHope`）跳过 60 秒默认整形冷却，避免 200ms 重试成功后锁定该模型×凭据元组。失败事件账仍按尝试记（每次尝试都是一次真实的上下游交换）。
- **原地阶梯按「下一步的代价」排序，并用时钟兜底。** `retry.inplace.budgetMs`（默认 2 s）是同一个候选位原地重试的总时长上限，从它第一次拨号开始计时：`retry.inplace.maxAttempts`（默认 2，范围 0–10）是**每个**候选的**精确**额外重试次数——候选 = 模型 × 凭证；凭证在阶梯开始前选定并在每次原地重试中复用（重试不会轮换凭证）——指定模型（pin）与链尾也包含在内——采用指数退避（`backoffMs·2^attempt + jitter`，基数 200 ms，抖动 100 ms）；瞬时上游失败——408/425、带短 `Retry-After` 的 429、500、502、503、504、520–524 与 529（以及连接重置、超时、DNS 错误）——因此会在 failover 前原地重试；永久 5xx（501/505/506/507/508/510/511）只做 failover。不存在末位希望放宽：运营方配置的次数在所有地方都是该次数。已经吃掉整份预算的失败改为切换下一个候选（上游**声明**的等待是它自己的数字，由 `retry.inplace.maxRateLimitWaitMs` 约束；预算只检查在失败发生前它有没有被用光）。关闭原地重试（`retry.inplace.enabled: false`，或 `maxAttempts: 0`）即关闭阶梯。
- **一次请求只有一份重试上限。** `retry.totalBudgetMs`（默认 = `DEFAULT_PROVIDER_TIMEOUT_MS`，30 分钟）是候选池可能拨号的**整条候选链**的外层总时长上限，从候选池第一次拨号开始计时；`retry.failover.windowMs`（默认 180 s，范围 1000–900000 ms，schema v26——取代已退役的 `retry.failover.maxAttempts` 次数上限）是 failover 链走自身的窗口，在 lite → plus 级联与直连池之间共享。候选池的有效截止时间是 `now + totalBudgetMs` 与 `now + windowMs` 中较早者（`orchestrator.ts` 里的 `failoverDeadlineAt`），因此 `DEFAULT_PROVIDER_TIMEOUT_MS`（单次尝试）不再会被跳数乘成一个候选池里没有任何 deadline 的客户端等待。第一次拨号永不被拦（预算若小于一次尝试就会拒绝所有请求）；两个时钟都只拦「再开一个新候选」（`failoverAttempts > 0 && now >= deadline` → 候选池停止并交出最后一个错误），并把每个候选剩余的原地重试阶梯夹在剩余时间内（`min(retry.inplace.budgetMs, remaining)`）。因此失败的候选能否 failover，是一个由时钟回答的问题。5B 升级池的第一次拨号只在 lite 返回了响应但未通过 schema 断言时才豁免（快速的 schema 失败仍会升级）；若 5A 未返回任何响应且共享截止时间已过，5B 不会获得新的豁免拨号。

### 3. 热规则树，OFF 语义即契约

`circuitBreaker.rules`（全局 ⊕ per-provider 覆写）：按类 counting/trip/recovery 旋钮——UNSET 回落全局档（legacy 行为即默认值）。**每次控制台保存都热应用**（`manager.applyConfig`——换规则集，不换活状态机；唯一对账：因已被禁规则而 OPEN 的断路器当场释放）（`routes/console.ts:3116,3154`）。OFF 语义是契约不是实现细节：counting-off = 不记录不跳闸（并释放已占探针槽）；trip-off（quota/auth）= 完全忽略（不跳、不计、**不标 SUSPECT**——被忽略的 401 不得行政弹射凭证）；trip.rateLimit-off = 长 RA 的限流（429）降级为计数的统计失败，RA 推导地板仍然流入 `max(min, computed)`。`trip.rateLimit.escalate` 是 429 作用域唯一的合法放宽通道：同一凭证在 `windowMs` 内有 `distinctModels` 个不同模型被限流时，熔断从该单个模型扩到该凭证的整条模型阶梯，冷却 `cooldownMs`（短且自愈；按不同模型计数而非原始 429 次数，防止单个繁忙模型拖垮整条凭证；`enabled: false` 或显式覆写 `trip.rateLimit.scope: 'model_credential'` 时，普通 429 始终保持 model_credential 作用域）。全树不变量：**开关既不设置也不清除既有标记**（`markSuspect:false` 只停**新**标记；已存的 SUSPECT 持续拦选择直至人工 clear）。SUSPECT 仅随跳闸设置；仅 reconnect/Push/管理员清除。操作员 DISABLED 对分类器不可见却在一切选择退化中优先（绝不被强试）。Shadow 模式：自动跳闸不否决（账照记）；MANUAL 永远生效。`circuitBreaker.enabled:false` = 门永放行 + 记录 no-op；选择层标记、限流、手动跳闸照常工作。

schema v27（`migrations/v26-to-v27.ts`）把断路器跳闸作用域 token `'pair'` 更名为 `'model_credential'`、`'credential'` 更名为 `'provider_credential'`（`circuitBreaker.rules.trip.*.scope`——分组 `resilience.circuitBreaker` 与 pre-v1 扁平形态，以及文件中存在的任何 `rules.byProvider.*.trip.*.scope`）。`'pair'`、`'credential'` 仅保留为只读输入别名（`config/index.ts`、`resilience/circuit-breaker.ts`、server/console 输入）；所有写路径都将其规范化为对应的规范 token，任何写入者都不再输出 `'pair'` 或 `'credential'`；降级投影则把 `'model_credential'` 映回 `'pair'`、`'provider_credential'` 映回 `'credential'`。

### 4. 两种健康读数，一个刻意分歧

- `modelAvailability`（**peek** 式聚合布尔）：某前缀 out 当且仅当 `isModelCredentialOut`（DISABLED 最先，次 SUSPECT，再元组断路器 peek）；模型可用当且仅当至少一个候选前缀未 out。链空（无凭证链 provider）时哨兵元组是唯一门禁——同样会被查询，故无链 provider 上的手动模型跳闸与带链下架一样读作不可用。服务池构建、凭证选择、驱逐**着陆守卫**。
- `modelHealthView` ∈ `available | recovering | unavailable`（**状态**式聚合，非消耗 `getState()`，并按 `verdict()` 契约同款折叠 shadow：被 shadow 的自动跳闸仍在服务，故永不读作下架；MANUAL 保持原样）：`available` = 存在 CLOSED 元组（或尚无任何元组）；`recovering` = 试飞在途（槽位空闲或被占皆可）而无 CLOSED 元组；`unavailable` = 全部元组硬 OPEN/DISABLED/SUSPECT 且无试飞在途。下架优先于试飞中；无凭证链 provider 退化为哨兵元组状态。服务会话钉扎**驱逐**（ADR-0002 只在 `unavailable` 触发）——操作员绝不会把"试飞刚开始"和"没了"混为一谈。

分歧是要点：忙碌金丝雀在 peek 上读作不可用——本轮池会绕开它、peek 式着陆守卫会拒绝它，但状态视图保护活绑定不被搬离距一次探针之遥的模型。

### 5. 断路器记忆——状态分环境，标记属全局

断路器状态机持久化到 `<home>/breaker-state.<env>.json`（按**环境账本**）：完整状态机 + 滑窗结果熬过重启；HALF_OPEN 恢复时探针计数清零、`enteredAt` 重锚 now（快照期在飞的 canary 不得被饿死）；`cooldownUntil` 带时钟回拨护栏；写入去抖（`persistence.debounceMs`，不参与热应用）、原子 temp+rename 0600、损坏文件旁存 `.corrupt.<ts>`；SIGINT/SIGTERM/SIGBREAK/exit 钩子刷盘。行政标记持久化**全局**（`suspect-credentials.json`——SUSPECT 与 DISABLED 两类）：它们附着在凭证上，不属于账本。加载跳过永久禁规则的记录。只有元组记录承载状态。写盘为 v3 形状 `{ version: 3, savedAt, breakers: [...], throttleObservations: [...] }`；v2 `breakers[]` 与旧版 v1 的 `pairs[]` 仍会读取并在加载时规范化，元组前的 `models[]` 层既不读取也不写入。

### 6. 主动健康探测（opt-in）

`circuitBreaker.activeProbing.enabled:false` 默认；节奏 `activeProbing.intervalMs`（由与配额探测共享的 `utils/probe-interval.ts` 钳到 [10 s, 1 h]；缺省/NaN/非正数回落 `DEFAULT_PROBE_INTERVAL_MS`）。启用时随进程启停（boot 时 `orchestrator.startProber()`，关机时停）——恢复探测与配额探测同属进程生命周期机器。每 tick 扫描到期的 model-credential 熔断器（HALF_OPEN，或 OPEN 且冷却尽），用 `max_tokens:1` 的 `health_check_ping` 走**真实执行路径**（凭证重盖 → 诊断带作用域），受 30 s 探针超时限界（`DEFAULT_PROBE_TIMEOUT_MS`，`config/defaults.ts`）。该限界刻意远低于服务路径的限界（`DEFAULT_PROVIDER_TIMEOUT_MS` 30 min 缓冲 / `DEFAULT_STREAM_TIMEOUT_MS` 1 h 流式）：探针是证据不是服务负载，且一个挂死的上游绝不能占住扫描的 `isProbing` 重入锁。代价写在这里而不是藏着——某 provider 若对 1-token 补全真需要 30 s 以上（长 prefill、冷排队），它会每次探测都失败；而探针超时按 SERVICE_UNAVAILABLE 归入 model 作用域，故这类周期是把该模型**所有已存在元组**重新 OPEN 并各自抬升冷却，而不只是冷却被探的那一个模型×凭据元组——这正是 `activeProbing` 默认关闭的理由；探针也永不继承服务超时。放弃等待同样不等于取消该请求：`resolver.execute` 没有 AbortSignal 契约，挂死的 provider 每个周期都会留一条孤儿调用直到它自己的 provider 超时（30 min 缓冲 / 1 h 流式），期间仍占那把凭证的并发与额度。

全部凭证 out 的链在本周期跳过。**消耗式准入**：每轮试飞前先过 `manager.acquireProbeTrial`（取探针槽——驱动 OPEN→HALF_OPEN、占用试飞槽、真实金丝雀已持槽时直接跳过，合成与真实试飞永不竞争）；探针行在失败账上带 `role:'probe'`，控制台据此把合成试飞与服务流量分开。探针**不**自带宽裕槽位、也不吃「自己的一份预算」——它用的就是 `halfOpen.maxProbes` 这份真实试飞预算（按模型计，跨元组共享）；SUSPECT 凭证永不自动回场。

若探针目标自身从未失败过（模型级跳闸的"代表凭证"挑选），试飞归该模型**待触发（已到期）**的元组，结果记在**那里**——关闭真正持槽的断路器，否则成功无法释放它已消耗的槽。因此失败的探针会交付**两件**事实（`manager.recordProbeFailure`）：(1) 真正服务那次 ping 的凭证给出的**物理**事实——该凭证的 provider_credential 作用域（它在每个模型上的 model-credential）、SUSPECT 标记与 `quota_events` 行全部归因于它；若改记在待触发前缀上，就会去冷却、甚至标记一把从未失败的健康凭证，而真正出错的凭证保持 CLOSED；(2) 待触发元组的裁定，当上述作用域尚未覆盖它时——按 model_credential 记、绝不扇出，因为试飞槽就在那个元组上，一个没吃到阶梯的 OPEN 元组会把槽永远卡住；死模型也必须像服务流量那样重新冷却。两刀是互补的：(1) 单打在物理答案比 model 更窄时不会冷却待触发元组，(2) 单打在代表凭证不是待触发凭证时不会冷却真凶。探针**作为探针**永不设置 SUSPECT：该标记只随 provider_credential 作用域诊断的物理记录走（`trip.auth.markSuspect`），即服务流量拿到的同一条行政断言；而探针驱动的元组跳闸已经凭 auth 冷却期把那把凭证从选择中摘除。探测把被动等冷却变成有验证的恢复，代价约等于零 token。

### 7. 限流——另一根轴：配额整形，不是健康

独立引擎（`ratelimit/`）：基于单调时间基（`performance.now()`，窗口计算只用差值，NTP 跳变不会缩放窗口；持久化在检查点边界换算为墙钟）对 `requests | tokens | costUsd` 维护滑动窗日志（任一满即裁定）。两个方向：**入站强制**（按 apiKey：429 + `Retry-After` + `RateLimit-Limit/Remaining/Reset` 头，OpenAI 错误形 + `param=limitedBy`；被拒请求**不计数**；有界宽限 ≤ 2s 先复查一次再拒，并发宽限睡眠数上限 `MAX_GRACE_SLEEPERS`，超出直接快速拒绝；MITM 传输不入站计量）与**出站整形**（按凭证 `credential:<provider>:<keyHashPrefix>` 叠层上限：选择时**跳过**到顶凭证——仅作用于新落位；keep-bound 铁律：本地封顶永不动已绑定会话，只有 provider 自己的 429/model-credential-open/下架动它；末位候选强试照旧，记为 `forced`）。Token 准入在所有 tokens 窗口中预占 chars/4 prompt 估算值（`tryDispatchWithEstimate`），并在响应关闭时按实际用量对账释放（`releaseEstimate`；预占本身不随时间过期，纯因预占而满的窗口返回 1s `Retry-After` 下限）。上游 429 另向引擎喂一次**整形冷却**（`penalize`，按 Retry-After 驱动，钳 [1s, 1d]，无可用头时默认 60s，上游显式声明 `0` 时取 1s 下限），其 subject **始终是** `credential:<provider>:<keyHashPrefix>#<modelId>` 这一模型×凭据 subject——措辞从不扩宽整形 subject，因此同一凭证的其余模型照常可用（provider_credential 级保护只来自断路器升级 `trip.rateLimit.escalate`）。冷却对**没有本地规则**的 subject 也生效（`peek` 与 `tryDispatch` 都先看截止时间再查约束表），配置重载保留所有未到期冷却、只丢弃已到期的，`resetWindows()` 同时可清除冷却行与受控窗口上的活跃冷却，`snapshot()` 把无规则的冷却主体单独报成一行（rule 标为 `cooldown`，不带窗口算式），控制台因此能显示某个模型为何被跳过。同一凭证在 `circuitBreaker.rules.trip.rateLimit.escalate.windowMs`（默认 3 个模型 / 120 秒）内对**不同**模型反复吃普通 429，就是按模型解释不了的 provider_credential 级墙：到阈值即把该凭证整行模型阶梯硬熔断 `cooldownMs`（默认 60 秒），而非只停各模型×凭据。新会话引导会立刻避开该 subject 而非再次撞墙——断路器仍维持独立的硬熔断冷却，限流裁定仍归断路器而非账本。每个候选的次序被固定：selectCredential → 限流 PEEK（非消耗；到顶不烧金丝雀）→ 消耗门 `canExecuteScoped` → `dispatch` 扣槽 → 执行 → scoped 记录。事件账本种类 `denied/grace-admitted/skipped/forced/shaped`；环 500 + 合并 UPSERT 镜像进 `traces.db`（独立句柄、故障隔离、处处 fail-open）。管理 API：`GET /api/admin/ratelimit[/events]`、`POST /api/admin/ratelimit/events/clear`、`POST /api/admin/ratelimit/windows/reset`（按 subject，可按规则窗重置——不做全局清零）。两个管理读取都在读取时投影每个 subject 的实时展示身份——出站凭证 subject 关联该 provider 的实时凭证链（`credentialLabel`/`credentialMaskedKey`/`credentialMachineLogin`），入站 `apikey:<id>` subject 从活跃认证密钥填入 `apiKeyName`——因此控制台按实时标签（本机登录优先于过期标签，无标签时回退未命名占位；脱敏密钥与 `#prefix` 随悬停身份展示）、入站为客户端密钥名来命名每一行，无需改写账本或其窗口。窗口**持久化**：开启 `rateLimit.persist` 时，限流器把活跃窗口事件每 `RATE_LIMIT_CHECKPOINT_INTERVAL_MS`（30s）与优雅关机时检查点写入 `traces.db`（`ratelimit_windows` 表、独立句柄），启动时重基到新进程的时间基——`1d` 预算可熬过重启；wall↔engine 偏移按进程**生命周期冻结一次**（每次调用重算会在时钟于进程中途被拨动的那一刻破坏 `checkpoint()` 的 `wall = engineTs + offset` 与启动重基之间的互逆关系）；若检查点由一个**领先于**本次启动的时钟写成，重基会把最新事件压到 `now`：存储的事件不可能比读者更新，而 `prune` 的唯一判据是 `ts <= now - windowMs`，不修就会把它们当成活跃事件叠加在时钟误差之上，让合法 subject 在到顶状态多待「一天 + 跳变量」。该修复把锁定上界收敛到**一个窗**，且**不豁免**用量（求和原样保留），并带一次带实测偏差的告警，免得操作者把它重新发现为「卡在到顶」。硬杀最多丢最后一个间隔；每个窗的活跃事件上限 `MAX_WINDOW_EVENTS`（丢最旧 → 少数、绝不多数）；存储层处处 fail-open（退化为纯内存，即检查点之前的行为）。

### 8. 操作员表面

`X-OCR-*` 头单点归属 `surfaces/ocr-headers.ts`（默认值是冻结契约；传输层决定**送达方式**而非内容）：chat 交换 13 基头（`Tier`、`Tier-Escalated`、`Model`、`Failover`、`Failover-Attempts`、`Failover-Path`、`InPlace-Retries`、`Breaker-State`、`Session-ID`、`Session-Ratchet`、`Session-Lookup`、`Request-ID`、`Latency-MS`）+ 条件 `TTFT-MS`/`Gen-MS`（仅当落定尝试真正流式时——网关实测的首 token 等待与解码窗口，两者相除即控制台的输出速度（output speed，OTel `time_per_output_token` 的倒数）；缓冲轮次两首都缺席）、`Thinking-Requested/Actual/Degraded` 与 `Variant`；决策面恰 3 头（ADR-0008）。断路器管理 API：`GET /api/admin/health/circuit-breakers`（模型 + model-credential 快照 + 规则横幅）、`POST .../reset?scope=model|credential|model_credential|provider&credential=<keyHashPrefix>&provider=<id>`（清冷却/失败计数/滑窗/阶梯位——**从不**清 SUSPECT）、`POST .../trip`（手动，默认 1h，钳 [1s, 7d]；同款四级作用域——`provider` 必须带 provider id，model/provider 下架经注册表贯通该 provider 的完整凭证链；落在零个元组上的跳闸回 400 且带 `affected:0`，绝不假成功）、`POST /api/admin/health/suspect-credentials/clear`。重复的配置告警一律过 `WarnThrottle`（每进程去重一次 + 60s ≤ 50 条折叠）。`/api/admin/status` 的 `circuitBreakers` 块还额外携带静态 `classifier` 参考映射（§1），供熔断规则只读参考弹窗渲染；它是增量字段，旧网关省略时头部按钮不渲染。

### 9. 断路器 v2 修订（2026-12-30）

**分类器优先级。** 传输层声明的 5xx/408/425 优先于正文措辞（配额措辞不能软化已声明的故障），按端点/模型作用域归类为 `SERVICE_UNAVAILABLE`；出口拒绝（`outbound_egress_refused` / 出口代理消息）先行归为非惩罚性的 `CLIENT_ERROR`（状态码 502）。无声明状态时正文措辞仍具权威：正文中的 `(status NNN)` 只记录 `statusCode`，不满足声明状态门，因此限流措辞仍归类为 `RATE_LIMITED`。`Retry-After` 在 Fetch `Headers` 之外还解析普通数值与数组首元素取值；配额措辞识别通用及中文标记（`会话频控` 属于限流）。404/410 归模型作用域，403 归 `model_credential`。

**纯读与结构化闸门。** `getState`/`peekExecute`/`getSnapshot`/`toRecord` 为纯读：绝不物化到期转换。消费型闸门（`canExecute*`、`acquireProbeTrial`）与写入路径才物化转换。`canExecuteScoped` 返回结构化 `BreakerGate`，其中 `deniedBy` 为 `disabled | suspect | open | half_open_quota` 之一。最后候选兜底只对 `open` 放行；`disabled`、`suspect` 与耗尽半开配额的凭据绝不绕过，`all-disabled`/`all-unhealthy` 选择只取真实链上前缀。

**单凭据规范元组。** 单凭据链使用真实前缀作为键；空串哨兵（`''`）仅保留给无链提供商。运行时注册链会清理幽灵元组/观测，并把唯一的 `''` 元组/观测迁移到真实前缀；恢复时同样处理，并过滤已移除的模型、规则与前缀。状态文件 v3 在断路器记录之外持久化限流观测（`throttleObservations`）；v1 `pairs[]` 与 v2 `breakers[]` 仍可读取。

**窗口、退避与限流升级。** `applyConfig` 立即把断路器活动结果环裁剪到新的 `windowSize`；金丝雀退避上限由所属规则的 `consecutiveFailures.maxCooldownMs` 决定。不同模型上的计入普通 429 会驱动提供商级升级；长 `Retry-After` 硬跳闸、OPEN 吸收的失败以及 basis 规则失败不计入证据。升级投递跳过已 OPEN 的元组，并保留更长冷却/梯级位置与作用域；观测在重置、配置或链变更时清空。失败事件合并时，重复事件省略的字段保留先前 `status`/`tripScope`/`tripBasis`。

**影子与统一准入。** `shadow` 下自动 401 的 SUSPECT 标记被抑制，而人工处置（MANUAL 跳闸、DISABLED、SUSPECT）仍拒绝。编排器、无状态请求（以请求 id 在真实链上选址，绝不绑定会话）、注册表准入（`admitExecution`/`assertCredentialAdmissible`）、转换后的 System One judge 与原生 System One 共享同一个消费型凭据准入闸门与一次逻辑成功/失败记账；pin 修复重试复用已准入凭据。路由 judge 与决策面的限流调度/记账按准入闸门放行的凭证（由准入观察者回传）计费，绝不猜测链头。准入拒绝携带状态 503 与 `breakerExempt`。

**探针隔离与配置/操作面。** 探针解析器接收 `AbortSignal`；每次探测由 `withTimeout` 限时，超时中止交换、抛出类型化 `ProbeTimeoutError`（合成超时）并吞掉迟到拒绝。合成探针超时只记账给探针前缀与到期前缀（不扇出）。`rules.byProvider` 是叠加在全局规则之上的稀疏按提供商覆写（可热应用）；配置保留稀疏性、规范化旧作用域别名，并钳制半开 `successThreshold <= maxProbes`。管理面 `GET /api/admin/health/circuit-breakers` 暴露 `modelCredentials` 与 `rules`（含生效的 `byProvider`）；作用域重置零匹配返回 404；跳闸先校验模型/提供商存在性，未知目标返回 400 `affected:0` 且不创建幽灵元组。护栏矩阵使用真实前缀的模型凭据快照（无哨兵回退）。护栏控制台以显示名称（`credentialDisplayName`：运营者标签、固定的本机登录名或未命名占位词）标示每把凭证，名称左侧配钥匙微标；指纹前缀与掩码密钥只放在悬停提示以及凭证筛选选项的 value/tip 中，不进入可见行文本，重置确认与成功提示也引用名称；凭证库中已不存在的孤儿前缀仍回退为 `#prefix`；卡片的 tier 使用共享的彩色 tier 微标（`TIER_BADGE`/`TIER_LABEL`，沿用会话页徽标约定），模型头部采用两列：左列为垂直居中的共享模型微标（`modelMark`），右列分两行显示模型名（def 名称或模型段，不带 provider 前缀）与无边框 `ProviderChip` 显示的 provider id，完整引用放在悬停提示中。

## 后果

- 硬/软响应由类别决定、规则树可覆写、热应用——每族 OFF 语义被成文而非默认猜想。
- §4 的能力/状态分层给操作员每个词一份无歧义的对应："宕了"、"在恢复"、"下架了"；peek 与状态视图的分歧由测试钉死（`pin-eviction.test.ts`、`resilience*`）。
- 恢复要么被验证（探针），要么被诚实绕开（peek），绝不出自偶然。
