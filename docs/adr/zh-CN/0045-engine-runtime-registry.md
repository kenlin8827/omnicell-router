# ADR-0045 — 引擎注册运行时，网关不再提名字

- 状态：已接受（已实现）
- 日期：2026-11-26
- 修订：ADR-0044 §4（Strata profile 只是一类通用 profile 的实例）、ADR-0043 §6（运行目标集合是开放的）

## 背景

ADR-0044 把 Strata 变成了第二个运行目标。它用的是"加第二个 case"最常见的方式：把引擎名字写进了每一层需要区别对待的地方。

| 层 | 它长出的 Strata 分支 |
| --- | --- |
| `gguf.ts` | `engineSupportFor` 对任何 GGUF 硬编码 `['llamacpp']`，当私有架构集合命中**且** `opts.strataProfile` 为真时再追加 `'strata'` |
| `runner.ts` | `const isStrata = engine.id === 'strata'`、profile 预检、分层绕过、`launchLegs` 返回 Strata argv、预留 `visionPort`、`servedNameFor` 读 `model.strata.modelName` |
| `routes/local-models.ts` | `/plan` 有 `if (engineId === 'strata')` 分支，`strata:` 载荷按该引擎的旗标塑形 |
| `model-store.ts` | `InstalledModel.strata`、`setStrataProfile` |
| 控制台 | 15 个硬编码输入框的 `StrataLaunchFields`、五处 `choice.engine === 'strata'`、一个按 `strataFamily` 判定的徽标 |

这些对两个引擎都是对的，对三个就都是错的。下一个引擎——vLLM、SGLang、MLX、或另一个 llama.cpp 衍生品——得被穿过全部五层，而每个分支只能靠 grep 名字找到。`strataFamily` 徽标其实已经在漂移：它把一个架构清单塞进了 GGUF **解析器**，而那个模块唯一职责是读头部。

还有一个更安静的问题：`InstalledModel` 只能容纳一个引擎的启动 profile。一个模型若能被两个引擎服务，就需要两份；而"每个引擎一个字段"和"每个引擎一个分支"是同一个错误。

## 决定

### 1. 引擎自带一个 `EngineRuntime`

`backend/src/local/engine-runtime.ts` 就是契约。它只问四个问题：

```ts
interface EngineRuntime {
  placement: 'gateway' | 'engine';       // ctx / 分层归谁
  accepts: { ngl; threads; flashAttn; kv; reasoning };  // 哪些共享控件适用
  serves(input): EngineServeVerdict;     // 能否加载这个文件，不能则说明原因
  resolveCtx?(input): number;            // 仅引擎自持分层时使用
  legs(facts, services): Promise<EngineLeg[] | { error }>;  // 到底起什么进程
  profile?: EngineProfileSpec;           // 运维必须提供什么
}
```

`EngineLeg` 形如 `{ key, cmd, args, cwd, aux, name?, port? }`。引擎腿是 `aux: false`；旁路进程是 `aux: true`，通过 `services.allocatePort()` 拿到自己的端口，其退出只被记录、不致命。这套机制是通用的，但它不是"随手发明一条旁路"的许可：图像走 stdin 工作进程的引擎根本没有端口可分配（§7）。运行记录因此保存 `aux: Array<{ name, pid, port? }>`，不再是 `visionPid`/`visionPort`。

`EngineProfileSpec` 承载：控制台渲染用的 schema（`groups` → `fields`，含 i18n key、类型、上下界、`required`）、路由调用的校验器、runner 预检的路径表、计划面板打印的 `describe()` 摘要，以及可选的 `servedName()`。

这个模块不导入 runner、路由或模型库。运行时是纯数据进出，可单独单测。

### 2. 网关只发问，不点名字

- `engineSupportFor(file, meta, profiles)` 把 `runtime.serves()` 折过整个注册表，自身不含任何引擎名。返回值携带逐引擎裁决（`serves`、`family`、`needsSetup`、`reason`），于是控制台用引擎自己的话解释被阻挡的原因，而不是靠翻译猜。
- `startLocalRun` 按裁决放行，预检 `profile.paths()`，经 `placement` 解析 ctx/ngl（gateway → `plan.ts`；engine → `resolveCtx`），再拉起 `legs()`。`launchLegs` 是异步的，因为运行时可能要分配端口。
- `/plan` 对引擎自持分层返回 `mode: 'declared'` 与通用的 `declaration: { argv, features }`——引擎自己的摘要，于是没有路由需要知道 `--pack` 是什么。声明还可以携带引擎自己的估算（`estTokPerSec`、`firstLoadBytes`——Strata 的加载模型：dense 半驻留显存按 VRAM 带宽，每 token 流过 `expertsUsed / experts` 的专家质量）：控制台把它们显示在和规划器相同的估算卡片上，且 `firstLoadBytes` 是事实（急切加载的字节数）而不是显示数字——首载时间的换算率由控制台自己掌握。
- `/engines` 每行返回 `runtime: { placement, accepts, profile }`。运行页从这一块渲染控件与整张 profile 表单：`accepts.ngl: false` 隐藏层数选择，`profile: null` 隐藏抽屉里的 profile 段。
- 目标推荐搬到 `EngineDef.recommendTarget(detectSummary)`，`detect.ts` 只报告机器事实，推荐表按实际存在的引擎生成。

### 3. profile 按引擎为键，并向前迁移

`InstalledModel.profiles: Record<engineId, unknown>`。读取一律经 `profilesOf()`/`profileFor()`，它们会把遗留的 `strata` 字段折进来；首次写入即把值移入 `profiles` 并删除遗留键。一个模型可以按引擎携带多份 profile，这才是"被两个引擎服务"的真实含义。`setEngineProfile(id, engine, raw)` 的校验器取自 `engine.runtime.profile.normalize`——模型库永远不需要认识某个字段名。

### 4. 注册就是扩展点

`registerEngine(def)` / `unregisterEngine(id)` 修改活注册表，所有消费者读同一份。因此第三个引擎 = 一个导出 `EngineRuntime` 的模块 + 一条目录记录，别无他物。`engine-registry.test.ts` 在运行时注册一个 `.stub` 引擎，并断言文件门控、目录暴露与经 `startLocalRun` 的真实启动——本 ADR 的回归护栏。

### 5. 适配器覆盖整个产品接触面，不只是 runner

引擎是通过六道接缝到达运维的，每一道都由引擎自己声明；任何一道里残留名字判断都是 bug，因为「理论上灵活、实际上写死」就藏在那里：

| 接缝 | 谁回答 | 网关代码 |
|---|---|---|
| 目录（名字、仓库、`descriptionKey`、二进制名、构建目标） | `EngineDef` | `/engines` 原样映射 |
| 版本标签 | `resolveRelease`（单通道）或 `listTags`（标签流） | 一个路由，无 id 判断 |
| 下载与解包 | `matchAssets` + `binaryNames` | `install.ts` 走定义 |
| 启动门控 | `runtime.serves()` | `engineSupportFor` 折注册表 |
| argv 与旁路进程 | `runtime.legs()` | `startLocalRun` 拿到什么起什么 |
| 运维表单 | `runtime.profile`（`groups`/`fields`/`normalize`/`paths`/`describe`） | 控制台渲染它 |

控制台是同一类适配器：它也不点引擎名。运行表单遍历 `runtime.accepts` 渲染共享控件、遍历 `runtime.profile.groups` 渲染引擎自有输入；卡片文案来自 `descriptionKey`，被阻挡原因来自 verdict。`EngineFieldSpec.kind` 因此覆盖 profile 可能的线上形状——`text`、`number`、`select`（选项值为字面量）、`boolean`、`list`（`string[]`）——需要枚举、开关或 argv 列表的引擎，把表单当数据发出来即可。

向后兼容被限制在两处，且都是读路径：`InstalledModel.profiles` 读取时折入本 ADR 之前的 `strata` 字段（首次写入即迁移），旧的 `/models/:id/strata` 路由保留为别名。任何地方都没有「如果这个引擎是 X」的分支。

### 6. 家族清单是**提示**，profile 才是**断言**

逼出这条规则的现场案例：`Swift-Qwen3.8-Flash-Next-…-00001-of-00002.gguf` 的 GGUF 头里 `general.architecture = qwen4exp`、512 个路由专家。Strata 能跑它——运维手动启动它已经好几周——但精选架构清单里没有 `qwen4exp`，于是判定是「不属于本家族」，控制台干脆把 Strata 从选择器里去掉，一个受支持的模型看起来像不受支持。

架构白名单永远落后于厂商。所以它只能决定**文案**，不能决定「这个选项是否存在」：

| 文件 | 判定 |
|---|---|
| 非 GGUF | 拒绝（该引擎加载的是 GGUF 分片） |
| 稠密模型（无路由专家） | 拒绝，并**明说**它是稠密模型——Strata 是 MoE 引擎 |
| MoE，磁盘上找不到工作区 | `family: true`（架构已记录）——仍然可被选择，原因里点名缺了哪个产物 |
| MoE，未记录架构，工作区可解析 | `serves: true`——布局就是断言，架构清单只决定徽标 |

最后一行是关键，而 §8 把断言从「profile」搬到了「磁盘」。完整的运行配置不可能靠猜得到：它指向一个**为某一个模型**构建出来的 pack，它存在，就说明有人已经在这台引擎上跑过这个模型。所以判定问的是「这些产物在不在」，不是「有没有人填过路径」——为了一条架构字符串去否决它，等于网关用一个信息更少的猜测压过运维。

因为判定现在不只取决于文件、还取决于代码，`InstalledModelMeta.scanVersion`（`META_SCAN_VERSION`）记录缓存 verdict 的计算代次；代次一变，缓存行重算一次，升级后控制台绝不会继续显示这个版本已经不会给出的结论。

### 7. HTTP 面不一定是引擎本身（现场修正）

第一版 Strata profile 把引擎命令行拆成了网关字段，拉起 `strata.exe … --port N` 再去轮询 `N`。这两半都是错的，启动根本不可能成功：

- `strata.exe` 自己解析 argv，且把**任何**未知参数当作致命错误（`unknown argument: --port` → `usage()`，退出码 2）。它是一个常驻的 **stdin** 工作进程：`--serve` 让它读 `GEN <max_new> <ids>` / `GENI …` 行、流式写回 `T <id>`。它里面没有 socket。
- OpenAI/HTTP 面是 `serve/server.py`：`--port`/`--host` 归它，`strata … --serve` 由它拉起，配置里有 `vision` 段时 `strata-vision` 编码器也由它拉起。`strata-vision.exe` 同样不是服务：它从 stdin 读 `ENC <image> <out>` 行。

由此得到通用规则：**`legs()` 拉起的是"暴露网关要访问的那个端点"的进程，而它可能是一个启动器，不是模型进程。** 对 Strata 来说就是厂商前端，而它的 `strata-*.json` 运行配置（pack、native 分片、PLE 表、专家二进制、MTP 头、ctx、kv、pool workers、CUDA DLL 目录）就是引擎命令行。把这些重新打成网关字段，等于复制厂商的文件，还把 `--port` 与 `--prefill` 弄错了；所以 profile 只承载配置里没有的东西——而 §8 连这一点也去掉了：配置由网关生成。

控制台上看得见的后果，都是"不留无效控件"：

| 控件 | 为什么对 Strata 隐藏 |
|---|---|
| `-ngl` / 分层条 | 分层由引擎的 `--expert-cache` 自己决定；`ngl` 恒为 `-1` |
| Flash Attention / KV Q8 | 两者都在配置的 `args` 里；前端不接受这两个参数 |
| ctx 阶梯 | **保留**：选中的 ctx 就是生成配置里的 `--max-context`，因为配置是每次启动生成的（§8） |
| 层数/线程预览 | `/plan` 返回 `mode: 'declared'` 与前端 argv |

声明不是把 profile 复述一遍：`describe()` 与 `servedName()` 回答的是启动真正会用的那份布局，所以 MTP / PLE / Vision 三行和对外服务的 `model_name` 都是引擎真正会用的值。

### 8. 不该有人来填目录：配置由网关生成（现场修正）

§7 的 profile 还在向运维要 `root` 与 `config`。这个问法是错的，运维一句话就说清了：**引擎是我们自己的，我们知道 Strata，配置是我们自动构建的。** 这两半都成立，而它们都不需要一张表单。

- **布局是可发现的。** 一个 Strata 工作区是 `<ws>/Strata-main/serve/server.py` 配 `<ws>/Strata-data/{packs,models,mtp}`，而注册表里的模型路径本来就落在里面（`…/Strata-data/models/<模型>/shard-00001-of-00002.gguf`）。所以模型文件就是锚点：向上找 `serve/server.py`，按 `packs/` 与 `models/` 的存在找同级数据根，再按模型自己的文件夹名匹 pack。每一步都是一次必须成功的 stat。
- **配置是网关写的。** `strataEngineArgs` 用解析出的布局加本次启动的 ctx 组装引擎命令行，`writeStrataConfig` 把它落到 `<家目录>/strata/configs/<pack>-ctx<N>.json`。其中 `exe` 来自引擎安装记录——**我们安装的那个引擎，才是要跑的那个**。

布局拒绝猜的情况：

| 情形 | 行为 |
|---|---|
| 两个 pack 同等匹配 | 拒绝，并列出两者——跑错 pack 等于跑错权重 |
| 没有 `serve/server.py` | 拒绝，说明找了哪棵树、在哪找 |
| 没有 `.venv` 解释器 | 拒绝，点名解释器 |
| 稠密模型 | 拒绝（不变，源于引擎本身的性质） |

profile 仍然存在，但只是**可选覆盖**：布局推不出来的产物（`mtp`、`mmproj`——安装事实已在 §10 移到引擎设置，pack 覆盖在 §11 移除），加上两个真正属于单次启动的旋钮（`kv`、`maxContext`）。空记录是常态，这个引擎不会再设 `needsSetup`，`serves()` 也不再以「运维必须提供什么」为前提。

另外两处随之改变：

- `EngineProfileSpec.describe()` / `servedName()` 现在接收模型路径（`EngineProfileWhere`）：空 profile 是合法答案，而布局需要锚点。只给 profile 的签名只能靠编一个路径。
- `META_SCAN_VERSION` 升到 3：第 2 代的缓存行是在「没有 profile 就不能启动」这个前提下算的，而这个问题这个版本已经不问了。

### 9. Pack 也由我们来构建（2026-11-26）

§8 拿掉了配置表单，但还剩一个拒绝理由——「这个模型没有构建好的 pack」。这个问法错得和 §8 一样：打包器是工作区自带的工具（`tools/iq_pack.py`），工作区本来就是网关解析出来的，pack 的输出名也是厂商自己的约定（模型文件夹名小写——正是 `matchPack` 第一个尝试的精确匹配）。运维永远不该手跑打包器。

- **`EngineRuntime.build?` 就是这个能力**，和这里的一切一样是注册制的：它和 `legs()` 一样返回腿，只是没有端口——构建不提供服务。Strata 的构建是**一条腿**：`python tools/iq_pack.py --gguf <分片 1> --out packs/<模型文件夹小写>`。
- **构建不是 run**（`local/build-jobs.ts`）：没有端口、没有健康探测、没有收养、没有重启预算。腿按顺序 spawn，输出流进每个任务自己的日志环，任务以 `done` / `failed` 收场。同一（模型，引擎）只允许一个进行中的构建——两个打包器写同一个 pack 目录会把两批写交错进同一份权重。构建日志与运行日志共用 runner 的行清洗和管道排空，两个抽屉读起来一致。
- **中断安全用的是打包器自己的契约，由我们这边强制执行。** `iq_pack.py` 最后才发布 `native_experts.txt`（「没有它的 pack 不算完成」），而 `looksLikePack` 现在**要求**它在场：一个只构建了一半的 pack——被中断构建的残骸——永远匹配不上，也就永远不可能被拿去服务。
- **判定本身携带这个提议。** 当唯一缺失的产物就是 pack（工作区、解释器、打包器都解析成功）时，`EngineServeVerdict.buildable` 置位。pack 平局仍是运维的决定，绝不触发构建：构建会发布在精确匹配的名字下，等于悄悄选了胜者。控制台凭这个标志渲染构建动作——模型行的「构建 Pack」按钮（导入 → 构建 → 运行）、运行页的「构建并运行」——不点名任何引擎。
- **完成即翻闸门。** 构建完成会重扫模型的 meta（`rescanModelMeta`）——判定是磁盘的函数，而 pack 是新的磁盘状态——于是控制台下一次轮询就把这个引擎变成可启动，不需要重启、不需要 profile。

### 10. 安装事实属于引擎设置，不属于每模型运行时（2026-11-26）

§8 在每模型 profile 里留了三个从来不是模型事实的覆盖项：`workspace`、`dataRoot`、`python` 描述的是**安装**——一台机器一份，所有模型共享。放在每模型层，发现失败就得每个模型重填一遍，这是错误的层。

- **`EngineRuntime.setup?` 是契约**（`EngineSetupSpec`：intro + `EngineFieldSpec[]` + `normalize`），像 profile spec 一样序列化到 `/engines` 行上，由引擎页通用渲染，存进 `local-settings.json` 的 `engineSetup[engineId]`。设置路由经由持有引擎的 `normalize` 校验，自己不认识任何字段名。
- **解析链：setup → 环境变量（`STRATA_HOME`/`STRATA_DATA`）→ 从模型路径发现 → binary 锚点。** 显式的安装路径是运维意图，所以排在发现之前；没有 setup 时，位于另一棵树里的模型仍然按自己的树解析。
- **表单预填发现结果（2026-11-26 修订）。** setup 字段可以声明 `picker: 'directory' | 'file'`（用服务端 `FilePickerModal` 渲染），spec 可以提供 `resolve(ctx): Record<string, string>`——同一条发现链，但去掉模型路径、去掉已存覆盖（过期的 pin 不能被当成"发现答案"回显）。设置路由把结果暴露为 `engineSetupResolved`；控制台显示 stored ?? resolved，保存时把**显示出来**的值固化为 pin——运维看到的路径就是运行的路径。清空字段即交还给自动发现。解析值**跟随**另一个设置的字段（Strata 的 `python` ← 工作区的 `.venv`）声明 `derived: true`：解析值只以占位符幽灵显示，未被亲手编辑就永不固化——固化派生值只会在它跟随的字段变动后变成过期路径。
- **每模型 profile 删掉这三个键。** `normalize` 本来就丢未知键，所以旧版本写入的 `workspace`/`root` 会被忽略而不是报错。留在每模型层的是真正每模型的东西：`mtp`、`mmproj` 逃生舱，以及启动调优（`kv`、`maxContext`）。pack 目录本身保持**不可配置**（§9，§11 进一步强化）：它从数据根下的模型文件夹名推导，构建也发布到那里。

### 11. Pack 覆盖也拿掉了（2026-11-26）

§8 把 `pack` 留在 profile 里，作为两个 pack 同等匹配时的裁决手段。但它一旦被渲染成表单字段，对每个一辈子也遇不到打平的运维来说，读起来都是「请配置你的 pack」——它服务的唯一场景是千年一遇的撞名，而为了一个撞名存在的字段会让常态看起来像是没配完。`StrataProfile.pack` 就此删除：

- **匹配归匹配器，构建归构建器，仅此而已。** `resolveStrataLayout` 无条件走 `matchPack`；旧版本存下的 `pack` 键和其他退役键一样被 `normalize` 忽略。
- **打平在磁盘上解决，不在表单里。** 拒绝理由仍然列出两个候选，现在还给出解法——重命名或删掉多余的，只保留由这个模型构建出来的那个。靠表单里手填一个 pack 路径来裁决来源，本来就不安全：这个决定属于证据所在的地方——packs 目录本身。

### 12. 对着 server.py 源码核实的集成契约（2026-11-26）

对厂商前端（`serve/server.py`，约 5000 行）的一次通读确定了集成可以深入到什么程度。每条结论及其后果：

- **server.py 是监管器，不是薄壳。** 它持有 tokenizer、chat 模板、请求准入（FIFO + batch 槽位）、vision 编码器、引擎重启预算（3 次）和引擎静默看门狗（300 秒）。直接拉起 `strata.exe` 等于把这些全部重写——exe 是没有 tokenizer 的 stdin 工作进程，参数解析零容忍（任何未知 flag 退出码 2）。网关自己的 `autoRestart` 叠在它上面：server.py 重启的是**引擎**，runner 重启的是 server.py。
- **就绪契约天然成立。** `StrataEngine.__init__` 会阻塞到引擎打印 `READY`，server.py 在此之后才绑定端口。因此 runner 基于连接的探测把数分钟的冷加载读作「连接拒绝 = starting」，恰在服务器能应答时翻成 `ready`；`LOCAL_RUN_READY_TIMEOUT_MS`（10 分钟）守在这个窗口上。**`--lazy` / `lazy_load` / `idle_unload_s` 永远不得写进生成的配置**：它们把契约颠倒过来（端口先于权重——`loaded:false` 的 200 `/health` 会把 run 标成 ready，而第一个请求要堵上几分钟）。生成器一个都不写。
- **`parallel` 是唯一的并发旋钮，而且它是配置键，不是引擎参数。** `"parallel": N`（2-8）由 server.py 内部翻译成引擎的 `--batch N`（`parallel_args()`）；把 `--batch` 直接写进 `args` 会绕过服务器自己的簿记。它作为每模型 profile 的可选字段暴露。网关**刻意不算推荐值**：厂商的推荐规则（专家缓存在槽位之外还须装得下一半专家；槽位占缓存不超过五分之一；最多 4 槽——32K 下每槽约 0.56 GiB 显存，专家主要走内存时单请求慢 10-25%）属于厂商的 setup 并随之演化；引擎会把任何请求值裁剪到放得下的程度，所以这个字段取任何值都安全，而留空（一个接一个）对单卡机器仍是正确默认。
- **启动抽屉的 `extraArgs` 落在引擎上**（配置的 `args`）：是给引擎参数用的（`--pool-workers`、`--adapt-async`……）。服务级 flag 填进去（`--gpu`、`--lazy`）会到达一个对未知参数直接退出 2 的 exe——这与每个引擎的裸 argv 字段是同一类踩坑点，写进文档而不是掩盖。
- **`--gpu` / 多卡层切分刻意不接。** server.py 接受 `gpu`（单卡或切分列表）并会计算 `layer_split`，但这台网关面对的机器，正确默认是单卡启动；多卡选择器需要先有多卡探测管线，而一个喂了一半的 `gpu` 值比没有更糟。

### 13. 布局属于网关，不是模型旁边的一份检出（2026-11-27）

§8 从模型文件向上找一棵厂商目录树（`Strata-main/serve/server.py` 配 `Strata-data`）。那是开发者的检出。只装了引擎的机器，`<ocrHome>/engines/strata/<版本>-<目标>` 里只有 `strata.exe` 和 `strata-vision.exe`。这个 exe 仍然不是 HTTP 服务（§7），所以安装还会带上发行包里的 control bundle。

- **两个目录，都在网关主目录下。** `<ocrHome>/strata/runtime` 是 control bundle（`serve/server.py` 和它自带的 Python）。`<ocrHome>/strata/data` 放 `packs/`、`models/`、`mtp/`，启动需要时创建。生成的配置仍在 `<ocrHome>/strata/configs`。模型文件留在注册表原来的位置。pack 按模型文件夹名，在我们自己的数据目录下匹配。
- **跑的 exe 是网关装的那一份。** runtime 树里碰巧有的二进制不是第二台引擎，也不会被优先选用。
- **草稿器由前端适配，网关只给底线。** 生成的配置按运维的选择写 `drafting`：`auto`（默认）、`mtp`、`dflash2` 或 `off`，以及这次安装的 `backend`（`rocm` 写成 `hip`）。`off` 同时写 `mtp: false`。`dflash2` 和 `off` 不加 `--mtp`。启动时 `server.py` 按这张显卡、这个模型文件、磁盘上有的草稿器，在 DFlash2、MTP 和无之间选择，选中 DFlash2 时会改写 `--spec`。原生 IQ pack（有 `native_experts.txt`）仍会在生成参数里带 `--spec 4`，因为完全没有窗口时引擎以退出码 2 拒绝。不是原生 pack 的不写。`--mtp` 只在选择不是 `dflash2`/`off` 且 `<ocrHome>/strata/data/mtp/rt` 存在时才加。自有路径（`gguf-inplace`）系列没有这个目录：它的深度来自目录声明的 `--mtp N`（用文件里的 MTP 块做草稿），`off` 同样会把它去掉——草稿开关回答的是同一个问题。「Drafting: MTP (the DFlash2 drafter isn't downloaded yet)」是这次选择，不是拒绝本身。
- **DFlash2 草稿器在引擎页下载，启动时不下。** Strata 卡片用 control bundle 自带的 Python 跑 `strata drafting fetch`，写到 `<ocrHome>/strata/data`。`HF_ENDPOINT` 取本地设置里已经生效的镜像地址。同一张卡片可以停下这次下载，已下的部分保留，下次接着下。MTP 草稿层是另一份文件，这次不下。
- **缓存的判定会重算。** `META_SCAN_VERSION` 现在是 7（数字以 `model-store.ts` 为准；判定门每放宽一次就抬一代，当前这一代涵盖：成品 pack 的 dense 锚点、投影器扫描覆盖到目录下载的文件夹、以及 `preparable` 标志）。更早代次扫过的行可能因为模型文件躺在一份检出里就写成 `serves: true`，也不会给「只缺 pack」带上 `buildable`。已装模型页用 `family` 表示兼容，用 `buildable` 放出「构建 Pack」，用 `reason` 说明为什么还不能启动。代次不是运行时目录的时钟：control bundle 落地之前扫过的行会继续说缺 `serve/server.py`。下一次列出已装模型时，会重算「架构匹配但不能启动」的判定（`strataDiskStale`）；引擎安装完成也会整表重扫，所以不用再抬一代版本号，「构建 Pack」就会出现。
- **引擎页显示这些路径。** `setup.resolve` 返回 `runtime`、`data` 和解释器（`runtime/python/python.exe`，否则该目录的 `.venv`），文件还没落地也照样返回。一个写着「自动发现」的空框会把安装真正用的目录藏起来。手填的 pin 仍然覆盖；一个看起来不像它所命名之物的 pin 会被忽略。清空字段就回到这几个目录。
- **control bundle 是伴随资源**，不在引擎压缩包里：`strata-control-<引擎版本>-<系统>-<架构>.zip`（Windows）或 `.tar.gz`，解压到 `strata/runtime`。引擎包仍可单独安装；发行里没有这份 bundle 时，启动会点名缺的前端。

## 后果

- 新增引擎会触及：它自己的运行时模块、目录记录、i18n 文案、profile 字段描述。**不会**触及 runner、路由、模型库、`gguf.ts` 或控制台。
- 运行表单已是数据驱动。不在描述里的字段无法被输入；运维手写、控制台不渲染的字段在保存后原样保留（表单克隆已存对象，只覆盖自己的键）。
- 被阻挡的引擎自己说话。拒绝文案是运行时给出的英文原文，不是本地化字符串——这是有意的取舍：准确的原因胜过错误的翻译，同一句话也会落在运行日志里。
- 共享形状不再点任何引擎的名字。`strataFamily` 是最后一个：它已从 `EngineSupport` 与新写入的 meta 中移除（字段仅作为可选、已弃用的读取保留，供本 ADR 之前缓存的记录使用）。家族判断全部落在逐引擎 verdict 的 `engines[id].family` 上，控制台读的就是它。
- 分层规划器未被改动，仍是唯一的放置估算者；声明 `placement: 'engine'` 的引擎永远不会拿到分层条。
- 运行时可以拉起一个启动器，而不是模型二进制（§7）。它唯一不能做的事，是假设这两者是同一个进程，或假设引擎接受网关的 `--port`。

## 修订 — 2026-11-26：能力开关与下拉式参数字段

- `EngineRunControls` 新增 `spec` 与 `vision`。它们命名的是能力（预测草稿头、
  视觉腿），不是机制：运行页为每个能力渲染「自动/关闭」开关，"off" 如何表达由
  引擎自己的 profile 决定。Strata 的表达是 `mtp` / `mmproj` 键上的 `'off'`
  哨兵——跳过自动发现，本次启动不跑草稿或只跑文本，声明 chips 随之变化。控制台
  写入哨兵时仍然不点名任何引擎：它只写字段描述符声明的键。
- 参数字段一律渲染为下拉，禁用原生 `<select>`：`select` 字段的选项可在字面
  label 之外携带 `labelKey`（i18n），`customizable: true` 会追加「自定义…」
  选项，把下拉切换为手填路径输入——常见情况是点选，稀有的路径覆盖依然可行。
  Strata 的 `maxContext` 是 `CTX_LADDER` 上的下拉（与运行页 ctx 阶梯同一来源）。

## 修订 — 2026-11-27：每个会草稿的引擎自己列出选项

运行页不再给所有引擎画同一个「自动/关闭」。它渲染 label 为 `localModels.runSpec` 的 profile 下拉，选项就是该引擎的。Strata 是 `auto`（空）、`mtp`、`dflash2`、`off`。llama.cpp 是当前安装的构建在 `--spec-type` 里打印的值，去掉 `none`（空选项就是关闭）。控制台显示 llama.cpp 投机解码文档里的名字：小模型、EAGLE-3、MTP、DFlash、DFlash2、DSpark、LiliCorr，以及 n-gram 几种。EAGLE-3、DFlash、DFlash2、DSpark、LiliCorr 和小模型另存 `draftModel`，启动时传 `-md`。MTP 读主文件里的头，不另要文件。这一版的列表里没有 `draft-dspine`，所以不提供。`draft-*` 没填文件就在拉起进程之前拒绝。导入、下载，以及本地模型页和运行页的「检测」，会在模型上记下 `draftMatch`。本地模型页的每一行列出这些名字。n-gram 始终可用；MTP 只在文件元数据里有 `nextn` 时可用；带名字的草稿器只在另一份已安装 GGUF 和目标模型同名时可用；Strata 的 MTP / DFlash2 只在网关数据目录里已经有那份文件时可用。预测草稿器只有**一个**控件：引擎把该字段标成 `runPageOwned`，运行页渲染它（连同配套的草稿 GGUF），启动参数抽屉跳过所有带此标记的字段——控制台按这个标记过滤，绝不按字段 key 或 label 匹配，所以同一个已存值不会出现两个按钮，字段改名也不会让过滤失效。引擎接受的选项都留着，检测只记下磁盘上有什么，不把选项拿掉。「已经不能用」是 **profile 的事实，不是扫描的事实**：需要 GGUF 却没在 profile 里填路径的 `draft-*` 会被丢掉，本版本不提供的类型也会被丢掉——而放在 models 根之外的草稿 GGUF（共享草稿目录、手输路径）和尚未下载的 Strata 模式都会保留，因为下拉的磁盘清单回答的是「该提供什么」，不是「该保留什么」。视觉投影器的路径记在这个模型的该引擎配置上，在图片识别开关下面填写；留空则在模型旁边或数据目录的 models 里找一份。第一次恰好配上一个 GGUF 时，llama.cpp 的 profile 会选上它；之后的检测只刷新列表，不覆盖运维已经选过的，除非那个选项已经不能用。

## 修订 — 2026-11-28：资源开关写的是数字，速度是实测的

运行页的资源开关不再只是预览输入。它按厂商自己的规则（`native-resources.mjs`）落到接受它的引擎上：Strata 的生成配置写入 `--vram-reserve-mib`，「留出空间」还写入 `env` 里的 `STRATA_RAM_KEEP_GIB`（配置的 `env` 由 `server.py` 并入引擎环境）。带显示输出的 16 GB 及以下显卡保留 1536 MiB，更大的卡保留 1024 MiB（显卡侧视觉读取器为 2048）；「留出空间」另外要求显卡的五分之一，16 GB 以下封顶 1536，并要求内存的五分之一、夹在 5 到 8 GiB 之间。读不到显存时按显示卡算，绝不当无头卡。声明面板会打印将要写出的预留值，开关和效果在同一屏。数字都在 `local/resources.ts`，由引擎生效，网关不自造。

在计划的「预计速度」旁边，控制台提供一次实测：固定提示（192 个 token）直接打到运行中引擎自己的 OpenAI 接口，用引擎的 `usage.completion_tokens` 除以实际耗时。这是引擎的计数，不是估算；所有模型用同一段提示，两次读数才可比。

「调优」是同一套实测用在几个候选上，不是参数搜索（`local/tune.ts`）：当前的（上下文，资源模式）、同一上下文的另一种资源模式、以及最多两个更小的上下文（KV 变小会把显存还给专家缓存）。每个候选都是一次完整加载，所以任务可取消，并显示进行到第几个。胜出的值存到普通启动会读的地方——引擎配置上的 `maxContext` 加上 `resourceMode`（运行页用它初始化开关）——并让模型继续以它运行。这个「存」只对 profile **声明了**这两个键的引擎成立（Strata）：`setEngineProfile` 走引擎自己的 `normalize`，网关放置的引擎（llama.cpp，上下文和资源模式来自启动表单）会把它们丢掉。所以任务会如实报告 `persisted: false`，控制台如实说明，而不是宣称一次下一次加载就会打脸的「已保存」。另外，每次运维侧成功的 Start（以及调优胜出后的重新拉起——从不写搜索中的候选）会把提交的表单写到 `InstalledModel.launchDefaults[engineId]`：这是宿主侧存储，不是引擎 profile，所以 profile 里不存 ctx 的网关放置引擎也能在下次打开时回到上次启动的表单。运行页的预填顺序是：进行中的 run → 这份 defaults → 引擎 profile 的 `resourceMode`（前两者都没有时）。调优不改引擎自己的 env 调参、不下载，也不写厂商写的运行配置。

## 修订 — 2026-11-28：引擎自带的目录就是下载清单

模型市场里加一个「Strata 专区」如果做成人工策展列表，那就是把厂商目录拙劣地复述一遍：它需要的钉子（提交、文件清单、每文件大小与 sha256）本来就可机读。厂商有两份目录，只有一份对网关有用：

| 目录 | 位置 | 状态 |
|---|---|---|
| 签名 feed（`strata-feed.json` + Ed25519 `.sig`） | 发布资产 | 只装版本发布之后**新增**的模型，`models` 成员当前为空 |
| 发布包自己的表（`FAMILIES`、`OWN_PATH_FAMILIES`、`MODELS`、`HF_REVISIONS`、`REPO_PINS`、`REV_PINS`） | 已安装控制包里的 `setup.py` | 每个 Strata 安装都提供的官方清单 |

`EngineRuntime.catalog?()` 是扩展点（§5 的第六个接缝），`backend/src/local/strata-catalog.ts` 用控制包**自己的解释器执行控制包**来回答它。TypeScript 侧不复述任何事实：文件名来自 `model_file`/`model_quant`，分片数来自 `model_shards`，提交来自 `model_hf`，校验和来自 `REPO_PINS` / `REV_PINS`。结果按控制包签名（`setup.py` / `VERSION` 的 mtime + 大小）**和**算出 fit 结论所依据的机器参数缓存，放在一个很小的有界 map 里——单个槽位会来回失效：启动或打包是用**不带机器参数**的方式判定模型属于哪个系列（`catalogFamilyFor`），控制台则带着本机数字读，单槽位会让「装过一次之后的每次控制台访问」都重跑一遍解释器。厂商发新版就重读，其他时候没有代价。

`EngineRuntime.drafter?` 是相邻的那条声明：`true` 表示该引擎依赖网关可以为它获取的可选草稿器文件，于是控制台**按声明**渲染引擎卡片上的草稿器行（由与引擎无关的 `/local-models/settings/drafter` 路由供数）。它不是 `engine.id === '<id>'`：控制台里的引擎 id 分支正是 `registerEngine()` 要消除的耦合，否则第二个带草稿器的引擎又要改一次控制台。

控制台是另一半：探测（`POST /detect`）要跑几秒厂商 CLI，现在会把结果**写进**网关那份短时 detect 缓存，紧接着的目录读取直接复用这些机器参数，不再第二次探测。控制台把探测结果、引擎和目录表记在模块作用域（和它的浏览位置一样），再次进入时先用它们出画面，再在后台校验——要等几秒服务端干活才出现的 tab，操作者根本看不到它出现。

- `GET /api/admin/local-models/engines/:id/catalog` 返回目录或 `null`。`EngineRuntimeInfo.catalog` 告诉控制台要不要显示这个 tab；tab 的名字取 `/engines` 里引擎自己的名字，所以控制台代码里仍然不点名任何引擎。
- `POST .../engines/:id/catalog/download` 安装一个条目：`downloadCatalogModel` 按**钉住的提交**下载每个钉住的文件（下载器新增 `revision`），逐个按引擎的摘要校验，然后以 shard 1 为锚注册**一行**。这样装进来的是厂商的产物，不是「同一个仓库名在 `main` 上的东西」。
- 一个系列的**权重落位方式**是声明的，不是猜的，网关对每种都有对应路径（`EngineCatalogLayout`）：`gguf-pack`（Flash-Next 各系列用 `iq_pack.py` 打包钉住的 GGUF）、`gguf-inplace`（引擎直读 GGUF——Qwen3.6——准备步骤是 `strata_tokenizer.py`，启动是 `--native <gguf> --mtp N` 并在配置里写架构，**没有** `--pack`）、`ready-pack`（权重本身就是引擎格式，每个文件带角色：`pack` / `dense` / `ple` / `embd`）。三种都能从引擎钉住的文件安装：成品 pack 的仓库布局**就是**启动布局，所以下载按仓库内相对路径落位，启动时按角色点名（`--pack <pack> --native <dense> --native-dense-gguf <dense> --ple-gguf <ple> --embd-gguf <embd>`），不需要打包。dense GGUF 是注册锚点，它**本来就是 dense**（路由专家在 `pack/` 里），所以只有这种落位绕过 MoE 头部检查——解析出来的角色文件才是断言。视觉投影器用条目自己的钉子，从锚点所在的仓库根解析（成品 pack 保留 Qwen 未量化的视觉塔，所以读图和所有 Flash-Next 模型用的是同一个 `mmproj`）；通用的 `mmproj-*.gguf` 扫描（现在也覆盖目录下载的 `<owner>/<repo>` 目录）只是系列没声明投影器时的回退。落位同时是**运行属性**，控制台在每个系列表头上显示（打包参数，或架构 + MTP 深度，或成品 pack 的角色），徽标说明引擎会怎样使用这些权重，而不是能不能安装。

pack 参数是让这件事变成 ADR 修订而不是纯 UI 改动的原因。§9 的 build 只传 `--gguf` 和 `--out`，所以通过网关打包 Unsloth 或 Gyro 系列，产出的 pack 厂商从未验证过：这两族 `iq_pack.py` 需要 `--compat-bf16`，Coder 的启动还需要它自己的专家档案（`data/expert-profile-coder.bin`）。现在 `build()` 会追加匹配系列的 `pack_args`，布局发现优先使用系列自己的 `packProfile`，而不是通用的 `data/expert-profile.bin`。两者都按**钉住的文件名**查找——目录不认识的文件不会凭空得到参数。

### 构建是一条链，目录安装是一次判断（2026-11-28）

第一版目录留下的三处缺口，全部在**接缝**上补齐（而不是写进 Strata），因为每一条都是关于「引擎」的通用事实：

- **build 是带逐步完成判定的序列**。`EngineLeg` 新增 `skipIf?: () => boolean`（在 spawn 前一刻求值）与 `env?: Record<string, string>`；`executeLegs` 按序执行，已满足的步骤只记一行 `already present, skipped`。「已经准备好的不再做一遍」由引擎逐步声明，而不是网关靠文件名猜——这正是「只想补一个可选产物时跳过 60 GB 重打包」和「重启后从链中间续跑」的依据。
- **「能跑，但还不完整」是一等结论**。`EngineServeVerdict` 新增 `preparable`：模型能跑，而引擎还能派生让它更好的东西（Strata：MTP 投机解码层，约 2× 解码，~5 GB，来自原版 checkpoint，经 `mtp_fetch.py` → `mtp_pack.py` → `mtp_rt.py`）。`prepareAfterDownload` 在 `buildable` 或 `preparable` 时都会启动构建，所以目录安装会把刚放好的模型做完，而不是留下一个看不见的速度差；已安装行的 Pack 动作读同一个标志。可选产物绝不阻塞必需产物：工作区没有那几个工具时，干脆不产生 draft legs。这一层只属于 Flash-Next 系列——直读系列（`qwen36`）用的是文件自带的 MTP 块，所以根本不为它提供这条链（否则会为启动时读不到的 drafter 花掉 ~5 GB）。当每一步都已经满足时，build 以 `code: 'nothing-to-do'` 拒绝，调用方据此视为「无事可做」而不是失败，因此不会弹出承诺准备的提示。
- **目录条目声明它需要什么，由网关判断**。模型新增 `requires?: string[]`（与目标推荐同一套机器词汇：`nvidia`），`minEngine` 本来就有；`catalogModelGate()` 用本机事实与**已安装**引擎版本解析两者，目录读取会给被挡住的行走上 `gates`，下载路由以 `409 catalog-not-installable` 拒绝。无法识别的 requirement 词**失败关闭**——这个字段存在就是因为缺了它模型会坏。挡住的正是那种「129 GB 下完、启动时才被 AMD 或旧引擎拒绝」的浪费。
- **锚点只解析一次**。`EngineCatalogModel.anchor` 由目录读取器算出（成品 pack 用 dense 半，其余用 shard 1），安装路由与控制台注册、展示同一次传输，而不是各自推导（§11 警告的 drift twin）。
- **共享字节做硬链接，不重复下载**。引擎目录经常把同一个文件钉进多个模型（Strata 的两个 NVFP4 仓库共用 51 GB 的 n-gram 表和 1.3 GB 的 embedding，厂商用硬链接复用）。网关维护内容索引（`<modelsRoot>/catalog-files.json`，只在**摘要校验通过后**写入），第二次落位用 `linkSync`，文件系统拒绝时回退为正常下载。两个模型仍可各自独立删除（inode 在任一侧 unlink 后存活），索引里的文件消失时回退网络。索引命中还要求该文件仍带自己的 `.sha256` 校验标记：索引是便利记录，标记才是「这个路径被校验过」的断言，缺了它（手工拷入、备份还原）的文件绝不作为「已校验字节」硬链接给别的模型。
- **目录读取的缓存对成功与失败不对称**。成功按 bundle 签名（`setup.py` / `VERSION` 的 mtime+大小）加机器参数缓存，厂商发新版才重读；失败只缓存一分钟——抽取要跑一次 bundle 的解释器、上限 60 秒，机器繁忙时超时一次就把「无目录」钉死到运维重装引擎为止。

回归面是 `backend/tests/local/strata-catalog.test.ts`（保留钉子、丢弃未钉住的文件、折叠厂商重复的分片清单、成品 pack 的角色保留、锚点与 `requires`）与 `backend/tests/local/strata-runtime.test.ts`（成品 pack 的角色 argv、dense 锚点、pack 之后的 draft 链与逐步跳过），`backend/tests/local/build-jobs.test.ts`（已满足的步骤不 spawn；能跑但缺 draft 层会启动构建），`backend/tests/local/engines.test.ts`（目录门与真实的发布资产拼写）、`backend/tests/local/catalog-dedupe.test.ts`（内容索引）以及 `backend/tests/local/fresh-install.test.ts`（用桩化的发布源完成整条引擎 + 前端的安装，以及磁盘门）。

### 全新机器才是真正的测试（2026-11-28）

上面所有内容都是在一台已经装好引擎的机器上开发的。按「空 OCR home、什么都没下载」重新审计，找到五处悄悄依赖本机既有状态的地方：

- **发布资产的拼写是厂商的，不是我们的**。Linux CUDA 构建的尾部写 `cuda12`（没有重复的 `cuda-`），而且可能只提供构建变体（`cuda12-noavx2-experimental`）；前端归档同时以 `strata-control-`（当前）和 `strata-terminal-`（0.1.69 那一代）出现过。`matchAssets` 改为按变体的**前导 token** 匹配（接受 `-<构建变体>` 后缀，精确拼写优先，引擎版本新的优先），并探测两种前端命名。当本机推荐的目标在**当前发布**里没有对应构建时，回退到第一个可安装目标，而不是把安装按钮指向一个被禁用的 chip。
- **前端归档可能被套在一层目录里**。`strata-terminal-` 归档的树根在一个单独目录下（厂商自己的安装器正是这样 hoist 的），而运行时只在 `<ocrHome>/strata/runtime` 的**根**找 `serve/server.py`。`hoistSingleRoot()` 只在「唯一子目录且带 bundle 标记（`serve/`、`BUNDLE.json`、`VERSION`）」时才上提，已经位于根目录的归档不受影响。
- **相对符号链接是相对于链接自身目录的**。随包提供的 Python 运行时通过 `bin/python3 -> python3.12` 访问；把该目标当成相对归档根解析会改写成 `../../python3.12`，于是 Linux / macOS 上任何一次启动都失败。`extractTarGz` 现在保留链接原文，拒绝绝对目标与逃出目标的链接（跳过，绝不让整个归档失败）。
- **先装引擎，再装目录模型**。目录是从**已安装的引擎包**里读出来的，所以没装引擎的机器没有东西可读：`/catalog` 返回 `catalog: null` 并提示「先安装 <引擎>」，`/catalog/download` 返回 `409 engine-not-installed`（以前说「这个引擎没有自带模型目录」）。依赖探测报告缺失的目标，会在传输开始前以 `409 target-requirements-unmet` 拒绝，控制台同时禁用该 chip 并点名缺少的运行时——**从未运行过的探测保持宽松**（离线机器照常可用）。
- **先查空间，再动手**。`downloadCatalogModel` 用「还要写的字节」（已在磁盘或已在内容索引里的文件不计入，所以续传不会被误拒）加 1 GiB 余量，与模型所在卷的空闲空间比较，不够就返回 `insufficient-disk` 并同时给出两个数字。解包失败若本质是 Windows 路径过长，会附上厂商自己的建议（把 `OCR_HOME` 指到更短的目录）。

`backend/tests/local/fresh-install.test.ts` 用桩化发布源证明了整条路径：资产名进来，引擎装好，前端被上提到 `<ocrHome>/strata/runtime`，启动解析出工作区与解释器，只把 PACK 报为缺失。
该 tab 把每个系列渲染成一行**默认收缩**的手风琴（标题 · 作者 · 尺寸数 · 大小区间 · 可安装性），并且系列**各自独立展开**——可以同时开多个。单开曾经实现过又**撤销**了：纸面上更整洁（收缩表头已经写了每个系列的大小区间，所以展开只意味着「我要在这个系列里挑尺寸」），但点开位于展开体下方的那一个时，上一个会收起、被点的这一个会展开，于是指针**下方**的所有表头都会移动。在这个页面上那读起来就是列表在跳，比它省下的高度更糟——参照表不该在光标底下移动。收缩是默认值，也不持久化。指示器放在**行首**（折叠时右向箭头，展开时改为下向并染上强调色）——收缩的手风琴里，眼睛正是在左边缘找「后面还有内容」；右端改为放数字，不再放第二个箭头。展开后的内容是该卡片里的普通行，绝不套第二层卡片：body 本身就是容器，自己带边框的行读起来像一个浮空的盒子。

一行尺寸把操作者真正会比较的三个数字做成**微标**放在名字那一行，各带图标（下载 · 内存 · 显存），不用标签也能读：下载字节、引擎规划的系统内存、以及这个尺寸在**本机**上会占用的显存。最后一个是引擎自己的分配结果（`gpu_fit.fit`），不是网关估算：控制台把检测到的 `ramGb`/`vramGb` 传上去，控制包算出 `vram_use_gb` 和 `fits` / `tight` / `spills` 结论；`spills`（部分专家要从 SSD 读）额外加一个琥珀色警示标。机器参数是目录缓存键的一部分，所以加内存后会重读，而不是继续显示旧结论。喂给 `fit()` 的「需求」必须是厂商自己的内存数字——Gyro 的合计（`mem_total` + `ram_gb`），否则取专家字节（`arena_gb`），再否则取规划值——**绝不能用下载量**：Flash-Next 的下载里含 28.8 GB 的 n-gram 表，它每个 token 都从 SSD 读、从不常驻，用下载量当需求会把厂商说「装得下」的机器全标成 `spills`。

每个尺寸的说明与来源信息**默认不显示**。展开的系列是一张对照表——按数字挑尺寸——每行再压两行说明，十二个尺寸就变成一堵 10px 小字墙，而且每行自己的省略号还吃掉了句子后半段。这些信息仍有两条入口：行本身的 tooltip（说明、`repo@commit`、引擎下限、分片数），以及工具条上的 **「显示详情」** 开关——它把同样的行内文本渲染给正在「读」而不是在「比」的操作者。标签用动词短语而不是名词：这个控件带按下状态，写「详情」读起来像一个分类，写「显示详情」才说清了点下去会发生什么。系列说明同理：默认不显示，放在表头 tooltip 里，开关打开时才铺开。但**拒绝理由**（本控制台不可安装）不属于详情——它解释的是一个动作为何缺席，所以永远显示。

对齐是一套系统，不是逐行微调。系列表头是固定列布局（指示器 · 标题 · 作者 · 标记 · 计数）并带 44px 下限，所以每个表头等高，计数钉在卡片的内右缘。展开体按表头的指示器列宽度内缩（10 + 16 + 8），所以尺寸行的**名字**与系列标题同 x——子项对齐父项的**文字**，而不是它的展开箭头。尺寸行是两列栅格，右缘与表头一致，所以下载按钮在系列的尺寸数字下方排成一列。只有作者那一行允许截断：它是唯一一个截掉也不会让操作者损失信息的字段。

### 下载完≠能运行：准备步骤自己会跑（2026-11-28）

「已下载」和「能运行」是两个状态，把这个差距留给操作者自己发现，就会变成一个没人预期的 Pack 按钮。所以目录下载在引擎判定该模型的启动输入「可推导」（`buildable`）时，会**自己完成准备**：路由重读文件头、向 `engineSupportFor` 取**这个引擎**的判定，然后启动构建任务。结果事件带 `prepare: { status: 'started', jobId }` 或 `{ status: 'refused', code, error }`——是在既有单条 result 上追加字段，流契约不变。

**重试**刻意复用已有路径：失败的构建会释放「同一模型只允许一个构建」的槽位，并且**不重扫**（磁盘没变），所以模型仍是 `serves:false, buildable:true`——它的 Pack 按钮还在，点它就是一个新任务。`build-jobs.test.ts` 正好钉住这条（失败 → 仍可构建 → 重试完成 → serves 变 true）。因此跑了几小时中途挂掉的 pack，从控制台重试即可，不需要重新下载。

同一规则带来两个后果：

- 直读族的门控现在要求一次完整运行写出的**整套分词器**（`vocab.json`、`merges.txt`、`token_type.json`、`tokenizer.json`）。厂商工具**先写 `vocab.json`**，所以一次中断的准备会留下一个「它自己的存在性检查也认可」的目录，而引擎还缺其余文件——这是「看起来准备好了」和「真的准备好了」第一次分叉的地方。
- **头读不出来是独立的一种判定**。它原来会回答「没有路由专家（dense）」，让操作者去找另一个模型，而真因是**文件**（分片 2 当成 1、下载被截断）。两种判定现在要求不同的修法。

自动准备**只作用于目录下载**。Hub 搜索下载的是任意 GGUF，其 pack 厂商从未验证过，替它静默启动一个数小时的打包，和「把一次官方安装收尾」不是同一个决定；那条路径仍保留手动 Pack。

## 修订 — 2026-12-06：llama.cpp 的自动与 Strata 对齐；下拉少给人看

llama.cpp 空的 `specType` 不再表示「关闭」，而是**自动**，与 Strata 缺省的 `drafting` 同形：`resolveLlamaDraft` / `pickLlamaAutoDraft` 按配对草稿 GGUF 优先（DFlash2 → EAGLE-3 → DFlash → DSpark → LiliCorr → 小模型），再 MTP，永不默认 n-gram。显式 `off` 才关闭。因此两边的占位都是 `runSpecAuto`；检测也不再在首次扫描时把选项写入 profile——`draftMatch` 挂在 `EngineRunFacts` 上，启动时自动解析即可。

控制台按 `draftMatch.choices` 过滤下拉（n-gram 收成一条 `ngram-simple`；当前已选值始终保留，以免 models 根外的手输路径被抹掉）。配对草稿路径改成一行状态，「改路径」才展开输入框。预计速度旁注明未含草稿加速——要看加速请点测速。
