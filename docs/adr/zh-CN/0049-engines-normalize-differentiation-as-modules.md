# ADR-0049 — 引擎归一，差异以模块交付

## 修正案 — 2026-12-14：引擎目录统一归入 `engines/<id>`

网关管理的引擎文件统一放在 `<ocrHome>/engines/<engineId>/`：版本化的
二进制、共享前端、数据、缓存和生成配置都属于同一个引擎目录。共享数据
与版本目录并列，不再占用网关主目录。这修正 ADR-0045 §13 原来的布局；
运维显式指定的外部路径仍然有效。

旧布局由引擎声明 `EngineDef.legacyHomeDirectory`（原目录名），核心在
`registerEngine()` 发布注册项前迁移，不维护厂商分支，也不改变 host SDK。
Strata 声明 `strata`，Magnitude 声明 `magnitude`，PolyStrata 声明
`poly-strata`，后者迁入其注册 id 对应的 `engines/poly-strata-engine/`。
llm.asm 声明 `llm-asm`，官方运行时位于 `engines/llm-asm/official/`；
旧分支的文件一并迁移保留，但不能满足官方运行时的就绪标记。

迁移先检查文件冲突、元数据 JSON 和仍存活的引擎进程，再合并目录；已有
版本目录保留，同名文件冲突时拒绝覆盖。迁移同时更新本地设置、模型和引擎
注册表、运行记录及托管生成配置中的绝对路径，只改原目录内的路径，外部路径
不动。待完成标记支持中断重试，元数据写入后才移除旧目录。失败通过现有
插件加载错误明确报告，不会静默创建一套空安装；卸载插件仍然保留引擎数据。

回归覆盖：`backend/tests/local/engine-storage.test.ts`、Strata 的运行时、
草稿器和发布测试，以及 PolyStrata 的前端测试。

- Status: Accepted(2026-12-09;已修正 —— Strata 提取为包,见修正案 A)
- Date: 2026-12-08
- 修正: 2026-12-09 —— §5 改为「引擎升到 3，并打开兼容下界」（ADR-0036 修正案 5）
- Amends: ADR-0045（§4 注册是扩展点）、ADR-0032（插件是可选的）、ADR-0036（一个契约整数；修正案 5 打开其兼容下界）
- Related: ADR-0043/0044/0046（本地运行时、provider、监控）、ADR-0042（环境前置探查）、ADR-0035（单一 catalog-def 契约）

## 背景

ADR-0045 统一了**引擎正面**：六个 seam（catalog、版本 tag、下载 + 解包、启动闸门、argv、运维表单），每个引擎都通过同一份 `EngineDef` + `EngineRuntime` 契约回答，runner、路由、store 与控制台里没有 `engine === 'x'` 的分支。它没有统一的是**加载形式**：内建引擎是编译进网关的进程内模块，而插件系统（ADR-0017/0027/0028）有三条轴——`model-service`、`client-gateway`、`client-adapter`——没有一条能承载引擎。

两股压力在此相遇。外部引擎不断到来（Magnitude：一个 Rust MoE 引擎，专家在 VRAM/RAM/SSD 间流式调度、家族白名单、引擎自管放置、下载时成型并自调优的 kernel；在它之后还有下一家厂商要发的东西）。而内建引擎自身在编译期仍越过模块边界：Strata 运行时 import 了核心 resources（`ramBudgetBytes`、`resourcePlan`）、settings（`resolveHfToken`）、路径（`getOcrHomeDir`）与配置默认值——厂商知识与核心实现细节被穿在同一条线上。

最朴素的一统——把 llamacpp 与 Strata 也发成插件 zip——被考虑过并否决：

- **它违反 ADR-0032。** 插件是可选的、绝不随发行分发：没有任何 release 产物携带包 zip，`seed.ts` 也刻意没有默认暂存源。让内建走这一层需要为一条毫无收益的层专门写修正案。
- **启动顺序被倒置。** 模型池构建、`migrateModelNames` 与 meta 扫描都在启动时、任何插件加载之前跑。把内建引擎放到 zip 后面，等于让**核心功能**依赖一次包加载：一个契约过期的 zip 会把本地模型一起拖垮。一件永不可禁用的东西，必须不可被禁用。
- **它把宿主表面向每个三方包敞开。** 打包后的 Strata 无法 import `resources.js`/`settings.js`；那些能力（RAM 预算、HF 凭据）会变成**通用**宿主注入，把 ADR-0006 刻意收窄的信任边界撑大。

真正的需求更窄：核心里**一台**归一的引擎机器，每个引擎的厂商知识隔离在**同一份**契约之后，使「一个内建」与「一个插件引擎」只在**模块从哪儿加载**上不同——网关向它们索要的东西永远一样。

## 决策

### 1. 两个平面：机器归核心，差异归模块

核心只拥有一次这台机器：注册表与 `/engines` catalog 路由、下载/校验/解包执行器（`install.ts`）、spawn 监管（`runner.ts`、`runs.json`、pid 身份、aux、端口分配）、带 `profiles[engineId]` 的模型 store、放置分派（网关 planner vs 引擎 `resolveCtx`）、带测量纪律的 tune 调度器（`tune.ts`）、`local` provider 与 ADR-0046 计数器、HF token 链。

每个引擎以**一个**自包含模块拥有自己的差异，躲在同一份契约之后：`EngineDef`（catalog 事实、`targets`、`matchAssets`、`resolveRelease`/`listTags`、`recommendTarget`）加 `EngineRuntime`（`serves`、`accepts`、`placement`、`spawnPlan`、`resolveCtx`、`profile`，以及 §3 新增的两个成员）再加可选的 ADR-0042 `environment()` 前置探查。模块**不得** import 核心实现模块；它需要的核心能力由注入提供（§4）。

### 2. 两种加载形式，一个注册 seam

`registerEngine()` 仍是唯一扩展点。两种形式喂给它：

- **树模块**（`source: 'core'`）：llamacpp 与 Strata 留在树内、自包含，启动时经**同一个**插件使用的 seam 注册。没有 zip、没有 `apiVersion` 声明、没有包生命周期。对内建而言「独立维护」指的是模块边界加契约——绝不是分发独立，一个锁步发版的引擎不需要后者（同仓库、同 `version-sync.ts` 版本、同 CI）。
- **包部件**（`source: 'plugin'`）：第四条插件轴 `'local-engine'`（ADR-0017/0028 的词汇：一条轴是包可以填充的独立能力；按 ADR-0028 规则，一个包可以在其它轴之外再带一个引擎部件）。该 manifest 部件与 client-adapter 一样拒绝 `wires`、`hosts` 与 `egress`；它的贡献是一份在包加载时交给 `registerEngine()` 的 `EngineDef`。卸载/禁用走普通包生命周期；引擎的**安装记录**（engines root 下已下载的二进制）是运维数据，包卸载后仍然保留，正如 client-gateway 的 auth 产物比它的包活得久。

`EngineId` 这个闭合联合退役；id 是注册表字符串。`EngineDef` 增加一个仅用于展示的 `source: 'core' | 'plugin'` 徽标；没有任何东西在它上面分支——它是控制台的来源标签，不是行为开关。

### 3. 本 ADR 对 `EngineRuntime` 的契约增补

- **`resolveModelId?(facts)` —— 引擎为一个已注册模型提供的 served id。** 内建从不需要它：llama.cpp 接 `--alias`，Strata 接 `model_name`，两者都在 `spawnPlan` 内设好，因此 `local/<name>` 无形中映射到了 served id。Magnitude 的 served id 是 `local:<name>-<quant>:<hash>`（它自己的词汇、以 hash 锚定），无法在 spawn 时起别名；必须由网关翻译。缺省 = spawn 别名本身就是映射（今天的行为）。由路由层消费；核心模块不认识任何引擎名字。
- **`tune?` —— 引擎能否调优，以及如何调优。** tune 机器（候选 = 真实启动、llama-bench 纪律、胜者写回 `profiles[engineId]`）属于核心且与引擎无关。每个引擎变化的是诚实的**候选空间**：
  - 缺省 → 默认网格（ctx 阶梯 × headroom；草稿轴仍要求引擎声明的 profile 开关）。两个内建的今天的行为；它们原样迁移到这个拼写上。
  - `{ candidates(input) }` → 引擎提出候选集；核心测量、按噪声带平局策略比较、写入胜者。每个候选仍是一次网关本来就会接受的启动——引擎提议，不测量。
  - `{ unsupportedReason }` → 不调优；控制台隐藏入口，并显示**引擎自己的**那句话（「kernel 在下载时按机器编译」——Magnitude 的诚实回答：它的单次启动 ctx 不是运维可选的，默认网格只会把同一个配置测 N 遍然后称之为候选）。

### 4. 包引擎的宿主注入

包引擎通过宿主对象拿到它需要的核心能力（`ModelServicePluginHost.fetch` 的先例），绝不通过 import：`allocatePort()`、`ocrHome()`、引擎安装记录读写、构建任务句柄、作为数据的 GGUF meta。`EngineServeInput.meta` 本来就是数据进数据出。注入表面落地时**升一次契约**，此后该注入表面就是契约的一部分。

### 5. 第四条轴就是引擎 3 —— 并带一个兼容下界

`PLUGIN_ENGINE_VERSION` 升到 **3**（ADR-0036 修正案 5），第一个走新轴的包 `magnitude-engine` 声明 `apiVersion: 3`。本节初稿以「新轴纯属增量」为由把整数留在 2，这个理由错在**整数到底命名的是什么**：`createPlugin` 多了一条分支（`local-engine` 包收到最小宿主，返回 `PluginEntryResult.engine`），于是包所能**声明**的契约变了。**对已有轴的增量**不等于**没有新契约**——按引擎 3 写的包假定第四条轴存在，而叫不出这个假定的代际编号的闸门，也就无法对它做任何推理。

这次升版**不是**批量拒绝。`MIN_SUPPORTED_PLUGIN_API` 固定为 **2**，不再与上界焊死：引擎 3 完整实现引擎 2 的一切（没有移除方法、没有改变回答形状、新轴只有声明它的包才够得着），因此仓内 9 个 `apiVersion: 2` 的包逐字节照常加载。抬高整数与打开下界是**两次独立的编辑**——前者命名新一代，后者声明旧一代仍被服务。§4 的宿主注入表面落地时会改变**已有轴**、届时自会欠一次升版；这一次是给轴本身的。

### 6. i18n 随模块走

`EngineFieldSpec` 的 label 与 `descriptionKey` 目前指向核心 locale 表，包无法扩展。包引擎声明内联 locale map（`warningLabels` 的先例）；控制台优先用内联文本，回退到核心 key。内建保留它们的 key。

## 后果

- 引擎 3 命名新一代，下界 2 让所有既有包继续运行。今天仓内只有 `magnitude-engine` 声明 3，这次升版**不碰**任何其它 `plugin.json`。
- 第三个引擎 = 一个模块 + 一次注册——现在对**两种**形式都成立，这正是 ADR-0045 §4 瞄准的东西。
- `plugins/magnitude-engine/` 是第一个包引擎（按 ADR-0017 打包规则，id = 目录名；**引擎二进制不是包内容**——它们经 `matchAssets`/`resolveRelease` 下载到核心 engines root，由核心校验并解包）。
- 启动永不依赖一次包加载；内建不会被一个坏 zip 禁用，市场里随树保留的静态 catalog 表（ADR-0045 §8 的前提：浏览不得依赖安装状态）与它们的引擎一起留在树内。
- 回归护栏随之拓宽：`engine-registry.test.ts` 注册一个经插件宿主加载的 stub **包**引擎，并在原有树内 stub 旁边断言完整路径——带 `source` 徽标的 catalog 可见性、`serves` 闸门、不落盘的 `/plan` 预览、经 `startLocalRun` 的真实 spawn、带 `unsupportedReason` 的 tune 拒绝。
- 退役词汇：闭合的 `EngineId` 联合、作为唯一真源的静态 `ENGINE_REGISTRY` initializer，以及「内建插件」这个说法（内建是树模块；插件是可选且不分发——两个词不得焊在一起）。

## 修正案 A(2026-12-09)—— Strata 以包交付

§2 的「树模块」一行曾把 Strata 与 llama.cpp 并列为两个内建的既定加载形式。Strata 最终仍被提取为 `plugins/strata-engine/` 下的 `local-engine` 包——与外部引擎(Magnitude)相同的形式。使其成立的前提:

- §1 的规则处处成立:模块只通过注入的 host(`plugins/strata-engine/src/host-ref.ts`)读取核心事实;包内没有任何文件 import 核心实现路径。`ramBudgetBytes` / `resourcePlan` 本就是引擎自己的拷贝(`strata/resources.ts`),属于厂商知识。
- 启动顺序从不倒置:`loadInstalledPlugins()` 在同一启动块内先于 `buildDirectPool()` 与模型命名迁移运行(ADR-0007 的受控序列早已把包加载排在前面,因为 model-service wire 需要它)。契约过期的 zip 因此不可能破坏池构建——它不注册引擎,本地模型页说明缺失了什么。
- llama.cpp 保持树模块(`source: 'core'`),是每个模型在任何引擎之后的宽松兜底。

分发完全遵循 ADR-0032,且不带随发布默认:没有发布携带该 zip,也没有为它准备 `OCR_BUNDLED_PLUGIN_SRC` 暂存。这个包是**可选安装**——运营者从插件页安装 `strata-engine`(市场 registry 条目、上传或开发树)。没有它的网关就是没有 Strata 引擎的网关,控制台会说明;llama.cpp 仍可服务模型库里的每个 GGUF。专有放置知识不随默认到达是诚实的取舍:树内引擎在落地的那次发布即到生产,包引擎在运营者安装时才到生产,控制台会说明运营者处在哪个世界。

随提取一并退役:`backend/src/local/strata/` 树模块与 `backend/src/local/strata-*.ts` 侧车(引擎源码移入包内);控制台字典为引擎自己的 profile/setup/assets 表携带的 i18n 键(包内联声明自己的文案);`scripts/gen-strata-index.ts`(移入包内为 `gen-catalog.ts`)。本仓库不再接线 `models:index`：该包已不在树内，这条脚本也随它离开。`InstalledModel.profiles` 上的 `strata` profile 键与 `strataFamily` wire 事实保持拼写——它们是运营者数据、按引擎 id 键控,不是引擎代码。
