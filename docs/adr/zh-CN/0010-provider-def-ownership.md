# ADR-0010：Provider 定义归属——OCR 定义文件，opencode.jsonc 降级为物化目标

## Status

Implemented — 2026-10-20（阶段：定义库 + 一次性 jsonc 移植；CRUD/boot/视图漏斗换源；先物化后推 key 的同步 REPLACE 语义；CLI 钩子改道）。修订 ADR-0005 §2(a) 的 boot 数据源。2026-10-21 修订：手写 `config.yaml` `providers[]` 配置面退役——定义文件是连接定义的唯一事实源（见 §1）。2026-11-19 修订：catalog 的 `npm` 槽保持原名，值改为 OCR 协议 id（见下方修订案）。2026-12-25 修订：控制台管理 URL 去 opencode 化至 `/api/admin/*`（见 §6）。

## Decision

### 1. 每类工件一个真相——连接定义加入凭证的行列

Provider 的**连接定义**——id、name、npm wire 包、baseURL、headers、env 槽位、canonical/body、节点内静态模型——由 OCR 持有于 `<ocrHome>/providers.json`，GLOBAL（不按环境分账；与 `credentials.json` 同册，ADR-0007 文件约定）。这是**唯一**的用户侧连接定义配置面：早先的手写 `config.yaml` `providers[]` 一节已**退役**（注册表不再读取；config 解析器直接丢弃，原生 System One 直通支路整体退役（ADR-0008 修订；未来 Jev/Bailian 集成以普通定义文件 provider 形式接入），手写 `models[]` 配置面随之一同退役（模型在 boot 时从定义 + 目录物化；`RouterConfig.models` 仅作为运行时载体存在，由 `boot.models` 覆盖））。`opencode.jsonc` **整体退出真相链**：任何 console 路由、boot 路径、视图都不得再把它当真相读写。它是**物化目标**——opencode 同步适配器从定义文件再生的客户端工件，与密钥世界的 `opencode.db`/`auth.json` 完全同构（ADR-0006）。手改的 jsonc 定义不是任何东西的数据源；client→OCR 的定义流动只允许**只增导入**（§4 的启动导入 + 同步读方向，见后文修订案），且绝不覆盖 OCR 已拥有的 id。

### 2. 文件——jsonc providers 节点的保形移植

`providers.json`：`version: 1`，原子 temp+rename，形状 = 现行 jsonc `providers` 节点逐字保形（id → `{ name?, npm?, options: { baseURL?, headers? }, models?, env?, canonical?, body? }`）。Provider id 为小写 slug（首字符 `[a-z0-9]`，其后 `[a-z0-9._-]`）：id 在定义文件、凭证库、配额（provider × keyHashPrefix）凭据、熔断状态与 modelRef `provider/model` 串中都是逐字键，且目录/词汇表里每个 id 都是小写——因此 `upsertProviderDef` 在每次定义写入时拒绝其他形态，console 创建路由以 400 复述规则，表单 id 字段是实时输入掩码（转小写、剔除非法字符），用户所见即所存。`user-config.ts` 的节点解析器（仅 CURRENT shape；`env:[VAR]` 名物化为 `{env:X}` 模板——boot-direct.ts:13,22 正是经这一个漏斗取节点）**不改**：boot-direct 与 console 路由换的是 loader 的**源**，不是语法。与目录层的边界：provider 的**全部**模型——节点内静态模型与拉取而来的一律——都留在该节点内（书册统一修订案；`catalog/custom.json` overlay 已退役，因此不存在第二个落点，也不再有任何优先级问题需要陈述）。

### 3. Boot pool——三源不变，(a) 换人

ADR-0005 §2 改述为：(a) `providers.json` provider 节点，(b) boot 绑定的凭证链（ADR-0006），(c) catalog。失败教义不变：不可路由的 provider 被**排除并上报**，绝不 boot 中止；定义文件不可读 = 响亮的降级徽章（凭证库教义镜像）。池子保持 boot 作用域（ADR-0005 §1——不出现 pool-rebuild 端点）。

### 4. 一次性迁移

boot 时，marker 不存在且 jsonc `providers` 非空 ⇒ 逐字导入定义文件（幂等：按 id 整节点 upsert），完成 marker 记入 `credential-store.json` 账本（standalone-import 模式，factory.ts）。jsonc 在磁盘上**逐字节原样保留**（绝不删除上游工件——cp-dataloss 教义），因此 v2 CLI 在同步物化出更新之前一直保持迁移前的视图。导入失败 = 响亮降级态、扣住 marker、下次 boot 重试。

### 5. 同步契约——key 与定义都推，只写不读

opencode v2 客户端的写方向物化**两类工件**：key（现有 `pushOcrIntoV2`）与定义——用保注释的 jsonc 写器把定义文件渲染进 jsonc 的 `providers` 节点，随后 `POST /api/location/reload` 让运行中的服务注册这些 id（`resolveIntegrationId` 的 reload 自愈路径原样存活）。v2 可写闸门（`declaredProviderIds`）改查**定义文件**，不再查 jsonc。读方向保持仅凭证——定义**绝不** client→OCR 流动。v1 客户端：只推 key，不推定义（legacy 降级面；无定义重写表面）。

### 6. Console 与 UI 去 opencode 化

Provider CRUD 重写到定义库（`upsertProviderDef`/`getProviderNodeById` 变为定义文件操作）。connected 视图 = 定义文件 ∪ 绑定 store 凭证；网格顺序读定义文件序列（jsonc 顺序随耦合一同消亡）。页面更名为"Provider 管理"；`opencode.jsonc` 字样只允许出现在同步客户端面板内。catalog 无需去耦——models.dev 本就是直连抓取（sources/models-dev.ts），与 opencode 无涉。同一条 connected 并集也治理 catalog 聚合（模型列表）：每个聚合 provider 的 `connected` 并入绑定 store 的凭证存在性（且凭证文件 mtime 参与聚合签名，增删密钥无需重启即触发重建）。聚合只读定义文件——冻结的 auth.json 快照不喂养任何视图；其仅存的读者是凭证层的一次性导入与 v1 同步客户端。2026-12-25 修订：控制台管理 URL 完成去 opencode 化——原被错误冠以 `opencode` 路径段的 provider 路由迁至厂商中立的 `/api/admin/providers*`、`/api/admin/models`、`/api/admin/protocol-vocabulary`、`/api/admin/protocol-detect` 与 `/api/admin/catalog/providers`。OpenCode 客户端的 agent 名册位于 `/api/admin/client/opencode/agents`（`opencode` 仅作为该处的客户端 id 合法）；`backend/src/opencode/` 模块路径与 SDK 包名保留原拼写——只有管理 URL 命名空间做到厂商中立。

### 7. 自动拉取按服务商 opt-in（`catalog.autoPullPatterns`）

2026-12 修订：周期性模型 sweep（`autoPullProviderModels`，由 catalog 仓库的同步定时器驱动）与创建后的机会性拉取，只作用于在 `config.yaml` 的 `catalog.autoPullPatterns` 中声明过的服务商（providerId → 模型 id 的 glob，逗号分隔多模式——与手动拉取路由同一套 DSL）。未出现在映射中的服务商（或映射为空白串）永不被自动拉取；已声明的服务商，其拉取范围受自身 pattern 约束——未声明的聚合网关不再会在每个同步周期被灌入全量上游清单。白名单存放在路由器 config，绝不进定义文件——opencode v2 节点必须保持解码器可读，且拉取行为是路由器行为而非连接定义。`catalog.autoPullModels` 仍是总开关。两道门都是热读取（控制台改后即时生效）。控制台手动拉取不受影响——那里的 pattern 是逐请求参数。sweep 保持 ADD-ONLY：本地维护的定义永不被覆盖。2026-11-30 修订：sweep 与手动拉取、连接时补全一样按 WIRE 分派——插件拥有的 model-service wire 交给插件自己的 `pullModels()`（该类传输面上不存在 `/models` 路由：qoder 的 exchange 主机回 404，其 catalog 在签名的 `/algo` 网关上），条目记为 mode `plugin`；插件缺失按服务商数据上报（`plugin is not installed`），sweep 永不抛出。sweep 还会等待插件宿主首次加载落定（`pluginsReady`）——catalog 启动在 boot 中早于 `loadInstalledPlugins()`，否则开机首轮 sweep 永远读到插件缺失。 2026-11-30 修订（厂商状态）：拉取清单与账号授权无关——厂商的 `enable` 类标记属于账号状态（额度耗尽或套餐到期会把全部对话模型翻成禁用），且拉取绝不把它写入定义：所有行干净入册，`enable` 仅作为 `vendor` 下的观测字段保留；模型能不能用由实际调用证明——测试失败即是信号，而不是预先隐藏。旧版拉取写入的 def 级 `disabled` 标记会在该模型下次被拉取时清除（ADD-ONLY 约束其余所有字段；操作者的隐藏存放在目录 override 存储，仍然优先）；纯清除不新增模型也会触发路由池重同步。2026-12-03 修订：非插件 live GET 按 def 的 WIRE 构造，绝不用单一硬编码形状——Anthropic（`x-api-key` + `anthropic-version`、`/v1/models`、`display_name`、`has_more`/`last_id` 翻页）、Gemini（`x-goog-api-key`、`{models}`、`nextPageToken`）、其余 wire 用 `Authorization: Bearer` + `{data}`——且 def 自带 headers 随行并优先。手动拉取、连接时补全与 sweep 走同一个引擎（`fetchLiveModelList`），三者不会漂移；此前 sweep 假定 `Bearer` + `/models`，对每个 Anthropic/Gemini def 都静默失败。任何拉取失败都把可读原因（状态码、URL、脱敏后的上游响应体）带进 `fillError` / 控制台响应——泛泛的 "auto-fill failed" 会掩盖操作者真正的修法（密钥错误还是端点错误）。

## Consequences

- 从不同步的客户端**设计上**就看不到新东西：旧的"经 jsonc 即时共享"耦合正是被移除的对象。迁移后 v2 CLI 保有导入的（逐字节相同的）定义，直到写同步物化出更新。
- 自动拉取 opt-in（§7）对既有安装是一次破坏性行为翻转：过去被默默 sweep 的服务商，现在在操作者声明 pattern 前保持不动。这就是预期默认——全量物化本就是 bug；重新启用只需每个服务商一条 `catalog.autoPullPatterns` 条目。
- 每类一个真相自此齐整：`credentials.json`（密钥）· `providers.json`（连接定义）· `catalog/*`（模型+定价）· `opencode.jsonc`（客户端副本）。控制台上每一条"存于 X"的陈述都恰好映射到一个归属文件。
- 清理契约：`rg "upsertProviderDef|getProviderNodeById|opencode\.jsonc" backend/src frontend/src` 必须收敛到同步适配器的物化路径、迁移的一次读取路径与同步面板 i18n 文案。provider-def-opencode-v2-write-routes.test.ts 一族改写到定义库上；boot-direct 测试改为播种定义文件而非 jsonc。
- `omnicell-router` 定义节点（客户端钩子写入它，好让客户端解析 `omnicell-router/...` 引用）是**普通** catalog 公民：聚合像列举任何定义文件服务商一样列举它。任何地方都**不存在**基于 id 的特例——行为只取决于定义**是什么**，而非它**叫什么**。唯一存在的守卫是自引用检测（`utils/self-url.ts`）：环回主机上网关自身端口上的 baseURL 绝不是合法上游。`buildDirectPool` 在**解析后**的 baseURL 上响亮排除它——在 `{env:...}` 展开之后，正是原始记录检查会漏掉的逃逸路径（`self_loop`——入池会让每条被路由请求递归进网关，ADR-0005 §2 排除并报告教义）；`pullLiveModels` 与 `autoPullProviderModels` sweep 拒绝自拉取（那会把每个可路由模型物化成该服务商的定义）；console 的 provider-create 与 provider-update 都在门口拒绝（409，update 的 baseURL 回退与 upsert 一样落到 `body.baseURL ?? existing.options?.baseURL`）。指向**另一**实例（另一端口/主机）的定义处处放行——合法的联邦上游。catalog 存储（`ocr.json`）版本现为 4（见下方修订案；1–3 已被前史烧毁），版本只单调前进，绝不复用或回退；它存在的意义是当聚合语义在代码层变化时作废全部磁盘快照，因为签名只覆盖 defs/config mtime + 来源定义 + 锁定 id。`/v1/catalog.json` 与 `/v1/models` 照旧呈现注册表构建的 VIRTUAL 服务商——那个平面不受影响。

## 修订案 —— provider 书册统一（providers.json，连接时准入教义）

后续修订彻底消灭了 provider 类别体系。以下逐条列明对前文的覆盖；未被覆盖处前文继续有效。

- **一本书，无类别**。`<ocrHome>/providers.json`（由 `custom-providers.json` 改名而来）是每一个 provider 的唯一 def 真源——内置（从目录连接）与自建中继一律如此。历史遗留的 `catalog/custom.json` 自定义商店退役：它的"纯凭证 provider 落点"存在的前提是内置 provider 没有 defs 节点，这个不对称已消除。**硬切换**——旧书不做迁移，代码直接不再读取（磁盘文件原地保留不动）。操作员升级方式：重启（绑定清扫为每个有凭据的 provider 补节点）后重新拉取/重连：空节点就是**空宇宙**（无目录回落），节点未填充前没有模型会被路由。这个状态是**可见的**、不只留在日志里：节点里没有任何模型的 provider 卡片带一个 `未维护任何模型` 徽章，点开就是模型对话框（拉取/新增）；而 `/models` 是只列已维护模型的面板，其空状态直接给出前往 Provider 页的入口，而不是一条死路。凭据仍在也不会自动恢复路由——只能由操作员显式补模型。
- **defs 节点就是路由宇宙**。`buildDirectPool` 只取 `Object.keys(defs)`——目录列表只是节点的**来源**，绝不是回落池。空节点被排除并上报（`未维护任何模型`），而不是被静默展开回目录。正因如此，`/models`（已维护的物理模型）与 `/v1/models`（同一集合、经按 key 策略过滤）才一致。
- **模型隐藏是 CLIENT 可见性旗标，不是第二套宇宙**。`disabled`（overrides.json，或聚合携带的 def 级旗标——override 优先）把**已维护**模型挡在 boot 池外：重启后 `/v1/models` 不列出它，直接调用也无法命中。控制台各面仍读聚合，因此 `/models` 与聚合目录页照常列出该行并有开关/徽章（可恢复）。池子是 boot 作用域的，该旗标没有热生效。UI 只写 override 这一面——模型表单里的 def 级开关已退役（它读写第二面且无法关回去）。
- **连接时准入教义**。凭据落地（控制台 connect、provider 创建、启动绑定清扫）即确保该 provider 拥有 defs 节点，并从显式覆盖或聚合目录记录播种 effective baseURL——这正是 live `/v1/models` 拉取全 provider 可用的前提（旧 credential-only 类永远没有节点可携带 baseURL）。`ensureConnectedProviderBook`（catalog/auto-pull.ts）随后对空节点一次性自动填充模型：live 优先、静态目录回落、`enrichFromCatalog` 补定价/上下文。播种同样适用于**已存在**的节点：绑定清扫按设计只建裸节点，因此没有 `options.baseURL` 的节点会在下一次 connect/绑定清扫时被补上——否则文档承诺的硬切换恢复动作（重连时不重打 baseURL）会让每个自建中继永久无法 live 拉取。已有模型的节点属操作员所有，绝不重填。填充失败作为响应数据（`modelsFilled`/`fillError`），绝不使 connect 失败。§7 周期清扫的 auto-pull OPT-IN 不变——自建中继仍仅在显式 `autoPullPatterns` 条目或手动 pull 时物化。
- **custom 徽章纯动态、不落盘**。provider 是 custom 当且仅当其 id 未被内置 provider 目录覆盖（聚合第 5 步按 `sources` 是否含 `opencode` | `models-dev` 推导）。旧的 `custom: true` 静态簿记（defs 视图、第 1 步记录）全部移除。
- **模型写入只有一个落点**（provider 自己的节点）：modelsGet/modelAdd/modelUpdate/modelRemove/modelsClear/modelReorder 删除 credential-only 回退分支；pullCatalogModels 无条件写节点；周期清扫对无节点 provider 直接跳过（未连接 → 无处可写，绝不伪造连接）。`modelsManageable` 能力字段随它曾经把守的门一并**从线上移除**：落点唯一之后，可编辑性**就是**存在性（行存在即拥有节点），一个恒为 true 的字段是死接口。模型**顺序**同样以 defs 文件为真值：控制台的上下移动手势重写节点 `models` 的键序（modelReorder）——物化按节点原样渲染、漂移判定对顺序敏感，所以顺序变化是一次真实的 def 写入并推送到客户端，绝不是控制台视角偏好。
- **绑定清扫检查原始 defs 文件而非归一化视图**。归一化视图会丢弃 retired-shape 节点（Decision 9），只有原始检查能避免把此类节点"复活"为全新可路由节点。retired 节点保持启动时的响亮排除，直到操作员显式迁移（重连即有意重建——密钥刚入 store，无损失）。
- **`ocr.json` 版本 4**：3 被本修订案烧毁（聚合失去了 `custom` 源）；单调递增、永不复用。`custom` CatalogSourceId 随之消失：source 标签永远是配置中该 source 自己的 `src.def.id`，从不硬编码类别，因此退役成员已无生产者。（`catalog.sources[].type: 'custom'` 是另一个概念——用户可配置的模型清单 SOURCE 类型——继续存在。）
- 环境书集（ADR-0007）：`catalog/custom.json` 彻底移出 payload 集——不导出，导入也**不接受**。仍带着它的修订前书集会被白名单错误直接拒绝（`Unsupported payload key`，错误信息会回显允许的键），而不是「导入成功但文件被悄悄丢掉」：不存在迁移面，因为它所属的 store 已经不存在了。
- **控制台按平面分离**。`/models` = 仅已维护的物理模型（defs 支撑的行，可编辑/测试/锁定/删除）；聚合目录移到模型来源页的只读 tab（发现/参考，无维护动作）。虚拟引用（auto/梯队别名、combo、变体）绝不出现在 `/models`——它们有自己的页面，这让"已维护"没有歧义。行的删除（模型编辑器底部的危险动作，与提供商对话框的行内删除写的是同一个 `providers.json`）会先读 `GET /api/admin/providers/:id/models/:modelId/references`，在确认框中列出仍在引用完整 `provider/model` id 的配置载体——手动梯队成员规则（含指向包含该模型的 combo 的 `combo:<id>` 引用）、combo、API 密钥的模型访问条目（精确 / `*` 通配；梯队别名指向池而非单个模型）、路由判官、翻译默认模型和 System One 默认模型。该清单仅为**提示**：删除本身从不阻塞（孤立的梯队 pattern 已在梯队保存检查中提示）。

## 修订案 —— defs 写入路径加固（2026-12）

在书册统一修订案之后复审，修掉同步契约的四处缺陷。§5 继续有效——本修订案补齐它缺失的不变量。

- **缺失 ≠ 空（物化守卫）**。物化器读**原始** defs 书：文件缺失 / 不可解析 / 版本不符**不等于** `providers: {}`。当客户端槽位非空时**响亮拒绝**（`ok:false`、一条 `failed` 条目、客户端文件逐字节不变）；当客户端槽位为空时是空操作。合法但为空的 defs 书仍然 REPLACE 客户端槽位——那是 def 删除传播，绝不能与"不可读"混为一谈。每次变更都会把同步前的客户端配置复制为 `<config>.bak.ocr-defs`（刷新式，而非仅首次抓取），操作员需要撤销的那次清空永远是紧邻的上一个状态。
- **渲染变了才 reload**。写入路径本身在物化槽位**确实变化**时发起 `POST /api/location/reload`（`materializeDefs` 返回 `changed`；未变化的渲染绝不 reload，因此周期自动写零成本）。未匹配 resolve 的自愈保留，但只作为 reload 失败的回退：仅靠它会让**纯 def** 变更（新增模型、改价/上下文、删除 provider）对运行中的客户端不可见——这些变更之后没有 key 推送，也就永远不会产生未匹配 resolve。CLI 的 setup / teardown / profile 刷新路径走同一个助手函数 reload。结果里携带 `defsMaterialized` / `defsChanged` / `defsReloaded`（控制台 wire 类型同步镜像），"defs 没到客户端"从此可见，而不是静默成功。
- **唯一的配置路径解析器**。候选清单归 `credentials/paths.ts` 所有（`opencodeConfigCandidates` / `resolveOpencodeConfigPath`：`<configDir>/opencode.jsonc` → `<configDir>/opencode.json` → `~/.opencode/opencode.json`，取第一个存在的，jsonc 作为默认写入目标）。一次性端口（读）与物化器（写）都经它解析；此前的实现里，端口读"哪个文件存在就读哪个"，物化器却固定写 `<configDir>/opencode.jsonc`，于是在以 `opencode.json`（或历史 home 路径）为准的机器上，推送落进客户端从不读取的文件却报告成功。候选解析绝不越出注入的路径集（`CredentialPaths.home` 可选），沙箱路径集因此保持封闭。
- **v1 存在性 = v1 证据，而非仅 auth.json**。`v1FlavorActive` = "无 v2 证据（无 db、无 v2 pin）且 有 v1 证据"，v1 证据为已存在的 `auth.json` **或** v1 版本 pin。pin 之所以算数，是因为写入方向在全新 v1 安装上**创建** `auth.json`——要求文件存在会使这条（已有文档描述的）创建分支不可达，干净 v1 机器永远无法播种。
- **retired-shape 判据已更正（实测，2026-12）**。opencode v2.0.0 **不会**丢弃带节点级 `npm`/`options` 的节点：在真实安装上实测，一个 `npm`+`options` 探针节点的模型正常被枚举出来。排除策略保留，但理由换成诚实的那个——retired 的**线上拼写**未被证明被采纳，现实失败模式是"provider 看似注册成功、baseURL/headers 却被忽略"，即静默指错端点，比"没有 provider"更糟。此前"解码器会整节点丢弃（`kind=invalid`）"的说法从未被验证，予以撤回（代码注释与 boot-direct 的排除注释已同步）。
- **漂移可见，绝不靠"同步成功"推断**。状态视图新增 `defsDrift`（opencode-v2）：用**与物化器相同**的比较，把客户端已物化的 `providers` 槽位与定义文件对比，因此徽章永不与一次推送的实际行为相左；同步表渲染"定义未推送"徽章。自动写入默认关闭且两个方向彼此独立，在此之前客户端副本落后与"推送成功"在界面上无法区分。
- **单 provider 运行覆盖两个方向**。同步运行的 `provider` 收窄现在同时作用于拉取与推送（`credential-sync/run` 路由接受可选 `provider`），provider 级手势不会再扫全量书册。
- **产物类别的不对称（记录在案，而非偶然）**。写入方向以 REPLACE 覆盖的类别，绝不允许被客户端**覆盖**：defs 以身份渲染整体替换 `providers` 槽位，所以客户端→OCR 的定义流动是**只增**的（启动导入 + 同步读方向，见后文修订案——OCR 已拥有的 id 绝不从客户端取）。写入方向只是**追加**的类别则允许回流：key 是只增/轮换推送，所以只在 OCR 文件里删除的 key 会被下一次拉取重新导入（ADR-0006 修订案）。未来任何推送侧删除都必须与拉取侧 tombstone 同批交付，否则两个方向永久对冲。
- **自动同步与手动同步共用一个内核、两层外壳（记录在案）**。两者都调用同一对 `pullIntoOcr`/`pushFromOcr`，写同一份 `credential-sync.json`；差异是有意的：SUSPECT 只由手动动作抬升（该标志是操作员确认，绝不自动清除），引擎持有在途闸门与 1.5s debounce + 60s 兜底，只有手动运行支持 `provider` 收窄。其中一处后果在此修复：当 `defsChanged === true && defsReloaded === false` 时兜底**也会重试**——此时 key 全部 dedupe（`ok` 读作 true）而客户端还在用旧的服务商列表，除此之外没有任何机制会重试它。

## 修订案 —— 客户端→OCR 的 provider 导入由适配器负责 v1/v2 拼写差异（只增 + 重新触发）

从客户端读取连接 def 的流动现在有两条（启动导入 + 同步读方向），都由适配器（而不是调用方）负责处理客户端配置可手写带来的两类差异：

- **两个适配器，一 flavor 一个（`provider-def-adapters.ts`）。** 机器的 flavor（`credentials/paths.ts`，与凭证同步客户端共用）选择适配器；适配器负责自己的槽位与节点形状。槽位**拼写**绝不外泄：调用方只请求操作（导入用 `providerDefAdapter(flavor).read`，物化器与漂移徽章用 `clientDefNodes` / `writeDefSlot`——def 写入方恒为 v2 正规槽），这样没有第二个模块能长出"defs 到底住哪"的独立意见——共享的 `PROVIDER_SLOT` 式常量正是这种漂移双胞胎，而把两种拼写并排声明会抹掉适配器存在的意义：
  - `opencode-v2` → 正规的复数 **`providers`** 槽，`package`/`settings` 拼写。package 的**值**是 OCR 协议 id（`openai-chat`、`openai-responses`、`anthropic-messages`、`google-gemini`、`systemone`，以及原生 `qoder`/`workbuddy`）——绝不是 SDK npm 包名。opencode 的 SDK 拼写（`@opencode/ai/providers/<segment>`）由 opencode 集成自己的双向映射表（`opencode/provider-package.ts`）拥有：导入时翻译成协议 id，写客户端副本时翻译回 SDK 包名；未知段原样传出，由 `wireFor` 明确判 `unroutable`。退役的单数 `provider` 槽**不读**——一个 flavor 一个槽，没有遗留兼容通道（测试钉死；理由见下）。
  - `opencode-v1` → 只读单数 **`provider`** 槽，`npm`/`options` 拼写，需要转换；复数正规槽同样不读。
  每次读取恰好只读本适配器的槽。读方向对客户端文件永远不写。
- **实测的槽位行为（2.0.29，2026-10-23）。** opencode v2 两种拼写**都接受**作为输入，并把旧的那一种折叠进正规形态：手写在 `provider` 下的 v1 节点（`npm`/`options`），在服务端的解码配置（`GET /api/config`）里出现在 `providers` 下、且是 `package`/`settings` 形状（原始 npm 包名会加 `aisdk:` 前缀）。所以 `providers` 才是正规/生效拼写——物化器写它、schema 也只声明它（`@opencode/schema` 2.0.16 的 `Config` 结构里只有 `providers`）——而 `provider` 是兼容**输入**，不是第二套真相。所以 v2 适配器仍然**只读**正规槽：v1 形状的残留节点经折叠照旧在客户端注册，但兼容输入不是 OCR 导入、跟踪的真相——接管只认正规拼写。
- **形状。** 按**形状**判断，绝不按槽位猜：旧 v1 节点形状是节点级 `npm`/`options`（`legacyShapedProviderPaths`），v1 适配器会通过控制台同一个 def 构造器把它**转换**为 `package`/`settings`（模型级 `provider.npm` → `provider.package`），而不是逐字复制——逐字复制会被 OCR 读取层丢弃、并被每一次 def 写入拒绝。内联凭证随转换一起保留（`settings.apiKey` 保留；`{env:VAR}` 变成 `env:["VAR"]`），因为形状迁移不能弄丢一份可用的客户端副本；控制台把它渲染为 inline。
- **只增。** defs 文件里已存在的 id 一律**跳过**，绝不覆盖。这取代 §4 的“按 id 整节点 upsert，jsonc 节点在自己 id 上胜出”：首次导入之后 OCR 文件就是真相，重跑只能补空缺——过期的客户端副本永远不能重置操作员的 def 编辑。（与凭证拉取的只增契约一致；删除与修改只能 OCR→客户端。）
- **按导入版本重新触发。** `credential-store.json` 里的 marker 带 `version`（`PROVIDER_DEFS_IMPORT_VERSION`）；旧版本写入的 marker（或没有 marker）视为**过期**，下一次启动会重跑。这样已有安装无需手动操作、也不会丢账本，就能拿到新增的单数槽读取与形状转换。延后的导入（客户端配置不可解析 / defs 写失败）不写新记录、保留旧记录可见、下次启动重试。
- **退役槽被忽略，绝不剪除。** v2 机器上两个方向都不碰单数 `provider` 槽：导入不读它，物化器只 REPLACE `providers`、其余遗留节点逐字不动，`defsDrift` 也只比较正规槽。记录在案的后果：OCR 里已删除的 def 可能仍被过期的遗留副本经折叠保活在客户端，而拉取看不见它——清除它是客户端文件编辑，与 key 删除同一条"客户端侧也要删"的规则（ADR-0006）。
- **内置 ⇒ 只写密钥；自定义 ⇒ 写配置节点。** 写方向渲染的集合是 defs 册**减去客户端自己已定义的 provider id**。依据是证据而不是维护的 id 清单：`GET /api/provider` 只对 catalog 定义的 provider 返回 `integrationID`，而仅因被写进配置才存在的节点（如中继 `maisuitx`）没有这个字段。这些内置 provider 不需要配置节点——客户端本来就持有它们的 package/baseURL/模型清单——所以只让密钥流转（推送的 key 那一半完全不变）。客户端不认识的一律写，因此任何已连接的自定义 provider 都会落到 `providers` 里。这个 id 集合会记录在写结果上（`defsSkippedBuiltIn`），因为 `defsDrift` 必须与推送用过的渲染集合一致；没有服务可问时整册照写——缺一个 def 会断路由，多一个 def 从来不会。
- **客户端加载不了的协议用替代 package，而不是跳过——更不对操作员隐藏。** defs 册保存的是 OCR 协议 id（`openai-chat`、`openai-responses`、`anthropic-messages`、`google-gemini`、`systemone`、`qoder`、`workbuddy`），绝不是 SDK npm 包名。客户端加载器没有对应模块的协议（今天的 `systemone` / TypeSafe：SDK 模块存在，但只暴露 `experimental.evaluation`）它根本服务不了。两层、一个方向：(a) 协议词表**提供** `systemone`，让下拉框与册子端到端保留决策 wire。opencode 的 SDK 拼写（`@opencode/ai/providers/*`）由 `opencode/provider-package.ts` 拥有：导入时翻译成协议 id，写客户端副本时翻译回 SDK 包名；未知段原样传出，`wireFor` 明确判 `unroutable`，绝不猜；(b) 客户端没有对应 SDK 模块的 def，只在**写给客户端的那一份**换成兼容协议（`openai-chat`，即 `@opencode/ai/providers/openai-compatible`）（`CLIENT_PACKAGE_FALLBACK`，一条，按 wire 索引）——册子保留作者写的 def，OCR 自己的 wire 判据仍解析为 `systemone`。这是从册子确定推导出来的，所以 `defsDrift` 比较的正是推送会写的那张表。不做运行时探测：客户端只要节点的 `models` 里有条目就会注册模型，与 package 能否解析无关，探测会对一个服务不了请求的 package 报"正常"。将来客户端支持了这个模块，改那一条（或删掉它）下一次推送就让所有 def 自动切回。替代只回答"客户端能不能加载"；上游是否说这种协议仍是供应商事实（ark 会；api.typesafe.ai 只有 `POST /systemone`，不会）。
- **读方向也由它负责。** `pullIntoOcr` 用「本次同步的那个客户端」的适配器导入 provider defs——手动或自动跑 `opencode-v2` 永远是 v2 适配器，`opencode-v1` 永远是 v1 适配器；版本由同步请求决定，绝不靠猜。按 provider 收窄的运行只导入那一个节点。outcome 带 `defsImported` / `defsConverted` / `defsSkipped` / `defsFailed`（硬失败再加一条 `failed` 条目），控制台能看到。启动期、marker 门控的导入保留，作为「从不手动同步」的安装的种子。
- **仍然禁止。** 不把过期的客户端副本写回：读方向的 defs 是只增的，写方向对正规槽是 REPLACE。在 OCR 删掉、但客户端正规槽里仍然存在的 provider，会被下一次拉取重新导入——与 key 删除是同一项已记录的取舍（删除后紧跟的那次推送会把它传播出去；在那之前客户端副本是唯一证据）。退役槽里的遗留副本两个方向都不碰，它不是拉取能重新接管的路径——见上方记录在案的后果。已导入的 def 在 OCR 里编辑；客户端对 OCR 自有 def 的改动会被忽略（报告为 `skipped`）。

失败按节点逐条记录且绝不静默：非法 id（小写 slug 规则）、非对象节点、被拒绝的转换都会带原因报告，账本记录 `imported` / `converted` / `skipped` / `failed`。

## 修订案 —— provider 级运维下架（`disabled-providers.json`）

模型隐藏旗标与凭据下架的粗粒度对应物：整家退役，但不删除任何东西。记录在此，因为关卡位于 `buildDirectPool` 的 provider 准入步骤。

- **状态是路由状态，不是连接真相。** `<OCR_HOME>/disabled-providers.json`（`version: 1`，原子 temp+rename，0600）是 GLOBAL 的——与 `suspect-credentials.json` 同根、同生命周期先例（ADR-0006 §7）：provider 在任何 book-set 里被路由时都已下架。它刻意不写进 `providers.json`：那是连接真相以及同步物化器的来源，把路由控制旗标写进去会被带到客户端配置。反过来，下架也不触碰凭据同步与 def 物化：provider 在客户端侧仍然连接，只有 OCR 的路由池将其排除。
- **硬性池排除，如实上报。** `buildDirectPool` 在读取凭据/defs 之前检查账本并推入 `operator_disabled` 排除项；该 provider 不注册任何模型/实例。下游自动成立：`/v1/models` 不再列出该 provider，直连 id 无法命中（404），引用其模型的组合成为死引用（保存/启动告警），梯队池失去这些成员，会话 pin 走既有的 `configEvicted` → 重选路径。控制台各面仍读聚合：provider 卡片带禁用徽章，维护页的 `/models` 行保留并带同一徽章（`providerDisabled`），一键即可恢复——模型隐藏先例的上一级。
- **操作员生命周期，一键恢复（2026-12-03 修订：新增凭据即解除）。** 只由操作员设置（`POST /api/admin/providers/:id/disable`）。由操作员（`/enable`）或向该 provider **新增凭据**（`connectKeyIdempotent`——所有凭据入口共用的唯一写入缝）解除：新 key 就是操作员要求它重新服务的动作，下架随之解除，响应携带 `providerReEnabled`。**幂等重连**（同一 key，`deduped`）永不解除——重新粘贴已下架的 key 不会推翻刻意的下架决定；冷却、Push 与熔断重置同样不会清除。路由挂在池同步接缝上，同一请求内完成下架/恢复，无需重启。重新启用是精确恢复：不需要重建任何隐藏模型簿记。删除 provider（或断开它最后一条凭据）时，只有在**什么都不剩**（既无 defs 节点也无凭据）的情况下才清除账本行：该 id 就此释放，重新连接从启用状态开始；部分清凭据则保留下架状态。
- **额度探测不受影响。** 覆盖激活跟随凭据（ADR-0009 §1）；被禁用 provider 的探测照常运行（廉价、纯展示），控制台因此能看到它何时重新可用。额度平面从不门控路由。

## 修订案 —— catalog 的 `npm` 槽存的是协议 id（2026-11-19）

字段名保持 `npm`。这是 models.dev 的键，也是模型定义文件的拼写（`provider.npm`）；改名会把 `catalogModelToDef` 写回的 schema 拆成两套。OCR 存储并对外提供的值是 OCR 协议 id，与 provider def 的 `package`、插件预设的 `protocol` 是同一套词表。

- **在入库时翻译，不在 `wireFor` 里加别名。** `normalizeModelsDev`（所有 `provider-catalog` 源）以及 models.dev 的 cache / stale 回放都把字符串送进 `protocolIdFromNpm`（`currentPackageFor`：`@ai-sdk/*` 与 `@opencode/ai/providers/<segment>`）。已经是协议 id 的原样通过。未知包名转成小写后原样通过，不猜测。`readOverridesStore` 在读取时做同一映射，不回写 `overrides.json`；下一次 override 写入会把译好的 id 落盘，因为它往返的是这个读视图。`upsertOverride` 在写入时翻译，避免提交上来的 SDK 包名原样落盘。
- **`ocr.json` 版本 5。** 版本 4 的快照在这个槽里仍是 SDK 包名。store 签名不含代码变更，因此 4 被烧毁（单调递增、永不复用），下次启动从已经翻译过的源重建聚合。上文「版本 4」那一条记录的是书册统一修订案，不是当前文件版本。

## 修订案 —— 预设生命周期说了算：修复、删除即持久、死 wire 清理（2026-11-23）

旧版插件把预设的 protocol 写成客户端 SDK 包名（`@opencode/ai/providers/<vendor>`）。`wireFor` 对该前缀直接判 `unroutable`（绝不猜测），而控制台仍按已加载 manifest 展示该预设行——于是那行提供 web-login 按钮，路由却只能回答 `provider '…' is not on a plugin wire with a web-login capability`；`Reload` 因为 def 已存在而变成空操作。预设 def 的生命周期现在由六条规则明确。

**范围。** 本修订案收窄本 ADR 之前的两句表述。其一，「带任何运维内容（name、baseURL/settings、models、headers）的 def 永不被覆盖」只约束**能路由**的内容：wire 到不了任何执行器的 def 属于不可达状态，不是运维状态。其二，「卸载删除未被改动的预设 def，也一并删除其 models」不再以"未被改动"为判据，而以"该 wire 失去最后一个声明者"为判据——auto-pull 来的内容只能跑在该执行器上，执行器走它就跟着走。

- **到不了任何执行器的 def 属于不可达状态，不是运维意图。** 预设的 provider id 上若已有 def、且其当前 package 经 `wireFor` 解析为 `unroutable`，`syncPluginPresets` 只重写路由槽（`package` = 预设的协议 id），其余槽位原样保留：name、settings/baseURL、headers、env、body、models。因此一次 reload（或启动、或安装）即可修复被旧代插件写坏的 def。修复后的节点成为注册快照（`written`），后续漂移规则以"实际最后写入的内容"为准。任何**可路由** wire 上的 def 永不被触碰（运维可能有意把预设 id 指向兼容端点）；退役的**节点形状**（节点级 `npm`/`options`）仍归 defs 导入负责。
- **只有协议槽的裸 def 是机器残留，不是运维状态。** 启动时的凭据绑定扫描（ADR-0006）会为每个有存储凭据的 provider 写 `{"package": <默认>}`，废弃的 New-custom 表单也落同样的形状。`isMeaningfulDef` 已把它判为非运维所有；预设注册据此行动：预设 id 撞上裸 stub 时**覆盖**它（并记录新快照）。**账本里已有该 id 的旧快照也不能挡住这次接管**：快照只是卸载时的漂移判据，不是"别再碰它"的锁——后来绑定扫描把插件写过的节点改写成 `{"protocols":["openai-chat"]}`，同样要能重接管。否则该 provider 会永久钉在核心 wire 上（观测为 `provider '…' is not on a plugin wire with a web-login capability`）。带任何运维内容（name、baseURL/settings、models、headers）的 def 仍然永不被覆盖。
- **manifest 的 protocol 必须是 OCR 协议 id**（ADR-0033：只有一种协议词汇，绝不写 SDK 包名）。既不是核心 wire、也不是某个已加载插件声明的 wire 时，预设注册拒绝写入（日志点名并跳过）——把这种值原样写进 def，正是"写的时候就已经不可路由"的来源。
- **卸载/禁用拥有它所撤走的执行器对应的 def。** 插件不在之后，某个 wire 已无执行器（插件 wire 无其他声明者，或是 `unroutable` 拼写）时，即使节点已经漂移也删除该 def——auto-pull 拉进来的 models、headers 并不能把死 def 变成运维内容；没有这条，每个连过的预设 provider 都会比插件活得更久，永远留在「已连接」面上。运维把 def 改指到可路由 wire 的，脱离插件仍能执行，继续适用精确快照的漂移规则。升级时**只是删掉某个预设**的，不用死 wire 规则、仍用漂移规则：插件还在服务它的 wire，没有任何东西变死。
- **删除是持久的；连接意图才解除。** 删除 provider 时把它的 id 记进所属插件的注册账本（`{ providers, written?, deleted? }`；`deleted` 可选，旧行没有也照常读）——任何插件的安装/reload 都会对所有插件重跑注册，不记就会被立刻重建。磁盘上重新出现 def（运维用 key 或 web-login 按钮重新连接；`ensurePresetProvider` 会物化预设并解除墓碑）即清除该记录。墓碑随所属插件的账本存亡，因此卸载/禁用**所属**插件会一并忘记它：全新安装注册全新预设。删除后仍留在凭据库里的凭据会经启动绑定扫描重建节点——那是凭据真相；要断开走 purge 路径。来源视图（`pluginProviderOrigins`、控制台的来源标签）随注册记录一起失去该 id。
- **账本丢弃已不存在的包的行。** 包改名（`qoder` → `qoder-models`）会把旧 id 的注册记录留在原地；sync 只遍历已加载的 id，卸载只删除自己的键，所以那行永远读不到。现在 sync 会清理上次加载视图中不存在的账本键——已加载、加载失败、已禁用都算存在。**加载失败**的包保留其行：包还在磁盘上，卸载必须仍能删掉它注册的 def。
- **reload 如实汇报。** `/plugins/reload` 返回 `registered`（新建或修复的 provider id），控制台点名列出——空操作的 reload 与真正修复的 reload 一眼可辨。

## 修订案 —— OCR 自有协议槽为 `protocols[]`（干净 schema）

取代 2026-11-19 那条「目录槽名仍叫 `npm`、值存协议 id」的修订。OCR 自有真源**只**存 `protocols: string[]`（有序的 OCR 协议 id）。退役拼写 `npm` / `package` / `protocol` 在升级 hop 之后不得留在磁盘上；兼容**只**发生在改写文件的迁移步骤里。

- **基数。** 必须拨号的已连接 provider def 携带非空 `protocols`。模型可省略 `provider.protocols` 以继承服务商列表。顺序即偏好：入站匹配未选中时，按声明顺序回退。
- **`providers.json` version 2。** 启动跑 JSON 文档 hop（`opencode/migrate/`）：服务商 `package`/`npm` → `protocols: [id]`，模型 `provider.npm`/`provider.package` → `provider.protocols`，删除旧键，原子写回。读者只认 version 2。
- **`overrides.json` version 2** 与 **`ocr.json` version 6**（烧版本重建）同一干净规则。
- **边界上的遗留名。** models.dev 仍发 `npm`；ingest 译成 `protocols`。opencode 客户端仍说 `package`；物化把 OCR `protocols` 映到 SDK `package`（导出），导入反向。插件 zip 的 manifest 仍可带 `protocol` 或 `npm`；加载边界归一成内存 `protocols`，预设同步只写干净 defs。这些外部拼写绝不写回 OCR 真源。
- **保真拨号。** 请求时从模型已解析的 `protocols` 选一条线：入站面 id 若在集合中则拨它；否则按声明顺序找第一条 `assertCanonicalRequestSupported` 放行的；再否则 `protocols[0]`（现有门禁诚实性）。`DispatchingProvider` 为集合中每个 id 注册执行器。见 ADR-0033 修订案。

## 修订案 —— 客户端兼容兜底会被导入读回（2026-12-04）

收窄 2026-11-23 那条「任何**可路由** wire 上的 def 永不被触碰」。

插件 wire 的 provider 在客户端副本里必然写成 `openai-compatible`（见上文「客户端无法加载的协议做替换」：opencode 客户端没有 `qoder` / `workbuddy` 的 SDK 包，`def-materialize.ts#clientPackageFallbackFor` 于是渲染 `CLIENT_COMPATIBLE_PACKAGE`）。一次性启动导入在绑定凭据库时运行——**早于**任何插件加载，因此无法查询预设——把这份客户端副本当真相读回，把 `protocols: ["openai-chat"]` 写进 `providers.json`。这个 def **可路由**（核心 wire），所以 `presetWireIsBroken` 从不触发；它又带 name/models/settings，预设注册把它当运维所有而保留：provider 就此钉在一条没有执行器的 wire 上，网页登录回答 `provider '…' is not on a plugin wire with a web-login capability`——这次是**导入写出的** def，而不是 2026-11-23 修订案覆盖的裸 stub。凡是从客户端文件种子出来的安装（已用过 opencode 的机器上全新安装、从 `providers.json` 之前的版本升级、环境书册导入还原）都会中招。

因此预设注册增加第二个修复触发条件，作用域刻意收得很窄，绝不会碰到运维自己的路由选择。满足以下全部条件时才重写路由槽（仍是只改路由槽、仍记录注册快照）：

- 预设的 wire 是**插件 wire**（核心 wire 的预设不存在「被降级」）；
- def 当前解析出的 wire 恰好是 `CLIENT_COMPATIBLE_PACKAGE`——物化器的兜底值，而不是任意核心 wire；
- def 的 baseURL（`settings.baseURL` / `options.baseURL` / `baseURL`，忽略大小写与结尾斜杠）**等于**预设的 `baseUrl`；
- 节点不是退役的 v1 形状（`npm` / `options`）——那归 defs 导入负责。

兜底 wire 但 baseURL 是**其它**地址的 def 保持不动：那是运维有意把预设 id 指向兼容端点，仍属于 2026-11-23 规则的范畴。启动日志会点名原因（`client-compatible fallback read back by the importer`），修复后的节点与其它修复一样成为注册快照。

全新安装、此前没有任何客户端配置的机器不会遇到这个回环：预设按作者声明的 wire 注册，之后的每次导入都是只增。

## 修订案 —— provider 图标是控制台状态，不是 def 字段（2026-12-23）

运维可以为任何已定义的 provider 附加图标。图标存放在 defs 书册之外：

- **存储。** `<ocrHome>/provider-logos/<providerId>.<ext>`（svg | png | jpg | webp | ico），每个 def id 一个文件——换成不同格式的重新上传会先原子写入新变体、再清扫其它格式，因此写入失败不会先毁掉现有图标；存储层同时拒绝 Windows 保留设备名（`con`、`aux.foo` 等）与结尾点。刻意**不**写入 `providers.json`：该文件是连接真相、是同步物化器的逐字来源，控制台专属的展示字段会被带进客户端配置、并扩展被冻结的 v2 def 形状。展示状态拥有自己的根目录，与上文"运维下架账本"同类。
- **上传与服务。** `POST /api/admin/providers/:id/logo` 接收原始图片字节（application/octet-stream）并**嗅探**格式——浏览器猜测的 Content-Type 永远决定不了存下什么；五种格式之外的载荷以 415 拒绝（`Accept` 字段写明可接受集合，§15.5.16），超限以 413 拒绝（上限 `PROVIDER_LOGO_MAX_BYTES`，1 MiB——图标就该是图标；ICO 即图标格式，按 `00 00 01 00` 头嗅探）。`GET .../logo` 的响应与插件 logo 路由同等锁定（`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'`——SVG 直接导航可携带脚本），并带 ETag；`DELETE .../logo` 清除。服务路径带版本参数（`?v=<mtime>-<size>`）：更换是在同一路径下存入**不同**字节，`<img>` 的 src 字符串不变就永远不会重新请求——该参数属于 `providerLogoApiPath` 拼写的一部分，识别上传路径用前缀匹配。上传要求该 id 在某个视图出现：def 节点**或**目录覆盖（`abliteration` 不能自定义创建——影子守卫拒绝——但连接目录列出它，图标就挂在目录行上；聚合让上传压过来源标记）。两者皆无的拼错 id 不留垃圾文件。
- **优先级。** `listConfigProviders` 把服务路径放进 `OpenCodeProviderView.logo`；目录聚合按 defs 优先级复制它（后续来源只补空），运维上传在每个消费方——roster、模型表格、梯队/配额视图——都压过来源标记。前端把上传渲染为**终结**标记：捆绑的静态 glyph 与目录猜测让位，明确的运维意图高于两者（目录代理路径仍保持 bundled-first 规则）。
- **生命周期。** 与 def 一起删除——控制台删除路由与插件预设退役（`removePluginRegistrations`）在同一请求内清扫文件。手工编辑删除 def 后遗留的图标保持惰性：没有任何视图引用它，服务路由只在 id 仍匹配真实上传时才从文件应答。ocr-store 签名遍历图标目录的条目（文件名 + 文件 mtime + 大小——Windows 上目录 mtime 会滞后），上传/删除/更换都会重建聚合，而不是服务陈旧的图标集合。

## 修订案 —— 基线目录源改为 models.dev，并在解析处保证存在（2026-12-23）

`catalog.sources` 里有一行**强制基线**，其余源只能补空。关于这一行改了两件事。

- **基线主机 = 权威源。** `BUILTIN_SOURCE_ID` 现在是 `'models-dev'`（`https://models.dev/api.json`）。原来的基线**不再**保留为一行默认停用的备用源：`models.opencode.ai` 只是客户端项目自己的域名，承载的是逐字相同的负载，镜像它交叉核对不出任何东西；而且目录里本来就有一行 provider 记录字面叫 `opencode`（外加 `opencode-go`），再放一行同名的源只是给控制台增加歧义。2026-12-23 实测两个端点返回的是同一份文件——字节数、sha256、ETag 全同，同为 Cloudflare 出口，同属 Anomaly（`anomalyco/models.dev`，MIT）——所以没有任何模型行发生变化：这次翻转是**来源正统性**问题，不是数据问题。权威域名比客户端项目的域名更耐品牌迁移，现在一行 `provider-catalog` 就覆盖完这份负载，控制台里那行被锁住的源也不再读起来像 OCR 自带的 `opencode` 功能。
- **基线在解析处强制执行，而不只靠控制台的锁。** 只有 `src.def.id === BUILTIN_SOURCE_ID` 才会创建模型条目（聚合第 2 步），因此一份漏掉该行的 `catalog.sources`——手工编辑，或仍带着退役基线 id——会聚合出 provider 存在但模型数为零的目录。`resolveSources` 现在会在没有任何行持有基线 id 时追加 `BASELINE_CATALOG_SOURCE`，并在该行存在却被关掉时强制置为 enabled。仍保留基线 id 的用户行照旧优先：它自己的 url 与 priority 被完整尊重，也不会再注入第二行。
- **溯源标记跟着常量走。** `normalizeModelsDev`（每个 `provider-catalog` 源背后的归一化器）用 `BUILTIN_SOURCE_ID` 打 `source` / `sources` 标记，不再硬编码某个厂商拼写——与上面的 provider 账本统一修订案同一原则。退役拼写在**唯一的载荷读取边界**被抬升（`repository.ts:applyRemote` → `sources/registry.ts:liftRetiredSourceTags`，与配置别名共用同一份 `RETIRED_BASELINE_ROWS` 清单），因此任何消费方都不再提及死 id：`isCustomProvider` 只判 `BUILTIN_SOURCE_ID`，`'opencode'` 已从 `CatalogSourceId` 联合类型移除，控制台也不再有它的标签。两个退役拼写都可能作为载荷 tag 到达：结构重组前的扁平缓存 `catalog-v2-builtin` 会带着那个时代的 id 被回放，而 `opencode` 时期写下的嵌套文件 `catalog/opencode.json` 同样会被读取——但只作为一次性迁移读一次（见下文退役缓存名那条规则），不再是活的缓存名。未抬升的回放会把每一个基线 provider 标成 CUSTOM（改走 live-first 拉取而非 catalog-first，创建守卫也与徽章互相矛盾），这正是抬升放在边界、而不是放进判定式的原因。没有任何写路径再产生退役拼写。
- **内容身份不会冻结载荷。** `applyRemote` 在新载荷哈希出相同 digest 时会保留上一份 parsed，因此聚合绝不可写在源数据上：第 3d 步（跨 provider 继承）与第 3e 步（override 平面）都是往 model 条目上赋值，而这些条目原先就是载荷自己的对象——于是控制台的源数据视图会把网关继承来的值显示成源头所发，而一个后来被删掉的 override 在上游字节不变时永不回滚（digest 闸门之前，下一次抓取会替换掉那个对象，把 bug 藏了起来）。因此 model 条目在**进入聚合的那一刻**被复制（`repository.ts:ownModel` / `ownModels`），存储的载荷与磁盘上的 `catalog/<id>.json` 保持原样，每次重新聚合都从源值起步。
- **不做配置迁移，也不做 store 迁移——改用读取边界的别名。** `resolveSources` 认得出老版本**持久化**进 config 的基线行（`builtin` + models.dev、`opencode` + models.opencode.ai），匹配条件是 id/type/url **逐字相同**，并只改写它找到的第一行：没有权威行时，该行接过基线身份（换新 id + 权威 url，自己的 priority 保留）；权威行已经配置时，退役行直接**丢弃**，于是配置里不会留一行永远改变不了聚合结果的死行。丢弃而不是停用，正是为了让这条别名自洽：一行停用的退役行根本没法跨重启再打开（下次启动又会被它关掉），所以 `addSource` 对这种逐字形状返回 403 拒绝，而不是接受一个重启就消失的源。想要这种形状的任何镜像主机，运维仍然可以零代码自己加——以自己的 id 配一行 `type: 'provider-catalog'`。运维自己指向内部镜像的行不匹配任何别名，id 原样保留。这正是 `providers/protocol.ts:canonicalProtocol` 的原则——旧拼写只作为只读输入，没有任何写路径再产出它，也不新增 `v20→v21` 迁移步骤或双文件读取。store 层同理：升级后 `catalog/models-dev.json` 直接不存在，首次启动重新拉一次基线（约 7.4 MB），之后全部走缓存；聚合签名本来就遍历源定义，所以物化的 `catalog/ocr.json` 会自动重建，`version: 6` 不变。若上一版构建把载荷留在了本构建不再读取的名字下——结构重组前的扁平名（`catalog-v2-builtin.json`），或某个退役基线 id 的**嵌套名**（`catalog/opencode.json`）——`syncRemote` 会挑出其中最新的一份抄写到该行自己的缓存名，随后逐个删除退役名（`staleCacheNames` + `cache.ts:retireCacheFile`；因抄写是尽力而为，删除前先确认后继文件能读回载荷）。抄写不是装饰：缓存以**解析后的行 id** 命名，所以改名后的第一次离线启动里，那个孤儿文件就是这台安装的全部目录——不回放就会退化成 `origin: 'none'`，一直等到网络回来才恢复模型数。抄写落盘前已经抬升，因此读取路径也不会再吐出退役拼写。unlink 由归属 store 在同一趟里发出（`cache.ts:retireCacheFile`），不是独立的迁移步骤，而且只有后继文件能读回载荷时才动手——`writeCacheFile` 是尽力而为，Windows 上 `rename` 撞上被占用或只读的目标会以 EPERM 失败，写不进去的安装必须保住自己已有的字节；与此同时那约 16 MB 无人读取的缓存也不会留在每台升级后的机器上。任何被已解析行占用的陈旧名都在排除之列——运维可以合法保留一行名为 `opencode`（或更早那一代的 `builtin`）的镜像，它的缓存是活的。
- **覆盖判定只有一处。** provider 创建路由原先内联抄了一份 `sources.some(...)` 的目录覆盖规则，现在改为调用 `isCustomProvider`——即 custom 徽章用的同一谓词——于是一个 id 不可能在名册里显示为被目录覆盖、却在创建时被放行（或相反）。

## 修订案 —— 目录同步循环：一个窗口、按次阶梯、内容身份（2026-12-23）

`catalog.syncIntervalMs` 驱动一次后台同步：重新拨号每个启用的源并重建 `catalog/ocr.json`。这套循环有四个性质原先散落在各处字面量里，现在显式声明。

- **一个窗口，一处声明。** 该周期同时也是每个源缓存的新鲜期：`syncRemote` 用 `Date.now() - fetchedAt` 与它比较，在窗口内直接交付缓存负载——这就是 stale-while-revalidate，每行源的 `origin` 说明是 `network` / `cache` / `stale` / `none` 中的哪一个在应答。同一个窗口原先被写了四遍（`config/types.ts` 默认值、`repository.ts` 兜底，以及两个独立同步器 `sources/models-dev.ts`、`sources/openrouter.ts` 里各自的字面量 `24 * 3600 * 1000`，它们对同一份负载做完全相同的比较），于是在控制台改周期会让定时路径与按需路径静默分叉。只把字面量统一并不够：那两个同步器是第二条「网络＋缓存」路径，而生产代码里没有任何调用者走到它们（`repository.ts:syncRemote` 是每个配置源唯一的拨号者，它读的 `catalog/<id>.json` 是 `ParsedSource` 形状，与同步器那份扁平的 `catalog-<id>` 缓存根本不是一种东西），于是二者被删除，模块里只剩纯规范化器与 logo 辅助函数。现在一处声明同时管住两个轴：`DEFAULT_CATALOG_SYNC_INTERVAL_MS`，并与 `CATALOG_SYNC_INTERVAL_MIN_MS`、`CATALOG_FETCH_TIMEOUT_MS`、`CATALOG_SYNC_RETRY_MS` 一同住在 `config/defaults.ts`。
- **退化的一轮在重试窗口里回来，而不是等一整个周期。** 调度器是自续链的 timeout（`scheduleTick`）而不是固定 `setInterval`，正是因为延时要由刚跑完的那一轮决定：`isDegraded()` 为真时下一次运行排到 `CATALOG_SYNC_RETRY_MS`（15 分钟——与上游注册表的 `REGISTRY_SYNC_RETRY_MS` 同一形状、同一理由：一次瞬时故障不该让模型目录老化一整天）。延时取 `min(delay, syncIntervalMs)`，所以短的自定义周期不会被重试拉长；`scheduleTick` 自己不再加下限，因为 `applyConfig` 与 `setSyncInterval` 已在 `CATALOG_SYNC_INTERVAL_MIN_MS` 处夹紧／拒绝，而重试常量本就在它之上。`GET /api/admin/catalog/sources` 应答 `nextSyncAt`（下一次排期的时刻，`start()` 之前为 `0`），因为这个值已无法从周期推出来，控制台把它渲染出来。
- **下限在写值的地方强制。** `setSyncInterval` 拒绝低于 `CATALOG_SYNC_INTERVAL_MIN_MS`（60 秒）的值：一轮要拨每个启用的源，而基线负载有好几 MB，亚分钟的阶梯一定是笔误。该路由仍然是同一次请求里即时生效并落盘（不需要重启）。
- **重取但内容没变，就什么都不重写。** 聚合签名原先带着每个源的 `fetchedAt`，而这个值每一轮都会前进，于是一份逐字稳定的目录每天默认要重新聚合 300+ 个 provider 并重写一个多 MB 的 `catalog/ocr.json`——按下限设置则是每分钟一次——只为一份没人需要重读的数据。签名现在带的是每个源的内容摘要（对**规范化后**的记录取 `sha256`；把原始负载 `JSON.stringify` 正是这份缓存绝不该做的事）。字节未变就沿用原来的 payload 对象——记录身份保持稳定——store 完全不碰；只有摘要变化才重建。配置行本身（url、priority、enabled）本来就单独进入签名，所以摘要只表达内容是有意为之。
- **源级失败在源级可见。** `syncRemote` 原先只为基线行 `warn`，于是一个可选源失败时日志毫无痕迹，控制台里它只是 `origin: 'none'`。现在每个源的失败都带着自己的 id 告警，两种形状都有：回落到缓存（`revalidate failed … serving cache from <ts>`）与无缓存可回落（`sync failed … no cache to fall back to`）。
- **`isDegraded()` 是对聚合的断言。** 必需的（基线）源落在陈旧缓存或空数据上算退化——模型宇宙的大部分来自那里——一个什么都没贡献的非必需源也算。而回落到**自己**缓存的非必需源不算：它的记录仍在喂聚合，行里带着 `warn`，交付它们正是 stale-while-revalidate 应有的样子。同一个判定决定调度延时，于是「聚合落后」与「尽早重试」是一个谓词，永远不会变成两份互相漂移的清单。
