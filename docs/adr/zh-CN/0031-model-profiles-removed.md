# ADR-0031 — 移除模型方案机制：直接行 + 智能分配即全部

- **状态:** 已实施
- **日期:** 2026-11-15
- **取代:** 模型方案的全部表面（config `routing.modelProfiles`、控制台 `/model-profiles` 页、客户端方案挂接及其回写）
- **关联:** [ADR-0003](../0003-model-addressing-and-tier-membership.md)（模型编址——方案从不参与路由）、[ADR-0016](../0016-config-schema-evolution.md)（v1→v2 迁移）、[ADR-0026](../0026-mitm-canonical-seam.md)（先例：删除而非废弃）

## 背景

模型方案是一张 config 里的「槽位 → modelRef」命名表。客户端挂接一个方案后，把各 agent/subagent 绑定到槽位键，一次应用即把解析出的 modelRef 写入客户端自身配置；之后保存方案会重新解析并回写所有已关联槽位的行（write-through），手动 pin 的行不受影响。方案从不参与路由——网关在请求时从不解析方案 id。

线上数据一锤定音：所有观察到的部署里 `modelProfiles` 都是 `[]`，没有任何客户端挂接过方案（`profileMemory` 全是 `profile: ""`、`bindings: {}`）。与此同时，真正承载工作流的两条路持续在用：

- **tier 别名**（`auto/lite/plus/pro/ultra`）已经表达"这个角色用智能路由"，零配置；
- **客户端页行编辑**（直接的每 agent 模型引用，含原生 pin）加**智能分配**（一次 decider 调用给每个角色挑模型）完整覆盖显式指派。

方案唯一不可替代的是跨客户端批量换绑——改一处表、所有挂接客户端的关联行跟着变。这个价值在单运营者本地网关上从未兑现，而概念成本是实打实的：槽位、绑定、`slot:` 链接标签、回写/手动 pin/继承三种行状态、一个专属控制台页，以及每个客户端适配器和 setup 载荷校验路径里多出的一条方案分支。

## 决策

### 1. 删除，而非废弃

沿 ADR-0026 先例，整体移除。以下内容**不再存在**：

- config：`ModelProfileConfig`、`RouterConfig.modelProfiles`、`modelProfiles` 注释条目、`routing.modelProfiles` 布局行；
- console 路由：setup 载荷的 `profile` 字段及其槽位解析/校验分支、`refreshClientProfileBindings` 与两处 config 保存回写调用点；
- 客户端适配器：`ModelProfileBinding`、`ClientHookStatus.profile`、`ClientAdapter.refreshProfileBindings`、opencode/pi/omp 的 sidecar 方案 echo、方案解除挂接的清扫；
- sidecar：pi 的 `models.json.ocr-meta.json` 与 omp 的 `models.yml.ocr-meta.json` 只承载该 echo，因此仅作为遗留物存在——teardown 时删除，不再读不再写。opencode 的 `opencode.jsonc.ocr-meta.json` 保留其既有职责（记忆原默认模型）；已废弃的 `profile` 键在每次写入时剥除，旧 sidecar 随之收敛干净；
- 前端：`ModelProfilesPage`、`/model-profiles` 路由与导航项、agent 行表 / `ClientsPage` / `SmartAssignDialog` 里的方案选择器与 `slot:` 链接标签词汇（方案模式候选路径——decider 现在始终直接指派网关模型引用）、`getModelProfiles` / `saveModelProfiles`、八个语言包命名空间。

链接表本身**保留**：客户端页的每 agent/每角色模型指派是幸存功能，行状态只剩两种——网关模型引用，或留空（继承默认）。`linksOn` 与表单记忆（`clientProfileMemory`）职责不变，仅摘除已废弃的 `profile`/`bindings` 字段。

### 2. Schema v2：链只追加，键直接消失

`SCHEMA_VERSION` 从 1 升到 2，新增冻结的 `migrations/v1-to-v2.ts`：

- 丢弃 `routing.modelProfiles`，并从 `SECTION_MOVES_V2` 中删除该布局行（由 `SECTION_MOVES_V1` 过滤派生——冻结的 v1 表仍是唯一事实源），废弃键永远不会再持久化；
- 从每条 `routing.profileMemory` 条目中剥离方案簿记（`profile`/`bindings`）；仍然有效的表单记忆字段原样保留；
- 该步骤只在 `routing` 组已存在时才触碰它——junk 输入仍迁移到同样的最小骨架。

冻结的 `v0-to-v1.ts` 继续描述 v1 格式（历史上确实有该 section），通过本地 `LegacyModelProfileConfig` 声明实现——不为它复活已删除的 config 类型。

### 3. 什么没有被移除

- `clientProfileMemory` 保留其 config 键名：改活键名要付一次迁移的代价，却买不到任何东西——条目文档现在写清它是什么（每客户端控制台表单记忆），而不是它曾经装过什么。
- `harness/` 侧的 `profile` 词汇（DSH 插件档案）是无关机制，原样不动。
- 智能分配保留 `{ id, note }` 候选形状；`note` 现在就是普通调用方上下文。

## 后果

- setup 载荷收敛到唯一的 agent 绑定来源（`agentModels`），控制台行表丢掉三态语义——routing 组的认知面积减少一个概念（方案）、一个页面、一个链接标签命名空间。
- 跨客户端模型变更现在需要 N 次显式 setup（或逐客户端重跑智能分配）。如果多客户端批量换绑将来成为真实工作流，它应该以"从客户端页草稿派生的预设"形态回归，而不是平行的槽位表机制。
- **修订（follow 目录自动同步）：** `clientProfileMemory.modelMode=follow` 的已挂接客户端，以及 `modelListMode=follow` 的网关插件，在 Key 的 `modelAccess` 变更或直播模型池重建时，由事件驱动的 N 次 setup 服务（`cli/clients/follow-catalog-sync.ts`）重写（`enabled` / 过期 / 删除只影响鉴权，不重写目录）。默认开启（`client.autoResyncFollowCatalogs`）；正在运行的客户端进入 pending（自动路径不带 `acknowledgeRunning`）。**不做后台自动重试**——未结清的 issue 等控制台手动 retry（可带 `acknowledgeRunning`）或下一次 key/池事件；轮询 `ide_running` 会在操作员不知情时写盘，硬失败也不会靠等待自愈。这**不是**方案表或 `refreshProfileBindings` 的复活——索引仍是既有表单记忆 / 插件配置，每个目标仍是一次 setup 或一次插件配置写入。Follow 元数据解析是严格的：目录不可用会让本次同步失败，不重写、不打指纹；网关能力投影失败直接抛出；插件配置写入告警与适配器 `modelMetadataIds()` 失败在刷新或打指纹之前记为失败。
- **修订（模型元数据刷新）：** 直播模型池重建也会刷新所有已记录 `clientProfileMemory` 的控制台可挂接配置客户端（default / custom / follow）：按记录原样重放模型列表，并写入当前模型元数据；元数据纳入同步指纹（含网关 follow 插件；default/custom 网关还会通过适配器的 `refreshModelSurface` 刷新其自有模型列表、默认档位块与 `modelMappings` 目标的元数据，不改写插件配置也不执行 Setup），因此模型 ID 未变、仅元数据变化时仍会重写。客户端指纹覆盖每个 id 实际物化的 `ClientModelMeta` —— 名称、`toolCall`、`contextWindow` / `maxTokens`、`cost`、`input` / `imageInput`、推理 picker 可用性与 pi `thinkingLevelMap` —— 再加上 id、列表、Key 映射与隐式 `auto`；网关指纹额外包含投影后的能力记录（`contextWindow`、`maxOutputTokens`、`vision`、`thinking`、`supportedEfforts`、`variants`、`defaultEffort`）、名称/标签与变体暴露，且关联网关适配器的 `modelMetadataIds()` 加入，使选择之外实际物化的 ID 不会静默漂移。BrowserKitten 在手动与 follow 两种模式下都选择退出元数据（`modelMetadataSync=false`，其桥接文件不携带目录元数据），但其 id/列表/Key 指纹仍跟踪桥接表面。运行中的客户端仍进入 pending；手动 setup 总会重新应用当前元数据和 Key 模型权限，且仅保存控制台表单记忆不会调度模型池重建。
- **修订（元数据刷新完备性）：** 变体配置条目继承基模型的显示元数据（名称、限制、模态、工具标志、价格），同时仍声明 `reasoning: false`；`attachment: true` 与图像模态一样视为图像输入；仅目录命中的条目携带目录价格；无目录行的本地注册回退到 `contextWindow` / `maxOutputTokens` / `modalities`；缺少 main 槽位时把隐式 `auto` 纳入指纹；网关指纹包含投影后的目录能力、标签与变体暴露（不只 ID/元数据），且关联网关适配器的 `modelMetadataIds()` 加入网关指纹，使选择之外实际写出的 ID 不会静默漂移。事实通过一个注册项优先解析器统一解析，客户端元数据、`/v1/models`、`/v1/catalog.json` 与网关能力共用：显式的正注册限额、模态、工具/结构化输出/温度标志与价格覆盖目录回退值；显式注册输入压制目录 `attachment`；目录 `reasoning:false` 保持 false；始终思考的注册项会从目录选项中剔除 `none`/toggle，并用其解析阶梯覆盖选项表；虚拟包络并集媒体/工具/结构化输出标志，温度保守，价格/名称取领衔成员，而启动 provider def 根据 `attachment` 增加或否认图像输入，并在目录缺失时回退到 def 限额、标志与级别阶梯。网关目录投影以目录事实版本号失效并在刷新前等待重建成功；目录来源失败或投影过期会让 `ensureFresh()` 拒绝，元数据刷新告警或失败且不重写客户端表面，并跳过网关 `onConfigChange`，因此不会物化过期的能力或模型表面。额外完备性契约：catalog `reasoning:false` 在启动/provider def 构造与所有解析器中都具有权威性（不会复活旧 def 阶梯）；catalog `attachment:true` 在注册项未显式声明输入时提供图像输入；变体除数组外还接受键控记录声明（`{ fast: { reasoningEffort: 'low' } }` 或嵌套 `settings`），withheld 模型记录按两种形状枚举 `variantIds`；虚拟引用解析直播 combo 成员，已死/禁用/空的 combo 从 `/v1/models` 与网关目录中省略、直接查找回答 404 且在 API Key 的 combo 视图中被拒绝，客户端元数据中的空虚拟引用不做推理声称且仅保留任何声明窗口，非空引用保留宽松阶梯，虚拟展示名跟随首个直播成员；目录聚合通过共享复制助手继承缺失事实且不做引用别名，并清理空的 cost/limit 账本，目录事实签名覆盖 provider 的 `api`/`baseURL`/`protocols` 与 model 的 `interleaved`；控制台模型新增/更新把 `capabilities`、`limit.input`、`reasoningDisableable`、`attachment`、`structured_output`、`interleaved` 与 `defaultEffort` 声明持久化进 provider def；档位 membership-mode 变更会以 fail-open 方式刷新直播 direct pool，使 tier 策略与元数据无需重启即保持一致。
- 活配置的升级在启动时发生（ADR-0016 链）；旧构建加载 v1 文件会得到一次性版本警告，符合严格读取契约。
