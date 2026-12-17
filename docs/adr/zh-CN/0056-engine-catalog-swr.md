# ADR-0056 — 引擎模型目录是"陈旧优先、后台重验"的快照

- 状态: 已接受（已实现）
- 日期: 2026-12-14
- 修订: 扩展 ADR-0045 §5（引擎自带模型表）；将 ADR-0042 "由包决定、引擎只贡献一个截止时间与一个陈旧重验缓存"的纪律套用到目录上

## 背景

引擎目录（`EngineRuntime.catalog()`，ADR-0045 §5）是提交在包内的表。归属关系上这是对的——核心里没有厂商知识——但它只是插件发布当天的快照。表所映射的上游组织一直在发布新尺寸：Prism ML 给 ternary 线加尺寸，Qwen 团队重切基础检查点。控制台永远展示发布日的真相，屏幕上没有任何提示，"支持的模型"只能靠再发一版引擎来增长。

`catalogRefresh` 钩子与 `?refresh=1` 早已存在，但其周围的机制并不是同步：

- 只有人按按钮时才跑一次——没有 TTL、没有后台重验、不跨启动持久化。
- 重验出的表存活在路由的局部变量里，随后被丢弃。下载路由、引擎姿态助手（服务架构、pack 后缀、布局组件索引）、模型扫描闸门与 Hub 兼容探测仍直接读 `runtime.catalog()`。屏幕上的新表与点击后的旧表只隔一次内存刷新——控制台会承诺一行安装器根本没听说过的模型。

此前否掉了两个方案：

1. **按 TTL 阻塞读穿。** 每次控制台读取都可能挂在 Hub 上；目录页会继承它本来没有的互联网依赖。
2. **引擎内部按自己的定时器重验。** N 个私有缓存，全都不持久化（TTL 内重启网关会重新拨号），控制台拿不到来源信息，且"消费者绕过它"的洞依旧存在。

决定性事实：目录重验是**网络拨号**，不同于 ADR-0042 的环境探测（只读本地事实）。因此它需要自己明确的截止时间与缓存，且**绝不能**在请求路径上。

## 决定

### 1. 唯一读平面：一个存储模块

`backend/src/local/engine-catalog-store.ts`：

```
effectiveCatalog(engine) = 快照（内存，否则磁盘文件） ?? runtime.catalog()
```

所有消费者经它解析：`engineServedArches`、`engineDeclaresHubCompat`、`enginePackSuffixesFor`、`componentIndexFor`、`metaScannable`、Hub 兼容探测、目录 GET 路由与目录**下载**路由（安装的正是控制台展示过的表）。布局组件索引按目录**对象**记忆化（既有 WeakMap），快照热换后自然建出新索引，无需失效调用。

### 2. 种子指纹失效

快照记录它所细化的种子表的 sha256。加载时、以及种子**对象**变化时（插件重载会在不重启进程的情况下重新注册同一引擎 id），指纹不再匹配的快照一律丢弃。为已不存在的骨架继续服务，比退回种子更糟。

### 3. 新鲜度：一个 TTL、一个重试窗口、单飞

- `ENGINE_CATALOG_TTL_MS`（30 分钟）：读到陈旧表的控制台请求调用 `noteCatalogRead`，启动**一次**后台重验并立即返回。在飞的重验被加入，绝不叠加。
- 一次**失败**之后，重试窗口（`ENGINE_CATALOG_RETRY_MS`，5 分钟）阻止离线的机器在每次控制台读取时重新拨号。
- `?refresh=1`（控制台按钮）运行并**等待**一次重验（`refreshCatalogNow`），随后在仍被服务的旧表旁报告 `lastError`。

### 4. 失败围栏——陈旧胜过空白

引擎拿到一个截止时间（`ENGINE_CATALOG_REFRESH_TIMEOUT_MS`，45 秒，经 `AbortSignal`）。抛错、中止、`null` 应答、空家族列表或结构残缺的表（任一行缺 repo、files、size、digest——`sanitizeCatalog`）都意味着"本轮没有可用表"：上一份快照继续服务，`lastError` 说明原因。被服务的目录**永不**清空，**永不**被失败降级。

### 5. 持久化与来源

快照存于 `<ocrHome>/engines/catalogs/<engineId>.json`（与 `runs.json` 同层），原子写入（tmp + rename），加载时消毒；损坏的文件等于"无快照"，退回种子。路由载荷携带 `catalogMeta { source: 'seed' | 'snapshot', generatedAt, stale, refreshing, lastError }`，目录页渲染为来源行。不新增状态词汇：新鲜度不是裁决词，只是种子/快照加时间戳。

### 6. 插件侧契约

`EngineRuntime.catalogRefresh`（`engine-runtime.ts` 文档块）：重验**整体替换**被服务的表——必须带上引擎打算保留的全部行，因为存储做的是替换而不是合并。每一行保持钉死（repo + revision + 逐文件摘要），并经与引擎服务同一套规则的门检；跑不了或验不了的行不得回答。新发现的行标 `vendor: false`——精选表没有声明它们、是重验找到的——控制台将其与手工钉死的行分组显示。

### 7. 首个实现——llm.asm

本节描述的是已替换的历史分支实现：`plugins/llm-asm-engine` 曾向作者们的 Hub 组织重验：

- Ternary 线：Prism ML `Ternary-Bonsai-<size>-gguf` 仓库；`-Q2_0.gguf` 文件的门检事实（qwen3 / file_type 41 / head_dim 128 / embedding % 512）通过 **Range 读** GGUF 头取得，并同时钉死 unpacked 基础仓库的分词器。
- Dense 线：Qwen `Qwen3-<size>B` 基础仓库，`config.json` 必须**先**通过 dense 导出闸门，之后才取任何权重；分片与索引经 tree API 钉死（`lfs.oid` 即 sha256），普通 blob（config、index、分词器）以下载并哈希的方式钉死。
- `checkpointFacts` 加固：MoE（`num_experts` / `moe_intermediate_size`）与视觉（`vision_config`）基础模型被显式拒绝。它们能通过维度检查，却携带钉死导出器**从不写出**的张量。

种子行**不会**被偷偷改版本：重验只**新增**已验证的行；改动手工钉死的行是一次插件发布。

### 修订 — 2026-12-14：llm.asm 改为官方仓库

第 7 节描述的实现选错了上游分支。`llm-asm-engine` 现在只接入
`alesha-pro/llm.asm`；官方 Linux SASS 后端直接读取 GGUF，原先的三值模型、
checkpoint 导出和 Prism ML 发现规则均已移除。新种子钉死官方 Qwen3/Qwen3.5
加载器支持的 GGUF 分发。在发现逻辑能按官方加载器验证候选之前，不再声明
刷新钩子；核心 SWR 契约不变，种子指纹会自动作废旧分支产生的持久快照。

官方原生 Linux 运行时与按模型导出 UEFI ISO 是两条执行流程。ISO 导出使用
插件 CLI，不把外部引导的 UEFI 设备伪装为本地受管进程。WSL2 可编译源码和
ISO，但其 `/dev/dxg` 不提供官方 Linux 引擎要求的 NVRM 接口。

## 后果

- 离线的网关服务种子或最后一份好快照；读路径上没有网络等待，失败的轮次在 `lastError` 中可见。
- Hub 开销有界：每引擎每 TTL 最多一次、单飞、失败后有重试窗口，并且随时可按按钮。
- 控制台、安装器与全部姿态助手在任何时刻一致，因为它们解析同一个对象。
- 改动提交骨架的插件包升级会通过种子指纹自动作废旧快照——新引擎永远不会跑在旧引擎描述的行上。
- 新发现的行永远跑不出引擎闸门；验不过的候选被排除并记录原因，而不是展示一个安装或服务时必定失败的尺寸。
