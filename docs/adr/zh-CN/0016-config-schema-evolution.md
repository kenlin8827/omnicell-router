# ADR-0016：Config Schema 演进 —— 版本化分组磁盘格式

日期：2026-10-28（2026-12-25、2026-12-29 修订）
状态：已接受
治理对象：`backend/src/config/schema.ts`、`backend/src/config/migrations/*`、
`backend/src/config/index.ts` 的 config 读写路径、`backend/src/index.ts` 的启动升级。

## 背景

config.yaml 顶层膨胀到约 33 个扁平段且无语义分组：`fallback` 与 `retry.failover` 同属执行层恢复机制却处在不同深度；`proxy` 与 `forwardProxy` 不说明各自朝向；磁盘格式演进只能靠加载时的键名嗅探，每个未来 schema 变更都要重新回答"怎么识别旧文件"。

## 决策

### 1. 磁盘格式版本化 + 分组；运行时保持扁平

config.yaml 以 `schemaVersion` 为首键，所有段归入且只归入六个语义组——每段唯一归属、无杂物抽屉：

| 组 | 含义 | 段 |
|---|---|---|
| `client` | 客户端接入面——请求怎么进来 | `port`、`host`、`webAuth`、`apiKeys`、`rateLimit`、`forwardProxy` |
| `protocol` | 协议面——网关对外说哪种协议 | `systemone`、`responses` |
| `routing` | 流量编排面——请求路由到哪个模型 | `strategy`、`tiers`、`classifier`、`session`、`directives`、`routeEntries`、`combos`、`modelProfiles`、`profileMemory` |
| `upstream` | 上游连接面——怎么打到上游 | `proxy`、`credentials`、`streaming`、`compression` |
| `resilience` | 韧性恢复面——失败怎么救 | `circuitBreaker`、`retry`（`inplace` / `failover` / `escalation`） |
| `ops` | 运维观测面——观测、数据源、内部设施 | `requestCapture`、`tracePersist`、`logging`、`catalog`、`quota`、`quotaProbes`、`opencode`、`defaultModels` |

上表是本文确定时的 v1 分组。schema v2（ADR-0031）已移除 `routing.modelProfiles`。schema v3（ADR-0008 §1）把单一的 `upstream.streaming.enabled` 标志拆成两个姿态轴 `streaming.client.mode` / `streaming.upstream.mode`；`upstream.streaming` 这一节本身没有搬家，因此 `SECTION_MOVES_V3` 逐字等于 v2 表。schema v4 把控制台表单记忆值 `routing.profileMemory.*.modelMode: none` 改名为 `default`（该标签一直渲染为「Default」——不新增任何具体模型，由适配器的虚拟条目块生效）；同样没有搬家，`SECTION_MOVES_V4` 逐字等于 v3 表。schema v5（ADR-0008）落地 `client.bodyLimits`，不搬动任何节；schema v6 增加 `client.autoResyncFollowCatalogs`，同样不搬动。schema v7（ADR-0003）把旧的加权 selection 取值折叠为 `weighted_round_robin`（旧的加权随机抽取与突发式加权槽位 `round_robin` 双双退役，改为平滑加权轮询；新的等权 `round_robin` 是显式选择），且不搬动任何节。schema v8（ADR-0003）新增 `routing.combos[].models[].effortMap`——组合的每个成员可以声明自己的思考级别翻译表；该步是纯恒等变换（`migrate` 原样返回），因为嵌套键在运行时扁平/展开中本就往返无误，而凭空写入空表会破坏迁移幂等性。同样不搬动任何节，`SECTION_MOVES_V8` 逐字等于 v7 表。schema v9（ADR-0001 §2）新增 `routing.costEscalation` 磁盘行——同样是纯恒等变换（`migrate` 原样返回）：该步存在的唯一理由是布局表必须携带这一行，因为 `toDiskConfigWith` / `toRuntimeConfigWith` 只遍历白名单路径，缺行的键在读写两个方向上都会被静默丢弃（既存不下也读不回）。没有节搬家，`SECTION_MOVES_V9` 等于 v8 表加这一行。schema v10（ADR-0008 §3）**退役** `ingressProxy.requireCredential`——入站代理不再认证任何人——所以它的这一步是第一个**非恒等**步骤：从 `forwardProxy` 里删掉该键，并发出一次性告警（它的消失会把一个「每条连接都要凭据」的监听变成开放监听，因此不能当作静默收缩）。它不新增任何磁盘路径，但**重命名**了一个：`forwardProxy` 段改为 `ingressProxy`（见下方修订），所以 `SECTION_MOVES_V10` 是把 v9 表里那一行改指向后的结果。v10 时的当前布局是 `migrations/v9-to-v10.ts`。schema v11（ADR-0038）新增 `ops.sessionSnapshots`；schema v12（ADR-0048）新增顶层 `github` 段；schema v13（ADR-0001 §2b）新增 `routing.auto` 与 `routing.learning`——这三步都不搬动任何节（恒等变换，布局行就是全部变更）。schema v14（ADR-0001）用扁平的 `routing.judge` 取代 `routing.classifier.layer2`，**移动**旧的 `layer2` 块并丢弃退役的 classifier 包装。schema v15（ADR-0001 §2b）退役 `routing.auto.starter`：不搬动任何节（`SECTION_MOVES_V15` 等于 v14 表），已保存的 `starter: false` 转为 `judge.adoptThreshold: 0`。schema v16（ADR-0001 §2b）退役梯队选择学习层：删除 `routing.learning` 与 `routing.judge.priorWeight`（布局失去 `routing.learning` 一行，因此 `SECTION_MOVES_V16` 是 v15 表减该行），`data/routing.db` 不再读取。schema v17（ADR-0011）新增 `routing.effortFallback` 磁盘行——同样是恒等变换（布局行就是全部变更）。schema v18（ADR-0008 §8）退役 `protocol.responses.persist`：该步删除这个退役键（`SECTION_MOVES_V18` 是 v17 表减该行）。schema v19（ADR-0052）新增 `upstream.clientIdentity`——该步把出厂出站请求头默认值写入没有该段的文件——布局因此增加对应行，成为 `migrations/v18-to-v19.ts`。schema v20（ADR-0022）在 `dns` 键缺失时写入防泄漏的 `proxy.mihomo.dns` 默认值（已存在或只写了一半的操作者配置保持原样；嵌套键随既有的 `upstream.proxy` 行往返，布局不变）。schema v21（ADR-0062）新增 `ops.responsesChain` 与 `ops.nativeChain`。schema v22（ADR-0003）在每个梯队新增 `routing.tiers.<tier>.membershipMode`（`auto` | `manual`）：已策展成员表让所有未声明模式的梯队保持手动，仍全空的池变为自动，显式 `routing.tiers: {}` 保持手动空池；嵌套键随既有 `routing.tiers` 行往返，布局不变。schema v23（ADR-0064）新增两个能力路由策略 `routing.capabilityPinSwitch` / `routing.capabilityMediaFallback`——恒等变换，布局行就是全部变更。schema v24（ADR-0001 §4a）新增 `routing.auto.workProfile`（`auto` | `coding` | `general`）：该嵌套键随既有的 `routing.auto` 行（v13 加入）往返，因此这一步同样是纯恒等变换（`migrate` 原样返回——缺失的键必须保持缺失，迁移才幂等，默认值由 `loadConfig` 的清洗器补齐），**不新增任何布局行**：`SECTION_MOVES_V24` 逐字等于 v23 表，与 v20、v22 同理。schema v25（ADR-0008 §7）新增 `protocol.systemone.timeoutMs`——决策面**整条候选链**的预算——并记下 `protocol.systemone.defaultModel` 现在也可以写 combo 或梯队别名（面会把它展开成候选并按序拨号）。两个键都随 v1 就存在的 `['protocol.systemone', 'systemone']` 行往返，所以这又是一步纯恒等变换，**不新增布局行**：`SECTION_MOVES_V25` 逐字等于 v24 表。schema v26 退役 `retry.failover.maxAttempts`，改用 `retry.failover.windowMs`；schema v27 把断路器跳闸作用域 token `'pair'` 更名为 `'model_credential'`、`'credential'` 更名为 `'provider_credential'`（`circuitBreaker.rules.trip.*.scope`——含文件中存在的任何 `rules.byProvider.*.trip.*.scope`；分组与 pre-v1 扁平形态）。`'pair'`、`'credential'` 仅保留为只读输入别名；所有写路径都输出规范 token，降级投影映回旧名。两步都不改布局；schema v28（ADR-0022）把模型出站决策整合进 `upstream.proxy.modelRules`——该表随既有的 `upstream.proxy` 行往返，因此这一步同样不新增布局行。当前布局是 `migrations/v27-to-v28.ts`（ADR-0004 §3）。

运行时 `RouterConfig` 对象**不变、保持扁平**：消费方继续读 `config.tiers`、`config.retry`、`config.fallback`。分组只存在于磁盘 ↔ 运行时之间，由唯一一张声明式映射表（`schema.ts` 的 `SECTION_MOVES`）双向使用。

### 2. 运行时零兼容，迁移只发生在启动与保存点

- **`loadConfig` 绝不迁移**：只断言 `schemaVersion === 当前版本`；不符即走与语法损坏文件相同的宽容层（内置默认 + 一条 warn）。运行时无任何 legacy 容忍。
- **`upgradeConfigFile()` 在网关启动时运行一次**（首次 `loadConfig` 之前）：版本落后的文件被迁移并**原位重写**，升级前的字节同时留作 `.bak` 与按版本快照 `config.yaml.v<旧版本>`，变更清单 warn 一次。启动完成后磁盘文件即当前 schema。文件版本**超前**于本构建视为"退回旧安装"而非损坏：启动时恢复**本构建能读懂的最新**按版本快照（`config.yaml.v<n>`，`n <= SCHEMA_VERSION`，候选必须可解析且声明版本与文件名一致），把超前文件留作它自己版本的快照 `config.yaml.v<新版本>`（日后升级仍能取回），并 warn 说明新版本上做的改动不在恢复文件里；一版影子只丢旧 schema 无法表达的字段。没有任何可恢复快照时才启动报错（"upgrade OCR"）——旧构建无法凭空得知新 schema 的语义，绝不静默加载超前文件。
- **降级影子随每次写入刷新**：每次保存成功后（以及启动时一次），当前构建还会把当前磁盘形状经**上一版本自己的 layout 表**投影成 `config.yaml.v<SCHEMA_VERSION - 1>`（`projectDiskToPreviousVersion`）：layout 仍是前向投影而非反向迁移；迁移步骤可为已更名的 token 声明一个窄值回投影（`Migration.projectBack`；v27 为 `model_credential` → `pair`、`provider_credential` → `credential`），使旧版读取器保留操作员选择的作用域。退一个版本时恢复的是操作者**最后一次保存**的配置，而不是升级瞬间的旧字节；上一版本 layout 没有的路径进不了该文件，其值只保留在新文件与新版本快照里。当新版本字段是上一版本无法表达的内容时（非空的 `modelRules` 或端点表、URL 模式叠加 `mihomo.enabled: true`，或 v28 独占的 mihomo 字段：自定义分组、`load-balance`、规则提供方、`RULE-SET` 规则、未知规则目标、DNS 分流等），该次既不刷新也不伪造降级影子，见下方《修订（2026-12-29）—— v28 模型规则降级安全》。每个构建只为**自己的直接前任**维护影子，所以保证深度为一（发布回退正好只需要这一层）；更深的回退走更旧的快照。从直接前任升回来时，把该版本 layout 无法表达的路径从 `config.yaml.v<当前版本>`（新版本被替换时留下的文件）带回，降级/升级往返后新版本独有的设置保持原样；更深的来源不 carry（其 layout 语义不同，迁移已经选对了值）。
- **所有写路径只发当前版本**——`saveConfig`、`defaultConfigYaml()`、原始 YAML 编辑器保存（旧格式草稿迁移后落盘；超前草稿拒绝）。保存即升级，绝不按旧版本降级写回。

### 3. 每个版本一步、一份脚本文件，严格按链推进

`backend/src/config/migrations/v0-to-v1.ts`、`v1-to-v2.ts`……每份导出冻结的 `{ from, to, warn, migrate }` 步骤；`schema.ts` 的 `MIGRATIONS` 按序组装。`migrateConfig` 逐版本推进（`while cur < SCHEMA_VERSION: find(from === cur)`），**绝不跳版本**——最终骨架 = 全部步骤的叠加。

铁律：
- 已发布的迁移文件**永久冻结**；演进只追加新文件，绝不改旧文件。`backend/tests/fixtures/` 的冻结 fixture + `backend/tests/config/config-migration.test.ts` 锚定每步的变换。
- 迁移步骤是**纯形状变换**。业务钳制（垃圾 → 默认、毫秒下限）留在 `loadConfig` 的 value cleaners——信任边界校验绝不混入迁移。
- 未映射/退役键在迁移时消失（不在映射表内），绝不复活；migrateConfig 对迁移前 v0 解析中发现的退役手写面（ADR-0010）warn 一次，由启动升级显式提示而不是静默丢弃。

### 4. v0 → v1 步骤（本 ADR 的落地）

v0 = 所有 ADR-0016 之前的文件（扁平、无 `schemaVersion`）。该步骤：
1. 全部扁平段归入六组；
2. 改名 `routing.mode` → `routing.strategy`（与新组键撞名）、`clientProfileMemory` → `routing.profileMemory`（组内 `client.` 前缀冗余）、`fallback` → `resilience.retry.escalation`（重试流水线的第三级终于与兄弟同级）；
3. **整体移除 `adminApiKey`**（主密钥 + `ROUTER_API_KEY` env）：推理面只认 `client.apiKeys` 条目；程序化 admin Bearer 通道移除——webAuth 激活时 `/api/admin/*` 只接受登录会话 cookie。

`env-archive` 的脱敏名单继续守卫原始（可能为 v0 的）config 字节中的 `adminApiKey`：配置键退役了，秘密形态没有。

## 后果

- 未来 schema 变更都是增量动作：写下一份迁移文件、`SCHEMA_VERSION` +1、补冻结 fixture。加载时启发式永不回归。
- YAML 注释标注器已移除——由下方"零注释磁盘格式"修订取代：词典改由控制台动态渲染，仍按运行时路径键控，注释表与映射表不会漂移。

## 同日修订：零注释磁盘格式

原计划写入 config.yaml 的逐字段 YAML 注释**作废**。写盘注释被证明脆弱（重复标注会累积重复的头部注释），且把磁盘格式与操作者语言耦合。

新契约：**config.yaml 只承载值**——首键 `schemaVersion`，其后六组，全文零注释。zh-CN 与 en 注释词典位于 `backend/src/config/comments-zh.ts` / `comments-en.ts`（按运行时路径键控），由控制台「配置文件」页动态渲染（GET /api/admin/config/comments）：侧栏按当前界面语言显示光标所在键的文档，跟随语言切换即时生效。编辑器内还会把已收录键的注释渲染为键所在行尾的**只读幽灵文本**（CodeMirror widget decoration——绝不写进文档、绝不参与保存），超过 120 字符截断、全文见侧栏。磁盘格式永不随语言变化；保存永不重写注释；不存在重新标注端点。
- 控制台可视化页不受影响：`saveConfig` 仍收扁平运行时形状，分组是 config 模块内部的事。

## 修订——入站代理段改名为 `ingressProxy`（2026-12）

原来磁盘上的 `client.forwardProxy`（运行时键 `forwardProxy`）现在叫 `client.ingressProxy`（运行时 `ingressProxy`）。值没有任何变化；新名字说明这条监听朝哪个方向，并与出站 egress 的词汇（`egressProxyFor`，ADR-0022）配对，而两者都不越界（平面划分见 ADR-0027）。

迁移链如何吸收它，以及为什么没有插入新步骤：

- `v9-to-v10.ts` 的 `SECTION_MOVES_V10` 重写了 v1 表里的**那一行**，于是 CURRENT 布局映射到新的磁盘键。v0→v1 那张表保持冻结、仍写着 `client.forwardProxy`——重写一个已发布的步骤会改变「已经写好的文件会迁移成什么」，这正是「链只追加」规则禁止的。
- `migrationV9ToV10.migrate()` 完成搬迁（平铺的 pre-v1 写法与分组的 `client.` 写法都覆盖），并在同一趟里继续退役 `requireCredential`。它是幂等的：重跑时找不到旧键，返回原树。
- `ForwardProxyConfig` **不**保留为类型别名：`v0-to-v1.ts` 冻结的是**变换**，不是类型拼写，所以它直接用 `IngressProxyConfig` 标注那个旧磁盘键——给同一个类型留第二个名字只会造成漂移。新代码一律用 `IngressProxyConfig`。
- `schemaVersion` 没有新增步骤：版本 10 尚未发布，所以改名搭在原本为「退役 `requireCredential`」而存在的这一步上。

行业术语没有被改：散文里仍写「入站前向代理」（inbound ingress proxy，对应反向代理），`backend/src/ingress-proxy/` 也保留原名，因为它是实现模块而非契约。控制台路由则随同一个词表一起改了——`/api/admin/proxy/ingress/*`，影响面很小（两条路由、只有控制台调用），值得为「一个概念一个词」付这个代价。

## 修订（2026-12-29）—— v28 模型规则降级安全

版本 28 把模型出站规则整合进 `upstream.proxy.modelRules`（ADR-0022）。版本 27 不认识该字段，且它的模型规则数组无法表达 v28 的每一种目标或命名 URL 端点。若把新表标注为版本 27，旧版网关会静默忽略规则或改用不同的端点。因此，对非空的模型规则表或端点表，v28 不刷新也不伪造 v27 降级影子：保留任何真实存在的更早快照，并记录一条「降级可能恢复陈旧配置」的日志；若不存在可读快照，则套用既有的拒绝降级。空表且无冲突的 pre-v28 字段时，可走普通投影。同一条守卫也适用于 URL 模式叠加 `mihomo.enabled: true`：v27 不识别 `url` 这个拼写，会凭该标志推断为 mihomo 模式。该守卫同样覆盖 v27 无法表达的 mihomo 字段：自定义 `groups` 或 `mainGroupGroups`、`groupType: 'load-balance'`、`ruleProviders`、非 `PROXY` 的 `matchTarget`、`RULE-SET` 类型的规则或指向自定义分组/手动节点的规则，以及 DNS 的 `splitMode`（非 `off`）或 `directCountry`。v27 会丢弃或改写其中每一项，因此非默认值以同样的方式抑制影子。这一例外维护「不做反向迁移」的规则。运营者在降级后必须复核被恢复的配置。
