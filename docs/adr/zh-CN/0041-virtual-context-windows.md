# ADR-0041：虚拟模型上下文窗口——一张声明表，所有表面严格遵行

## 状态

已实现 — 2026-12-02。

管辖：`backend/src/providers/virtual-meta.ts`（`VIRTUAL_CONTEXT_WINDOWS`、
`AUTO_CONTEXT_WINDOW`、`virtualContextWindow`、`envelopeOf`）、
`backend/src/providers/tier-auto-policy.ts`（`AUTO_PLUS_MIN_CONTEXT`、
`AUTO_PRO_MIN_CONTEXT`、`AUTO_ULTRA_MIN_CONTEXT`）、
`backend/src/surfaces/gateway-catalog.ts`（`virtualCapabilities`）、
`backend/src/server.ts`（`/v1/models` 的 `metadata.limit.context`、
`/v1/catalog.json`）、`backend/src/plugins/types.ts`
（`ClientAdapterHost.catalog?()`）、`backend/src/plugins/host.ts`
（`buildClientAdapterHostSdk`），以及消费方
`plugins/cursor-gateway/common/catalog.ts`、`plugins/qoder-gateway`
（`catalogForConfig`）、`plugins/jetbrains-gateway`（`junie.ts` 的 profile /
`adapter.ts` 的 setup 与刷新）。

## 背景

五个虚拟行（`auto` 与 `lite` / `plus` / `pro` / `ultra` 阶梯）没有自己的上游
模型，所有发布其能力的表面都必须推导一个窗口。本 ADR 之前规则是"安全最小"：
对当前成员集返回的 catalog 记录取 `Math.min(...contexts)`。对 combo 这是诚实的
（任一成员溢出都会让请求失败），但对 tier 别名是错的：

1. **阶梯是属性，不是成员统计量。** `ultra` 意味着"最大上下文池"；因为恰好
   有一个 200K 成员就把 `ultra` 声明成 200K，等于把阶梯变成谎言，而且下一次
   catalog 同步会无代码变更、无操作地悄悄改写已发布的契约。
2. **这个数字是给客户端选择器用的，不是路由器用的。** 路由器按请求钳制；
   该数字是厂商客户端计算压缩预算的依据。Cursor 的转换器硬编码 200K 回退，
   没有声明能力的虚拟行会把 1M 上下文的池在 200K 处提前压缩——已实测的缺陷，
   通过发布真实事实修复。
3. **最小流派生出各表面的漂移。** `/v1/models`、`/v1/catalog.json` 与宿主
   `GatewayCatalog.capabilities` 都在重新推导 envelope；任何自带回退的表面都会
   给同一个 id 发布不同的窗口。

## 决定

### 表（单一来源）

| 虚拟行 | 声明的上下文窗口 |
|---|---|
| `lite` | 128 000 |
| `plus` | 200 000 |
| `pro` | 400 000 |
| `ultra` | 1 000 000 |
| `auto` | 200 000——`plus` 阶梯，直接由表声明 |

`backend/src/providers/virtual-meta.ts` 中的 `VIRTUAL_CONTEXT_WINDOWS` 是唯一
声明。`AUTO_CONTEXT_WINDOW` 由它派生（`VIRTUAL_CONTEXT_WINDOWS.plus`），绝不
再手写第二个字面量。`virtualContextWindow(alias)` 是所有生产表面使用的查表；
任何表面都不得重新声明数字。

### `auto` 与 cost 模式 lite 溢出

`auto` 的默认 smart 路径服务 `plus`，judge 只会向上提升，因此声明窗口取
`plus` 阶梯（200K）。cost 模式仍将 `auto` 钉到 `lite`，避免简单请求被过度
收费；当 `auto`/cost 的 lite 先行请求装不下某个 lite 候选时，网关升级到有界
的升级目标（受 `COST_MODE_TIER_CEILING` 限制的 `plus`），而不是在 200K 声明
下提供 128K 窗口。升档只作用于 auto 的 lite 先行路径（`allowEscalate`）：
显式具体模型、客户端 `forceTier`、`costEscalation: 'never'`，或已生效的梯队
指令（钉住，或确实移动了梯队的步进）永不被替换（ADR-0011 §5 优先级）。梯队
指令还会在当轮抑制 lite 先行的 Schema 校验级联（5A/5B）与跨梯队能力搜寻。
网关先尝试压缩；已知窗口（或网关上下文预算）装不下，或流提交前上游返回
上下文窗口拒绝时，该 lite 候选记为结构跳过，由升级尾部服务。升级尾部与 5B
级联池同步梯队池的健康回退：当升级梯队的所有模型都处于熔断打开状态时，完整
池仍进入候选链，由候选池的末位强制尝试规则继续尝试升级梯队，而不是静默放弃
升级。显式钉扎保持自己的梯队/窗口契约。

### 四条规则

1. **tier 别名与 `auto` 发布"声明窗口"；combo 保持成员间的安全最小值。**
   `tierAliasEnvelope` 把声明窗口传给 `envelopeOf`，后者优先于成员最小值。
   `comboEnvelope` 不变：combo 的成员集是跨任意 id 的路由承诺，成员溢出真的会
   让请求失败，所以它的窗口是交集的最小值。一个**没有任何可用成员**的阶梯仍然
   发布其声明窗口：所有表面都无条件列出虚拟行，窗口属于阶梯本身——若空行的窗口
   消失，成员一加入契约就会变。
2. **窗口是契约，绝不是截断承诺。** 声明窗口是客户端计算尺寸的依据，不是
   "每个成员都能服务它"的断言，也绝不用截断请求或伪造 `400` 来强制执行。
   某阶梯最小成员的窗口低于该阶梯声明窗口，属于**操作者配置错误**，由控制台
   保存前的梯队检查（`POST /api/admin/tiers/check`，警告类型
   `windowBelowRung`，带成员 id、实际窗口与阶梯声明窗口）提示出来；网关仍照旧
   按请求路由与钳制，且该警告只是提示——从不阻止保存。
3. **每个能力表面都读 envelope，没有表面重新推导。** 一个派生事实供给所有
   发布者：`/v1/models`（`metadata.limit.context`）、`/v1/catalog.json`、
   宿主 `GatewayCatalog.capabilities`（`virtualCapabilities(env)`），以及所有
   经 `host.catalog()` 的 gateway 插件。客户端适配器钩子内部需要窗口的
   （jetbrains Junie profile 每个文件只存一个 `maxContextLength`），通过新增的
   **可选** `ClientAdapterHost.catalog?()` 缝读取同一快照——这是增量缝，
   `PLUGIN_ENGINE_VERSION` 不变，旧网关上的钩子回退到包内默认值。
4. **thinking 阶梯不属于本表。** 虚拟行沿用既有"有成员 → 发布完整阶梯、按请求
   钳制"（`virtualCapabilities`），因为网关会钳制并经 `X-OCR-Thinking-*`
   上报实际服务级别。窗口与 effort 是两类事实，各自演进。

### 各插件适用性

| 包 | 窗口表面 | 本 ADR 下的行为 |
|---|---|---|
| `cursor-gateway` | catalog 投影：`context_token_limit` = 200K 默认档，`context_token_limit_for_max_mode` = 声明上限，`auto_context_max_tokens` = 上限 | 声明窗口高于 200K 且模型有 max 档位时，按厂商双轴词表发布：一对上下限 + `context` 枚举（`200k`…`1m`，大档标记 `increases_model_cost`），并按（窗口 × 档位）为每一行 `variants[]` 发一行——大档行 `is_max_mode`，预选行同时标两个模式的默认。每行都携带**全部**已声明参数的值（预选行的 `thinking_level` 是合成值 `default`，网关读取时丢弃）：客户端匹配前会把缺失参数补齐为第一个枚举值，漏参数的行走不到匹配、点击会弹回默认行（1M 窗口选不中正是此因）。200K 及以下、或无 max 档位时保持单一真实窗口、不发选择器。 |
| `qoder-gateway` | catalog 投影：`max_input_tokens` = 声明上限，`context_config` = 厂商窗口阶梯 | 消费 envelope。`context_config` 镜像厂商的产品策略：即使 1M 模型也以 200K 为**默认**档，上限够用时加 400K / 1M，真实上限是顶档，200K 及以下的模型只给一档。上限四舍五入后与某档标签撞名时，该档改用原始 token 数作键，绝不静默覆盖真档。 |
| `jetbrains-gateway` | Junie profile 文件：每个 profile 一个 `maxContextLength` | `JunieModelEntry.maxContextLength` 携带每个 id 的声明窗口；`buildJunieProfiles` 解析顺序：操作者 `junieMaxContextLength`（强制单一值）→ entry 窗口 → `128 000` 回退。setup 与模型表面刷新读取 `host.catalog?.()`。 |
| `antigravity-gateway` | 无——纯重标别名；已安装客户端解析编译期 id/枚举表，其 256K/512K/900K 选择器是硬编码 UI，从不上线 | 不适用——无可发布。 |
| `opencode` 客户端同步 | 物化 def 中没有窗口字段 | 不适用。 |

## 后果

- 一张表一次性改变所有表面；新增或调整阶梯只需改 `virtual-meta.ts` 加测试，
  而不是横扫所有生产者。
- 虚拟行发布的窗口不再随成员集波动，客户端的压缩预算在 catalog 同步之间稳定。
- 声明窗口可能高估当前成员集能服务的量。这是有意接受的（规则 2）：阶梯是路由
  承诺，按请求钳制是安全网，弱成员是要暴露的操作者配置错误，不是用来掩盖的
  数字。
- `auto` 发布 200K 的同时，cost 模式仍让小请求留在 lite；超窗的 lite 尝试会
  记为结构跳过并转到升级尾部，trace 报告实际服务的模型与阶梯。
- 控制台客户端 setup 的上下文窗口选项取 lite/plus/ultra 声明值（128K =
  128000、200K、1M），来自 `VIRTUAL_CONTEXT_WINDOWS` 的前端镜像，而不是重写
  的二进制字面量；未选择时的客户端覆盖默认值取 plus 档（200K），与 `auto`
  对齐，使控制台未改动的选择器不会超过声明契约；此前保存的 256K 默认值
  （262144）在读取与自动同步重放时会归一为该默认值。虚拟别名即使没有实时 registry
  （独立 CLI）也解析其声明窗口；Claude 的 fleet 提示在显式配置 auto 槽位时
  会把 `auto` 的声明窗口计入最小值，并把更大的显式提示钳到该 200K。
- 200K **默认档**是客户端产品策略，不是网关事实：`cursor-gateway` 与
  `qoder-gateway` 都把它作为普通模式窗口发布，因为厂商自己的目录就是这么做的
  （Cursor 的 grok-4.7：256K 普通 / 500K Max；Qoder：1M 模型默认仍是 200K）。
  声明窗口始终搭载在 max 模式 / 真实上限字段上，客户端可以自行调高，网关仍按
  请求钳制。

## 被否决的替代方案

- **逐池交集。** 让每个阶梯都与其最差成员一样小；往 `ultra` 加一个小模型就会
  悄悄减半已发布窗口。否决：这正是本表要消除的漂移。
- **阶梯继续用安全最小（现状）。** 如背景所述否决。
- **第二张逐表面常量表。** 被单一来源规则否决；漂移孪生今天相同，下次编辑后
  分叉。
- **每个客户端自设默认值。** 否决：客户端无法知道池；网关知道。

## 回归面

- `backend/tests/providers/virtual-context-windows.test.ts` —— `auto` /
  `lite` / `plus` / `pro` / `ultra` 的 envelope 窗口（声明值）与 combo（安全
  最小值）。
- `backend/tests/pipeline/context-escalation.test.ts` —— cost 模式下 auto 对
  可容纳请求留在 lite，对网关/上游上下文溢出升到 plus；不替换显式模型、裸
  `lite`、`forceTier`、`costEscalation: 'never'` 与已生效梯队指令（钉住及
  移动后的步进，smart 与 cost）；梯队指令后的 Schema 级联与能力升档被抑制；
  熔断打开的升级目标仍被末位强制尝试（直接尾部与 5B 级联）。
- `backend/tests/surfaces/gateway-catalog.test.ts` —— 虚拟能力发布声明的
  `contextWindow`（`pro` 行报 400K，而不是成员的 1M）。
- `backend/tests/opencode/jetbrains-junie.test.ts` —— 逐 entry 的
  `maxContextLength`；操作者覆盖优先；缺失时回退。
- `backend/tests/routes/tiers-check-window.test.ts` —— `windowBelowRung`
  提示：低于阶梯的成员被报告，等于或高于的不报，无 catalog 窗口的成员视为
  "未声明"（不产生警告）。
- `plugins/cursor-gateway/tests/catalog.test.ts` —— 双窗口规则（`200K` + 声明
  上限成对出现、`context` 枚举、按（窗口 × 档位）展开的 variant 行，且仅当上限
  高于 200K 且阶梯含 `max` 时出现；每个 variant 都携带全部已声明参数 id 的值）；
  测试夹具无需引用表常量。
- `plugins/qoder-gateway/tests/catalog.test.ts` —— `context_config` 阶梯
  （1M 模型默认仍是 200K、真实上限为顶档、200K 及以下只给一档、以及上限四舍
  五入撞上档位标签时改用原始 token 数作键而不覆盖真档）。
