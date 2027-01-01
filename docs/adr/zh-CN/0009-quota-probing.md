# ADR-0009：额度跟踪——分层知识、声明式探测与结构禁例、凭据锚定激活

## 状态

已实现 —— 2026-10-15（2026-12-31、2027-01-01 修订）。范围：网关如何获知并展示每个 (providerId × keyHashPrefix) 凭据的剩余额度、一次探测允许长什么样、探测知识放在哪、探测失败能做什么不能做什么、哪些消费面使用它。（2026-12-29 修订：429 退避改为按 provider 独立闸门、同 tick 内即时拦停并尊重 `Retry-After`，见 §7；2026-12-31 修订：被运营者禁用的服务商不纳入额度跟踪；2027-01-01 修订：所有额度传输通道按 provider 作用域走模型出站规则，经 `proxy.modelRules`。）凭证身份 / 密钥出口纪律 = ADR-0006；熔断词汇 = ADR-0004；环境布局 = ADR-0007；trace 归因 = ADR-0005/0008。

## 决策

### 1. 总原则：覆盖随 release，激活随凭据

额度状态按 **(providerId, keyHashPrefix)** 凭据跟踪——与模型×凭据熔断、凭证行政标记同一套展示安全的凭据身份（ADR-0006 §6）。两条轴刻意解耦：

- **覆盖**（哪些 provider *可以*被探测）随 release 出货：内置声明表（§3）+ 内置代码 adapter（§4），或随用户配置（§5）。它绝不按当前凭证池快照圈范围：凭证天天增减，而某服务商额度端点的知识不随之变动。
- **激活**（是否真的调度一次探测）随凭据：被覆盖的 provider 只要凭据出现在绑定存储的任意位置（或 config 烘焙的推理 key——无链退化形态），下一轮调度自动生效。凭证池枚举从不参与覆盖判定。

激活直接读**绑定凭据存储**（`resolveKeyChain`），绝不读路由侧模型注册表：模型注册是路由的事，被覆盖的 provider 即便模型清单仍为空（“尚未维护任何模型”），它持有的 key 依旧必须被探测。registry 链只作为「本次 boot 未绑定存储」时的回退；config 烘焙的推理 key 覆盖无链退化形态。所有枚举凭据目录的面（§9）用同一套并集——以模型为源的枚举是唯一会静默吞掉已连接凭据的形态。

额度面**只展示**：声明的或探测出的上限永远不门控路由。配置过期不得逐出健康凭据；下架决定权仍在熔断面（下文），后者依据的是*推理侧*证据，而非探测侧聚合值。

### 2. 数据模型

```
QuotaSnapshot { providerId, keyHashPrefix, windows[], plan?, source, verifiedAt, entryId, lastFailureAt? }
QuotaWindow   { name, used, total, remainingPct, resetAt, unlimited }
QuotaProbeFailure { reason ∈ network|timeout|status|shape|auth, statusCode?, message?（上游原话，无体时为传输/凭据成因）, at }
source ∈ probed | measured | declared | forked
badge  ∈ probed | declared | unverified | stale        （控制台可见四态）
```

失败判定住在自己的表里（按与快照相同的键），不塞进快照：快照是「有窗口的值」，失败是「没有值」——而从未成功过的凭据根本没有快照可挂。它与快照同样持久（同一文件 `failures` 映射），理由相同：「这个有覆盖的凭据为什么空」必须能跨重启。内容仍是展示安全：传输层理由 + HTTP 状态码 + 上游自己的简短消息（完整 body 早已通过最后一次探测弹窗对操作员可见）。

v1 明知有损而有意不建模（在此备案而非塞进模型）：每窗口的 `currency` / `isCreditBalance`（多币种预付费余额拍平为信贷池窗口：`used 0 / total = 实时余额`），以及周期窗口元数据。`measured` 是二期头收割层（L-a）预留的血统值；`declared` 为静态套餐上限声明保留。徽章映射：无快照 → `unverified`；`declared` 血统 → `declared`；最近一次尝试失败或超出条目 cacheTtl → `stale`；其余 `probed`。

存储纪律：快照是凭据锚定的展示安全聚合值，因此住在**全局**状态根（`<OCR_HOME>/quota-snapshots.json`，原子 temp+rename 0600、load-once、防抖写盘——SUSPECT/DISABLED 标记文件先例，ADR-0006 §7），**不是**按环境账本目录：凭证的额度属于凭证本身，在任何环境同样成立。密钥材料永不进文件（只有前缀与数字）。**最后一次探测的原始交换**（url/status/解析后的 body——绝不存响应头，超大或非 JSON 的 body 截断为文本）是同一存储上的**仅内存**侧表，永不序列化：供控制台逐凭据的"查看最后一次探测"弹窗使用，重启后即为空。

### 3. L-b：内置声明表（DSL 驱动，随 release）

各家额度端点至少存在六维差异（认证头形态、错误语义、值类型、币种来源、窗口粒度、命名），不存在标准。逐 provider 的 if 链必然腐烂；此表**声明式**，由单一引擎解释（`quota/dsl.ts`）。每条目：一个 provider（以 **OCR catalog** 的 provider id 为键——已逐家对照 `catalog/ocr.json` 核实；外来 id 命名空间不采用）、一个 URL、GET-only、静态 headers、一张窗口抽取表。

host + auth 披露（此表是可信 release 代码；内置条目允许绝对 URL 与非推理认证头——每项选择在此列明）：

| 条目（providerId） | 探测 URL | 认证头 | 推理 origin（catalog） |
| :--- | :--- | :--- | :--- |
| deepseek | `https://api.deepseek.com/user/balance` | `Bearer`（推理同款） | api.deepseek.com ✓ |
| openrouter | `https://openrouter.ai/api/v1/key` | `Bearer`（推理同款） | openrouter.ai/api/v1 ✓ |
| vercel | `https://ai-gateway.vercel.sh/v1/credits` | `Bearer`（推理同款） | gateway vercel.sh origin（catalog `vercel` 无 api 字段；端点以官方 REST 文档为准） |
| zhipuai | `https://open.bigmodel.cn/api/monitor/usage/quota/limit` | `Bearer`（推理同款） | open.bigmodel.cn ✓（双域服务商；国际镜像 api.z.ai 有意不用——catalog 钉在 open.bigmodel.cn） |
| zhipuai-coding-plan | 同一 monitor 端点 | `Bearer`（推理同款） | open.bigmodel.cn ✓ |
| kimi-code-plan-cn | `https://api.kimi.com/coding/v1/usages` | **`x-api-key`**——该端点文档化的 key 头，与推理 `Bearer` 形态不同，按规在此披露 | api.kimi.com ✓ |
| opencode-go | [`https://opencode.ai/inference/go/v1/usage`](https://opencode.ai/docs/console/go/#usage) | `Bearer`（推理同款） | opencode.ai ✓；5 小时、每周、每月额度 |
| moonshotai | `https://api.moonshot.ai/v1/users/me/balance` | `Bearer`（推理同款） | api.moonshot.ai ✓（积分池余额按 §2 摊平：`used 0 / total = 实时余额`；现金/代金券拆分 v1 不建模；用原始窗口名、无 nameCode——静态形态没有 nameArg 可绑定） |
| moonshotai-cn | `https://api.moonshot.cn/v1/users/me/balance` | `Bearer`（推理同款） | api.moonshot.cn ✓（摊平与命名说明同 `moonshotai`） |

入表前核对规则（每条内置条目出货前执行）：在 `catalog/ocr.json` 找到该 provider → 核对额度端点 origin 同属该服务商自家域 → 才进表。核对不过关者（例如 `qoder`——根本不在 OCR catalog）剔除。

kimi 条目从同一次响应中读取两个窗口：顶层 `usage` 对象给出每周额度，滚动 5 小时会话上限取自首个 `limits[]` 行（`{ window: { duration: 300, timeUnit }, detail: { limit, used, remaining, resetTime } }`）——会话窗口以 `window.duration = 300` 做身份门控（`where` 等值判断，非会话行绝不会冒用会话名）；仅含描述符的行（新窗口不带 `detail` 字段）按无值规则丢弃，绝不凭空造条。

### 4. L-c：内置代码 adapter（一家一文件）

语义无法声明式表达的 provider 落为代码 adapter（`quota/adapters/`，仿 `providers/` 目录）。v1 只有一个：**MiniMax**（`minimax`、`minimax-cn`、`minimax-coding-plan`、`minimax-cn-coding-plan`）。原因：两级 URL 回退链且成员语义**互为反义**（`/coding_plan/` 端点的计数读作 REMAINING，`/token_plan/` 读作 USED），外加相对/绝对两种重置字段与纯百分比共享桶——“per-URL 反义映射”是禁列的表类（§6），且条目单 URL 是铁律。adapter 事实（各地区 URL 序、信封 `base_resp.status_code`、snake/camel 字段对、回退触发码 404/405/5xx、密钥无效判定 401/403/1004）**先自录进文件头部事实清单再动笔**；代码照清单，不照参考项目。地区由 provider id 的**段**决定（id 中任意位置出现 `-cn`），绝不是配置旋钮——`endsWith('-cn')` 会漏掉 `minimax-cn-coding-plan`，把它的中国区 key 发往全球主机，那里该 key 被读作无效（认证判定，因此不会回退 URL），该凭据就永远只能显示 `unverified`。待办（列名，暂缓）：Copilot / Zed / Kimi-OAuth 通道——其认证需要铸造/设备流程（非推理形态头），因此永远不能进配置表；只能走 adapter，按需实现。

### 5. L-a、L-d 与 L-e：预留的收割层、用户表与插件层

- **L-a（二期，仅预留数据面）：** 从推理响应 `x-ratelimit-*` 头收割（捕获面对响应头保留 NAMES、仅脱敏凭据形态的 VALUE，故 `x-ratelimit-*` 三件套在捕获中存活——ADR-0008 §5），挂靠在已落地的 `ExecutionTrace.execution.credentialKeyHashPrefix` 逐轮归因上（第 1 步地基：orchestrator 为实际 SERVED 凭据打戳——与限流凭证 subject 同款默认凭证退化；SQLite 无需 DDL，因为 trace 行是 JSON blob，旧行 replay 该字段为 `undefined`，即 `clientHeaders` 前向兼容先例）。目前没有任何写入方产出 `source: measured`。
- **L-d（config.yaml `quotaProbes:` 节）：** 长尾与自建网关（以及对内置条目的显式 fork）。用户条目受下述铁律约束——它们是铁律**唯一**约束的层（内置代码与 release 表可信，改以 §3/§4 披露代替约束）。
- **L-e（插件知识层）：** model-service 插件可在 `ModelServicePlugin` 上声明 `quotaCheck` 能力——与代码 adapter 同一契约（入参 `QuotaAdapterContext`、出参 `QuotaProbeOutcome`；原始密钥仅进程内流转）。覆盖解析**按 wire 走**：provider def 的 npm/baseURL 解析出 wire，已加载且声明了 `quotaCheck` 的该 wire 插件覆盖该 wire 上一切持凭证的 provider。优先级是**最低层**——内置表/内置 adapter（L-b/L-c）或用户 `quotaProbes:` 条目（L-d）永远优先；插件只补**更高层未覆盖**的 provider。端点知识归插件（独立仓库、自带协议文档）；调度、429 按 provider 退避、存储与展示词汇归 core。能力缺失或插件未装 = 无覆盖，与未覆盖 provider 不可区分（有意为之——控制台不出行，而非显示 `unverified`）。动因案例是 vendored `qoder` gRPC wire：被 §3 核对规则结构性排除在内置表之外（不在 `catalog/ocr.json`），但插件装上后理应获得额度平权。只声明 `none` 的插件不存放 OCR 密钥：机器上的 CLI 登录就是那个账号。这类 provider 仍然激活，且只有一条凭据，前缀是 `cli-login`，原始密钥为空。`quotaCheck` 忽略这把空密钥，改读插件自己持有的登录。该 provider 上残留的 OCR 密钥不另开额度行。

**OpenCode 工作区账务只做观测。** Zen（`opencode`）没有公开的工作区余额探测接口。额度页列出已连接的凭据，但不标记为可探测；显示保留的请求记录中的扣费、事件账本里该凭据最近一次 402 支付失败，以及 Console → Billing 入口。只统计上游 `opencode.billing_source=balance` 对应的 `usage.cost`，不计目录价、估价或 Go 额度消耗。Go 的额度表和扣费分别显示，开启 **Use balance** 后也不会混淆。历史扣费和失败都不代表当前工作区余额。

### 6. DSL：十二构件、五类禁例

构件（每个都无需计算即可解析）：窗口三形态（静态具名 / 数组 `each` / 键对象 `eachObject`）；`firstOf` 候选路径；**二推三**（used/total/remaining 任二者推出第三者）；对常量 `invert`；`scale`（比率→百分比）；`where` 门（**仅存在性 / 相等 / ∈ / 布尔真值**）；名称解析 = 纯 `{field}` 插值 + 字面量 `enumMap`（+ fallback），并携带可选的**不透明 i18n 身份**（`enumCode`/`code`/`argPath` 与窗口级 `nameCode` → 快照 `nameCode`/`nameArg`——供控制台翻译表映射为本地化标签的代码，绝非计算）；静态 headers 块；`successIf`（对 body 字段单等值）；`refusalIf`（同一种门形状，指名那个声明「套餐级拒绝」的 body 字段——见下文判定规则）；`unlimited`（字面量或布尔路径）；`source: headers`；时间解析（秒/毫秒按量级判别、ISO、纯日期串）。缺 total 的退化（“无上限声明”）是**存在性**规则，不是值谓词。 唯一存在的值谓词在 DSL 之外，位于 `probeCredential` 的入库边界：负的 `total` 是供应商「未声明上限」的哨兵值，一律改写为 `total: null, unlimited: true`，并丢掉那个对着假上限算出来的 `remainingPct`——无论来源是声明条目还是适配器，哨兵值绝不允许作为数字到达控制台（`0 / -1`）。读供应商的可用性开关（`available: false` → 干脆不产出窗口）仍归适配器在自己的边界上做。

**禁列五类**（拒绝是结构性的——schema 根本拼不出它们——且加载器额外拒绝未知键防夹带；违规条目**整条**丢弃、大声报出）：

1. 算术表达式（无 `+ - * /`、无计算字段——只有字面量与路径）；
2. 跨调用数据注入（逐响应无状态解析；不接受前次调用或其他凭据的数据）；
3. 值比较 / 正则 / 时间差谓词（`where` 只认 `exists` / `eq` / `in`——别无其他；“存在性选择可以，值条件不行”是控制线）；
4. per-URL 反义映射（一条目一 URL；反义族系走代码 adapter）；
5. header 值插值（headers 全是静态串；header 值里的 `{...}` 加载即拒）。

**铁律（仅约束 L-d）：** a) 相对路径消毒——拒 `..`、`//`、`@`、协议头，且解析后必须落在该 provider 推理 baseURL 的 origin 内；b) 认证固定复用推理 `Bearer`——额度调用需要拼装/换 scheme/派生头的 provider 对配置表失格（只能内置 adapter）；c) GET-only、每条目 1 URL、cacheTtl 钳 [60 秒, 24 小时]（429 退避按 provider 分桶，§7）；d) 配置**永不**得静默遮蔽内置——替换必须 `override: <内置条目 id>`，且 fork 条目带血统戳（`forkedFrom`、`verifiedAt`）；e) 禁类校验在加载时执行；失败面报控制台（`/api/admin/quota.rejected`），绝不吞。proto 形态的 provider id 与 `__proto__/constructor/prototype` 路径跳见之即拒（ADR-0006 污染纪律）。

### 7. 调度

due-based，形照主动健康 prober（借思路不借代码）：固定 tick（默认 30 秒，`quota.intervalMs` 钳 [10 秒, 1 小时]）先**零副作用**地规划本周期探测（纯 plan 可断言），再顺序执行；每凭据下次到期 = verifiedAt + 条目 cacheTtl，±15% 抖动；每 tick 至多 6 次探测。默认 cacheTtl：订阅窗口 5 分钟、余额/额度面 2 分钟（均可在条目上覆盖，钳 [60 秒, 24 小时]）；tick 只查到期列表，因此 30 秒节奏不增加任何上游调用。余额面用更短窗口，因为现金池随每次消费变化，而窗口上限按厂商自身更慢的周期更新。被覆盖凭据的首见即排（这就是激活随凭据）。**任何探测吃到 429 只触发该 provider 的退避**（指数，5 分钟基、3 小时顶；若 429 携带更长的 `Retry-After` 头——DSL 与代码 adapter 两条路径均解析并经 `probeCredential` 透传——该等待时长作为退避下限，仍封顶于 3 小时），只暂停这一个供应商的探测——额度端点属于单个厂商，一次封顶响应不得拖停其他供应商的同步。单次 `tick()` 内，前一把 key 命中 429 后会立刻拦住同一 provider 的其余 key，避免同轮继续敲打端点或在单个 tick 内连续抬升退避阶梯。总开关 `quota.enabled: false` 停止一切出网探测；盘上快照照常展示（过期逻辑不变）。

控制台的手动刷新**不改变**这个节奏：先失效到期时间（单凭据或整个调度），再在**请求内**多跑一轮探测，于是 await 该请求的页面可以直接重读到新数字，不必等下一个 tick。同一范围在 30 秒冷却窗内的第二次刷新返回 `cooldown`（带 `nextAllowedAt`）且不探测——冷却按 `provider#prefix` 计，整调度刷新冷却全局槽位，`disabled` / `rateLimited` / `busy` 的回答不激活冷却（因为什么都没探）。没有这层下限时，按钮就是一个无上限的上游轮询器：脚本或连点循环会以请求速度打遍所有凭据，而这正是 tick 到期时间要防的滥用。这一轮刻意有界——12 秒墙钟预算 + 每探测 8 秒超时，且**不受**每 tick 上限约束（人明确要新数字，就给全部被覆盖凭据）——预算来不及的凭据仍处于到期态，留给常规 tick。429 规则依然优先（按 provider）：已置位的闸门直接拒绝该 provider 的手动作业（整调度刷新仅当所有已调度 provider 都处于闸门内才拒绝），作业中途吃到 429 只停止该供应商的剩余凭据，同一轮其他供应商照常探测。周期互斥——手动与 tick 共用同一个槽位；探测进行中触发的 tick 直接**跳过**（不排队：到期状态仍在，下一次 tick 重新规划即可），而手动刷新若发现槽位被占，只等待到自己的预算为止，随后返回 `busy` 而不是把 HTTP 请求挂住。interval 定时器**永不重启**：节奏由到期时间表达，不由 tick 相位表达——手动刷新与 tick 一样重排到期，于是下一次 tick 自然发现无到期项。

### 8. 失败语义与路由面防火墙

**判定由结构化信号决定，绝不由文案决定。** `QuotaProbeFailure.reason` 命名的是传输形态（`network` / `timeout` / `status` / `shape` / `auth`），对操作者毫无用处：套餐过期与从未开通，两者都以 HTTP 200 的 `shape` 抵达。因此同一条记录还携带封闭的 `verdict`——`credential-rejected` / `plan-inactive` / `endpoint-gone` / `rate-limited` / `upstream-error` / `unreadable` / `unreachable` / `timeout`——以及作为证据的 `upstreamCode`（`quota/verdict.ts`）。赋值次序：adapter 自己声明的结论（MiniMax 读 `base_resp.status_code`：1004 → `credential-rejected`，其他非零 → `plan-inactive`），然后声明表的 `refusalIf` 谓词，然后 HTTP 状态（401/403 → 凭据被拒，404 → 地址消失，429 → 限流），然后是结构化信封拒绝（`success: false` / 非零 `code`），最后才是传输理由。**消息文案永不决定判定**——额度端点用供应商本国语言的原话作答，按文案分类就要为每个供应商每种语言各写一份，而且供应商一改措辞就腐烂。原话作为证据传递（`message` 原样渲染，前置 `quotaPage.upstreamSaid`），判定作为代码传递，控制台只翻译一次、覆盖全部八种语言。动因案例是智谱：HTTP 200 返回 `{"code":500,"msg":"当前用户不存在coding plan","success":false}`——`success: false` 是机器可读字段，在表里声明为 `refusalIf: { where: { path: 'success', truthy: true } }`（普通 `where` 语法的加载期校验构件：存在性 / 相等 / ∈ / `truthy`，依旧无比较、无正则），旁边那句本地化 `msg` 从不参与匹配。前端对应规则是它的镜像：`frontend/src/lib/quotaFailure.ts` 只把判定码映射到 i18n key，绝不检查 `message`。

**探测失败 ≠ 额度失败。** 失败尝试不进熔断器、不标 SUSPECT、不禁用、不进 trace 表：旧快照保留，`lastFailureAt` 把徽章翻成 `stale`；从未成功过的凭据没有快照、保持 `unverified`——但如今同时保留**为什么**（`QuotaProbeFailure` 判定：理由 + HTTP 状态 + 上游自己的消息）。没有这份判定时，凭据被拒（401）或套餐未开通（MiniMax `base_resp.status_code: 2062 "no active token plan subscription"`，且 HTTP 200）的已覆盖凭据，与「首次同步还没跑」完全无法区分——控制台只能永远重复 `unverified`，那是假话。四个徽章**状态**不变；控制台的**状态文案**由凭据自身推导：有失败记录就显示「探测失败」（绝不显示「未同步」），并在任何「有覆盖但没数字」的位置渲染失败原因（额度页卡片、侧边栏 peek、逐凭据 tooltip）。成功一次即退役该判定（过期的证据不得比测量活得更久）。反向额度面消费推理侧证据只有一个方向：在熔断 manager 唯一失败汇聚点（`recordFailureScoped`）记录的每个 `QUOTA_EXHAUSTED` 诊断，在规则门控**之前**落 **`quota_events`** 账本一行（观测不是政策——关掉额度*跳闸*不得蒙住账本）。账本照限流账本纪律：环 500、`traces.db` 镜像（`quota_events` 表、独立 WAL 句柄、fail-open、启动 replay）。分类器新增中文撞顶 marker（额度措辞 + 会话频控措辞进入匹配字面量），使中文服务商的额度烧穿折入 QUOTA_EXHAUSTED（credential 作用域、12 小时下限、不打 SUSPECT——ADR-0004 语义不变）。词汇防火墙成立：`CLOSED/HALF_OPEN/OPEN` 仍是 CircuitBreaker 专属词；额度徽章态（`probed/declared/unverified/stale`）另立一轴，永不复用为健康词汇。撞顶下架继续走既有模型×凭据熔断 trip 语义；`resetAt` 对齐冷却整形为二期。

**失败必须说出成因。** `QuotaProbeFailure.message` 有上游响应体时取体内的话，没有就取 `LastProbeCapture.detail` ——一行有界文本（`FAILURE_MESSAGE_MAX_CHARS`）：错误类别 + 消息 + `cause` 上挂的传输码（`ENOTFOUND`、`ECONNREFUSED`、超时中断）。只有理由码不算证据：`network` 同时盖住域名解析失败、连接被拒、请求被中断，以及**凭据链没走到额度端点**就被拒——于是屏幕上只剩一个「网络错误」，把最常见的那种（账号其实已退出登录）藏了起来。由此以下规则。（1）探测前先解析凭据链的 adapter，必须按链自身的拒绝类别上报：token 交换 / 设备刷新返回 400 / 401 / 403 是**凭据判定**（`reason: auth`，并记下它的 `statusCode`），408 / 429 / 5xx 才是传输——为了让传输叙事整齐而把拒绝压成 502 是 bug。（2）探测读的是**被问到的那把凭据**。插件按网关存一份登录包（qoder 设备 bundle），这份 bundle 绝不能替另一把已存 key 作答：那会让同一 provider 的每一行都显示同一个账号的数字，而真正在轮换的那把凭据的真实余量永远看不见。请求路径仍优先用 bundle（刷新轮换后靠它保住登录）；探测显式退出（`resolveAccessToken(key, gateway, { ownCredential: true })`）。祖先 token 是这条规则的例外，也印证了它本身：控制台在浏览器登录完成时把 access token 写进凭据存储，随后插件静默轮换——那行存量 key 其实是**本次登录的过期副本**，不是第二个账号。bundle 会记下自己被它顶替掉的前驱（`DeviceCredential.rotatedFrom`，上限 `ROTATED_HISTORY`；重新登录只在 uid 相同时续上这条链），链里的行按自己的登录身份去探。链外那把（粘进来的异机 token）就按自己作答，被拒即是这一行的诚实读法；把轮换后的 token 写回凭据存储需要 core 的 host 接缝（ADR-0006），此处刻意不做。（3）响应体在**判定之前**读，而且每个结局都读：死 key 的 401 自带解释，弃掉它的采集只能剩下一个理由词。（4）adapter 是第三方代码：它 **reject** 而不是按契约返回失败对象时，仍要落一条带成因的传输判定（`network`，时钟到点则 `timeout`）与采集（core 没见到 URL，故以 adapter id 占位）。让它抛出去会同时杀掉这一个凭据与本轮后面所有的凭据——看上去跟「探测从没跑过」一模一样。（5）因为时钟到点而没拿到响应的路径是 `timeout`：`classifyThrownFailure` 只认 Node/undici 真正抛出的超时形状（`HeadersTimeoutError`、`BodyTimeoutError`、`ETIMEDOUT`、`timedOut: true`，以及带超时字样的 `AbortError`），插件侧同一规则镜像一份（`plugins/qoder-models/quota.ts`），因为插件只能 import core 的类型；没有超时出处的普通 `AbortError` 仍是 `network`；但传输分类绝不反过来决定消息——消息取抛出的那句话自己的原因（cause 链上第一条可读文本），因为 `AbortSignal.timeout`、外层墙钟中断、fetch 资源超时都以无名 `AbortError` 出现，只有抛出它的站点知道为何中断。不能重复第一版留下的塌陷：Node 把墙钟中断命名为 `AbortError`，跟凭据拒绝路径匹配的是同一个名字，于是一个卡住的网关被报成「凭据被拒」——假的 `auth` 判定会把操作者赶去重新登录一把本来好好的凭据。HTTP **响应**保持自己的类别：504 是 `status`（「上游拒绝 · HTTP 504」），因为上游确实开了口。

### 9. 消费面

控制台：`CredentialHealth` 叠加层（每个返回凭证的响应都带，ADR-0006 §9 契约）新增附加键 `quota?: CredentialQuotaView`——四态徽章、逐窗口条 + 重置倒计时、血统（`entryId`、`source`、`plan`、过期态）在 tooltip。该键缺席 = *未覆盖*，与 `unverified` 徽章（已覆盖尚无结果）刻意不同。独立**额度页**（`/admin/quota`）渲染跨服务商目录：服务商被覆盖的每个已连接凭据（凭据枚举 = 绑定凭据存储的凭据 ∪ registry 链 ∪ config 烘焙 key，仅展示安全前缀；未覆盖服务商不出行），携徽章、窗口条、套餐、血统与其归属用量联查（trace 环上的 `getProviderCredentialUsageStats`）。版本覆盖面清单（覆盖/激活二分保持可检视）、被拒的 `quotaProbes:` 条目（校验失败上报，绝不吞）与近期烧穿事件账由 `GET /api/admin/quota` 按诊断契约供给（`coverage / rejected / credentials / events`）——页面本体保持单一目录面，不内嵌这三张清单。凭据的可读身份是操作员设的凭据 label；**未命名**凭据用其掩码密钥（`maskSecret`，与凭据清单显示同一串——"这是哪把 key"直接用操作员自己贴过的东西回答）——存储机器 id 永远不是展示名（链上 label 曾回退到 `credentialId` UUID），展示安全密钥散列只留在 tooltip 与搜索里。`POST /api/admin/quota/refresh` 重排一个凭据或整个调度，然后在请求内跑**一轮有界**探测（预算见 §7）——页面 await 后重读，手动刷新即可看到新数字，无需等 tick。两种范围都由 UI 提供：页头（整个调度）与每张卡片（仅该凭据——额度按 provider × 凭据计，故只需一次上游请求），外加侧边栏 peek 里同一全局动作的副本。额度页与 Keys 页的连接标签页共读**同一个**快照源，每 60 秒刷新（单一共享 SWR key + 在途去重，两个界面绝不重复轮询）；标签页隐藏或弹窗打开时暂停轮询。该轮询只读——重读后端快照，绝不从客户端探测上游。`frontend/src/lib/api.ts` 按后端契约名 1:1 镜像（`CredentialQuotaView`、`ProviderCredentialQuotaRow`、`QuotaWindow`、`QuotaBadgeState`、`QuotaSource`）。原始密钥在任何界面上都不出现（只有展示安全前缀）；UI 文案全走 `t()`。

## 用词——内部叫 probe，界面叫 sync

机制本身是 prober（`QuotaProber`、`probeCredential`、`cacheTtl`），失败理由是封闭词汇 `QuotaProbeFailure`，这些标识保留原拼写。但所有**渲染出来的词**一律写「同步 / 刷新」：徽章是 `已同步`，失败是 `同步失败`，弹窗是《最后一次同步响应》，禁用横幅写「额度同步已关闭」。理由不是文风，而是本控制台已经把 "probe" 用在了健康检查上（熔断半开探测、模型测试、节点测速、规则试匹配）——同一个界面词不能同时命名两种机制。probe 指活性探测，sync 指「读厂商自己的用量面并存快照」。

## IP 纪律（备案约束）

所有表条目/adapter 条目的端点事实、响应形状与窗口语义以各家公开 API 文档核实，并对照一个公开 MIT 许可的参考实现（仓库可见文本中刻意不具名）交叉验证。从中只取*事实*（URL、认证头形态、字段结构、单位码如 GLM 的 session/weekly 码）与*架构思路*（声明表 + adapter 注册、多窗口模型、due-based 调度）——API 契约事实不受版权保护，思路亦非代码。OCR 全部实现、fixture（全合成、自著）、注释与文档均为原创英文文本；无逐字拷贝或逐行转写（红线：功能 diff 中与其源码连续 ≥6 词相同）。借的是事实，不是代码。

## 后果

- 新增一个覆盖 provider：语义可声明则一表行（执行 §3 catalog 核对 + auth 披露），不可声明则一家一文件 adapter，长尾则一条用户 `quotaProbes:` 条目——release 在长大，运行时无需知道凭证池。
- 插件层（L-e）把覆盖扩展到核对规则永远无法入表的 vendor wire：能力跟插件二进制走、激活仍跟凭证走，优先级保证 release/用户知识始终权威。不带 `quotaCheck` 出货的插件让其 wire 的 provider 保持未覆盖——这是诚实状态。
- 禁例列表在加载时可强制，因为它是结构性的：拼不出的东西就跑不起来；坏的用户条目大声落到 `/api/admin/quota.rejected`，不会半工作。
- 额度可见性永远不会搁浅流量：探测结果只是展示证据；推理侧额度烧穿维持既有熔断语义，另得一本持久事件账本。
- 测试：`quota-dsl`（构件、禁类、逐条目 fixture）、`quota-engine`（铁律、计划合并、探测执行、MiniMax 语义、调度器、事件联动、trace 关联）。

## 修订——机器登录凭据与存放凭证并列（2026-11-30）

上面的 L-e 规则写的是「只声明 `none` 的插件不存放 OCR key」，而每个调用方都把它读成「这个 provider 永远只有一条 `cli-login` 凭据」。插件现在可以同时声明 `none` **和** `key`（或 `webLogin`）：机器登录仍是一扇门，运营者另外还能同一个 provider 存若干凭证，每条都是独立账号。见 ADR-0006《修订——插件可以无凭证运行，同时接受存放的凭证》。

额度词汇按同样的两个问题分开：

- `credentiallessOnly`（窄谓词 `pluginDeclinesCredentials`）→ 该 provider 只有一条 `cli-login` 凭据，其它一律没有。残留的存放 key 继续不可见，与从前一致。（激活条件后来进一步收紧——该凭据须等待已认领的机器登录行，见 2026-12-09 修订。）
- `credentialless`（`pluginRunsCredentialless`）→ `cli-login` 那条凭据与每条存放凭证**并列**发出（先取 store 链，再取 registry 链，最后取配置烘焙的 key），遵循同一认领行规则。两边确实各自是独立账号、独立预算，把它们合成一条就会藏掉运营者真正在花的那份凭证。

机器行上的空 `key` 保持原意：`quotaCheck` 忽略它，改读插件自己持有的登录；带凭证的行仍然把真实 key 交给同一个 adapter。

测试：`resilience/quota-engine.test.ts` 钉住 `credentialless` 钩子形状；`backend/tests/providers/boot-direct-credential-store.test.ts` 的 `(d) two doors` 钉住同一拆分的 boot 侧。

## 修订 — 输入提交时重建计划（2026-12-01）

有效计划是三块**持续变化**的宇宙的 JOIN：内置表、用户 `quotaProbes:` 条目，以及 L-e 的「已加载插件集合 + 把 provider id 解析成 wire 的 provider defs」。前两块会随配置保存重读（`reloadConfig()`），后两块则在**自己的**原子交换点提交（插件宿主的 registry 提交、`refreshDirectPool` 覆盖每一次 def 变更），而这两处都不知道额度层的存在。

于是启动时算好的计划会一直描述启动那一刻的宇宙。症状：某个 provider 的 `quotaCheck` 能力插件在进程内变成已加载之后，它仍然是 `covered: false`——Quota 页面**根本不渲染这一行**（未覆盖的凭据是刻意不渲染的），尽管该 provider 已连接、路由正常，`/api/admin/quota.coverage` 里也从不出现它。这不是罕见情形：启动那次加载可能被 contract 门槛拒掉一个包，几秒后匹配的替代包经控制台（安装/重载/启用）落地；任何「先启动、后装插件」的流程都会命中。

修法与 `claimPluginWires` 同形——生产者 PUSH、消费者 ASK。`quota/coverage-generation.ts`（叶子模块，无任何 import）持有一个单调计数器；插件宿主的 registry 提交与 `refreshDirectPool` 各自推动它；`QuotaProber` 记住自己缓存计划所依据的戳，在戳变动后的首次读取时重建计划。所有读取（调度器的 `dueCredentials` / `runOne`、`getPlan`、`getTtlFor`、`getRejectedEntries`）都走同一个访问器，因此覆盖表、调度与控制台的 `covered` 标记会一起翻转。

两条性质值得写明，它们都是承重的：

- 重建是**惰性**的，绝不在插件 registry 交换的中途触发——在飞的探测或派发绝不允许观察到半提交的插件集合。
- `reloadConfig()` 保留且仍是**立即**重建（配置保存必须落地，哪怕戳没动），并顺带盖上新的戳，使下一次读取不会重复重建一次。

## 修订 — 机器登录凭据须先认领，不再默认激活（2026-12-09）

§1 的总原则——激活随凭据——如今同样适用于机器登录。2026-11-30 修订曾仅凭插件已加载的 preset 就激活 `cli-login` 凭据（`credentiallessOnly` 的 provider 无条件获得该凭据，双门 provider 将它列在存放密钥凭据旁），导致机器登录成为网关唯一一个运营者从未放入却会被主动探测的凭据：安装插件即会静默用借来的厂商 CLI 登录去拨额度端点，而「断开连接」（ADR-0006 清理路径）也停不住它，因为该凭据从不读凭据存储。

如今该凭据仅在绑定凭据存储中存在连接入口写入的机器登录标记行（`MACHINE_LOGIN_VALUE`）时才激活：

- `credentiallessOnly` → 仅有一条 `cli-login` 凭据，但必须等运营者添加无密钥（机器登录）凭据之后。在此之前：无行、无探测——已安装但从未连接的插件不渲染额度卡片。
- `credentialless`（双门）→ `cli-login` 凭据与存放密钥凭据遵循同一规则并列；存放密钥按原有方式激活，每一把都是运营者放入的账号。
- 凭据目录构建器遵循同一规则：存储视图按 `machineLogin` 标志门控机器行，registry 回退不再发出机器凭据——机器登录没有 registry 链对应物，连接入口是它唯一的写入者。

路由不受影响：纯 `none` 插件仍无需存放凭据即可服务流量。若客户端在连接入口写入标记行之前就访问了该 provider，消耗的是无卡片的机器账号——请求路径的额度/失败账本仍记录这次消耗（额度面只展示，§2），连接后下一个调度周期即激活卡片。

测试：`resilience/quota-engine.test.ts`（`cli-login` 凭据仅从已认领行激活；标记行绝不变成第二条凭据）。

## 修订 — 控制台所有界面按同一口径给出头条数字（2026-12-26）

§9 的各个控制台界面此前各自从凭据的原始 `windows` 数组推导「还剩多少」，彼此不一致：带着多个积分池的凭据（workbuddy：套餐基础 0%、套餐赠送 0%、平台奖励 8%，另有 100% 的余额窗口）在侧边栏 peek 芯片和额度徽章上显示 `0%`，额度页卡片却列出仍有余额的奖励池。本次修订不改动探测与存储面，只纠正展示面从同一份快照计算出的结果。

- **统一头条规则。** `headlineWindow`（`frontend/src/lib/quotaRank.ts`）是紧凑界面所显示数字的唯一算法：跳过不限量窗口、不带百分比的窗口和现金余额窗口（余额不携带百分比，由 `quotaAlert` 作为余额提醒报告）。其余窗口按窗口类别分为两组、组合方式相反：**周期/用量上限**（`session5h`、`sessionHours`、`modelSession`、`rolling`、`weekly`、`weekly7d`、`modelWeekly`、`monthly`；未知或无代码的窗口默认归入这一组，避免未映射的周期被可用的兄弟窗口掩盖）是**合取**的——每一道上限都必须成立，组内头条取最紧的窗口，任一上限 0% 即阻塞整个凭据（5 小时会话仍满、每周 7d 已耗尽时显示 0% 而不是 100%）；**积分类池**（`credits`、`orgPool`、`planBase`、`planBonus`、`addonCredits`、`benefitCredits`）是**析取**的——还有池有额度时跳过已耗尽的池（workbuddy 基础 0%/赠送 0% 旁边有 8% 奖励池时显示 8%），只有全部池都耗尽才阻塞。未知窗口默认规则的唯一例外：已知窗口全是池且没有周期上限时（Qoder 个人池只有原始名称、旁边是 `orgPool`），未知窗口归入池组。组内取剩余百分比最低者；百分比相同取更晚重置者（未知视为最晚），再按声明顺序。两组都未阻塞时整个凭据可用，头条取两组头条中更紧者；任一阻塞时头条即那个耗尽的阻塞窗口。头条是新建的副本，需要从列表中移除它的调用方必须按内容定位来源，不能按引用比较（`!==`）。
- **所有界面都读这条头条**：侧边栏 peek 芯片（`quotaAlert`）、peek 行、额度徽章的数字与颜色、额度页卡片，以及紧急度排序（`quotaUrgencyRank`）。额度页摘要的低额度计数按头条低于 10% 的凭据计一次，多个池同时耗尽也不会重复计数。
- **只做展示层的标签与单位本地化。** `quotaUnitLabel` 与 `quotaWindowLabel`（`frontend/src/lib/quota-unit.ts`、`frontend/src/lib/quota-window-label.ts`）只在渲染时翻译 `nameCode` 与余额窗口的 `nameArg`；上游的 `name` / `nameArg` 在传输与存储中保持原样，排序也从不比较已翻译的单位（`quotaAlert` 只在同一原始单位内比较余额）。
- **紧凑的余额芯片。** peek 芯片显示钱包图标、金额和已本地化的单位；为节省宽度去掉了前置的「余额」二字，完整称呼保留在芯片的悬停提示与无障碍标题中。
- **控制台每个界面都给出口径标签。** 界面显示百分比时一律是剩余口径且写明，显示绝对数量时写明它计的是哪一侧：侧边栏 peek 行的头条是 `剩 {pct}%`，说明行是 `已用 {used} / {total}`；额度页进度条是 `已用 {used} / {total} · 剩 {pct}%`（总量未知时 `剩 {pct}%`），没有百分比时回退用剩余标签（`剩 {remaining} / 共 {total}`）而不是裸比值；provider 凭证徽章写 `剩余 {pct}%`；徽章悬停提示里每个窗口行都把剩余百分比和剩余量都标出（`{pct}% left · {remaining} left of {total}`），余额带本地化单位。peek 面板头部的计数胶囊按全部已覆盖凭据数计，与额度页摘要同一个总数，不随状态分段变化。无标签的裸百分比挨着无标签的「已用 / 总量」比值会被读成相反的比例（`9%` 旁边写着 `5544.96 / 6077`）。
- **自动控制台刷新。** 侧边栏与额度页共享持久化的刷新偏好与单个快照定时器。暂停页面会同时暂停两个视图的定时器；打开 peek 与手动刷新仍按需读取。
- **徽章悬停提示。** 头条窗口排第一，其余窗口按窗口类别排序；每个窗口只出现一次——此前对头条副本的引用比较从未命中，导致头条重复打印了两遍。

测试：`frontend/src/lib/quotaRank.test.ts`（周期上限合取、积分池析取、未知/无代码窗口分类、Qoder 原始名称个人池与 `orgPool`）、`backend/tests/resilience/quota-rank.test.ts`（后端 runner 中的同一规则）、`frontend/src/lib/quota-window-label.test.ts`（标签与单位词汇）、`frontend/src/components/QuotaPeek.test.tsx`（芯片、带标签的列表行、已覆盖计数）、`frontend/src/pages/QuotaPage.test.tsx`（每种进度条形态的带标签数值）、`frontend/src/pages/ProvidersPage.test.tsx` 的 `credential quota badge`（带标签的徽章、提示排序且无重复行）。

## 修订 — 被运营者禁用的服务商不纳入额度跟踪（2026-12-31）

服务商级运营禁用（`ProviderTakedownStore`，ADR-0010）是路由状态，额度跟踪随之排除：被禁用的 provider 在重新启用之前不参与跟踪。调度器视其没有任何凭据——定时 tick、手动刷新（单凭据、单 provider 或整表）与覆盖重建都不会规划或探测它的任何凭据，不会向上游发出额度请求。控制台各展示面遵循同一排除：`GET /api/admin/quota` 不返回它的目录行与覆盖项，逐凭据的 `quota` 覆盖层（凭据健康响应）也不为它的凭据下发。已落盘的快照原样保留——额度属于凭据本身，重新启用后调度与既有快照立即恢复。`quota_events` 账本是历史记录而非当前跟踪对象：既往推理侧耗尽事件保持原样。

测试：`resilience/quota-engine.test.ts`（禁用期间不被规划、探测或刷新，其他 provider 照常探测，重新启用后恢复；`GET /api/admin/quota` 不再返回它的凭据与覆盖项）。

## 修订（2027-01-01）—— 所有额度传输通道按 provider 作用域走模型出站规则

所有额度 HTTP 请求都走 `quota/transport.ts` 中的共享 provider 作用域传输：内置与运营者 DSL 条目、MiniMax adapter（含每个回退 URL），以及注入的插件 adapter——无论是否声明了 `egressOrigins`。这些调用携带 `{ provider }`，从不猜测 model。与推理相同的 `proxy.modelRules` 解析器决定出口：`provider/*` 覆盖额度探测，模型级规则不覆盖；直连规则优先；未命中则直连。走代理规则若没有可用端点，会在拨号前被拒绝。插件自持的拨号经 `host.fetch` 保留其显式插件设置；默认同样遵循上述 provider 规则。直连判定保留共享传输的 TUN 绕过与运行时环境语义；本次修订不改变 TLS 信任，也不关闭证书校验。注入的测试传输仍为显式覆盖。请求输入在传给 adapter 时保留其 method、headers、body、取消信号与 init 覆盖项。

回归：`resilience/quota-egress.test.ts` 覆盖所有内置 DSL provider、运营者条目、MiniMax 回退尝试、带与不带 origin 声明的插件 adapter、仅模型级不匹配、直连优先、命名代理目标、不可用代理拒绝，以及 Request 保留。
