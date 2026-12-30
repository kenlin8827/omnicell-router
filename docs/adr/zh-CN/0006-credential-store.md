# ADR-0006: 凭证存储——OCR 文件是唯一真相；opencode v2 是同步客户端

## 状态

已实现 — 2026-10-19（凭证同步重写）。取代 2026-10-15 的「能力旗标后的两个适配器 + 仅推式收敛」绑定模型：启动不再**选择** store，opencode v2 不再是另一份凭证真相，旧 reconcile/push 的单一真相语义退役。范围：凭证住在哪儿、网关如何读写、什么状态挂在密钥上、凭证如何向各客户端传播。消费方：启动链 = ADR-0005；熔断/亲和锚定 = ADR-0004/0002；额度探测 = ADR-0009。

## 决策

### 1. 唯一被绑定的 store——永远是 OcrStore

`<ocrHome>/credentials.json` 是唯一凭证真相。`bindCredentialStore` 不做任何选择：没有 CLI 探测、没有版本证据阶梯、没有 last-known-good 滞回、没有惰性升级。工厂是全函数，落到 OcrStore 且 `degradedCode: null`；唯一带徽标的落点是 `bind_failed`（意外崩溃）。`VersionEvidence` 只记录 `installed.version` 内容作诊断（`cli` 恒为 null，不选择任何东西）。`StoreKind` 保留 `'opencode-v2' | 'opencode-v2-readonly' | 'ocr'`——这些标签现在描述的是**同步客户端**的适配器，永远不是被绑定的 store。能力旗标规则不变：调用方按 `capabilities` 分支、永不按 `kind`；裸密钥依旧只从 `resolveKey/resolveKeyChain`（启动/池/同步消费者）、`revealKey`（密码门控路线）与同步引擎自己的 HTTP 写三处离开。

### 2. auth.json——v1 的凭证文件：导入源、可选的同步目标、永不是管理写入的汇

独立一次性导入（marker 记于 `<ocrHome>/credential-store.json` 的 `standaloneImport`，keyHash 去重，oauth/wellknown 仅列出并打徽标，导入本身不动 auth.json）如今在**所有**落点上运行——包括 v2 机器。auth.json 时代的遗留密钥并入 OCR 文件：这正是已退役 reconcile 做过的数据迁移，改指向新的真相。

auth.json 依旧永不是管理写入的汇（控制台凭证写永不触碰它）。唯一的写入者是 opencode-v1 同步客户端——且仅在操作者开启开关或显式手动运行时（§4），并且只在 v1 味道的机器上。

### 3. 一次性 v2 迁移——翻转时的路由连续性

密钥只存在于 opencode v2 db 的机器，在池改为只读 OCR 文件时不能丢路由。`maybeRunV2Migration`（启动时、`buildDirectPool` 之前）把 v2 db 中所有可路由 api 密钥拉进 OCR 文件一次；marker（`credential-sync.json` 的 `migration`）记录 `doneAt/pulled/deduped`。任何失败条目或 db 不可读都扣留 marker → 下次启动重试（去重保证幂等）。db 不存在的机器零成本跳过、不写 marker（之后装了 opencode 也会在后续启动被迁移）。v1 方向不需要一次性迁移：独立导入覆盖首启，持续拉取覆盖其余。

### 4. 凭证同步——按客户端传播（`credentials/sync.ts`）

表格默认就有两个客户端，开关全部默认关闭（启用前仅手动）：

- **opencode-v2**：
  - **读（拉取）**：v2 db（只读 sqlite）→ OCR 文件。只取可路由 api 行；oauth/wellknown 永不出客户端。keyHash 去重使重跑为零操作。
  - **写（推送）**：OCR 文件 → v2 托管服务 HTTP API（`connectKey`；服务发现与目标策略 `loopback | remote_tls | insecure_remote` 拒绝不变）。去重键为（provider 大小写不敏感 × keyHash 前缀）对活 db。
- **opencode-v1**（legacy auth.json 味道）：
  - **读（拉取）**：auth.json 的 api 条目 → OCR 文件；oauth/wellknown 永不过界；畸形条目响亮失败。该客户端只存在于 **v1 味道**的机器——auth.json 存在且**没有** v2 证据（无 `opencode.db`、无 v2 版本钉）：在 v2 机器上 auth.json 按定义是一份过期的一次性迁移快照，永不被拉取或写入。
  - **写（推送）**：把每个本地 provider 的默认凭证 api 密钥合并进 auth.json——每 provider 一把密钥（v1 文件形状；活跃的默认凭证优先）、仅 api 形状条目（已有的 oauth/wellknown 条目原样保留并记为 `skipped`）、无删除传播、无法解析的 auth.json 拒绝合并而非覆写。客户端不存在的机器上绝不凭空捏造该文件。

两个客户端共用的写方向不变式：**本地 OCR 条目永远保留**——推送让客户端向 OCR 文件收敛，绝不反向；与单一真相模型配套的「验证收敛后删除本地副本」行为一并退役。

### 5. 自动同步——开关、实时推送、轮询拉取、自愈

状态在 `<ocrHome>/credential-sync.json`（`{version:1, clients:{<id>:{autoRead,autoWrite,lastReadAt,lastWriteAt,lastRead,lastWrite}}, migration}`）。仅展示安全内容——时间戳、开关、脱敏的逐条记录；绝无密钥材料。

- `autoWrite` 开：每次成功的 OCR 变更（connect/activate/rename/disconnect，经 `OcrStore` 变更钩子）为**每一个**开启开关的客户端排定一次防抖推送（约 1.5s）。60s 轮询 tick 是兜底：失败或从未执行的写（变更时服务不可用）会重试，直到记录到 ok 结果。
- `autoRead` 开：60s 轮询把客户端新密钥拉进 OCR 文件。
- 开关按客户端独立、在**触发时**检查（防抖期间关掉即跳过）；全关 = 仅手动。手动运行（`run` 路由）对单个客户端执行任一或两个方向，结果与自动路径一样入档。

### 6. 凭证身份（不变）

sha256(rawKey) 是持久身份；界面只见 12 字符前缀。模型×凭据熔断器、SUSPECT/DISABLED 标记、会话亲和与额度快照都锚定 `(provider × keyHashPrefix)`。每个写同步收敛凭据（推送或已有）都是一次重连手势，解除该凭证 SUSPECT；DISABLED 刻意存续。

### 7. OAuth 边界（不变）

没有任何 store 声明 OAuth。oauth/wellknown 行只列出并打徽标：不路由、不导入、不推送、不拉取；reveal 拒绝无裸 api 密钥材料的行。

### 8. 启动与控制台表面

启动顺序：绑定 store（OcrStore）→ `initCredentialSync`（迁移一次性 + 自动定时器 + 变更钩子）→ `buildDirectPool`。控制台：`GET /credential-store`（状态；`kind` 恒为 `'ocr'`；`integrations` 字段移除——被绑定 store 不按 integration 定址）；密钥作为**一整册**处理，因此没有按 provider 的独立推送端点：唯一的写入口是 `POST /credential-sync/run` 且 `direction: write`（可选 `provider` 收窄；本地保留，结果入档）；另有 `GET /credential-sync`（表格数据）、`POST /credential-sync/toggle`。reveal 的四道硬闸不变。

### 9. 退役

reconcile 闸（auth.json→v2 推送 + `authWriteDisabled` marker——被 §2 导入 + §4 写同步取代）、CLI 版本探测 + 滞回 + 惰性升级循环、`not_ocr_bound` 前置拒绝、只读变体的路由表面（被绑定 store 发出的 409 `store_readonly` 不可达；适配器内部只读变体仍服务同步侧读取）、以及启动时的 CLI 子进程（启动对 opencode 零耦合）。旧 `credential-store.json` 的 reconcile 块仍可读（加法式容忍），但不再写入。

## 后果

- 管理面写入永不依赖 opencode：opencode 缺席、停止或损坏时控制台照常工作。
- 控制台新增的密钥只有经过一次写同步才会到达 opencode——开启自动则自动发生，否则需要显式操作。凭证同步表格让这种传播可见，而非隐式。
- `OpencodeV2Store` 作为同步引擎的工具被完整测试（拉取用读、推送用带验证的 HTTP 写、二级服务发现不变）；它的路由级 v2 行为（integration 不匹配 409、只读拒绝、视图失效）不再从控制台可达，相应路由测试随行为一并退役。
- 测试：`credentials-sync`（引擎 + 推送保留本地契约）、`credentials-factory`（唯一落点 + 全函数）、`credentials-console-routes`（路由 × OCR 文件）、`boot-direct-credential-store`（OCR 文件启动），以及契约不变的 `credentials-leak-surfaces` / `credentials-reveal-route` / `credentials-standalone-import` / `credentials-opencode-v2-*` 适配器套件。

## 修订案 —— key 删除永不传播（因此拉取会重新导入）

两个客户端的写入方向都是**只增/轮换**：v2 逐个 `connectKey`，从不调用删除路由；v1 按 provider 合并默认凭证 api key，从不移除 provider 节点。后果直说：**只在 OCR 文件里删除的凭证，会在下一次读同步（手动或自动读轮询）时被重新导入**，只要客户端仍持有它。这是读方向的契约——pull 导入客户端持有的东西，而 store 不保留"这是操作员有意删除"的记忆，所以"客户端有一把 OCR 没有的 key"与"操作员刚删掉那把 key"在观测上是同一件事。操作规则：**要让删除生效，必须在客户端侧一并删除**（控制台的拉取按钮提示已写明这一点）。

**控制台的 DELETE 是吊销（revocation），不是本地清理**，因此复用上面已有的机制，而不是再造一本账：

- 删除 OCR 行（store 的 `disconnect`）；
- 把该 key **材料**以 DISABLED 锚定进现有的 keyHash 锚定 takedown 账本（`reason: 'deleted'`），于是拉取再次导入时该行是**停用回归**——绝不直接可路由，有徽章、一键恢复。已经被停用的 key 材料保留它自己的备注：该标记的另一半（`disabledAt`）按设计保留，删除不得把操作员的审计文字洗成 `'deleted'`；这就是拉取侧 tombstone；另立一个 `(provider × keyHashPrefix)` 文件只会重复一本生命周期已经吻合的账（"在操作员抬升之前，跨过每一次重连都保持"）；
- 同时删除客户端副本（v2 的 `DELETE /api/credential/:id`，按 `keyHashPrefix` 精确匹配一行，绝不做集合 diff），因为 opencode 用它自己的 db 路由，只删 OCR 拦不住它。v1 没有按 id 的删除（纯文件里一个 provider 一把 key），返回 `unsupported`；响应逐目标报告客户端那一半，控制台如实展示，而不是假装"干净吊销"。`?clientRevoke=0` 可关闭客户端那一半（只退役 OCR 行）。

对未来工作的约束：**仍然禁止**做"把删除镜像进客户端"的全量对账——OCR 书不可读或降级时那会读成"把客户端删空"。删除永远由操作员发起、且一次只针对一把 key 材料。

### v1 客户端 —— 已验证范围

v1 适配器是**fixture 级验证，不是二进制级验证**：参考机上只装了 v2，没有 opencode v1。测试套件确定性地钉住的是：

- 写出的文件保持 v1 形状（每 provider 一条 `api` 条目，`<dataDir>/auth.json`，0600 best-effort），并且**逐字保留不属于我们的一切**——其他 provider 的条目、被重写条目上的未知字段（`account_id` 以及将来新增字段）、`oauth`/`wellknown` 条目原样不动并报告为 `skipped`；
- 每次真正写入前把原文件保留为 `auth.json.bak.ocr`（不写入则不备份），rename 走 `atomicWriteWithRetry`（Windows 上被占用进程挡住时的 EPERM/EBUSY 会重试，而不是判推送失败）；
- 存在性：v1 证据 = 已存在的 `auth.json` **或** v1 `installed.version` pin，且在带 v2 证据的机器上一律不生效。

**没有 v1 二进制就无法验证、因此不得声称已证**的部分：真实 v1 运行时会接受合并后的文件；Windows 上 0600 的意图是否被遵守/忽略；v1 是否真的从 `auth.json` 路由（两个方向的前提）；纯 v1 机器上是否存在 `installed.version`（既无 pin 又无 `auth.json` 时读作 absent —— 适配器保持惰性，而不是猜）。字段词汇已与安装在机上的 v2 二进制里内嵌的 v1 导入器字符串交叉核对（`account_id`、`methodID`、`wellknown`、`integration_id`）——这是证据，不是证明。

## 修订案 —— 凭证同步中的默认凭证权威

写方向本来就是按 provider 推送**整条链**（v1 因文件形状只推默认凭证）。之前未处理的是客户端**用哪把 key 路由**：opencode v2 会把新连入的凭证置为 ACTIVE（2.0.15 实测——加第二把 key 会把正在工作的行降级），而凭证层面除了 `active` 没有任何顺序字段。现在这条边界由三条规则约束：

- **推送恢复 OCR 的默认凭证。** 一个 provider 的 key 落齐之后，只要客户端的 active 行与 OCR 的默认凭证（按 `keyHashPrefix` 匹配）不一致，写路径就把它重新激活。每次推送都执行（全 dedup 的推送也算），所以客户端 active 漂移会被自愈；本来就正确时只多一次视图读取、不发 HTTP 请求。这是控制台 connect 路由 `headPreserved` 防护在同步路径上的镜像——没有它，推送一把新加的**备选** key 会在 OCR 仍路由默认凭证的情况下悄悄把 opencode 指向那把 key。
- **拉取永不覆盖 OCR 的默认凭证。** OCR 文件是唯一真相，拉取是只增的，所以客户端侧的一次激活不能把默认凭证降级；否则在 auto-write 关闭时，一次拉取就会把操作员"设为默认凭证"的操作抹掉（本 ADR 在别处明确拒绝的双向互斗）。客户端的默认凭证只填**空缺**：某 provider 的 OCR 行全部失去 active 标记（默认凭证行被断开）时，采纳客户端的默认凭证，而不是让路由退化成按最近更新时间挑。
- **非 active 备选之间的相对顺序**不同步，这是刻意的。v2 不暴露顺序字段（行按 `active DESC, time_updated DESC` 读取），拉取又用拉取时刻给导入行打时间戳，所以客户端的备选先后不会在 OCR 文件里复现，反向亦然。跨边界的权威只有 ACTIVE 的默认凭证；备选之间的顺序是客户端本地的读取顺序，不是路由契约。要改这一点需要在 OCR 侧引入真正的顺序表示（schema 版本升级），而不是继续玩时间戳。

测试：`credentials-sync` 两个方向都钉住了——推备选不会抢默认凭证、全 dedup 的推送会治愈漂移的默认凭证、拉取保留 OCR 已有的默认凭证、只有当 OCR 链没有 active 行时才采纳客户端的默认凭证。

## 修订——凭证链热刷新（2026-10-28）

路由链（`registry.credentialChains`）过去是**仅启动时**的快照：`buildDirectPool` → `registerProvider` 是唯一写入点，因此通过控制台加入的凭证（connect / activate / disconnect）或由凭证同步落地的 key，在下一次网关重启前对 `pipeline/credential-selection.ts` 不可见。多凭证 provider 的新会话散布会一直塌缩到启动时的链上——运营表现就是「所有请求永远用第一把凭证」——因为选择器看到 `chain.length === 1` 而退化为默认凭证。

链现在是**热的**：`registry.refreshCredentialChain(name, chain)` 整体换入条目（Bun 单线程下 Map 写入原子；在途请求继续用旧数组引用服务），并在每个 store 变更缝隙被调用：

- 控制台 **connect**（`connectKeyIdempotent`——覆盖 create / setKey / connect 路由），
- 控制台 **activate**（链会**重排**——默认凭证 = active 行），
- 控制台 **disconnect**（被移除的 key 立即离开运行时链），
- **凭证同步运行**（一次拉取可能在多个 provider 上落 key；刷新所有已连接 provider 的链）。

操作员 disable/enable 刻意**不是**重建触发器：被禁用的行保留在链里，由选择期的 `isModelCredentialOut` 过滤（下架优先于一切运行时信号；链成员资格与此正交）。空链会删除条目——provider 退化到默认凭证的烘焙路径（`config.apiKey`），保持默认凭证 === 烘焙 key 的不变式。

RAW key 仍然只在注册表内存中（永不序列化）。重建时的 store 读取失败被吞掉——旧链继续服务（fail-open）。`console.ts` 里「重复 connect 会增长链」的陈旧描述对应一个已不存在的机制；那里的 dedup 保护的是 store 的 keyHash 身份，不是链长。

测试：`credentials-console-routes` 钉住热路径——connect 让运行时链增长、activate 重排默认凭证、disconnect 移除该行，全程无需重启。

## 修订——单凭证散布权重（2026-10-29）

确定性新会话散布（ADR-0002 §4）过去给每条健康行相等的哈希槽。额度不对等的操作员（一把 key 的日额度是另一把的 5 倍）没有任何杠杆：分摊永远是 1/N。凭证现可携带可选整数 `weight`（>= 1，缺省 = 1，上限 `CREDENTIAL_WEIGHT_MAX` = 100——单源在 `backend/src/config/defaults.ts`，镜像于 `frontend/src/lib/defaults.ts`）。

- **归属**：权重只存在 OCR 文件里（`OcrCredential.weight`，随 schema version 2 保存）。opencode v2 服务除 `active` 外没有权重/顺序字段，v2 绑定的行恒为权重 1：`capabilities.weight` 在 OCR store 为 `true`、在 `OpencodeV2Store` 为 `false`，绑定 store 无该能力时控制台路由以 400 `capability_unsupported` 拒绝（与 reorder 门同款）。权重两个方向都不过同步边界——push/pull 的头权威规则不变。
- **操作面**：`POST …/providers/:id/credentials/:credentialId/weight`，body `{ weight }`；路由校验 `[1, CREDENTIAL_WEIGHT_MAX]` 整数（否则 400 `invalid_weight`），store 写时再次收敛，读路径对手改文件消毒（0/负数/非数值退化为缺省，分数取整——坏值永远进不了散布）。控制台 Keys 页在单 provider 凭证放大弹框里编辑权重；卡片行只读显示 `×N` 徽标。
- **落位语义**：`weightedSpreadIndex` 用同一个 sha256(sessionId) 抽槽，落在 `[0, Σweights)`，按权重前缀和走——权重 w 占 w 个连续槽。全 1 权重与原落位逐一相等（total === count），存量会话落点不变。权重只塑形**新会话散布**：强制故障转移落点仍按链序，keep/亲和规则不读它，棘轮不碰（ADR-0011 覆盖纪律）。
- **热链**：权重走 `CallCredential.weight` 全链路（`resolveKeyChain` → 启动/`refreshProviderCredentialChain`），设权重后下一次落位即生效，无需重启。

测试：`credential-selection.test.ts` 钉住加权散布（全 1 向后兼容、槽位映射、比例冒烟、故障转移链序优先）；`credentials-ocr-store.test.ts` 钉住 set/clamp/消毒与链/meta 透传；`credentials-console-routes.test.ts` 钉住路由（200 形态、非法 body 400、未知 id 404、仅掩码线上契约）。

## 修订——控制台连通探测在启用链上轮换（2026-12）

控制台的「测试连通」（`POST /api/admin/providers/:id/test`）过去只解析**一把** key——默认凭证（`enabledChain[0]`）——并把这把 key 的判定当作整个服务商的判定。于是当默认凭证被吊销、而同服务的另一把 key 完全健康时，服务商读作 DOWN，操作者唯一的出路是逐行测试每条凭证。

现在探测遍历**启用链**（同一 `resolveKeyChain` 顺序，剔除被操作者下线覆盖层停用的行，比对身份仍是路由用的 `keyHashPrefix`），并报告**第一把给出应答的 key**。任何一把启用 key 给出应答即证明「服务商可用」；在 2 号 key 正常的情况下报告默认凭证的 401，描述的是一个并不存在的路由故障。

- **key 顺序**（优先级未变，只是变成了列表）：寻址的 `credentialId`（逐行测试——恰好一把 key，绝不轮换）→ 请求体 `apiKey`（内联试算）→ 服务商内联 `{env:VAR}` / `options.apiKey` → 启用链。前三者按构造只有一次尝试。
- **双层循环、一个绿即停**：对每把 key，逐个候选模型探测（模型轮换沿用路由注释里的既有契约——model-scoped 404/400 继续换模型，上限 `PROBE_CANDIDATE_CAP`）。`modelScoped` 失败同样是**按 key** 的（上游把模型挂在 key 的套餐/等级之下），因此它继续换下一把凭证，模型列表从头再试。
- **轮换 vs. 终止**：`authFailed`（401/403）与 `rateLimited`（429）是 key 级的——这把 key 已废，下一把接手。**挂载**失败则直接结束探测：传输错误、无法路由的包、5xx 与 HTML 网关都是 `baseURL` 的属性，而 `baseURL` 被该服务商的每一把凭证共享，轮换只会换把 key 重复同一个错误。
- **下线行不是被测对象**：被禁用的凭证已停服，探测它会报出路由永远不会产生的失败。因此被停用的行绝不参与探测；当**所有**存储行都被禁用时，路由在任何探测之前就回 400 `no_enabled_credential`，而不是回那个误导性的「无 key / OAuth」提示——**除非**该服务商带内联 `{env:VAR}` / `options.apiKey`。内联 key 不是被停用的行：boot 会把它烘焙成链首，路由也优先用它（Decision 1），所以探测继续采样它，判定仍然描述路由实际会做的事。
- **线上契约**：响应带 `credential`（产出判定那行的掩码回显——寻址的行、给出应答的 key，或全失败时最后试的那行），且仅当试过多于一行时带 `triedCredentials`（掩码、按顺序）。任何响应字段都不出现原始 key 材料；key 只作为上游探测头离开。
- **控制台**：服务商卡片会写出应答的凭证（`model · latency · credential`）；探测始终没绿时，把轮换轨迹并进失败文案；模型维护弹框的凭证选择器钉住一行（寻址 → 单把 key），不钉选则让轮换运行。

测试：`credentials-console-routes.test.ts` 钉住轮换（默认凭证已废 → 后备 key 转绿，回显 `credential`/`triedCredentials` 且线上无原始 key）、全 key 失败的判定与完整轮换轨迹、寻址探测绝不轮换、被禁用的默认凭证被跳过、以及全行禁用时 400 且零探测的路径（带内联 key 的情形是文档化的例外）。

## 修订——插件可以无凭证运行，同时接受存放的凭证（2026-11-30）

`pluginDeclinesCredentials`（`backend/src/plugins/host.ts`）问的是一个全有全无的问题——「`none` 是不是唯一声明的认证方式？」——而每个调用方都把答案读成「这个 provider 没有凭证」。这让插件自己的登录与 OCR 存放的凭证互斥：一旦插件往 `authTypes` 里加了 `'key'`，boot 就会抹掉已存放的行（`boot-direct.ts` 把 `apiKey = ''`、链也丢掉），控制台卡片只有在插件自己的门应答时才报 `connected: true`，额度也只保留一条 `cli-login` 凭据，不管运营者加了多少凭证。

现在两个谓词各答各的问题：

- **`pluginDeclinesCredentials(plugin)`** —— 「存放的 OCR key 在这里有意义吗？」仅当 `none` 是唯一声明的方式时为真。窄用法继续用它：额度层的 `providerUsesCliLogin`（`cli-login` 行是该 provider 唯一一行），以及任何不该提供 key 输入框的文案。
- **`pluginRunsCredentialless(plugin)`** —— 「这个 provider 能在完全没有 OCR key 的情况下路由吗？」只要 `none` 在声明的方式之中即为真，旁边是否还并列 `key` 或 `webLogin` 都无所谓。一个插件可以对第一个问题答 NO、对第二个答 YES，而这个组合正好就是「一个 provider，两扇门」。

四处调用方的结果：

- **boot**（`boot-direct.ts`）：双门 provider 和其它 provider 一样烘焙链里 ACTIVE 的那一行（`storeCreds[0]?.key`），什么都没存放时退回空 `apiKey`——不再 `no_credential` 排除，也不再抹掉链。空字符串是插件的信号：用它自己那扇门；这个空串意味着什么由插件决定，不由 core 决定。
- **控制台**（`host.ts` provider 视图）：`connected` 问的是「能否无凭证运行」，所以拥有登录的插件在运营者同时存放 key 时仍然显示已连接。
- **额度凭据**（`quota/prober.ts#credentialsOf`）：`credentiallessOnly` 仍把 provider 收敛成一条 `cli-login` 凭据；双门 provider 则把机器登录那条凭据放在每条存放凭据**旁边**，因为两边确实是两个账号、两份预算。接线时这个宽问题按 **wire 优先**解析（`quota/cli-login.ts#providerMayUseLocalLogin`，预设查找只作兜底），所以手写 def 直接指名某插件的 wire（而非它的预设）时，也照样得到那条机器登录行。
- **拉取**（`plugins/types.ts` `pullModels?(id, opts)`）：`opts.apiKey` 现在带上解析出的生效 key。插件拉取本身就是带凭证的调用——只在控制台里授权、本机没有登录的 provider，没有这个 key 就永远填不上自己的清单。

`PluginProbeOptions.apiKey` 与 `QuotaAdapterContext.key` 两条通道本来就在；本次修订只是让 boot 不再销毁双门插件已经能用的凭证。

**`none` 那扇门的连接结果是判定，不是附注。** `connect-local` 用插件自带的机器登录替代凭证，因此没有可回退的东西：连接时的模型补全若因**凭证类**原因失败且模型册为空，就回答 `409 local_login_unavailable`，并删除本次调用自己创建的 def 节点——预设卡片把「def 存在」当作无凭证插件已连接，节点留着就会在「登录缺失」旁边显示「已连接」。**传输类**失败仍然算连接成功，原因以 `fillWarning` 附带（def 可用、模型册稍后可补；误拒的代价是一个正常 provider 且没有逃生口）。分类是对插件自述拒绝文案的文本启发式——**刻意偏向假阴性**。控制台在渲染这扇门之前先问 `GET /providers/:id/local-login`，让不可用的登录被提前说明；这个答案只是**提示**（廉价 stat，`ModelServicePlugin.localLogin`），绝不是门禁，且先按 provider def 的 wire 解析、再回落到插件**预设**，因为控制台在 connect 写 def 之前就会问。

测试：`backend/tests/providers/boot-direct-credential-store.test.ts` 的 `(d) two doors` 钉住谓词真值表、双门 provider 烘焙 ACTIVE 头、什么都没存放时空 key 启动且不被排除、以及只声明 `key` 的插件在无凭证时仍然被丢弃。

## 修订——无凭证插件不得在调用点丢弃烘焙的 key（2026-11-30）

上面的双门修订说的是 boot 必须为一个同时声明 `none` 与 `key` 的插件烘焙 store 的生效头。它没有规定插件可以如何对待拿到的凭证，而 `qoder-cli-models` 只读了 `credential?.key`。

core 只有在 provider 的凭证链**多于一条**时才会把 `credential` 传给 `ChatPluginProvider.createCompletion`：`pipeline/credential-selection.ts` 把单成员链退化成无前缀路径（`reason: 'single-credential'`），于是 `providers/registry.ts` 调用执行器时 `credential === undefined`。对双门插件来说，这恰好就是「运营者只存放了一条 key」的情形，而插件随后掉回了自己那扇门——只在控制台授权的 provider 在推理时答 `401 not logged in on this machine`，而拉取与探活（各自显式携带 `opts.apiKey` / `ctx.key`）却正常。三个面读三条不同通道，让这个故障看起来像登录坏了，而不是凭证被丢了。

规则：接受存放凭证的插件必须按 `credential?.key ?? config.apiKey` 解析 key，其中 `config.apiKey` 是 boot 烘焙的链头（head === 烘焙 key 这条不变量让它就是同一个 key）。**空**的烘焙 key 是有意义的——它是插件「用自己那扇门」的信号——所以兜底必须把 `''` 当作「没有 OCR 凭证」而不是凭证。`qoder-models` 与 `workbuddy-models` 本来就是这样读的（`credential?.key ?? this.config.apiKey`）；`qoder-cli-models` 现在也一样，并钉在 `plugins/qoder-cli-models/tests/credential-fallback.test.ts`。

为什么不在 core 侧改：让 core 对单成员链也传凭证，会为 pre-P3 退化规则从未设想的情形创建模型×凭据熔断器（`credential-selection.ts` 明确写着无前缀路径与旧行为逐字节一致）。插件侧兜底让单凭证 provider 继续走那条路径，同时仍然尊重它存放的 key。

> 已被取代（2026-12-30）：ADR-0004 §9 移除了单成员退化。现在所有带凭证链的 provider 都会选择并传入真实凭证；空串哨兵元组只保留给无链 provider。上面的插件规则仍然有效——`credential?.key ?? config.apiKey` 仍是插件侧契约。

## 修订——本机登录是一条值为「无授权负载」的凭证行（2026-11-30）

同时声明 `none` 与 `key` 的插件有两扇门，但同一时刻只能开一扇。插件把**非空凭证**读作「用这个 key」，所以运营者一存 key，插件自己的登录就再也够不着——唯一的路是删光所有凭证。

修法是一个**存储值**：`MACHINE_LOGIN_VALUE = 'ocr:machine'`。它是一条普通的凭证**行**，含义是「不给 CLI 任何授权负载」，因此插件把它映射到借用的本机登录，而不是 API key。这就是执行线上的全部差异：daemon、它的缓存键、链、会话扩散以及所有凭证路由都不变。

**存成一行**、而不是合成一个视图，正是让系统其余部分保持很小的原因：这一行在凭证列表里可见，可以通过与普通 key 完全相同的路由置顶、禁用、改名和**删除**，所以运营者永远有逃生口。另两种设计都因这一点被否掉：boot 注入的链成员没有行可管；控制台合成的行要自带 id、要给四个路由写拒绝、还要在前端过滤按钮。

三处会把该标记误当密钥，漏掉任何一处都是**静默** bug：

- **同步**（`credentials/sync.ts`）取链头推进客户端 `auth.json`；把 `ocr:machine` 当 API key 交出去，客户端每个请求都会失败且毫无提示。链头选择跳过标记，这类 provider 就是没有可分享的凭证。
- **额度**（`quota/prober.ts#credentialsOf` 与 `routes/console.ts#buildProviderCredentialQuotaRows`——两条独立路径）早已把该账号建模为 `cli-login` 凭据（ADR-0009）。标记是**同一个账号**，所以两处都跳过它：否则一份预算画出两行，探活还会把标记当 token 发出去。
- **展示**（`toMeta`）：该行置 `machineLogin: true` 并省略 `maskedKey`，控制台因此显示「本机登录」，而不是渲染 `ocr:••••hine` 并在一个非密钥上提供「复制密钥」。

探活路径同样跳过标记（那是一次注定 401 的尝试），除非运营者**指名**该行——那时按空 key 探活，也就是本机门。

store 只接受这一个非密钥值（`connectKey`），其它空 key 仍被拒绝。`connect-local` 在成功时记录该行，且尽力而为：拒绝它的 sink（opencode v2）不改变已经成功的连接。

测试：`backend/tests/credentials/machine-login-marker.test.ts` 钉住精确词汇、store 的豁免与标签、与真 key 的共存，以及该行完全可管理（激活 / 改名 / 删除）。

## 修订——浏览器授权用厂商账号名初始化新凭证行（2026-12-02）

浏览器登录会建一条普通凭证行，但它此前唯一的可见身份是掩码 key：在操作者改名之前，控制台一直显示「未命名」。负责授权的插件本来就知道登录的是哪个账号，因此 web-login 的 `poll`/`submit` 结果现在可以带一个可选的 `label`（插件契约见 `backend/src/plugins/types.ts`）。core 把它交给 `connectKeyIdempotent`，只作为**新建**行的初始名称。

归属规则不变：名称在创建之后仍归操作者所有。同一份 key 已存在时（去重命中）保留该行现有名称——包括操作者主动清空后的「无名称」；「本机登录」行的固定名称永远不会成为候选，因为它的值是标记而不是登录令牌。插件给的值只是建议：core 会像改名路由一样 trim，并套用同样的 80 字符上限；读取账号资料失败也不会让授权失败，只是这一行保持未命名。

`qoder-cli` 插件从厂商的 `/api/v1/userinfo` 读取名称：`name` 是显示名，缺失时退回 `email`；`id` / `username` 是机器标识，绝不当作名称使用。

## 修订——内联 Key 写入面完全废除（2026-12-23）

defs 文件的 key 槽此前处于半死状态：控制台 CREATE 路由早已拒绝显式 `apiKeyInline`（`api_key_inline_forbidden`），但表单仍展示该开关，UPDATE 路由仍沿用文件里已有的字面量（在这类 provider 上新填的 key 会被写进文件），客户端导入适配器也仍为字面量开绿灯。现在整条链路拆除：

- **写侧拒绝新字面量。** `buildV2ProviderNode` 不再有 opt-in 字段（`ProviderDefInput.apiKeyInline` 已删除）：把字面量 `apiKey` 交给 defs 写入器即被拒绝，绝不落盘。除凭据库外唯一被接受的形式是整串 `{env:VAR}` 值——它翻译成 `env:["VAR"]`（环境变量引用，文件不含任何密钥材料）。控制台路由按值分派（`isEnvVarKeyRef`）：字面量进 bound store，env 引用更新 def；旧客户端仍发送 `apiKeyInline` 标志时按同样的 store 路由处理（标志被忽略而非拒绝——已没有可拒绝进入的内联模式）。
- **读侧容忍不变。** 文件里已存在的字面量在更新与客户端导入时继续经 options 透传携带——形状迁移绝不能弄丢可用配置——boot 也继续认它（Decision 1 的读侧不动）。没有任何表面能再产出新字面量，存量只会减少。
- **请求的 `options` 只是设置，不是凭据通道。** 控制台 create 路由会剥掉请求体里的 `options.apiKey`；它唯一会携带的驻留字面量是既有节点上已有的那个，且仅在请求体对 key 什么都没说时（`apiKey` 为空、`env` 缺省）。这次携带在内部经 options 透传重新注入，因此请求既不能绕过废除注入新的内联字面量，也不能覆盖驻留值。update 提供新 key 时，被替换节点上的旧 `options.apiKey` 会被清除。
- **控制台。** 表单的内联开关与其提示文案移除；key 字段写明新契约：字面量 → 凭据库，`{env:VAR}` → 环境变量引用。provider 卡片的「内联」徽标改为「文件内 Key」——表示 key 槽在 defs 文件而非凭据库。

测试：`user-config-opencode-v2-write`（字面量拒绝、opt-in 已废、透传携带）、`user-config`（env 引用落地）、`credentials-console-routes`（create：字面量入 store 且忽略残留标志；`{env:VAR}` 落 env 引用且不写 store；update：key 入 store）。

## 修订 —— 自定义 provider 创建必须带上「可路由」与「可见」这两项事实（2026-12-23）

症状：控制台「新增自定义 Provider」回答 ✓，随后该 provider 哪里都不出现。没有凭据的 defs 节点会被 boot 以 `no_credential` 排除（`providers/boot-direct.ts`），控制台也没有它的行：已连接页列出的是「有凭据」的 provider（`auth.connected`），而连接目录刻意丢弃纯 defs 文件行——它是发现面，不是运维自配中转的镜像。于是一次无 Key 的创建产下了一条既不路由、也不显示、更无法在 UI 里删除的记录。

决定：在拥有该判定的层面于准入处拒绝。

- `POST /api/admin/providers` 要求非空 `baseURL` 且有密钥材料（`400`，与 `connect` 路由已有的 `apiKey is required` 同形）。密钥材料指字面量（→ 绑定的凭据库）或整串 `{env:VAR}` 值（→ defs 的环境变量引用）——**也包括网关已经为该 id 持有的材料**：这道判定会去查绑定的凭据库，以及既有节点里已带的字面量，因为 boot 取的是 `inlineKey || storeCreds[0]?.key || resolved?.key`，而凭据在没有 `purgeAuth` 时不会随 defs 删除而消失。三处皆无才不创建，因此也不涉及回滚路径。只读请求体的判定会拒掉一个本来就能路由的 provider——比它自己引用的那条排除规则更严。
- 唯一的例外就是 boot 已经在用的那个谓词（`pluginRunsCredentialless`）：当 PRIMARY 协议对应的 model-service 插件在 auth 方法里声明了 `none`，该 provider 无需 OCR 凭据即可路由，defs 本身就是连接。
- 这个答案以数据抵达 UI，绝不再建一份前端清单：`providers/vocabulary.ts` 的行带上 `credentialless`，来源是既有的插件宿主提交点——`claimPluginWires(wires, loginlessWires)`。第二个参数在同一次调用里整体替换，并且会按第一个参数过滤，所以 login-less 视图不可能描述出与已声明线路不同的注册表。
- 控制台：Key 字段标记为必填，并按同一规则在本地拦下创建——两个轴都算（PRIMARY 协议要不要密钥、该 id 是否已持有凭据）：绝不发出服务器必拒的请求，也绝不在服务器会接受处设卡。提示只说当前成立的那个理由，所以 login-less 文案与「已绑定凭据」文案是两条串，不是一条。

测试：`providers/vocabulary`（标志随声明落地、不在已声明集合内的 login-less 线路一并丢弃、core 行为 false）、`providers/provider-def-opencode-v2-write-routes`（无 Key 创建被拒且不落节点、缺 `baseURL` 被拒、login-less 协议创建放行、绑定库里已有该 id 的凭据时创建放行）、`opencode/provider-logos`（夹具带上 Key）、`frontend/src/pages/ProvidersPage.test.tsx`（无 Key 创建在发请求前被拦下；`credentialless` 词表行会解除该要求；该 id 已绑定凭据同样解除）。
