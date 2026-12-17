# ADR-0045 — 引擎注册运行时，网关不再提名字

- 状态：已接受（已实现）
- 日期：2026-11-26
- 修订：ADR-0044 §4（Strata profile 只是一类通用 profile 的实例）、ADR-0043 §6（运行目标集合是开放的）

## 背景

ADR-0044 把 Strata 变成了第二个运行目标。它用的是"加第二个 case"最常见的方式：把引擎名字写进了每一层需要区别对待的地方。

| 层 | 它长出的 Strata 分支 |
| --- | --- |
| `gguf.ts` | `engineSupportFor` 对任何 GGUF 硬编码 `['llamacpp']`，当私有架构集合命中**且** `opts.strataProfile` 为真时再追加 `'strata'` |
| `runner.ts` | `const isStrata = engine.id === 'strata'`、profile 预检、分层绕过、`buildSpawnPlan` 返回 Strata argv、预留 `visionPort`、`servedNameFor` 读 `model.strata.modelName` |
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
  spawnPlan(facts, services): Promise<EngineSpawnSpec[] | { error }>;  // 到底起什么进程
  profile?: EngineProfileSpec;           // 运维必须提供什么
}
```

`EngineSpawnSpec` 形如 `{ key, cmd, args, cwd, aux, name?, port? }`。引擎进程是 `aux: false`；旁路进程是 `aux: true`，通过 `services.allocatePort()` 拿到自己的端口，其退出只被记录、不致命。这套机制是通用的，但它不是"随手发明一条旁路"的许可：图像走 stdin 工作进程的引擎根本没有端口可分配（§7）。运行记录因此保存 `aux: Array<{ name, pid, port? }>`，不再是 `visionPid`/`visionPort`。

`EngineProfileSpec` 承载：控制台渲染用的 schema（`groups` → `fields`，含 i18n key、类型、上下界、`required`）、路由调用的校验器、runner 预检的路径表、计划面板打印的 `describe()` 摘要，以及可选的 `servedName()`。

这个模块不导入 runner、路由或模型库。运行时是纯数据进出，可单独单测。

### 2. 网关只发问，不点名字

- `engineSupportFor(file, meta, profiles)` 把 `runtime.serves()` 折过整个注册表，自身不含任何引擎名。返回值携带逐引擎裁决（`serves`、`family`、`needsSetup`、`reason`），于是控制台用引擎自己的话解释被阻挡的原因，而不是靠翻译猜。
- `startLocalRun` 按裁决放行，预检 `profile.paths()`，经 `placement` 解析 ctx/ngl（gateway → `plan.ts`；engine → `resolveCtx`），再拉起 `spawnPlan()`。`buildSpawnPlan` 是异步的，因为运行时可能要分配端口。
- 控制台的命令面板走的是**同一套解析**和**同一个 `spawnPlan()`**，只是把 `EngineRunFacts.preview` 置位（`previewLocalLaunch` → `/plan` 的 `command`）：展示的 argv 就是点击启动会拉起的 argv，ctx/ngl 已解析。预览不得写入派生输入或占用任何资源——Strata 只给出 `strataConfigPath()` 将要使用的路径，而不调用 `writeStrataConfig`，所以打开面板不会留下操作者并未启动的配置。但文件里**是什么**仍然要报出来：spawn spec 的 `derived: [{ path, content }]` 携带真正会写到磁盘的那份字节（Strata 的运行配置本身就是引擎命令行，所以只有 `--config <文件>` 的 argv 会把真正的 `strata` argv 藏起来）；真实启动已经写好了文件，因此只报路径。预览里的端口是下一个空闲端口；真正启动时会重新分配，可能不同。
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
| argv 与旁路进程 | `runtime.spawnPlan()` | `startLocalRun` 拿到什么起什么 |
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

由此得到通用规则：**`spawnPlan()` 拉起的是"暴露网关要访问的那个端点"的进程，而它可能是一个启动器，不是模型进程。** 对 Strata 来说就是厂商前端，而它的 `strata-*.json` 运行配置（pack、native 分片、PLE 表、专家二进制、MTP 头、ctx、kv、pool workers、CUDA DLL 目录）就是引擎命令行。把这些重新打成网关字段，等于复制厂商的文件，还把 `--port` 与 `--prefill` 弄错了；所以 profile 只承载配置里没有的东西——而 §8 连这一点也去掉了：配置由网关生成。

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

profile 仍然存在，但只是**可选覆盖**：布局推不出来的产物（`mtp`、`mmproj`——安装事实已在 §10 移到引擎设置，pack 覆盖在 §11 移除），加上两个真正属于单次启动的旋钮（`kv`，以及 `maxContext`——自下面 2026-12-07 的 ctx 修订起它只回答 `auto`，控件是运行页的阶梯）。空记录是常态，这个引擎不会再设 `needsSetup`，`serves()` 也不再以「运维必须提供什么」为前提。

另外两处随之改变：

- `EngineProfileSpec.describe()` / `servedName()` 现在接收模型路径（`EngineProfileWhere`）：空 profile 是合法答案，而布局需要锚点。只给 profile 的签名只能靠编一个路径。
- `META_SCAN_VERSION` 升到 3：第 2 代的缓存行是在「没有 profile 就不能启动」这个前提下算的，而这个问题这个版本已经不问了。

### 9. Pack 也由我们来构建（2026-11-26）

§8 拿掉了配置表单，但还剩一个拒绝理由——「这个模型没有构建好的 pack」。这个问法错得和 §8 一样：打包器是工作区自带的工具（`tools/iq_pack.py`），工作区本来就是网关解析出来的，pack 的输出名也是厂商自己的约定（模型文件夹名小写——正是 `matchPack` 第一个尝试的精确匹配）。运维永远不该手跑打包器。

- **`EngineRuntime.build?` 就是这个能力**，和这里的一切一样是注册制的：它和 `spawnPlan()` 一样返回步骤，只是没有端口——构建不提供服务。Strata 的构建是**一个步骤**：`python tools/iq_pack.py --gguf <分片 1> --out packs/<模型文件夹小写>`。
- **构建不是 run**（`local/build-jobs.ts`）：没有端口、没有健康探测、没有收养、没有重启预算。步骤按顺序 spawn，输出流进每个任务自己的日志环，任务以 `done` / `failed` 收场。同一（模型，引擎）只允许一个进行中的构建——两个打包器写同一个 pack 目录会把两批写交错进同一份权重。构建日志与运行日志共用 runner 的行清洗和管道排空，两个抽屉读起来一致。
- **中断安全用的是打包器自己的契约，由我们这边强制执行。** `iq_pack.py` 最后才发布 `native_experts.txt`（「没有它的 pack 不算完成」），而 `looksLikePack` 现在**要求**它在场：一个只构建了一半的 pack——被中断构建的残骸——永远匹配不上，也就永远不可能被拿去服务。
- **判定本身携带这个提议。** 当唯一缺失的产物就是 pack（工作区、解释器、打包器都解析成功）时，`EngineServeVerdict.buildable` 置位。pack 平局仍是运维的决定，绝不触发构建：构建会发布在精确匹配的名字下，等于悄悄选了胜者。控制台凭这个标志渲染构建动作——模型行的「构建 Pack」按钮（导入 → 构建 → 运行）、运行页的「构建并运行」——不点名任何引擎。
- **完成即翻闸门。** 构建完成会重扫模型的 meta（`rescanModelMeta`）——判定是磁盘的函数，而 pack 是新的磁盘状态——于是控制台下一次轮询就把这个引擎变成可启动，不需要重启、不需要 profile。

### 10. 安装事实属于引擎设置，不属于每模型运行时（2026-11-26）

§8 在每模型 profile 里留了三个从来不是模型事实的覆盖项：`workspace`、`dataRoot`、`python` 描述的是**安装**——一台机器一份，所有模型共享。放在每模型层，发现失败就得每个模型重填一遍，这是错误的层。

- **`EngineRuntime.setup?` 是契约**（`EngineSetupSpec`：intro + `EngineFieldSpec[]` + `normalize`），像 profile spec 一样序列化到 `/engines` 行上，由引擎页通用渲染，存进 `local-settings.json` 的 `engineSetup[engineId]`。设置路由经由持有引擎的 `normalize` 校验，自己不认识任何字段名。
- **解析链：setup → 环境变量（`STRATA_HOME`/`STRATA_DATA`）→ 从模型路径发现 → binary 锚点。** 显式的安装路径是运维意图，所以排在发现之前；没有 setup 时，位于另一棵树里的模型仍然按自己的树解析。
- **表单预填发现结果（2026-11-26 修订）。** setup 字段可以声明 `picker: 'directory' | 'file'`（用服务端 `FilePickerModal` 渲染），spec 可以提供 `resolve(ctx): Record<string, string>`——同一条发现链，但去掉模型路径、去掉已存覆盖（过期的 pin 不能被当成"发现答案"回显）。设置路由把结果暴露为 `engineSetupResolved`；控制台显示 stored ?? resolved，保存时把**显示出来**的值固化为 pin——运维看到的路径就是运行的路径。清空字段即交还给自动发现。解析值**跟随**另一个设置的字段（Strata 的 `python` ← 工作区的 `.venv`）声明 `derived: true`：解析值只以占位符幽灵显示，未被亲手编辑就永不固化——固化派生值只会在它跟随的字段变动后变成过期路径。
- **每模型 profile 删掉这三个键。** `normalize` 本来就丢未知键，所以旧版本写入的 `workspace`/`root` 会被忽略而不是报错。留在每模型层的是真正每模型的东西：`mtp`、`mmproj` 逃生舱，以及启动调优（`kv`，以及作为 `auto` 答案的 `maxContext`——见下面 2026-12-07 的 ctx 修订）。pack 目录本身保持**不可配置**（§9，§11 进一步强化）：它从数据根下的模型文件夹名推导，构建也发布到那里。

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

- **两个目录，都在网关主目录下。** `<ocrHome>/engines/strata/runtime` 是 control bundle（`serve/server.py` 和它自带的 Python）。`<ocrHome>/engines/strata/data` 放 `packs/`、`models/`、`mtp/`，启动需要时创建。生成的配置仍在 `<ocrHome>/engines/strata/configs`。模型文件留在注册表原来的位置。pack 按模型文件夹名，在我们自己的数据目录下匹配。
- **跑的 exe 是网关装的那一份。** runtime 树里碰巧有的二进制不是第二台引擎，也不会被优先选用。
- **草稿器由前端适配，网关只给底线。** 生成的配置按运维的选择写 `drafting`：`auto`（默认）、`mtp`、`dflash2` 或 `off`，以及这次安装的 `backend`（`rocm` 写成 `hip`）。`off` 同时写 `mtp: false`。`dflash2` 和 `off` 不加 `--mtp`。启动时 `server.py` 按这张显卡、这个模型文件、磁盘上有的草稿器，在 DFlash2、MTP 和无之间选择，选中 DFlash2 时会改写 `--spec`。原生 IQ pack（有 `native_experts.txt`）仍会在生成参数里带 `--spec 4`，因为完全没有窗口时引擎以退出码 2 拒绝。不是原生 pack 的不写。`--mtp` 只在选择不是 `dflash2`/`off` 且 `<ocrHome>/engines/strata/data/mtp/rt` 存在时才加。自有路径（`gguf-inplace`）系列没有这个目录：它的深度来自目录声明的 `--mtp N`（用文件里的 MTP 块做草稿），`off` 同样会把它去掉——草稿开关回答的是同一个问题。「Drafting: MTP (the DFlash2 drafter isn't downloaded yet)」是这次选择，不是拒绝本身。
- **DFlash2 草稿器在引擎页下载，启动时不下。** Strata 卡片用 control bundle 自带的 Python 跑 `strata drafting fetch`，写到 `<ocrHome>/engines/strata/data`。`HF_ENDPOINT` 取本地设置里已经生效的镜像地址。同一张卡片可以停下这次下载，已下的部分保留，下次接着下。MTP 草稿层是另一份文件，这次不下。
- **缓存的判定会重算。** `META_SCAN_VERSION` 现在是 7（数字以 `model-store.ts` 为准；判定门每放宽一次就抬一代，当前这一代涵盖：成品 pack 的 dense 锚点、投影器扫描覆盖到目录下载的文件夹、以及 `preparable` 标志）。更早代次扫过的行可能因为模型文件躺在一份检出里就写成 `serves: true`，也不会给「只缺 pack」带上 `buildable`。已装模型页用 `family` 表示兼容，用 `buildable` 放出「构建 Pack」，用 `reason` 说明为什么还不能启动。代次不是运行时目录的时钟：control bundle 落地之前扫过的行会继续说缺 `serve/server.py`。下一次列出已装模型时，会重算「架构匹配但不能启动」的判定（`strataDiskStale`）；引擎安装完成也会整表重扫，所以不用再抬一代版本号，「构建 Pack」就会出现。
- **引擎页显示这些路径。** `setup.resolve` 返回 `runtime`、`data` 和解释器（`runtime/python/python.exe`，否则该目录的 `.venv`），文件还没落地也照样返回。一个写着「自动发现」的空框会把安装真正用的目录藏起来。手填的 pin 仍然覆盖；一个看起来不像它所命名之物的 pin 会被忽略。清空字段就回到这几个目录。
- **control bundle 是伴随资源**，不在引擎压缩包里：`strata-control-<引擎版本>-<系统>-<架构>.zip`（Windows）或 `.tar.gz`，解压到 `engines/strata/runtime`。引擎包仍可单独安装；发行里没有这份 bundle 时，启动会点名缺的前端。

## 后果

- 新增引擎会触及：它自己的运行时模块、目录记录、i18n 文案、profile 字段描述。**不会**触及 runner、路由、模型库、`gguf.ts` 或控制台。
- 运行表单已是数据驱动。不在描述里的字段无法被输入；运维手写、控制台不渲染的字段在保存后原样保留（表单克隆已存对象，只覆盖自己的键）。
- 被阻挡的引擎自己说话。拒绝文案是运行时给出的英文原文，不是本地化字符串——这是有意的取舍：准确的原因胜过错误的翻译，同一句话也会落在运行日志里。
- 共享形状不再点任何引擎的名字。`strataFamily` 是最后一个：它已从 `EngineSupport` 与新写入的 meta 中移除（字段仅作为可选、已弃用的读取保留，供本 ADR 之前缓存的记录使用）。家族判断全部落在逐引擎 verdict 的 `engines[id].family` 上，控制台读的就是它。
- 分层规划器未被改动，仍是唯一的放置估算者；声明 `placement: 'engine'` 的引擎永远不会拿到分层条。
- 运行时可以拉起一个启动器，而不是模型二进制（§7）。它唯一不能做的事，是假设这两者是同一个进程，或假设引擎接受网关的 `--port`。

## 修订 — 2026-11-26：能力开关与下拉式参数字段

- `EngineRunControls` 新增 `spec` 与 `vision`。它们命名的是能力（预测草稿头、
  视觉 sidecar），不是机制：运行页为每个能力渲染「自动/关闭」开关，"off" 如何表达由
  引擎自己的 profile 决定。Strata 的表达是 `mtp` / `mmproj` 键上的 `'off'`
  哨兵——跳过自动发现，本次启动不跑草稿或只跑文本，声明 chips 随之变化。控制台
  写入哨兵时仍然不点名任何引擎：它只写字段描述符声明的键。
- 参数字段一律渲染为下拉，禁用原生 `<select>`：`select` 字段的选项可在字面
  label 之外携带 `labelKey`（i18n），`customizable: true` 会追加「自定义…」
  选项，把下拉切换为手填路径输入——常见情况是点选，稀有的路径覆盖依然可行。
  上下文只在运行页的 `CTX_LADDER` 阶梯上选，别处没有——自从下面 2026-12-07 的
  ctx 修订之后，抽屉不再产出 `maxContext` 行（一个控件，一条阶梯）。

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
| 签名 feed（`strata-feed.json` + Ed25519 `.sig`） | 发布资产 | 作为来源已退役（2026-12-06）：网关改读钉死的归档表 `strata-assets.ts` |
| 发布包自己的表（`FAMILIES`、`OWN_PATH_FAMILIES`、`MODELS`、`HF_REVISIONS`、`REPO_PINS`、`REV_PINS`） | 控制包里的 `setup.py` | 只在**生成表**时读取，写进 `strata-index.ts`；请求路径上不读 |

`EngineRuntime.catalog?()` 是扩展点（§5 的第六个接缝）。这个接缝最初的实现是**用控制包自己的解释器执行控制包**、按包签名缓存结果；该机制已**退役**（见下方 2026-12-06 修订），因为第一次读目录会卡在一个 63 MB 的下载上。现在它是一个同步的内存读，读的是提交在仓库里的表（`strata-index.ts`）。任何网络来源都不贡献目录行：钉死的归档表（`strata-assets.ts`）只提供安装用的包（引擎 / control / shape），厂商签名 feed 则完全不再读取（见下方 2026-12-06 修订）。不按包签名缓存、不跑解释器，机器参数也不进答案。

`EngineRuntime.drafter?` 是相邻的那条声明：`true` 表示该引擎依赖网关可以为它获取的可选草稿器文件，于是控制台**按声明**渲染引擎卡片上的草稿器行（由与引擎无关的 `/local-models/settings/drafter` 路由供数）。它不是 `engine.id === '<id>'`：控制台里的引擎 id 分支正是 `registerEngine()` 要消除的耦合，否则第二个带草稿器的引擎又要改一次控制台。

控制台是另一半：探测（`POST /detect`）要跑几秒厂商 CLI，现在会把结果**写进**网关那份短时 detect 缓存，紧接着的目录读取直接复用这些机器参数，不再第二次探测。控制台把探测结果、引擎和目录表记在模块作用域（和它的浏览位置一样），再次进入时先用它们出画面，再在后台校验——要等几秒服务端干活才出现的 tab，操作者根本看不到它出现。

- `GET /api/admin/local-models/engines/:id/catalog` 返回目录或 `null`。`EngineRuntimeInfo.catalog` 告诉控制台要不要显示这个 tab；tab 的名字取 `/engines` 里引擎自己的名字，所以控制台代码里仍然不点名任何引擎。
- `POST .../engines/:id/catalog/download` 安装一个条目：`downloadCatalogModel` 按**钉住的提交**下载每个钉住的文件（下载器新增 `revision`），逐个按引擎的摘要校验，然后以 shard 1 为锚注册**一行**。这样装进来的是厂商的产物，不是「同一个仓库名在 `main` 上的东西」。
- 一个系列的**权重落位方式**是声明的，不是猜的，网关对每种都有对应路径（`EngineCatalogLayout`）：`gguf-pack`（Flash-Next 各系列用 `iq_pack.py` 打包钉住的 GGUF）、`gguf-inplace`（引擎直读 GGUF——Qwen3.6——准备步骤是 `strata_tokenizer.py`，启动是 `--native <gguf> --mtp N` 并在配置里写架构，**没有** `--pack`）、`ready-pack`（权重本身就是引擎格式，每个文件带角色：`pack` / `dense` / `ple` / `embd`）。三种都能从引擎钉住的文件安装：成品 pack 的仓库布局**就是**启动布局，所以下载按仓库内相对路径落位，启动时按角色点名（`--pack <pack> --native <dense> --native-dense-gguf <dense> --ple-gguf <ple> --embd-gguf <embd>`），不需要打包。dense GGUF 是注册锚点，它**本来就是 dense**（路由专家在 `pack/` 里），所以只有这种落位绕过 MoE 头部检查——解析出来的角色文件才是断言。视觉投影器用条目自己的钉子，从锚点所在的仓库根解析（成品 pack 保留 Qwen 未量化的视觉塔，所以读图和所有 Flash-Next 模型用的是同一个 `mmproj`）；通用的 `mmproj-*.gguf` 扫描（现在也覆盖目录下载的 `<owner>/<repo>` 目录）只是系列没声明投影器时的回退。落位同时是**运行属性**，控制台在每个系列表头上显示（打包参数，或架构 + MTP 深度，或成品 pack 的角色），徽标说明引擎会怎样使用这些权重，而不是能不能安装。

pack 参数是让这件事变成 ADR 修订而不是纯 UI 改动的原因。§9 的 build 只传 `--gguf` 和 `--out`，所以通过网关打包 Unsloth 或 Gyro 系列，产出的 pack 厂商从未验证过：这两族 `iq_pack.py` 需要 `--compat-bf16`，Coder 的启动还需要它自己的专家档案（`data/expert-profile-coder.bin`）。现在 `build()` 会追加匹配系列的 `pack_args`，布局发现优先使用系列自己的 `packProfile`，而不是通用的 `data/expert-profile.bin`。两者都按**钉住的文件名**查找——目录不认识的文件不会凭空得到参数。

### 构建是一条链，目录安装是一次判断（2026-11-28）

第一版目录留下的三处缺口，全部在**接缝**上补齐（而不是写进 Strata），因为每一条都是关于「引擎」的通用事实：

- **build 是带逐步完成判定的序列**。`EngineSpawnSpec` 新增 `skipIf?: () => boolean`（在 spawn 前一刻求值）与 `env?: Record<string, string>`；`executeBuildSteps` 按序执行，已满足的步骤只记一行 `already present, skipped`。「已经准备好的不再做一遍」由引擎逐步声明，而不是网关靠文件名猜——这正是「只想补一个可选产物时跳过 60 GB 重打包」和「重启后从链中间续跑」的依据。
- **「能跑，但还不完整」是一等结论**。`EngineServeVerdict` 新增 `preparable`：模型能跑，而引擎还能派生让它更好的东西（Strata：MTP 投机解码层，约 2× 解码，~5 GB，来自原版 checkpoint，经 `mtp_fetch.py` → `mtp_pack.py` → `mtp_rt.py`）。`prepareAfterDownload` 在 `buildable` 或 `preparable` 时都会启动构建，所以目录安装会把刚放好的模型做完，而不是留下一个看不见的速度差；已安装行的 Pack 动作读同一个标志。可选产物绝不阻塞必需产物：工作区没有那几个工具时，干脆不产生 draft 步骤。这一层只属于 Flash-Next 系列——直读系列（`qwen36`）用的是文件自带的 MTP 块，所以根本不为它提供这条链（否则会为启动时读不到的 drafter 花掉 ~5 GB）。当每一步都已经满足时，build 以 `code: 'nothing-to-do'` 拒绝，调用方据此视为「无事可做」而不是失败，因此不会弹出承诺准备的提示。
- **目录条目声明它需要什么，由网关判断**。模型新增 `requires?: string[]`（与目标推荐同一套机器词汇：`nvidia`），`minEngine` 本来就有；`catalogModelGate()` 用本机事实与**已安装**引擎版本解析两者，目录读取会给受限的行写上 `gates`，下载路由对**机器事实**以 `409 catalog-not-installable` 拒绝（见 2026-12-07 修订：缺组成部分是说明，不是拒绝）。无法识别的 requirement 词**失败关闭**——这个字段存在就是因为缺了它模型会坏。挡住的正是那种「129 GB 下完、启动时才被 AMD 拒绝」的浪费。
- **锚点只解析一次**。`EngineCatalogModel.anchor` 由目录读取器算出（成品 pack 用 dense 半，其余用 shard 1），安装路由与控制台注册、展示同一次传输，而不是各自推导（§11 警告的 drift twin）。
- **共享字节做硬链接，不重复下载**。引擎目录经常把同一个文件钉进多个模型（Strata 的两个 NVFP4 仓库共用 51 GB 的 n-gram 表和 1.3 GB 的 embedding，厂商用硬链接复用）。网关维护内容索引（`<modelsRoot>/catalog-files.json`，只在**摘要校验通过后**写入），第二次落位用 `linkSync`，文件系统拒绝时回退为正常下载。两个模型仍可各自独立删除（inode 在任一侧 unlink 后存活），索引里的文件消失时回退网络。索引命中还要求该文件仍带自己的 `.sha256` 校验标记：索引是便利记录，标记才是「这个路径被校验过」的断言，缺了它（手工拷入、备份还原）的文件绝不作为「已校验字节」硬链接给别的模型。

回归面是 `backend/tests/local/strata-index.test.ts`（提交表的家族清单、id 唯一性、钉子/大小/摘要、pack 角色与「不带机器判定」）、`backend/tests/local/strata-runtime.test.ts`（成品 pack 的角色 argv、dense 锚点、pack 之后的 draft 链与逐步跳过），`backend/tests/local/build-jobs.test.ts`（已满足的步骤不 spawn；能跑但缺 draft 层会启动构建），`backend/tests/local/engines.test.ts`（目录门与真实的发布资产拼写）、`backend/tests/local/catalog-dedupe.test.ts`（内容索引）以及 `backend/tests/local/fresh-install.test.ts`（用桩化的发布源完成整条引擎 + 前端的安装，以及磁盘门）。

### 全新机器才是真正的测试（2026-11-28）

上面所有内容都是在一台已经装好引擎的机器上开发的。按「空 OCR home、什么都没下载」重新审计，找到五处悄悄依赖本机既有状态的地方：

- **发布资产的拼写是厂商的，不是我们的**。Linux CUDA 构建的尾部写 `cuda12`（没有重复的 `cuda-`），而且可能只提供构建变体（`cuda12-noavx2-experimental`）；前端归档同时以 `strata-control-`（当前）和 `strata-terminal-`（0.1.69 那一代）出现过。`matchAssets` 改为按变体的**前导 token** 匹配（接受 `-<构建变体>` 后缀，精确拼写优先，引擎版本新的优先），并探测两种前端命名。当本机推荐的目标在**当前发布**里没有对应构建时，回退到第一个可安装目标，而不是把安装按钮指向一个被禁用的 chip。
- **前端归档可能被套在一层目录里**。`strata-terminal-` 归档的树根在一个单独目录下（厂商自己的安装器正是这样 hoist 的），而运行时只在 `<ocrHome>/engines/strata/runtime` 的**根**找 `serve/server.py`。`hoistSingleRoot()` 只在「唯一子目录且带 bundle 标记（`serve/`、`BUNDLE.json`、`VERSION`）」时才上提，已经位于根目录的归档不受影响。
- **相对符号链接是相对于链接自身目录的**。随包提供的 Python 运行时通过 `bin/python3 -> python3.12` 访问；把该目标当成相对归档根解析会改写成 `../../python3.12`，于是 Linux / macOS 上任何一次启动都失败。`extractTarGz` 现在保留链接原文，拒绝绝对目标与逃出目标的链接（跳过，绝不让整个归档失败）。
- **先装引擎，再装目录模型**。目录是从**已安装的引擎包**里读出来的，所以没装引擎的机器没有东西可读：`/catalog` 返回 `catalog: null` 并提示「先安装 <引擎>」，`/catalog/download` 返回 `409 engine-not-installed`（以前说「这个引擎没有自带模型目录」）。依赖探测报告缺失的目标，会在传输开始前以 `409 target-requirements-unmet` 拒绝，控制台同时禁用该 chip 并点名缺少的运行时——**从未运行过的探测保持宽松**（离线机器照常可用）。
- **先查空间，再动手**。`downloadCatalogModel` 用「还要写的字节」（已在磁盘或已在内容索引里的文件不计入，所以续传不会被误拒）加 1 GiB 余量，与模型所在卷的空闲空间比较，不够就返回 `insufficient-disk` 并同时给出两个数字。解包失败若本质是 Windows 路径过长，会附上厂商自己的建议（把 `OCR_HOME` 指到更短的目录）。

`backend/tests/local/fresh-install.test.ts` 用桩化发布源证明了整条路径：资产名进来，引擎装好，前端被上提到 `<ocrHome>/engines/strata/runtime`，启动解析出工作区与解释器，只把 PACK 报为缺失。
该 tab 把每个系列渲染成一行**默认收缩**的手风琴（标题 · 作者 · 尺寸数 · 大小区间 · 可安装性），并且是**单开**的：展开一个系列会收起此前展开的那个，屏幕上永远只有一个 body。收缩表头已经写了每个系列的大小区间，所以展开只意味着「我要在这个系列里挑尺寸」——一次一个系列就是全部的比较，列表不会变成好几页叠起来的尺寸行。收缩是默认值，也不持久化。过滤查询会展开它的**第一个**幸存系列，让查询命中的尺寸可见（在查询再次变化前，显式点击仍然优先），清空查询则把手风琴收回系列列表。指示器放在**行首**（折叠时右向箭头，展开时改为下向并染上强调色）——收缩的手风琴里，眼睛正是在左边缘找「后面还有内容」；右端改为放数字，不再放第二个箭头。展开后的内容是该卡片里的普通行，绝不套第二层卡片：body 本身就是容器，自己带边框的行读起来像一个浮空的盒子。

一行尺寸把操作者真正会比较的**两个**数字做成**微标**放在名字那一行，各带图标（下载 · 内存），不用标签也能读：下载字节与引擎规划的系统内存。带机器参数的显存估算与 `fits` / `tight` / `spills` 结论随提取器一起**删除**：提交在仓库里的表与机器无关，也没有任何叠加层，一个来源永不可能产出的徽标就是死 UI。本机的数字留在真正测量它的地方——计划预览与运行页——下载仍由表声明的 `requires` / `minEngine` 按机器把关。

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

## 修订 — 2026-12-06：归档解析读**钉死的表**；厂商 feed 已删除

安装解析器过去读 `releases/latest/download/strata-feed.json`。它名义上是一个很小的 JSON GET，但 GitHub 会 302 到 `release-assets.githubusercontent.com`：一次往返包含 CONNECT + TLS + 重定向 + 第二次 TLS + 正文。走模型市场的出站代理（`localTransport`，ADR-0022）时，普通链路就足以让它经常失败，shape 家族因此装不上。一个只负责复述三份资产名清单的读取，还给网关造出了与发布本身并列的第二份真相：它自带失败分类（`timeout` / `refused` / `http` / `parse` / `network`）、磁盘 SWR 缓存、`feed.local.json` 逃生口，以及 15 秒的专用预算。

替代方案沿用目录已经采用过的形状：一张**生成**出来的表 `strata-assets.ts`(ADR-0049 修正案 A 后位于引擎包 `plugins/strata-engine/` 内)，每个可安装归档一行——`(kind, shape, platform, variant) → version, tag, asset, size, sha256`。`scripts/gen-strata-index.ts`（模型表的生成器）读 GitHub releases API（每个资产直接给出 `size` 与 `digest: sha256:…`），按 key 保留最新归档，`--write` 重写表；dry run 报告漂移，`--check` 有漂移则非零退出。解析因此是一次内存读，任何安装或可用性行都不可能挂在厂商的边上。

两张表的来源互相独立，所以 `--assets` 只刷新归档表、完全不读 Hub 列表：镜像挂了不该挡住一次发布刷新（同理，一次发布扫描也不该成为上百次模型文件读取超时的原因）。

这张表把 feed 掩盖掉的三件事说清楚了：

- **每个归档按自己的 tag 寻址**（`strataPackageUrl(row)`），绝不用最新的 app tag。引擎 0.1.73 在 v0.2.25，而前端 0.1.75.2 在 v0.2.28。
- **摘要属于行本身。** `ResolvedRelease.digests` 为每个资产带上厂商公布的 sha256，引擎、伴随包和 shape 三个产物都把它交给 `downloadAssetToFile`，所以下载在解包前先校验。（feed 也带摘要，但旧的解析器把它丢了，装进来的是未校验的字节。）
- **控制台显示的 tag 是最新的前端发布**（`strataReleaseTag()`），而引擎版本从匹配到的资产名解析。两者本来就独立；有了表，这是一个性质，而不是「先到的那份包清单碰巧如此」。

`probeEngineAvailability` 通过同一个 `resolveRelease` 读这张表，所以 Strata 的可用性行完全不需要网络读取。`strata-shapes.ts` 按归一化后的 shape 名（`q4-lite` ≡ `q4_lite`）+ platform + variant 匹配 `kind === 'shape'` 的行，归档拼写与目录组件 id 不需要手写别名就一致。llama.cpp 不受影响：它的 `resolveRelease` 仍在 `ENGINE_RELEASE_TIMEOUT_MS`（25 秒）下遍历发布列表，那个预算本来就是给它用的。

随 feed 一起删除：`strata-control.ts`（在线 → 磁盘 SWR → `feed.local.json`）、`strata-feed-url.ts` 和 `strata-feed-swr.test.ts`。运维自己维护的 `feed.local.json` 不再读取——私有镜像属于**生成器**的 `--proxy` / `HF_ENDPOINT` 事项，不是运行时覆盖。

一个加载期事实原样保留：Strata 的 `EngineDef.runtime` 仍是 GETTER，因为 `strata` 模块处在环里（`strata` → `strata-shapes` → `engines` → `strata`），当某个 `strata/*` 模块作为入口时，在引擎对象字面量求值期间读取 `STRATA_RUNTIME` 会触发 TDZ 错误。

回归面：`backend/tests/local/engines.test.ts`（表解析、逐行摘要、可用性行）、`backend/tests/local/fresh-install.test.ts`（用真实摘要的钉死行跑完整安装：引擎归档在一个 tag、前端在另一个）以及 `backend/tests/local/strata-runtime.test.ts`。

## 修订 — 2026-12-06：shape 引擎是**按家族**的组件，装在通用引擎**旁边**

shape 家族（Qwen4-35B-A3B、Hy4-Flash、Inkling-2-Mini、Ling-3.2-Air）不是 `strata-engine` 的某个选项：每个都只为一种模型几何编译，会拒绝另一种几何的 GGUF；厂商 Control 把它当作组件装在 `<components>/shapes/<shape>/engine/<version>-<platform>-<backend>/`，与 `engine/` **并列**、绝不嵌套。网关在本机同样处理：`<ocrHome>/engines/strata/shapes/<component>/<version>-<target>/`，记录在 `shape-components.json`，同时扫描磁盘（没写记录的解包也算数）。目录门 `shape-engine-required` 读这个集合。下载路由**不会**把安装它当成点模型带来的副作用：缺失时以同一 code 拒绝，控制台给出跳到引擎卡片安装的链接（见 2026-12-07 的第二段修订）。

前端是 shape 家族需要的**另一半**，而且它并不因为「通用引擎缺失」而被隐含：shape 二进制从不被直接 spawn——Python 前端把它作为子进程启动——所以没有它的机器上下载到的权重是没人能启动的权重。这棵树从同一张表按本机匹配 `kind: 'control'` 行解析，并像其他资产一样在引擎卡片上安装（那个按钮跑的就是 `ensureControlBundle`）；已存在的树在那里是 no-op，因为安装器解包前会**清空**目标目录，一次重装不能把可用的前端删掉。目录在缺失时报 `front-end-required`——对**每一种** layout 都报，不只是 shape 家族，因为每一次 Strata 启动都要经过它。表里没有本机 control 行时按时点名拒绝（`unsupported-platform`），而不是给出一个跑不起来的归档。

装好不等于**能启动**。runner 从 `installed-engines.json` 解析目标，而 shape 组件刻意**不是**那里的条目——它不是通用引擎，引擎卡片的「已安装」也必须继续只表示那件事。少了第二个来源，只有 shape 组件的机器会装好之后被告知「strata 未安装」。因此运行时声明 `launchTargets()`：每个已安装组件一行（`strata-hy4` → 它的 target、目录、二进制与版本），从 shape 状态同步读盘。这是一个**扩展点**，不是 Strata 分支——`/api/admin/local-models/engines` 把这些行报在 `installs` **旁边**，runner 只在**没有**安装记录时才查这些行：安装记录在而二进制丢了仍然是 `binary-missing`，不会悄悄换成另一个目标。带模型询问时，引擎只回应该模型几何对应的行（`catalogFamilyFor`），所以装了两个 shape 家族的机器不会把另一个家族的组件摆出来；控制台的引擎列表不带模型询问，得到的是全部行。选择器以 engine + target 寻址，所以同一个 target 只出现**一次**（安装记录优先，组件只在 tooltip 里），真正运行的二进制仍由引擎按模型解析。模型仍须先通过引擎自己的 `serves()` 判定，所以这些行只拓宽选择器，从不放宽门。

来源是钉死的归档表 `strata-assets.ts` 里 `kind: 'shape'` 的行（每行带 `shape` / `platform` / `variant` / `asset` / `size` / `sha256`），沿用通用引擎的目标匹配；每次安装都校验摘要。文档站的 `docs/data/release.json` **不是**来源：它只是文档版本钉，只有文件名（无摘要、无签名），并且把安装包和各引擎通道混在一起；它在仓库里存在，不代表本机能校验什么。`strata-dsv41` 永不上架——厂商把它列在 `shape_engine.RESERVED`，feed 里该成员按「Strata 0.2.13 及更早」冻结，本版 Control 的 `retired.py` 明确说不再读取它。

网关只读、不猜的两条厂商事实：

- **每个家族的启动词汇不同。** 目录表记录家族模块声明的旗标（`strata-q4-lite`：`--native` / `--max-context` 配 `--ple-gguf` 与受门控的 `--kv`；Hy4：`--native` / `--max-context` 配 `--engram`；Inkling：`--native` / `--max-context`；Ling-3.2：`--model` / `--ctx`），生成的 `args` 只用该家族声明过的。未知旗标会让这些引擎直接退出，因此打包模板（`--pack` / `--expert-cache` / `--prefill`）绝不写给它们。
- **shape 家族的权重来自它自己的仓库。** 表里原生构建钉在 `strata-engine/<家族>-Strata`（Qwen4-35B-A3B、Hy4-Flash、Inkling-2-Mini、Ling-3.2-Air），厂商文档指明来源的 GGUF 构建则钉发布者自己的仓库（Inkling 的 GSQ 在 ISTA-DASLab，Unsloth 的 UD 在 `unsloth/Inkling-2-Mini-GGUF`）。build → 文件的映射用厂商的 `build_file()` / `files_of()`：厂商未发布的 build（Hy4 的 GGUF 量化名）不提供，而不是把 Engram 边车当成锚点；以**多个分片**发布的包就按分片列出（Ling-3.2-Air 的 SQ-96 是 `.strata.part-aa` + `.part-ab`），而不是写一个从来不存在单文件锚点。

回归面：`backend/tests/local/strata-index.test.ts`（shape 布局行与其声明的旗标）、`backend/tests/local/strata-runtime.test.ts`（按家族 argv、不用打包模板）、`backend/tests/local/engines.test.ts`（只有装了组件，门才放行；前端先于通用引擎被点名）、`backend/tests/local/strata-shapes.test.ts`（组件与前端都从钉死的表解析；已存在的前端树不会被重复解包；已装组件就是一条启动行）、`backend/tests/local/engine-registry.test.ts`（声明出来的启动行可以顶替缺失的安装记录；两者都没有仍然拒绝）。

## 修订 — 2026-12-07：前端与 shape 引擎是引擎卡片上的**资产**

上面的安装路径早就能拉取 shape 组件和 Python 前端，但引擎页面**从不列出**它们。后果与当初那张表要修的毛病同类：在一次权重下载过程中落盘的资产（首次安装 shape 时先拉的 61 MB control bundle），在磁盘上没有行、没有版本、不能重装也不能删除；而当机器上的前端陈旧或半坏时，控制台没有任何动作可以修复它。引擎卡片上的「已安装」也一直隐瞒着一件事：每一次 Strata 启动都要**经过**一个卡片上看不见的目录树。

因此运行时代为声明它的组成部分，和它声明 placement、profile 的方式一样：

- `assets?()`——每个组成部分一行，已装/未装都列出。
- `installAsset?(assetId, {signal, onEvent, detect})`——永远是对钉死归档的重装；只有缺失或有更新构建时才由控制台给出动作。
- `removeAsset?(assetId)`——删除网关自己解包的东西。

`EngineAsset` 是这套词汇：`id`（`front-end`、`shape:strata-hy4`）对控制台不透明、原样回传；`kind` 是 `front-end` 或 `shape`；`label` 是 i18n **键**，而 `name` 是字面量（一个路径或一个组件 id，绝不翻译）；`component` 把 shape 行与它要清的目录门关联起来；`installed` 携带 `{version?, target?, installDir, installedAt?, managed}`，`offered` 携带钉死表给出的 `{version, target?, bytes?}`。网关没有解包的树没有 `version`：操作员自己的检出没有 `.ocr-install.json`，控制台就只写「已安装」，不写它无法知道的数字。control bundle 把这条记录写在**解包树内**（`<root>/.ocr-install.json`），因为安装器解包前会清空目标目录——放在别处的版本文件会活得比它所描述的树更久。

`managed: false` 表示操作员自己的目录（`engineSetup.strata` 的固定值）。网关既不重装也不删除它：安装直接回 `{ok: true, fetched: false}` 且不发请求（再解包一棵启动器根本不读的树等于白下 60 MB），删除回 `pinned-workspace`。只有 `managed` 的树才有安装 / 更新 / 删除按钮。

HTTP 面与引擎安装同形：`assets` 与 `installs`、`launchTargets` 并列出现在 `GET /engines` 上；安装是 `POST /engines/:id/assets/install`，走**自己的** NDJSON 传输（`asset:<engine>:<asset>`），字节永远不和引擎自己的进度混在一起，且资产 id 必须是引擎声明过的（未知 id 是过期页面 → 404，绝不透传）；删除是 `DELETE /engines/:id/assets/:asset`。该引擎有运行中的 run 时两者都被拒绝（`engineRunsLive` → 409 `asset-in-use`）：前端是**启动器**而不是 `run.binary`，按目录检查看不见它；在运行中删掉这棵树会当场弄坏这次运行，而安装器解包前会**清空**目标目录，所以重装同样具有破坏性。安装或删除成功后重新推导每个模型的判定（`rescanInstalledModels`），理由与引擎安装相同。

每个组件一行，而不是每个构建目录一行：操作员管理的是「hy4 这个引擎」，装了多个 target 的组件报告首选的那个。钉死表已不再携带的已装组件同样给一行——否则只能手工删。

进度行曾把前置件和权重分开：`prepare` 事件（`{type:'prepare', prepare:'front-end'|'shape', asset, downloaded, total}`）属于**前置**归档。该事件以及传输存储为它单开的槽位都已删除——下载根本不再拉取前置件（见下一段修订）；下载结果上剩下的 `prepare` 只表示下载后的打包构建。

回归面：`backend/tests/local/strata-shapes.test.ts`（钉死的组件在落盘前就是可安装的；已装组件报告版本、target、目录与 `managed`；删除会同时清掉树与状态行；前端行报告它解包的版本；被固定的工作区不声称版本、拒绝删除、安装不发请求）、`backend/tests/server/model-removal-guard.test.ts`（卡片携带声明出来的资产；未声明的 id 在任何工作之前就被拒绝；运行中重装与删除都被拒绝且文件仍在）。

## 修订 — 2026-12-07：依赖只在一个地方安装；点模型只下载权重

卡片已经能安装每个组成部分，但目录下载**仍然**把前端和 shape 组件当作自己的前两个步骤。这带来两个后果，操作员把两个都点了出来：点一个 23 GB 的模型，会悄悄变成 23 GB + 61 MB + 445 MB 的操作，而模型行从未声明过；同一个组成部分又同时能从两个不同按钮到达，带两套不同的进度面。缺失的依赖也无法保持「缺失」，于是「这台机器能不能启动」的判定从来没有一个稳定答案可显示。

规则现在是显而易见的那一条：**引擎的组成部分只在引擎卡片上安装，绝不在别处。** `/catalog/download` 只下载**权重**，门则随目录一起返回，让控制台在点击之前就能给某一尺寸加注解。

门是**提示**，不一定是否决——`gateBlocksDownload` 划的就是这条线：

- **机器事实**——`needs-nvidia`，以及 `unknown-requirement`（目录声明了本构建无法验证的东西，失败关闭）——描述的是在这台主机上永远跑不起来的权重。它回答 `409 catalog-not-installable` 并带上门 code，不做任何变更。
- **缺失（或过时）的组成部分**——`shape-engine-required`、`front-end-required`、`engine-not-installed`、`engine-too-old`——**不拒绝**。权重才是昂贵的那一半，且根本不需要这个组成部分；只有**启动**需要它，而运行时判定（`engineRefusal`）本来就会让模型在装好之前起不来。在这里拒绝，等于把 445 MB 的组成部分变成 23 GB 下载的前置条件，而后者完全不受它影响。

于是市场行把这一类渲染成**下载照旧提供、旁边一行说明**：说明直接点名缺的是什么（「缺少 Strata 前端运行时（含 Python）」「缺少 {component} 形状引擎」「缺少 {engine} 引擎」、它需要的引擎版本下限），链接（`localModels.catalogInstallDependency`）跳到 `/local-engines?asset=<part>#engine-assets-<engineId>`——若门说的是引擎本体，则跳到 `#engine-setup-<engineId>`，那里才是目标 chip 与安装/更新按钮。说明与链接和下载按钮**同一行**（只在面板很窄时才换行）：这是关于**启动**的消息，不能让它把那一行撑得比旁边的比较表更高。控制台路由没有 `/admin` 前缀——控制台挂在根路径（`/local-engines`），`/api/admin/*` 才是网关 API。引擎管理页打开那张卡片后，会滚到**被点名那个组成部分**的行，而不是资产列表顶部，并给 fieldset 和该行都打上落点高亮——只写「去引擎管理安装」会让操作员在一张列了好几样东西的卡片上猜到底装哪个。机器事实那一类若仍在点击时被拒，页面会重读 gates 并原样照念门自己的句子。

`front-end-required` 现在对声明了前端运行时的引擎能够安装的**每一种** layout 生效，而不只是 shape pack。通用的 Strata 家族也要经过同一棵 Python 树，只问 shape 分支的门会让通用行把权重下载到一台根本起不来的机器上。这个状态来自引擎自己的声明（`assets()` 中 `kind: 'front-end'` 的那一行），所以这条路由里没有 Strata 形状的路径判断；声明了没有前端资产的引擎回答 `undefined`，门就不问。

自动步骤消失后，下载的 `prepare` 事件与传输存储单开的**前置件槽位**也一并删除：已经没有前置归档需要单独计数。下载结果上的 `prepare` 现在只表示下载后的打包构建，那本来就是另一件事。

回归面：`backend/tests/local/engines.test.ts`（通用家族同样会报 `front-end-required`；`catalog gate download classification` 钉住哪些 code 会拒绝传输）、`backend/tests/server/model-removal-guard.test.ts`（机器事实拒绝下载并带上门 code、什么都不装；缺失的组成部分只作为目录读取里的说明出现，在卡片上装好后同一行说明随之消失）。

## 修订 — 2026-12-06：浏览读的是**内置表**，不是一次传输

在一台没有 control 目录树的机器上，第一次打开市场永远停在「正在载入引擎目录」。根因不在目录读取本身：control 压缩包有 63 MB，已退役的 `prepareCatalog` 接缝在**请求路径上**做实体化且没有任何超时，而 `installArchiveToDest` 的读取循环会一直 await 一个已经停止发送数据的 socket（实测：`.part` 停在 16 MB，之后又停在 43 MB，一字节都不再增长）。于是 HTTP 响应一个字节也写不出去——转圈是「挂住的请求」喂出来的，看上去像控制台的故障，而其后的每一次读取都排在同一个 promise 后面。

修法是架构上的，而不是一个超时：**表本身就提交在仓库里。** 引擎包内的 `strata-index.ts`(ADR-0049 修正案 A 移入 `plugins/strata-engine/`)携带厂商自己的表（control 包里的家族清单与 `docs/MODELS.md`）发布的每个家族，每个模型钉住仓库、40 位 revision、文件清单、每个文件的大小与 SHA-256，外加安装与启动要读的布局与角色。`strataCatalog()` 于是只是对这张表的一次内存读；安装包来自同级的钉表 `strata-assets.ts`，任何厂商 feed 都不再读取。旧路径花在下载和子进程上的时间，现在只是一次模块导入。

四条规则成立，每一条都是要守住的习惯，而不是一个开关：

- **读取永不等待传输。** `GET /engines/:id/catalog` 立刻从表里回答。这条路径不下载、不 spawn、也不改一个后续读者会排队的 promise，所以控制台不需要「warming」轮询，`EngineRuntime.catalogWarming?()` 作为接缝也已不存在。没有表的引擎在第一次读取时回答 `no-catalog`——那是操作者可以据以行动的稳定答案。
- **停止送数据的传输必须失败。** `downloadAssetToFile` 的正文泵带 `BODY_IDLE_TIMEOUT_MS`（30 秒没有新块）并回答 `download-incomplete`、`.part` 原样保留，于是下一次尝试从磁盘上的字节续传。只加总超时不够：它只限定总量，而已写入的字节只有在下一轮**只要尾巴**时才有价值。
- **厂商发新版靠重新生成表来吸收，绝不靠一条可能挂住的请求路径。** 生成器读的是厂商的表，不是 live socket；运行期没有任何叠加层，因为运行时不再读任何网络包清单，而一个永远装不进一行的成员不是需要保留的接缝。
- **表的完整性由它自己的测试守住。** 家族 / 模型 id 唯一、每行都有 40 位 revision、锚点必须在文件清单里、每个角色都被家族布局声明、`downloadBytes` 等于文件加投影器之和。装不上的行是一条测试失败，而不是运行期的意外。生成时已按**钉住的 revision**（不是 HEAD）逐个核对 Hugging Face 上的文件：旧 revision 是合法的（厂商钉住的就是它发布的版本），缺文件、大小不符、摘要不符则不合法。

维护这张表是一条命令，数字从不手打。`scripts/gen-strata-index.ts` 按每行**钉住的 revision** 读取它声明的每个文件（Hub API；权重用 LFS 摘要，小的非 LFS 文件直接对字节算 sha256），把 `size`、`sha256` 与由此派生的 `downloadBytes` 写回；干跑只报告漂移，`--check` 有漂移就非零退出，`--list <repo>@<rev>` 打印仓库的树，方便拼出新行。它**不**决定厂商自己的词汇——哪些文件属于一个量化、每个文件是什么角色、钉哪个 revision——因为没有 API 发布这层映射，运行期去猜就会装错权重。文件缺失、小文件读不到、锚点不在行内，都是错误，此时一个字节都不写。

控制台只需要措辞两种答案，后端都给出了名字：有表（渲染）或 `no-catalog`（这一版这个引擎没带表）。这个 tab 上不存在第三种「不可达」状态，因为操作者与表之间没有任何网络读取。

## 修订 — 2026-12-07：可修的拒绝带 **code**，并自带跳转

模型行与运行页过去原样渲染 `EngineServeVerdict.reason`。那句话是为日志写的英文散文，于是在 zh-CN 控制台里露出了英文；句子末尾还附了一条「去推理引擎页安装」的建议，要操作者自己去找页面。它说的主语也是错的：那条 `reason` 描述的是「生成的运行配置」，而不是真正缺失的东西——Strata 的 Python 前端运行时——第一份 bug 报告就被它带偏。

现在一次拒绝是两个事实，而不是一个：

- `reason` 保留给所有非控制台读者（日志、测试、比 code 更旧的控制台）；
- `code`（带 `param` 时点名某个部件）**只**在拒绝可由「引擎页上列出的某个安装部件」清除时设置——目前是 `front-end-required` 与 `shape-engine-required`。控制台本地化的是**类别**（`localModels.engineVerdictFrontEnd` / `engineVerdictShape`；未知 code 回落到 `reason`，与安装器错误同一条规则），并把 `localModels.catalogInstallDependency` 渲染成指向 `/local-engines?asset=<part>#engine-assets-<engineId>` 的**链接**——与模型市场的门同一目标，于是同一个缺失部件在任何页面只有一个去处。任何页面都修不了的拒绝（稠密文件、读不出的头部、引擎自己会构建的 pack）不带 code，也不给链接：一个只会转移视线的按钮比一句话更糟。

判定缓存在模型记录上，所以 `META_SCAN_VERSION` 升到 8——第 7 代的缓存行只存了散文，会以未翻译、无跳转的形式显示。

两个页面现在把拒绝渲染成**状态**，而不是又一行灰色元数据：句子由一枚琥珀色 `AlertTriangle` 领起（引擎页与模型市场早已在用这个标记），已安装模型上原来那个 `Strata ?` 徽标也换成这枚三角——一个孤零零的问号读起来像打错字。运行页「没有可用的引擎」那一行用同一个标记，于是引擎选择器里的每种阻塞都以同一个样子开始。

凡拒绝的家族判定都带着 `reason`，所以徽标那条回落的 tooltip 已没有可达分支——而它的文案（`strataProfileMissing`）还停留在本次修订之前「行内写明缺的文件」的状态。这个 key 直接删掉，而不是留给一条跑不到的分支。

同一轮还消掉了一处门自相矛盾（代码注释早已写明）：`serves()` 在看到家族之前就拒绝一切非 `.gguf` 路径，而它下面的 shape 分支存在的理由恰恰是 shape 引擎直读的 `.strata` 锚点。于是锚点为 `.strata` 的 shape 家族永远无法服务。GGUF 守卫现在在文件家族布局为 `shape-pack` 时跳过；角色文件与 shape 二进制仍是断言。

回归面：`backend/tests/local/strata-runtime.test.ts`（前端拒绝带 code；缺组件的 shape 家族带 code 并点名组件；稠密拒绝不带 code）、`frontend/src/lib/local-engine-verdict.test.ts`（code → 翻译文案 + 跳转；未知 code → 原句且无跳转）。

## 修订 — 2026-12-07：shape 家族的 tokenizer 是**构建**出来的，不是假定的

tokenizer 归 server.py 管（§12），而没有它 server.py 就拒绝启动 `strata` 运行：`the model's tokenizer is missing …/tokenizer/vocab.json; run setup again`，退出码 2。这道门由厂商自己的 `setup.py` 满足，而网关从不运行它——于是第一个 shape 家族的启动连续崩了三次，对象却是一个在其它所有维度上都「能服务」的模型。缺口不在前端、也不在布局：这一侧从来没有任何东西去生成启动要读的那个目录。

shape pack 的 Section 0 带着 chat template，但**没有**词表；厂商把词表作为普通 Hugging Face 文件与权重放在一起（`tokenizer.json`、`chat_template.jinja`）。由此两条：

- **目录表钉死这些文件。** shape 家族的每个尺寸现在声明伴随文件，角色为 `tokenizer`（转换器需要时再加 `template`），于是安装时它随权重一起下载，而已有行的**重装**只补下缺的那点字节。锚点不变：启动 `--native` 指的仍是 pack 文件，伴随文件永远不做锚点。
- **转换器怎么驱动由家族声明，而不是引擎。** 两个自带家族需要两个不同入口（`inkling_tokenizer.py` 收 `.strata` 加 `--hf-json`，模板取自 Section 0；`strata_tokenizer.py` 的 CLI 只转 GGUF，所以要直接调用它的 `extract_hf` 并传入家族自己的 pre-tokenizer 名）。这条声明放在目录表布局里：`tokenizer: { tool, via, pre? }`——与其它引擎事实同一条规则：包决定，引擎执行。新家族靠加数据就能加转换器。

布局解析现在把 tokenizer 当作启动前置条件。pack 自带完整 `<pack>/tokenizer` 的仍然优先（那些完全不变）；否则启动读的是每模型的家目录 `<data>/packs/<模型文件夹>/tokenizer`——一个模型一个已备好的目录，无论权重是被打包、原地读取，还是以 `.strata` 文件形式发布。「完整」采用厂商自己的完成判定：`vocab.json` **和** `chat_template.jinja` 同时在。半写好的目录正是「看起来备好了、引擎却仍缺模板」的那种情况。

缺 tokenizer 是一次带 `buildable` 的拒绝——只在 `build()` 真正需要的两个输入都在盘上时才带（权重旁的伴随文件、运行时的转换器），这样下载后的自动准备（`prepareAfterDownload`）与控制台的 Prepare 按钮都能无需表单直接动手。而当该尺寸的文件里**没有**任何伴随文件时，拒绝会直说，而不是许诺一次重装：有些社区 GGUF 行的来源仓库根本没有 tokenizer，一个不可能生效的修法比一句实话更糟（手工把 `tokenizer.json` 放到权重旁，该行仍会变成可构建）。

`build()` 因此多了一个步骤，也去掉了一条本不该有的：`shape-pack` 的构建是**纯 tokenizer** 任务——打包器绝不能在 `.strata` 锚点上运行，而原先 `kind !== 'ready-pack'` 的守卫会这么做。`skipIf` 仍是同一个目录完整性判断，于是已完成的构建不花进程，失败的构建保持 `buildable`（就是上面的重试路径）。`hf` 步骤的驱动脚本在输出目录不完整时以非零退出，所以一次静默的空转无法把任务标成完成。

判定是缓存的，所以 `META_SCAN_VERSION` 升到 9——第 8 代的缓存行对一个启动即退 2 的模型仍写着 `serves: true`，而 `strataDiskStale` 从不重解析一个可服务的行。

回归面：`backend/tests/local/strata-runtime.test.ts`（两个输入都在盘上时才给构建；没有伴随文件的尺寸直说；构建就是一条 tokenizer 步骤，按声明走 CLI 或走模块；目录完整即 `nothing-to-do`；运行配置写明已备好的目录）、`backend/tests/local/strata-index.test.ts`（伴随文件被钉死，角色是家族布局声明过的）。

## 修订 — 2026-12-07：家族的草稿旁挂文件是**目录表里的文件**

shape 家族 Section 0 里缺的不只是词表。Qwen4 的草稿层是一个独立的 375 MB `.strata` 旁挂文件，发布在同一个仓库里，厂商自家的启动器在 `.strata` 构建上把它作为 `--mtp <文件> --spec 2` 传入（`STRATA_SPEC_ARGS`；实测解码 1.08–1.59×）。网关从未写过这一对：通用引擎的 `mtp/rt` **目录**是 GGUF 构建的草稿器，于是 `.strata` 家族根本没有草稿——这是无声的速度损失，不是失败，正是启动日志看不出来的那类缺口。

因此旁挂文件成为一个带角色 `mtp` 的钉死目录表文件，随权重一起下载（重装只补缺的 375 MB）。三处声明必须一致，目录表测试逐条检查：角色为 `mtp` 的文件、点名它的旗标（家族 `ShapeEngineFlags` 里的 `--mtp` / `--spec`）、以及 `mtpSpec`——厂商为该构建实测的 K。`strataEngineArgs` 只在文件真的解析出来时才写这一对，于是没有发布旁挂文件的家族保持朴素启动（不吃 `--mtp` 的引擎遇到它会退 2），控制台的 `drafting: off` 依旧能去掉它。

缺旁挂文件从不是拒绝：启动只是慢一点，不是坏掉，所以它不进 `missing`——与厂商「直接不加旗标」是同一条规则。

有意不钉：Qwen4 的 `Vision.strata`（独立构建的 `STRATA_BUILD_FLAG_READY["vision"] = False`，引擎还不吃 `--vision`，这个文件就是白下的字节）与 Q8_0 PLE 表（一个会让尺寸行翻倍的质量选择；每一行钉的仍是 Q4 表）。

回归面：`backend/tests/local/strata-runtime.test.ts`（argv 带上家族深度的 `--mtp <文件> --spec 2`；`drafting: off` 与文件缺失都去掉它）、`backend/tests/local/strata-index.test.ts`（有旁挂文件却没有旗标或深度即失败）。

## 修订 — 2026-12-07：**一个**引擎 id、**四个**布局适配器；能力按**模型**回答

Strata 永远是一个引擎 id：`installed.json` 的键、`runs.json` 的行、provider 注册和引擎卡片都以 `strata` 为准；把它拆成 `strata-gguf` / `strata-strata` 会为下一层的事实把这四处全部分叉。家族之间真正不同的不是**运行哪个程序**（一直是 `serve/server.py`），也不是**读哪份权重**（一直是模型文件），而是**启动输入怎么产生**、以及引擎为它**接受哪些参数**。这是四种机制，`EngineCatalogLayout.kind` 早就命名了它们：由本网关构建的 pack（`gguf-pack`）、按原位由引擎自有路径读取的 GGUF（`gguf-inplace`）、本来就是引擎内部格式的现成包（`ready-pack`）、以及需要专属编译组件的厂商 `.strata` 包（`shape-pack`）。

这套判别以前在同一个 2 000 行模块的六处重复判定（`resolveStrataLayout`、`strataEngineArgs`、`serves`、`build`、`canBuildDraftLayer`、`mtpChain`、`spawnPlan`），答案随之漂移：运行表单渲染的是一张全局能力表，于是不接受 `--kv` 的 shape 家族仍然给出这个开关，没有 drafter 的家族仍然提供 MTP / DFlash2。一个改了也没效果的控件，正是 ADR-0043「预览 ≠ 启动」要杜绝的缺陷。

引擎的模块树(ADR-0049 修正案 A 后位于 `plugins/strata-engine/`)现在按职责拆分——`helpers`（磁盘与目录表事实）、`registry`（适配器表）、`adapters/*`（一种机制一个）、`config`（生成运行配置）、`profile`（表单与声明摘要）、`assets`、`runtime`——对外只暴露 `strata/index.ts`，调用方与测试一律以 `strata/index.js` 导入（原来的单文件 `strata.ts` 已删除，不保留旧的拼写）。`layout.kind` **只在** `registry.ts` 中被判定；一个适配器回答一种 kind：

```ts
interface StrataLayoutAdapter {
  kind: StrataLayoutKind;
  resolve(ctx): StrataLayoutResult;
  args(layout, family, opts): StrataArgPlan;      // argv + ctxFlag + kv
  weightsStep(ctx, jobId, prepared): StrataBuildStep | null;
  prepared(ctx): boolean;
  tokenizerStep(ctx, jobId): StrataBuildStep | null;
  drafts: { buildable(ctx): boolean; steps(ctx, jobId): EngineSpawnSpec[] };
  controls(family): EngineRunControls;
  fields(family): EngineFieldSpec[];
  configExtras(family, drafting): Record<string, unknown>;
}
```

引擎 argv 的共享尾部（expert cache、`--spec` / `--mtp`、ctx flag、`--kv`、`--vram-reserve-mib`、额外参数）仍留在 `registry.ts` 的 `strataEngineArgs`：每种机制都会写的参数不属于某一种机制。家族差异是 `layout` 上的**数据**（`flags`、`roles`、`component`、`packProfile`、`tokenizer`、`mtpSpec`），永不写成按家族分支。

### 契约新增「按模型」的回答

`EngineRuntime.acceptsFor?(input): EngineRunControls` 与 `EngineProfileSpec.fieldsFor?(where): EngineProfileGroup[] | null` 是**新增**，不是替换：`accepts` / `groups` 仍是引擎卡片的默认值，参数不随模型变化的引擎直接省略新成员，答案与旧行为一致。因此 `/plan` 的 declared 响应带上 `accepts`（本模型的）并在引擎收窄时带上 `fields`（本模型的表单分组）；`/engines` 仍返回静态表。控制台优先用 plan 的答案、回退到引擎卡片——同一条代码路径、两个来源，客户端里没有引擎或家族的名字表。

Strata 的能力真值现在由适配器给出：

- `kv` —— shape 家族读自己的 `flags.kv`（Q4-lite 接受 `--kv`；Hy4 / Inkling / Ling-3.2 不接受），其余三种机制接受。
- `vision` —— shape 家族仅当 roles 含 `vision`；其余三种会去发现投影仪。Q4-lite 于 2026-12-07 随其发行版本就携带的投影仪文件补上了该角色（见下方标签一节），所以**开关**在那里也会出现；**路径行**不会——shape 家族的投影仪是钉死的角色文件，`fieldsFor` 只给开关（见 2026-12-07 的视觉修订）。
- `spec` / `drafting` —— 只有存在 drafter 时才有（packed / ready：通用 `mtp/rt` 阶梯，含 DFlash2；in-place：只有 `off`，drafter 是它自己文件里的块；shape：家族发布 sidecar 时为 `mtp` + `off`）。
- `ngl` / `threads` / `flashAttn` / `reasoning` —— 全部 false：生成的配置自己掌管放置与 KV 类型。

回归面：`backend/tests/local/strata-adapters.test.ts`（kind 分派、上述能力真值表、按家族的表单行）、`backend/tests/local/strata-runtime.test.ts`（按 kind 的 argv / 构建步骤 / 配置，行为不变）、`backend/tests/local/strata-shapes.test.ts`。

### 布局组件不是模型

同一条判别还解决了另一个此前只凭扩展名回答的问题：现成包（ready-pack）的锚点是它的 **dense 半边**，而那是个 `.gguf`——于是 llama.cpp 的 `serves()` 认领了它，控制台给出一次"只加载半个模型"的启动（专家权重在 `pack/experts.bin` 里）：不报错、不告警，静默的质量事故。PLE 表（`ple-fp8.gguf`）与家族钉死的投影仪同样是 `.gguf`，问题一致。

定这件事的事实是**声明方目录表里的 role**，永远不是别的引擎去嗅探文件系统（引擎只懂自己的布局，不懂邻居的目录约定；而且逐行探盘会把一次 stat 放到列表路径上）。`engines.ts` 的 `layoutComponentFor(filePath)` 把每个可启动引擎的 `catalog()` 折叠一次、以**目录表对象**为键缓存，得到 basename → `{ engineId, family, role }`：role 不是 `pack`（锚点的定义——shape 家族的 `.strata` 包，或 `.gguf` 布局原地读取的分片）的文件就是某个模型的**部件**，钉死的 `mmproj` 也算。`engineSupportFor` 问一次，就在该引擎自己的 `serves()` 之前拒绝所有**没有声明**它的引擎；声明方仍自行作答。这个聚合折叠里**没有任何引擎名字**，所以新注册的引擎自动继承这条规则。

`META_SCAN_VERSION` 提到 10：`runnable` 缓存在注册行上，而行的 Run 按钮与徽标读的就是它，generation-9 的行会继续把 llama.cpp 列在一个 dense 半边旁边。

回归面：`backend/tests/local/gguf.test.ts`（`engineSupportFor`：包的 dense 半边与 PLE 表对所有非声明引擎被拒；shape 家族锚点仍可运行；普通 GGUF 不受影响；规则跟随当前生效的目录表）。

模块循环不变：`strata` → `strata-shapes` → `engines` → `strata`，所以 `engines.ts` 仍通过 GETTER 读取 `STRATA_RUNTIME`。

## 修订 — 2026-12-07：注册表顺序 Strata 在前、llama.cpp 在后

§5 让控制台不点名任何引擎，按 `serves()` 收窄候选也已经把不能加载该文件的引擎挡在外面。剩下的问题是**多个引擎都能服务时谁是默认**，而注册表顺序就是唯一的杠杆：再引入一套显式排名就是第二套排序系统。

对一个 MoE checkpoint，两家通常都能服务（现在 `runnable = [strata, llamacpp]`，见 `backend/tests/local/gguf.test.ts`）。Strata 只有在它的前端运行时与布局在磁盘上解析成功时才会进入这个列表——那是操作者刻意装好的——而且它对这些模型拥有放置权，所以它是默认；llama.cpp 是宽松的兜底，排在**第二**。这也避免 ready-pack 的 dense 锚点默认落到 llama.cpp 上、静默地只加载半个模型（见 §A「layout component 不是模型」）。

其余不变：`engineSupportFor` 仍然折叠每个引擎自己的 `serves()`，控制台仍按目录表顺序遍历，代码里没有任何 `engine === 'strata'` 分支。值得点名的后果：

- `/local-run` 在 Strata 能服务该模型时默认选中 Strata 构建，选择器里也把它排在 llama.cpp 上方。
- 同一引擎内部，CPU 构建排在**最后**：它能跑任何模型但很慢，而安装列表按 target id 排序，否则 `cpu` 会排在选择器首位。GPU 构建保持引擎自己的 target 顺序。
- 已装模型页的 `runnable` 徽标按注册表顺序渲染。
- `/plan` 与 `POST /runs` 的兜底（`launchableEngines()[0]`）落到 Strata；`/plan` 仍优先选**第一个能服务该模型**的引擎，所以 dense 文件继续落到 llama.cpp。
- `META_SCAN_VERSION` 提到 11：`runnable` 缓存在注册行上，generation-10 的行会保留旧的 llama.cpp 在前顺序，而徽标读的就是它。

回归面：`backend/tests/local/gguf.test.ts`（两家都能服务的 MoE，`runnable` 为 `['strata', 'llamacpp']`）。

## 修订 — 2026-12-07：投影仪是 ROLE 文件；读数要记下来；Tune 搜 drafter

三个运行页对一个 `.strata` 包答不上的问题，以及各自的唯一规则。

**视觉。** shape 家族把投影仪随包一起发布为 `<name>-Vision.strata`（Hy4、Inkling、Ling、Q4-lite），但布局适配器此前只问条目自己的 per-model `mmproj` 钉子和通用的 `mmproj-*.gguf` 扫描，两者都匹配不到 `.strata` 文件：一次静默的纯文本启动。现在 `shapeRolePaths` 把家族的 `vision` 角色作为独立字段返回，**组件实际装的是哪个程序**决定它的交付方式：以几何命名的二进制（`strata-hy4`、`-inkling`、`-ling32`，以及 NVIDIA/AMD 上的 q4-lite）自己读投影仪——`--vision <file>` 进它自己的 argv——且不带编码器。唯一的例外是 macOS 上的 q4-lite：该组件装的是通用 `strata` 程序加 `strata-vision`（它的 `.strata` 档在 Metal 上会被转换），那里读取者就是生成配置里的 `vision` 段，与 GGUF 包完全一致。判断依据是程序名，不是包的扩展名——shape 引擎不会去拉起一个它自己都不带的编码器。

投影仪的问题在**一个地方**（`resolveMmproj`）为四个适配器统一回答，顺序是固定的：

1. `mmproj: 'off'`——控制台的开关，压过一切；
2. 操作者**手填**的 `profile.mmproj`（且文件在盘上）——只属于**提供这一行**的布局（GGUF / ready 包，那里合法的投影仪文件可能有好几份，发现扫描才需要一个覆盖）；能渲染却永远被目录钉子遮蔽的字段是死控件；
3. 条目自己的 per-model `mmproj` 钉子；
4. 家族的 `vision` **ROLE** 文件；
5. `mmproj-*.gguf` 的发现扫描——且只在 GGUF 布局能读它时进行。

`shape-pack` 布局刻意连第 2 步也跳过。它的投影仪是目录里的角色产物（路径与摘要都钉死），与 pack、drafter sidecar 同一类；而这个引擎**只**读它：`.gguf` 投影仪读不了，另一份 `.strata` 会是和这套权重不匹配的读取者。所以运行表单只给**开关**、不给路径（`fieldsFor` 不再列 `mmproj`），适配器也忽略已存的值——包括这条规则之前存下的 profile——只认 `off`。一个启动会忽略（或错误照做）的值，比不渲染更糟：表单与启动对同一个问题给同一个答案，操作者手里那根杠杆是开关本身。

第 5 步对 `shape-pack` 是 `discover: false`。shape 引擎根本读不了 `.gguf` 投影仪，而扫描按文件名分词打分——机器上存在另一个模型的投影仪时，它会**静默配上错误的塔**（实测中一次 shape 启动配上了 `mmproj-Swift-MoE-BF16.gguf`）。错误的视觉是看起来像模型 bug 的质量 bug，所以正确的答案是「没有投影仪」。手填路径不在盘上时按顺序落空，但启动仍然不能悄悄换用别的文件：`paths()` 会带上布局的 `mmproj`，`profile-path-missing` 在启动之前就拒绝它。投影仪**缺失**从不构成拒绝——它损失的是能力，不是启动。Q4-lite 直到 2026-12-07 才声明 `vision` 角色，补上的是它发行版本一直携带、清单却从未列出的投影仪文件。

**速度。** `estimateStrataRun` 只能为它能解析的布局估价，而 `.strata` 包没有可读的头，于是卡片显示 `—`。诚实的答案其实早就有——测速按钮直接问引擎——只是没被记住：`InstalledModel.benchmarks[engineId]`（`ModelBenchmark`：`tokPerSec`、`tokens`、`ms`、`ctx`、`headroom`、`at`）按引擎记录最近一次读数，`benchmarkFor` 读取，`recordModelBenchmark` 由两条测量路径写入（测速路由与跑完的 Tune）。它是**主机事实**，不是目录事实：只用于显示，路由与放置规划都不读它，头部重扫（`metaFor`）也不会动它。`/plan` 以 `benchmark` 字段携带它，运行页用独立标题显示，并注明读数取自哪个 ctx——不同上下文下的读数不是本次启动的预测。

**调优。** `TuneAxes` 用来开启额外的「单变量」搜索。`drafting` 在基线 ctx/模式下**再加一次**关掉 drafter 的候选，这样比较出来的就是 drafter 真正买到的速度；只有当引擎自己的 `fieldsFor` 声明了带 `off` 选项的 `drafting` 字段时才提供（drafter 强制的家族没有可测的东西）。`parallel` 刻意**不是**轴：它的收益在并发，而单请求基准两种设置报出的数字几乎一样——看不见自己轴的「搜索」比没有更糟。候选的轴补丁是**临时**的：`startLocalRun` 接受 `profileOverride`（从不写进运行记录，所以接管与崩溃重启都回落到已存 profile），注册表只为**赢家**写入。它的读数像测速一样落到 `benchmarks`。候选上限从 4 提到 6，给轴留出位置。

轴候选必须是启动**真会照做**的那一个。`spawnPlan` 经引擎自己的 `normalize` 读 profile，所以一个表单给出 `off`、normalizer 却丢掉该键的 profile spec，会把**同一个配置测两遍**并把第二次标成「drafting off」——操作者看不穿的错误答案。因此 `candidatesFor` 先把补丁过一遍同一个 normalizer，只有值能存活时才提供候选；这样漂移的注册引擎会拿到一行日志，而不是一次静默的空操作。「已经是 off」同样经 normalizer 读取——旧的 `mtp: 'off'` 会折成 `drafting: 'off'`，直接读原始 blob 会白白多花一次整模型加载去重复测同一配置。

保存赢家是**全有或全无**，而且说法必须与写入一致：只有 normalizer 同时保住 ctx 与资源模式时 `persisted` 才为真；否则什么都不写（只带其中一项的 profile 会声称一个 Tune 从未验证过的形状），`launchDefaults` 仍记住这一对数字，日志说明哪一项没保存。轴不需要这项检查——上面的提供闸门已经证明 normalizer 会保住它。

落地启动把赢家的 profile 作为 `profileOverride` 传入，所以留在运行中的就是测得最快的那一次候选，而不是已存 profile 碰巧写的内容。这一条恰好在「保存被跳过、但轴保得住」（ctx/模式丢了、drafter 选择保住了）时起作用：没有覆盖，运行中的实例会悄悄丢掉 Tune 刚刚证明更快的开关，而报告还说它生效。

**目录闸门的事实。** 闸门此前知道已安装的 shape 组件，是因为一个核心路由从 `strata-shapes.ts` 导入了 `installedShapeComponents()`。这个事实属于引擎：`EngineRuntime.assets()` 声明了每个部件（`id`、`kind`、`name`、`component`、`installed`），于是 `catalogModelGate` 直接接收这张表（`assets`，类型 `CatalogPartFacts`——`EngineAsset` 的 `Pick`），只读两行：布局点名的那个 `component` 行，以及 `kind === 'front-end'` 的那一行。路由把 `assets: engine.runtime?.assets?.() ?? []` 原样传下去。这同时清掉了核心里的最后一个厂商词：旧的 `ownBinary = layout.kind === 'shape-pack'` 问的是机制名字，而真正的触发条件是布局声明的组件（`component?: string`、`launchedBy(layout)`）——第五种机制只要声明一个组件就能参与，这里没有任何分支知道 shape 是什么。

回归面：`backend/tests/local/strata-runtime.test.ts`（shape 投影仪角色、`off` 一票否决、手填路径被忽略（只认 `off`）、发现扫描不再配外来投影仪、角色缺失不拒绝启动）、`backend/tests/local/strata-adapters.test.ts`（运行表单给出的每个字段键都能被 `normalize` 保住；shape 家族只给视觉开关、不列 `mmproj`）、`backend/tests/local/tune.test.ts`（drafter 轴以关闭状态实际启动、没有 `off` 选项时轴不产生候选、normalizer 丢掉开关的引擎拿不到轴候选但有一行日志、赢家读数记在模型行上、保不住 ctx 的 profile 下获胜的轴仍在落地启动中生效）、`backend/tests/local/engines.test.ts`（闸门向引擎自己的资产表索取已安装组件与前端）。

## 修订 — 2026-12-07：能力标签是**引擎的声明**

§A 让**运行表单**按模型作答（`acceptsFor`），回答的是「面对这个模型的这一行，操作者能不能打开它」。但它回答不了已装模型**列表**要问的问题——「这个文件能做什么」——除非为每一行打开一次运行页。列表本身没有引擎上下文，所以答案只能来自它早已缓存的同一块裁决：`EngineServeVerdict` 增加一个可选成员，

```ts
capabilities?: string[];   // 开放词表；目前只有 `vision`
```

由认领该文件的引擎在 `serves: true` 的返回处声明。它说的是**这个模型**的事实，不是引擎的一般能力：Strata 恰好当 `resolveMmproj` 已解析出的布局带有投影仪（`layout.mmproj` 非空）时给出 `['vision']`——于是 `off` 哨兵、缺失的 role 文件、`discover: false` 的 shape 布局都会丢掉这个标签，不需要第二次探测，也没有第二个真相来源。控制台把**能服务该行的引擎**的标签取并集，并在标签的悬停提示里点名声明者；它只为自己有文案的标签建一张**拷贝表**（`vision`），遇到不认识的标签就**跳过**——所以更新的引擎可以多声明，不需要改引擎、也不会有按引擎 id 的分支。llama.cpp 不声明：它从不传 `--mmproj`，「这个构建能跑编码器」不是这个权重文件的事实。

值得点名的后果：

- `LocalEngineVerdict` 按后端契约名镜像 `capabilities`；`InstalledModelMeta` 不存派生布尔——事实只活在裁决块里。
- 投影仪缺失的模型**没有**视觉标签。这是刻意的：标签回答的是「网关将要构建的那次启动是否接受图片输入」，静默降级成纯文本的启动不能看起来有能力。
- `META_SCAN_VERSION` 提到 13（12 → 13）：`engines` 缓存在注册行上，generation-12 的裁决没有标签要读的字段。

回归面：`backend/tests/local/strata-runtime.test.ts`（能服务的裁决声明 `vision`；`off` 哨兵移除它）。

### 编码器是**构建**的伴生文件，而且现在看得见

标签只有在这个承诺真能启动时才诚实。通用 `strata` 程序的视觉 sidecar需要服务器二进制旁边的 `strata-vision`：前端在生成的配置含 `vision` 段时才把它作为子进程拉起，而 `buildStrataConfig` 只在文件存在时才写这一段。于是被删掉（或从未解出）的编码器会**静默**损失功能：没有报错，也没有被拒绝的启动——正是本 ADR 一直在关闭的那类静默事故。以几何命名的 shape 引擎不属于这种情况：它自己读投影仪（`--vision <file>`），构建里根本没有编码器可丢。

`EngineDef.companionBinaries` 声明它（Strata 为 `['strata-vision']`；llama.cpp 没有编码器步骤，不声明），`missingCompanionBinaries` 在**读取时**于服务器二进制旁边 stat——与适配器解析附属文件用同一个目录——所以控制台的答案跟随磁盘，而不是过期的安装记录。三个值得点名的后果：

- 通用构建在自己的构建行上报告（`installedEnginesFor` 附加一个派生 `missing`，永不写回）；shape 构建在 shape 资产行上报告，并且只对目录表里声明了 `vision` 角色、**且**实际安装程序是通用 `strata` 的组件报告。只有那种构建才拉起编码器；以几何命名的引擎没有编码器可缺，标它只会是一行操作者永远清不掉的琥珀色告警。
- 修复入口就是该行自己的重装：重装会清空并重新解包归档，伴生文件一并恢复。不为单个文件另开安装路径。
- 能力**标签**仍然不看它。标签说的是模型的投影仪，编码器说的是安装——它由这次启动服务的每一个模型共享。

回归面：`backend/tests/local/engines.test.ts`（声明的伴生文件缺失/在位、不声明伴生文件的引擎、没有二进制的记录）、`backend/tests/local/strata-shapes.test.ts`（装通用 `strata` 程序的视觉家族其 shape 行报告编码器缺失；以几何命名的组件与没有视觉角色的组件保持安静）。

### 用途标签是**声明的**，视觉标签是**推导的**（2026-12-07）

「推荐模型」带着对话 / 编程 / 视觉 / 推理标签，引擎自己的目录却一个都没有：前者的标签是写在精选清单旁的手写文案，后者根本没有放它们的位置。于是家族新增**一个**声明字段——`tags?: EngineCatalogTag[]`，`EngineCatalogTag = 'chat' | 'code' | 'reasoning'`——和 `about` 并列的手写文案：「这个家族**用来做什么**」是对一条模型线的判断，没有任何字节能直接说出它。

`vision` 故意不在其中。它**可推导**——一条钉死的 `mmproj`，或一个 `role: 'vision'` 文件——而推导正是标签不会跑在下载清单前面的原因：控制台读该家族的尺寸，某个尺寸带投影仪时显示标签，并在**真正**带投影仪的尺寸上打一个眼睛徽章（所以家族级断言仍可按行核查）。两个页签现在读同一张 `CAT_KEY` / `CAT_TAG` 表，目录页签带上同样的药丸，在推导出的列表上过滤（`filterCatalogFamilies`），使用自己的状态轴。

一推导就暴露出两行**文案承诺看图、文件却没带投影仪**的记录——与上面的编码器同一类静默事故：

- `qwen4-35b-a3b`——厂商仓库里就有 `Qwen4-35B-A3B-Vision.strata`（893 MB；厂商自己的 SHA-256），但没有任何一行列出它，家族也没有声明 `vision` 角色，于是每个 .strata 构建都以纯文本启动，而家族 `about` 写着「reads pictures」。已加入 Compact / Balanced / Ultra 三行，并把 `vision` 加入家族角色（文件一旦声明该角色，下面的测试就会要求它）。
- `ling-3.2-air`——家族声明了 `vision` 角色，行里却没有文件，运行表单的投影仪输入什么也解析不到：一个和文案相符、却什么也不改的控件。已加入 `Ling-3.2-Air-Vision.strata`（869 MB）。同一仓库的 MTP 旁挂文件**不进**下载清单：这个引擎是通过配置**键**（`ling32_mtp`）而不是家族 argv 拿到它的，而表只在家族声明了 argv 拼写与深度的地方才抓取旁挂文件——所以那句「in the default download set」的许可文案承诺的是一个没人下载的文件，已删除。

生成器仍是裁决者：`gen-strata-index.ts --check` 会在钉死的修订上重读每个文件（上面四条就是这样核实的），手打的尺寸或摘要活不过下一次运行。

回归面：`backend/tests/local/strata-index.test.ts`（文案承诺看图的家族，必须在某个尺寸的文件里带上投影仪）。

## 修订 — 2026-12-07：code 决定措辞，part 决定去处

上面的「带 code 的拒绝」把同一个事实的两半分在了核心两侧：一个**封闭**的 `EngineRefusalCode` 联合（`front-end-required` | `shape-engine-required`），以及控制台拼成跳转目标的 `param` 字符串（`shape:${param}`、`'front-end'`）。两者都是写进所有引擎共享契约里的 Strata 拼写，于是第四个引擎可以被网关拒绝、却仍然渲染一句英文且没有链接——控制台只认识它发布时已有的那两个 code。现在字段沿着它们本来的分工拆开：

```ts
type EngineRefusalCode = string;              // 开放：引擎可以自己造
interface EngineRefusalPart { asset: string; name: string }
```

- **code 只选文案。** 控制台为它有译文的两个 code 出本地化句子，其余一律用通用部件句（`localModels.engineVerdictPart` / `catalogGatePart`）——所以新 code 不需要改控制台。
- **part 只选去处。** `asset` 是拒绝引擎**自己** `assets()` 表里的一行 `EngineAsset.id`，它同时就是引擎页列出的行、以及安装路由解析的 id，链接因此必落在真实存在的行上。`name` 是字面标识（`strata-q4-lite`、`serve/server.py`），绝不翻译。`EngineServeVerdict.param` 已删除：它唯一的职责是携带 shape 组件，现在由 `part.name` 承担。

同一张表也喂给目录闸门，于是两个界面不可能对同一个部件的 id 产生分歧：`catalogModelGate` 接收 `assets`（`CatalogPartFacts`），并从它找到的那一行回答 `part: { asset: row.id, name }`。shape 的触发条件是布局的 `component`（经 `launchedBy` 读取），不再是 `kind === 'shape-pack'`。如果拒绝点名的部件在任何页面都没有对应行（引擎表里根本没提供），它**不带** part——控制台显示原句，而不是给一个 404 的链接。

每个 id 只铸一次：`STRATA_FRONT_ASSET_ID`（`'front-end'`）与 `shapeAssetId()` / `shapeComponentOf()` 放在 `strata-shapes.ts` 里、紧挨它们所指的入口，资产行、安装与删除两个分支、以及拒绝声明全部读这一处。控制台的跳转就是 `part.asset` 原样，不再自行拼接。

`LocalRunPage` 现在用展开（spread）而不是逐字段拷贝来扁平化裁决，下一个裁决成员因此不必再改那一处。

本次改动前缓存的裁决只有 `param`、没有 `part`，会显示原句而无跳转；`META_SCAN_VERSION` 13（上一段修订为能力标签提升的）会在同一趟里重新推导它。

回归面：`frontend/src/lib/local-engine-verdict.test.ts`（构建从未见过的 code 仍然产出部件句**并且**有安装跳转——这是「新引擎零前端改动」的机器证明；没有 part 时保留原句且无跳转）、`backend/tests/local/engine-registry.test.ts`（运行时注册引擎自己的资产 id——`stub-runtime`、`stub-npu`——同时进入闸门两个分支）、`backend/tests/local/engines.test.ts`（不依赖 `kind` 的组件触发、前端行、没有任何页面安装的组件不带 part）。

## 修订 — 2026-12-07：「留出空间」按**当前可用**内存度量，专家集能否装下必须声明

资源开关的内存数字原本是**机器**的事实（总量的五分之一，夹在 5-8 GiB），却写进了一个要和其他程序共用这台机器的启动。在 64 GiB、浏览器占去一半内存的机器上实测：引擎报 `the expert arena needs 41.02 GiB of RAM, with the 8.00 GiB --ram-keep-gib asks to leave free and 28.41 GiB is available (12.61 GiB short)`，随后退回 `experts via mmap`——1694 个可借槽里 0 个可用，一个 64 token 的提示词 prefill 了 71 秒，解码 0.4–1.1 tok/s；而同一个 pack、同样的内存，走厂商自己的启动器（不传 `STRATA_RAM_KEEP_GIB`）时整个专家区常驻。是「留出空间」在索要本该属于专家区的 8 GiB。

预算现在改为「这次启动真正能花的量」：

```ts
interface ResourceInput {
  ramBytes: number;
  ramAvailableBytes?: number;   // os.freemem()；缺省 = 整台机器
  ramNeedBytes?: number;        // 引擎声明的常驻集
}
ramBudgetBytes(ramBytes, ramAvailableBytes)   // min(总量, 可用)
ramKeepForNeed(defaultKeep, budgetBytes, needBytes)
ramNeedFits(budgetBytes, needBytes)           // 常驻集 + 2 GiB 余量
```

- 预算取 `min(总量, 可用)`。内存已被别的程序占掉一半的机器不需要再额外留白；只剩 36 GiB 可用的机器也无法同时装下 33 GiB 的专家区并留出 8 GiB。
- 留白会收缩到「扣除常驻集后还能省下的量」，低于 `RAM_KEEP_MIN_GIB`（2）时干脆不写——这个下限属于操作系统，绝不能变成一个把引擎自己的专家区逼去磁盘流式读取的数字。开关仍然表示「为我的工作留出空间」，只是不能再写出一个注定让专家区落空的数值。
- 引擎**声明**自己的常驻集，网关不猜。Strata 读 packer 自己写的头（`native_experts.txt` 首行 `total <bytes>`）——这是引擎的专家区数字，而不是「GGUF 减去 dense 半边」（后者还会把 n-gram 表、dense 半边和 embedding 一起算进去）。老 pack / 半成品 pack 的兜底会偏向警告。

「装不装得下」属于**声明**，不是控制台的启发式（`EngineDeclaration.ramResident = { bytes, availableBytes, fits }`）：计划面板打印 `RAM <需求> GiB` 标签，装不下时标签转为关闭态，估计卡片用自己的备注替换成磁盘流式的句子（`localModels.runEstSpeedDiskNote`，需求 vs 可用）。按内存速率给一个注定从磁盘流式读专家的启动估算速度，比不估算更糟：同一个 `isFit` 同时决定 `estTokPerSec`（1.5 GB/s，厂商 `prefill plan` 自己的假设）和那句警告，数字与措辞因此不可能互相矛盾。

同样的两个宿主读数同时喂给两条路径——`spawnPlan`（启动）与 `EngineProfileWhere.ramBytes` / `ramAvailableBytes`（声明）——所以预览和启动用同一份预算（ADR-0043 的 preview ≠ launch 规则）。调用方注入它们（测试、计划路由）时，得到的是关于它所指名的那台机器、而不是 CI 机器的裁决。

装不下不是错误：运行照样启动，专家从磁盘流式读取，控制台在第一个提示词**之前**就说清楚，而不是在 400 秒的沉默之后。改选「全部性能」、释放内存、把权重搬到 SSD 仍是操作者的修复动作；本次修订只阻止网关写出那个造成落空的数字。

回归面：`backend/tests/local/resources.test.ts`（实测场景：总量 64 GiB、可用 36 GiB、专家区 35.45 GB → **不写** `STRATA_RAM_KEEP_GIB`；可用 40 GiB → 留白 4 GiB；没有读数 → 厂商数字不变）、`backend/tests/local/strata-runtime.test.ts`（pack 头声明的专家区在 24 GiB 预算下 `fits: false`、在 100 GiB 下 `true`，且错误一侧的速率是磁盘速率）。

## 修订 — 2026-12-07：估算卡片的那句话读草稿开关

估算速度本身是带宽模型（`每 token 触及的字节 ÷ 带宽`，或引擎声明的装载模型），这一点不变：草稿器的收益是接受率——它取决于目标模型、草稿器与提示词，任何文件大小都预测不了，只有 Measure 能回答。所以选草稿器、自动、关闭时**数字不变**是正确的。

问题在那句备注不读开关：它对三种根本不会挂草稿器的启动都在承诺「草稿速度需要测速」——显式 `off`、没有草稿控件的引擎（`accepts.spec: false`）、以及 llama.cpp 的「自动」但没配对任何草稿器（`pickLlamaAutoDraft` 返回 null——自动从不选 n-gram）。这些状态下没有东西可测，那句话只会让人去找一份并不存在的收益。现在这句话跟着选择框的解析结果分支：只有真能挂草稿器时用 `runEstSpeedNote`，否则用 `runEstSpeedNoDraft`。两句话都不承诺自己没有的数字，估算本身没动——这是跟着启动走的文案，不是第二个估算。

## 修订 — 2026-12-07：草稿类型永远可选，权重文件由操作者决定

2026-12-06 的修订把草稿选择框过滤成 `draftMatch.choices`，并说手填的路径「仍然保留」。可它只有在已经存在时才保留——全新配置根本走不到文件那一行。只要扫描结果存在、而本机没有名字匹配的 GGUF，选择框里就只剩「自动」、`ngram-simple` 和 `off`；`draft-eagle3` / `draft-dflash*` 这些行被藏起来，于是 `specNeedsModel` 永远为假，输入框和「浏览」按钮从不渲染。也就是说，点一次「检测」会把原本完整的列表**缩小**（没有 `draftMatch` 的旧记录反而显示所有类型）。这与那次修订许诺的逃生通道正好相反。

现在过滤只作用于**不需要文件**的类型。`needsModel` 类型永远列出：不管名字启发式有没有配对，它的 GGUF 都由操作者提供——选 EAGLE-3 再指向放在共享目录里的草稿文件，是完全正当的配置。`draftMatch` 仍然只决定「自动」选谁和「(Using …)」徽标，绝不决定操作者能选什么。切换类型时会清掉**上一个类型**留下的 `draftModel`，除非另一个已选类型仍需要它，因此启动永远不会把 `--spec-type draft-dflash` 和 EAGLE-3 的文件配在一起。

表单按这个顺序读作两步：先是带说明的类型选择框，然后下面才是带标题的权重行。只有当前选中的类型**读取权重**时这一行才存在——MTP（头就在主 GGUF 里）、n-gram 变体和 `off` 根本没有文件控件；一个文件服务于所有读取权重的已选类型，因为 llama.cpp 只接受一个 `-md`。权重说明（`runDraftModelHint`）就渲染在它所描述的文件旁边，而不是挂在一个被抽屉过滤掉的 `runPageOwned` 字段上。

profile 还带上了 llama.cpp 草稿面的其余部分：`extraSpecTypes`（第二个选择，合并成一个逗号分隔的 `--spec-type` 写出；该参数本来就接受列表）以及草稿模型自己的旋钮（`--spec-draft-ngl`、`--spec-draft-threads`、`--spec-draft-n-max`、`--spec-draft-n-min`、`--spec-draft-p-min`）。它们都是普通 profile 字段，由声明驱动抽屉渲染；运行页仍然独占主选择框和文件行，引擎测试「恰好一个 run-page-owned SELECT」的规则不变。调参只在选中非 n-gram 类型时写出——n-gram 变体用自己的 `--spec-ngram-*`。`off` 仍然压过所有类型和所有调参。

回归面：`backend/tests/local/runner.test.ts`（需要文件的类型缺文件仍被拒绝；逗号选择、额外类型和每个调参标志按顺序进入 argv；仅 n-gram 不写草稿模型旋钮；`off` 丢弃额外类型）、`frontend/src/lib/local-draft.test.ts`（扫描没配到任何东西时 `needsModel` 行仍然可选；未配对的免文件行在当前选择加入前保持隐藏）。

## 修订 — 2026-12-07：主流草稿器就是本引擎自己的 token，按使用量排序

操作者真正在用的五种方案，对应 llama.cpp 自己的 `common_speculative_type_from_name_map`；控制台现在按使用量排序，而不是按源码映射碰巧写出的顺序：

| 大家在用的 | token | 权重 |
|---|---|---|
| MTP（DeepSeek-V3/R1、Qwen3-Next、Gemma-4） | `draft-mtp` | 主模型内自带的头，或单独导出的头 GGUF |
| EAGLE-3 | `draft-eagle3` | 针对目标训练的一层草稿 GGUF |
| n-gram / prompt lookup | `ngram-simple`（另有 `ngram-map-*`、`ngram-mod`、`ngram-cache`） | 无 |
| 独立小模型草稿 | `draft-simple` | 任何词表兼容的 GGUF |
| DFlash 家族 | `draft-dflash` / `-dflash2` / `-dspark` / `-lilicorr` | 块扩散草稿 GGUF |

五种里有两种在本引擎没有 token，控制台不会假装支持：**EAGLE-2** 检查点不是转换器写出的 `LlamaForCausalLMEagle3` 形状，**Medusa** 的头也不是 llama.cpp 能加载的 GGUF。列出来只会产生一个二进制拒绝的 `--spec-type`（启动即 exit 2），所以正确的修复是转换（EAGLE-2 → EAGLE-3）或换引擎，绝不是在这个选择框里加一行。

模型自带 MTP 头时不需要文件：llama.cpp 会用目标模型自己建草稿上下文。这个门槛由 `matchDrafts` 的 `meta.hasNextn` 决定（与加载器读取的 `nextn_predict_layers` 是同一个事实），不是硬编码规则。给了草稿 GGUF 仍然会带 `-md`——单独导出的头文件就是这样用的。

llama.cpp 每次启动只建**一个**草稿上下文，所以 argv 构建器直接拒绝两个草稿模型类型（`draft-simple`、`draft-eagle3`、`draft-mtp` 以及 DFlash 任一成员），而不是等引擎在初始化时抛错。n-gram 不读草稿上下文，并使用自己的 `--spec-ngram-*` 旋钮，所以可以和一个草稿类型并存。这种组合不是「两种草稿取并集」：`common_speculative::draft` 按固定顺序调用实现（n-gram 在前，草稿模型类型在后），第一个为该序列产出草稿的实现会清掉这一步的 `drafting`，因此 n-gram 先出手，草稿模型只补 n-gram 匹配不到的步骤——它是兜底，不是第二个意见。两者的草稿长度也来自不同参数（`--spec-ngram-*-size-m` / `-mod-n-max`，而不是 `--spec-draft-n-max`），这也是草稿模型调参只在草稿模型类型下写出的原因。自动的优先级仍是质量优先——先训练型草稿器，再是不额外占文件的 MTP 头——从不选 n-gram，也从不选普通草稿模型：文件名扫描无法把 `Qwen3-8B-Q8_0.gguf`（同一目标模型的另一个量化）和真正的草稿器区分开，所以 `draft-simple` 只由操作者手选，不做自动推断。它仍留在列表里，因为显式选择是正当的，被收回的只是「自动」。

回归面：`backend/tests/local/runner.test.ts`（MTP 带头文件时写出 `-md`；EAGLE-3 + DFlash 组合按名字拒绝；调参标志只在草稿模型类型下写出）、`backend/tests/local/draft-match.test.ts`（MTP 由 `hasNextn` 提供，从不按名字猜）。

## 修订 — 2026-12-07：放在目标旁边的草稿器是候选，不是一次导入

2026-11-27 的修订说，具名草稿器「只有当另一个**已安装**的 GGUF 与目标同名时才提供」。这个范围恰好漏掉了操作者真正会遇到的场景：下载来的草稿器就落在它所服务的那份权重旁边，而没有人去导入它。于是自动报「没有可配对的」，而需要文件的类型又只在文件存在时才可选——厂商发的标准摆法看起来像引擎不支持。

候选集现在是「注册表 ∪ 目标自己目录里看起来像草稿器的 GGUF」。同目录扫描只读这一个目录（不递归遍历模型根目录，更不下载），保留模型本身和其他已注册路径之外的 `.gguf`，并要求文件名含 `DRAFT_HINT`（`eagle|dflash|dspark|lilicorr|mtp|draft|speculator|head`）。它放宽的是**考虑范围**，不是**选择结果**：每个同目录文件仍要走 `matchDrafts` 的词元/尺寸打分，所以 `Qwen3-8B-eagle3` 不会配给 32B 目标，别的家族的草稿器仍会被拒。同目录文件按需读头——只有进入打分循环时才解析——因为一个卡片行可能面对几十个文件。

同目录文件只是**建议**，不是库记录：导入只登记它收到的那个文件，不在注册表里的文件仍必须由一个被启动记录进 profile 的路径（显式选择或自动配对）来使用。已注册文件会从同目录列表中排除，避免同一个文件出现两次；上限则防止病态目录把一次卡片渲染变成目录扫描。「检测 / 重新扫描」用的是同一个集合，所以按钮和导入路径对「磁盘上有什么」不会给出两种答案。

回归面：`backend/tests/local/draft-match.test.ts`（同目录草稿器能被找到、已注册文件不会被重复提供、非草稿文件和子目录被忽略）、`backend/tests/local/library-import.test.ts`（只导入目标时仍能配对上同目录草稿器，且草稿器不会变成一条库记录）。

## 修订 — 2026-12-07：草稿器是第二个模型——要计价、要预检、要按名字拒绝

到目前为止每一条规则都在决定「挂哪一个草稿器」。没有一条给它计价，而启动为此付了账：GPU 分层只按目标模型的字节数计算，于是「每层都放得下」的计划，可能在 llama.cpp 把草稿器一起载入的那一刻 OOM。草稿器不是一个开关，它是同一块设备上的第二个模型，有自己的权重和自己的草稿上下文。

**计划给它计价。** `EngineProfileSpec.attachment()` 就是这个声明：本次启动会加载的额外权重文件，由引擎**用与 spawn plan 完全相同的方式**解析（包含自动），带大小、头信息和卸载设置。`planPlacement` 把它作为 `draft`，在放置目标层之前先从显存预算里扣掉草稿器的权重和 KV，所以控制台预览的分层就是启动真正得到的分层——这正是 ADR-0043 对 ctx 和 `-ngl` 已经要求的「预览 ≠ 启动」规则。它的字节单独上报（`draftBytes`、`draftVramBytes`），因为看不见的成本最后会被算在模型头上。`draftNgl` 未设置读作「整个草稿器放 GPU」（llama.cpp 自己的默认）；`draftNgl: 0` 让它留在内存，部分值按比例计价。同一个 attachment 也喂给 Tune 的基线上下文，否则测量会在一个普通启动根本不用的 ctx 上进行。

**预检看到真正会加载的东西。** `auto` 不是一个存储路径，所以 `paths(profile, modelPath)` 现在也会收到配对结果，用同样的方式解析。此前，没有 profile 记录的模型会完全跳过存在性预检——而那恰恰是 auto 会加载文件的唯一情形——被删掉的同目录文件最后只以 llama.cpp 自己的加载错误出现。

**错的草稿器在 spawn 之前就被拒绝。** llama.cpp 要求草稿器与目标共享词表，而且只在一个两个文件都不点名的初始化错误里说出来。`GgufMeta.vocab` 现在携带 `tokenizer.ggml.tokens` 的词元数，但只在被要求时读取（`{ vocab: true }`）——那次遍历是几 MB 的字符串，导入时的扫描必须保持廉价。两个头信息随后比较，不匹配时把**两个数字**都写进拒绝文案。未知永远不等于不匹配：头里没有 tokenizer 的草稿器交给引擎判断，与 ADR-0042 里「探测读不到就答 `unknown`」是同一条纪律。头信息读取按 (路径, 大小, mtime) 记忆在 `readGgufMetaCached` 后面——计划面板每次控件变化都会重问，而被替换过的文件必须重读，不能拿旧条目作答。

回归面：`backend/tests/local/plan.test.ts`（GPU 上的草稿器压低目标的 `gpuLayers`；`ngl: 0` 的草稿器移到内存；比预算还大的草稿器让目标一层都放不下；部分卸载按比例计价）、`backend/tests/local/llamacpp-draft-preflight.test.ts`（自动会为预检解析出文件；免文件类型不点名路径；词表不匹配和文件消失都会被报出；未知词表不算不匹配）、`backend/tests/local/runner.test.ts`（匹配的对子写出 `--spec-type` + `-md`；不匹配的对子在未 spawn 时被拒绝）。

## 修订 — 2026-12-07：草稿器放在操作者**放它的地方**、在**该重读时**重读、每个旋钮都是真实标志

上面两条修订留了三个洞，而它们形状相同：网关在某一刻知道了某个事实，之后很久还在用它。

**扫描知道第二个位置。** 草稿器通常只服务一个目标，所以它落在目标旁边——但操作者也会把所有草稿器收在一个文件夹里，而目标可能待在一个什么都不同的目录。`draftCandidateFiles()` 因此同时读目标自己的目录和 `<modelsRoot>/drafts`，只下一层，按绝对路径去重，候选上限 64。仍然**不**递归遍历模型树（那会为一个头文件去 stat 每个安装的每个分片），也仍然不下载。不额外给目录时，得到的就是旧有的「只看同目录」集合。候选仍只是名字建议，直到 `matchDrafts` 在词元和尺寸上点头为止，与之前一致。

**配对在请求路径上重读。** 草稿器通常**晚于**目标到达，而配对过去只在导入 / 下载 / 检测时刷新：在有人按下「重新扫描」之前，自动启动会悄悄不使用任何草稿——这正是词表守卫要防的静默退化，只是方向相反。`refreshDraftMatchFor(modelId)` 只对**一行**重做扫描，由计划路由和每次启动/预览（`resolveLocalLaunch`）调用。它按构造就是廉价的：已注册行用自己的缓存头信息作答，未注册候选走有界的头信息记忆，而注册表**只在配对真的变化时**才写——计划刷新是控制台每个控件变化都发的 GET，无条件写就变成每敲一次键写一次盘。刷新未变时 `at` 时间戳依然保留，就是这一点的可观测证据。

后果是一处刻意的**不对称**。已经消失的**自动**配对会直接掉出，启动照常进行、不带草稿：自动的含义是「有什么用什么」，一个附赠文件的消失不能把一次启动变成失败。而操作者**存储**的路径仍然以 `profile-path-missing` 失败并点名那个文件——那里的沉默等于宣称本次启动正在加载它根本没加载的草稿器。

**抽屉里的每个旋钮都真的到达 argv。** `--spec-draft-n-ubatch`、`--spec-draft-type-k/-v q8_0` 和 n-gram 几何现在是 profile 字段，而且按 llama.cpp 自己 `common/arg.cpp` 的拼写写出，不是按网关的猜法。n-gram 的值只写给**被选中的**家族（`--spec-ngram-simple-size-n`、`--spec-ngram-map-k-size-m`、`--spec-ngram-map-k4v-min-hits`……），因为每个家族有自己的标志；`ngram-cache` 一个都不读，因此不在表里；`ngram-mod` 把同样的两个长度叫作 `n-match` / `n-max`，且没有命中计数。草稿模型那组标志只在选中草稿模型类型时才写出——纯 n-gram 启动不能带上一个它根本不看的 `--spec-draft-*`。超出文档范围的取值一律**丢弃**，绝不夹到边界：字段从这次启动里消失，而不是悄悄变成一个没人输入过的数字。

**量化的草稿缓存按量化计价。** `EngineAttachment.kvElemBytes` 是引擎启动将要使用的元素大小，`DraftFootprint.kvElemBytes` 是计划实际收取的大小。没有它，`--spec-draft-type-k/v q8_0` 会把草稿器真实 KV 缓存减半，而计划仍按 f16 开账——一个高估，掩盖了操作者本可以使用的显存。

回归面：`backend/tests/local/draft-match.test.ts`（共享 drafts 文件夹里的文件能配对；该文件夹只读一层；已注册文件不会重复提供）、`backend/tests/local/draft-refresh.test.ts`（导入之后才到的草稿器由下一次刷新配对；未变化的配对不会被重写；可证明不可用的存储选择会被清理；drafts 文件夹只读一层）、`backend/tests/local/runner.test.ts`（按家族写 n-gram 几何；`ngram-cache` 一个都不读；草稿上下文标志需要草稿模型类型；越界值被丢弃；消失的**自动**配对掉出，而消失的**存储**路径仍过不了预检）、`backend/tests/local/plan.test.ts`（量化的草稿缓存按自己的元素大小计价）。

## 修订 — 2026-12-07：表单收缩到本次启动**真正会跑**的类型

这个引擎声明的每个旋钮都只被**一类**草稿类型读取，而抽屉过去把它们全部画出来。十个数字字段、没有任何一句说明哪个是活的，那不算表单：纯 n-gram 启动提供了它根本不建的草稿上下文，训练型草稿器启动又提供了永远到不了 argv 的 n-gram 几何。`--spec-draft-*` 和 `--spec-ngram-*` 是两组互不相交的标志，所以答案是一组**行**，不是一句提示。

`EngineProfileWhere` 现在携带 `profile`——表单对应的那条存储记录——`LLAMA_PROFILE.fieldsFor` 据此作答，并且走的是 spawn plan 用的同一个 `resolveLlamaDraft`（所以 `auto` 会按它**实际会选**的类型回答）：

- `off` → 只剩选择器那两行，而抽屉会把它们过滤掉：整个草稿区块消失。
- `draft-*` 类型 → 草稿上下文的旋钮（`draftNgl`、`draftThreads`、`draftNMax`、`draftNMin`、`draftPMin`、`draftNubatch`、`draftCacheQ8`）。
- n-gram 家族 → `ngramSizeN` / `ngramSizeM` / `ngramMinHits`，而且只给该家族**真正读**的那几个：`ngram-cache` 一个都不读，所以它一行都不加；做判定的表就是 `NGRAM_KNOBS`——`llamaNgramArgs` 写标志用的同一张表。表单可能与 argv 不一致，正是这条修订要消掉的漂移。
- 两者并存 → 两组都出现。`extraSpecTypes`（两个家族如何组合）只要有一个类型解析得出来就出现。

运行页现在和「引擎自有放置」一样地收窄，所以收窄不是控制台逻辑：`/plan` 现在对网关放置的引擎也返回 `fields`，页面照着画。控制台里不匹配任何字段键；抽屉里的分组标题是「草稿器调参」，因为类型本身归运行页所有。

运行页的区块还支持收起成一行。收起不能藏住启动阻塞，所以页头始终显示解析出的选择，并在它需要一份尚未选定的 GGUF 时用危险色说出来。

回归面：`backend/tests/local/llamacpp-draft-preflight.test.ts`（分组标题是调参且持有选择器两行；`off` 什么都不给；草稿模型类型不给任何 n-gram 行；n-gram 家族不给草稿上下文，`ngram-cache` 不给几何；组合选择两组都给；auto 按配对解析出的类型作答，没有配对时什么都不给）。

## 修订 —— 2026-12-07：读数要**重复**，平局是**策略**，保存只写引擎**留得住**的部分

本节取代「资源开关写数字；速度靠测量」里的单次请求测量与全有或全无的保存。

**一次请求无法给两个配置排名。** 加载状态、温度与一次性分配会让单个样本漂移几个百分点，所以 `benchmarkLocalRun` 接受选项包，Tune 始终传 `{ warmup: true, reps: TUNE_REPS }`：先跑一次不计时的请求（CUDA kernel 初始化、KV 分配、缺页——与 `llama-bench` 预热的理由相同），再跑三次计时请求，取**均值**作为读数，样本标准差（`stddev`，Welford，n − 1）随读数一起返回。`samples` 列出每次的速率，控制台因此能展示实际发生了什么，而不是一句结论。测速按钮仍默认一次请求：等人拿答案，不是在比较两个配置。

**比较用均值，胜负用策略。** 均值落在噪声带内的候选——`max(fastest.stddev, fastest.tokPerSec × 3 %)`——视为**平局**：两个均值之间 1–3% 的差距是桌面机的日常噪声，而 3% 正是业界指引称之为噪声的容差。平局按操作者**得到**什么来判，顺序是：更大的上下文，其次是改动最少的形状（没有搜索补丁、沿用当前资源模式），最后才是原始速率。用一半上下文换来的 2%「胜出」在这台机器上不是胜出，关闭草稿器更不能靠噪声来买。`TuneJob.best` 是保留的形状，`TuneJob.fastest` 是原始读数，两者不同时转录里会说明。

**保存即「引擎留得住什么就写什么」。** 旧规则在归一化器丢掉 ctx / 资源模式时整体跳过写入，这会在 llama.cpp 上悄悄丢掉胜者的草稿选择：落地启动用了它，下次 Start 却没有。现在只要归一化器留住**任意**部分就写合并后的 profile，因此可存的搜索轴能在不留 ctx 的 profile 里活下来；`persisted` 仍然只表示「胜出的 **ctx 与资源模式** 进了 profile」，转录会点名存不下的部分。归一化后为空则不写（只测量的引擎不会得到一条空 profile 记录）。

**搜索轴靠声明找到，不靠键名。** `draftSwitch` 向引擎自己的 `fieldsFor` 要一个提供 `off` 的运行页自有 SELECT——Strata 叫它 `drafting`，llama.cpp 叫它 `specType`——于是每个声明了这种控件的引擎都能被搜索，上面的归一化器守卫仍是唯一的否决者。把存储的 profile 传进 `fieldsFor`，才能让「已经是 off」成为关于本次启动**实际**配置的事实（遗留拼写会经归一化器折叠）。

**表单接收完整结果。** 胜出的 ctx 回填选择器（值不在阶梯上时给它自己的一个按钮——填好的表单绝不能显示成没有任何选择），资源模式回填开关，存储的草稿选择因为保存写入了它而重新出现在选择器里，运行页列出每个被测候选及其波动，于是这个数字以「一次测量」而不是「一句断言」出现。胜者保持在运行。

**搜索空间就是表单自己的表。** 更小上下文的候选来自 `CTX_LADDER`——`/plan` 作为 `ctxLadder` 发出去、由选择器渲染的同一个数组——所以改一次阶梯，搜索与按钮一起动，任务也无法提出表单画不出来的上下文。启动根本不会起草时（`drafterPossible` 为假：auto 且什么都没配对），控制台也收起草稿器轴，因为那个候选会为重测基线已经跑过的配置而重载一次模型；API 仍保留该轴，而平局策略仍拒绝把无补丁的重复项保存为「胜出」。

**读数在任务消失后仍带着波动。** `ModelBenchmark` 在 `tokPerSec` 旁边携带 `stddev`，由 Tune 写入（测速按钮只跑一次请求，没有波动），已测速卡片渲染 `均值 ± 波动`；调优注册表只保留二十个任务，因此活过样本的裸均值就是把单次测量当成事实。`samples` 刻意不持久化——账本存摘要，转录存细节。

回归面：`backend/tests/local/tune.test.ts`（每个候选一次预热加三次计时请求且读数带波动；落在噪声带内、快 1.5% 的读数输给更大的上下文；胜出的搜索轴被写进不留 ctx 的 profile；没有 `off` 选项时该轴什么都不做；归一化器丢掉开关时得到一行转录而不是一个候选）。

## 修订 — 2026-12-07：一台机器只做一次测量，读数随操作者一起停下

Tune 是一连串**完整的模型加载**，所以它的数字好坏完全取决于每次测量时的隔离。上一轮里还有三条路在破坏这种隔离，而且都是静默的——任务报 `done`，数字描述的却是一块被争用的卡。

**一台机器只做一次测量。** 任何正在跑的任务都拒绝新任务（`tune-running`；模型不同时文案会点名另一个模型），而**另一个模型正在服务**同样拒绝（`tune-busy`，经 `servingRuns()` 找到并点名）。Tune 按设计会停掉**自己**模型的启动——那正是候选重载——但它绝不停掉别人的服务去取读数。同一个模型在服务不算冲突：第一个候选的 `stopActive` 就是任务计划中的那次停止。

**停不下来的启动会让任务失败。** `stopActive` 等待上一个进程释放端口与显存（`stopPollMs`，截止 `stopDeadlineMs` = `STOP_DEADLINE_MS`，60 秒），并且返回裁决而不是一个承诺。每个调用方都把 `ok: false` 当成事实而非警告：候选循环报 `failed` 并写出「60 秒内没有停下——此时测量等于给两台共享一块卡的引擎计价」，一个读数都不取；胜者落地保留测量结果并写一行转录（`the winner was not relaunched`），而不是在同样的权重上再起第二台引擎。`endWithoutSaving` 复用同一个裁决：取消或失败的任务会停掉它留下的东西。

**取消会中断在途请求。** `BenchmarkOptions.signal` 通过 `AbortSignal.any` 与测量自身的超时合流，所以操作者取消时已经在流式返回的请求会立刻以 `code: 'cancelled'` 拒绝，而不是继续占着卡等满 `BENCHMARK_TIMEOUT_MS`。每个任务持有自己的 `AbortController`（`cancelTuneJob` 触发它），重复循环在两次请求之间检查信号，因此既没有单个长请求、也没有剩余的重复能活过取消；任务以 `cancelled` 结束，什么都不保存。

**噪声带是合池的。** `bandFor(result)` 取 `fastest.stddev`、`result.stddev` 与 `fastest.tokPerSec × TUNE_TIE_TOLERANCE` 三者中**最宽**的一个：最快的均值并不比被它比较的候选更可信，所以波动 4% 的候选不能输给波动 1% 的候选。转录里的 `noise` 就是 `bandFor(fastest)`，平局列表按每个候选各自的合池带来比较。

刻意不做：把预填充（`pp`）吞吐当作第二条排序轴（聊天调优排的是解码，那是操作者在等的，而加上 pp 需要表单无法表述的提示形状决定）；自适应地补测（一个自行决定多采样的任务会让运行时长不可预测、保留窗口也失去意义）；把 ngl / threads / flashAttn / kv / parallel 作为搜索轴（每一个都是放置规划器或操作者已经回答过的硬件能力问题，对它们做搜索会为 spawn plan 兑现不了的读数重载模型）。

回归面：`backend/tests/local/tune.test.ts`（取消会中断挂起的请求而不是等完整个任务；另一个模型在服务时调优被拒；另一个任务在跑时调优被拒；停不下来的启动让任务失败而不是给两台引擎计价）。

## 修订 — 2026-12-07：操作者选的 ctx 就是本次启动写下去的数，每个引擎都如此

运行页的上下文阶梯与「引擎自有放置」曾经各说各话，而且引擎赢。Strata 的配置按次生成，所以 `resolveCtx` 是回答「这次启动会拿到多少上下文」的唯一地方——而它把存储的 profile `maxContext` 读在请求值**之前**。两个后果，都是静默的：

- 只要存过一个 `maxContext`，阶梯就成了死控件。写它的 profile 行坐在启动抽屉里，于是控制台为同一个数字准备了两个控件，而更不显眼的那个说了算——正是 ADR-0043 禁止的「启动会忽略的控件」。计划预览走同一个解析器，所以面板与启动一致，却与操作者刚点的那个按钮不一致。
- 调优的搜索其实只测了**一个**上下文。第一次调优把胜者写成 `maxContext`；此后每个候选都通过启动表单请求自己的 ctx，却全部解析回那个存下来的数字——一个把模型加载四遍、拿一个配置跟它自己排名的任务。

现在的优先级是「请求值优先」：选定的 ctx 就是本次启动的 `--max-context`（由模型训练上下文封顶），存储的 `maxContext` 只回答 `auto`——那是上一次启动或某个调优胜者留下的值。这也正是抽屉那一行自己的提示一直写着的意思（「留空表示用启动面板选的上下文」），也是运行页注释一直宣称的行为。

抽屉那一行随之取消：`profileFields` 不再产出 `maxContext` 下拉，于是 Strata 启动只有一个上下文控件（每个引擎都会显示的阶梯），而不是两个可能互相矛盾的控件。profile 键作为 `auto` 的答案和 Tune 的记录继续存在；`setEngineProfile` 仍然留住它，所以 `persisted` 对 Strata 的含义不变。随行消失的还有它专属的控制台文案（`localModels.strataMaxContext*`）。

**存下来的上下文不能把搜索锁在它下面。** 一旦 `auto` 解析到某个存下来的值，候选集就必须围绕**那个值**构造，而不是只在它下面：第一次调优落在 16K 并保存，此后每次调优都只会在 16K 及其下面的档位测量，它当初输给的那个 32K 读数再也取不到——一个只会向下走的棘轮。因此引擎自有放置会在基线来自存储值时，额外加入基线上方下一档 `CTX_LADDER`，并由模型训练上下文封顶（与选择器禁用的同一个上限）：只在保存可能把它藏起来时才多付一次加载，且绝不提出表单画不出来的上下文。网关放置的引擎不需要这一条：它的 `auto` 是规划器每次启动重新算的，基线不会漂移。

回归面：`backend/tests/local/strata-runtime.test.ts`（ctx 解析段：明确的选值压过存储的 `maxContext`，`auto` 仍使用它，训练上下文仍然封顶）以及 `backend/tests/local/tune.test.ts`（已经带着存储上下文的 profile，仍然按候选请求的 ctx 去测量，所以搜索看到的不止一个上下文；存下的 16K 不会藏住 32K 那一档）。

## 修订 —— 2026-12-07：正在跑的调优活过启动它的那个页面

一次调优是数分钟的**完整模型加载**，而它的进度行和唯一的停止按钮只活在一个页面的组件状态里。于是刷新页面——操作者自己按的、标签页崩溃、控制台更新——就把一个吃显存的任务变成了孤儿：网关继续加载模型，控制台显示一张空闲的表单，而下一次尝试会被 `POST .../tunes` 以 `tune-running` 拒绝，且看不到原因。

任务注册表才是记录，控制台据此重新接上。页面加载时会向 `GET /api/admin/local-models/tunes` 问一次，若仍有任务处于 `running`，就选中该任务的模型与引擎，并复用按钮用的同一个 `followTune` 循环——进度行、停止按钮，以及把结果应用到表单，就像页面从未离开过。已完成的任务会被忽略：它的结果早已应用，每次访问都重放会反复改写表单。任务的模型已不再安装时跳过接管（被移除的模型没有可展示的东西）；任务本来就在屏幕上时不再切换模型，免得深链接被悄悄改写。

`listTuneJobs()` 先答**运行中**、再按最新。调优互斥，所以今天活任务同时也是最新任务；把顺序写明而不是靠推断，是因为控制台的重新接上取的是这个列表的第一项，那不该悄悄依赖「拒绝规则永远成立」。`GET .../tunes` 是追加式路由，旧控制台忽略它，旧网关对它回 404，页面把 404 当成「没有可接续的任务」。

回归面：`frontend/src/pages/LocalRunPage.tsx`（按钮与重新接上共用同一个 `followTune`，并加守卫使 React 的双重 effect 无法接管两次）以及 `backend/src/local/tune.ts`（`listTuneJobs` 把活任务放在第 0 位）。

## 修订 —— 2026-12-07：一个跑不起来的候选，不能毁掉其余的读数

候选集是**推导**出来的，从不随意：基线在网关放置的引擎上是规划器的 `auto` ctx，在引擎自有放置上由引擎自己的 `resolveCtx` 作答；第二个候选是同一上下文的另一种资源模式；再两个是 `CTX_LADDER` 里基线**以下**的档位（严格更安全）；基线上方那一档只为抵消上一次保存而存在，并由模型训练上下文封顶。所以参数永远先于启动就定好了——但「这个形状在这块卡上装不装得下」不是网关能替引擎自有放置回答的问题，那由它自己的 expert-cache 划分决定（ADR-0044 §5）。答案在启动时才到来，而且可能是拒绝（显存不足 → 引擎在 READY 前退出），也可能是测量途中引擎死掉。

这个答案过去会让**整个任务**失败，并把已经取得的读数全部丢掉。在候选就是数分钟冷加载的引擎上，一个卡装不下的档位会毁掉十分钟的测量并且一无所得——这是给操作者最糟的判决，而且他连**哪个**形状被拒绝都学不到。

现在，本机跑不起来的候选会被**跳过并点名**：原因记录在 `TuneJob.skipped`（`ctx`、`headroom`、启动自己的原话），控制台把它和已测量的行排在一起、原因放在悬停提示里。任务对能测的候选照常排名并落地胜者。只有**一个都测不了**时才失败，而且那条消息带着引擎的最后一句原因，而不是光秃秃的「没有测量结果」。

仍然保持致命、刻意如此：上一个启动停不下来（`stopActive` 的 60 秒裁决）。那不是候选的属性——它意味着两台引擎要共享一块卡，之后的每个读数都会给「测量本就要排除的争用」计价。

回归面：`backend/tests/local/tune.test.ts`（被拒绝的档位被跳过、带着引擎的原因记录在案，其余候选照常排名并落地；全部候选被拒 → 任务以该原因失败且不留下任何服务中的运行）。

## 修订 — 2026-12-09：安装后派生，让一次安装就够

从刚解包的二进制计算出来（而非作为独立归档下载）的资产，不该成为第二步手工操作：操作者装完引擎，安装记录落盘时目录的前端门控就该是通的。此前的形态里 Magnitude 的 `installation.json` 只能由 `installAsset()` 写——一个独立的「安装声明」按钮，而且在引擎二进制都不存在时照样亮着，点下去只得到未本地化的 `engine-missing` 错误。目录门控正好链到这里，于是控制台「一键可跑」的承诺止于一条死胡同。

- **`EngineRuntime.afterInstall?({ installDir, version, target })` 是派生接缝。** 核心在安装锁内调用它，时机在 chmod 之后（钩子可能 spawn 二进制读取身份）、写安装记录之前。`installDir` 是核心刚解包的精确目录——引擎必须用它，绝不能从还不存在的记录里反推。缺省 = 该引擎不派生任何东西，安装流程不变。
- **派生失败即安装失败。** 一个连自己的元数据都产不出来的构建，不该拿到一条前端门控恒红却标着「已安装」的记录；解包目录是可弃的，下次从头再来。拒绝的 `code`/`error` 原样作为安装结果返回。
- **归档仍走 `installAsset`。** 钩子只负责从已在盘的二进制派生本地元数据，不是第二条下载通道；派生被跳过或损坏时，点资产的安装按钮修复，它和钩子共用同一个写入函数。
- **Magnitude 是首个使用者。** 它的 `afterInstall` 从解包后的 `magnitude-inference version --json` 读 `native_build`，用与 `installAsset` 同一个函数把 `installation.json` 写到可执行文件旁。装引擎现在就是让模型可启动的那一步；`engine-missing` 分支只在声明被手工删除的修复路径上可达。
- **核心不含任何引擎知识。** `install.ts` 像调用 `serves()`/`spawnPlan()` 一样按名字调用这个可选能力——不派生任何东西的包在这里不增加分支。

回归面：`backend/tests/local/install-upgrade.test.ts`（派生型运行时被调用时收到精确目录、标记先于记录落盘；派生拒绝则安装失败且不写记录），以及既有的 engine-registry/engines 门控测试。

## 修订 — 2026-12-09：派生资产是状态，不是操作

上面的安装后派生接缝引入了一类既非下载、也不能独立安装的资产：从引擎自身二进制计算、在 `afterInstall` 时写到旁边的身份声明（Magnitude 的 `installation.json`）。最初的形态借用了 `EngineAsset.offered`（语义是"有可下载的固定归档"）来驱动控制台按钮，这在两方面都错：根本没有归档，`installAsset` 只是重写一个本地文件。引擎没装时，它在「安装声明」按钮后抛出未本地化的 `engine-missing` 错误——正是本修订要终结的死胡同。

- **`EngineAsset.derived?` 标记由安装引擎自动产生的资产。** 控制台把它的存在渲染为状态详情（带本地化的「随引擎安装自动生成」提示），不显示任何安装/重装/删除操作，也不显示「无可用归档」。恢复它的方式是重装引擎，而不是再点一次。缺省 = 普通可安装组件，按钮行为不变。
- **`offered` 只表达真实可下载的归档。** 派生资产不声明它。Magnitude 的声明去掉 `offered`（连同已无用的后台 `icnBaseOffer` 探测），按钮不会因过期的版本比较再次出现。
- **核心不含引擎知识。** 控制台按引擎声明的 `derived` 标记分支，和 `kind`/`label` 一样——没有针对 Magnitude 的特例。
- **目录门控仍读声明。** `catalogModelGate` 依据 `kind: 'front-end'` 与 `installed`，两者都不变；派生资产在引擎安装写出它之前照旧拦住启动，其 `part` 仍指向引擎卡片。

回归面：前端全语言的 `assetDerivedHint`；`backend/tests/local/engines.test.ts` 的门控测试（声明的有无行为不变）。

## 修订 — 2026-12-09：自愈钩子到来之前遗留的声明

`afterInstall` 只会为钩子出现**之后**的安装写声明。在修订之前就装好引擎的操作者，二进制完全可用、却没有声明——而派生资产又没有任何安装按钮，于是正好撞上本机制本要消除的死胡同：控制台说声明缺失、却无操作可做，`serves()` 拦住启动。不能指望操作者知道"重装引擎"才是修复方式。

- **派生声明在报告路径上自愈。** `assets()`（目录门控与引擎控制台的数据源）和 `serves()`（启动判定）在检查文件前都调用 `selfHealDeclaration(dir)`。对真实安装（二进制、planner bundle、runtime 齐全）而缺声明的情况，它从二进制读身份并同步写出——与 `afterInstall`/`installAsset` 共用同一函数。下一次读取就看到前端门控变绿，无需点击、无需下载。
- **每个目录每次进程最多尝试一次。** 报告路径每次轮询都会跑；一个报不出身份的损坏二进制不该每次都被重新 spawn。模块级守卫按目录键使自愈成为一次性；失败被吞掉——资产继续报「未安装」、运行判定继续拒绝，所以真正损坏的安装绝不会被掩盖。装新版本会进入新目录，始终有资格自愈。
- **核心不含引擎知识。** 这是引擎包自己的同步报告期行为，不是核心钩子；`install.ts` 和路由里不增加分支。它只用本地事实（文件、`--version` 横幅）——无网络、无守护进程。
- **它与 `afterInstall` 互补，绝不替代。** 全新安装仍在安装时派生，派生失败仍中止安装。自愈只为"再也不会有安装事件"的历史遗留缺口而存在。

回归面：`plugins/magnitude-engine/magnitude.test.ts` —— 历史形态安装（能报身份的二进制、无声明）在首次 `assets()` 读取后获得声明且 `serves()` 转绿；报不出身份的二进制不写任何文件、持续拒绝、且只尝试一次。

## 修订 — 2026-12-09：官方目录锚定官方 HF 账户

早前一轮给 Magnitude 市场加了「权重托管方」过滤（官方组织 / 合作方托管），原因是运行时目录把 `magnitudedev` 名下的 36 个仓库与厂商 `models.json` 声明在合作方账户（unsloth / ISTA-DASLab / nvidia / LiquidAI）下的 20 个仓库混在了一起。这个分类是网关自己造出来的概念：`magnitudedev` 本来就是厂商在 Hugging Face 上的官方账户，没什么可分类的——账户查询本身就是真源。

- **目录锚定 `OFFICIAL_HF_ACCOUNT`（`magnitudedev`），在 `catalog-shared.ts` 里只声明一次。** 静态生成器与运行时 SWR 都把 curated 源过滤到该账户下的仓库，补充扫描用 `author=<该账户>`（运行时再并上已声明的官方仓库）。声明在合作方账户下的仓库不收录、也从不读取。
- **控制台整条托管方轴撤掉。** `CatalogOwner`、`OFFICIAL_HUB_ORG`、过滤芯片、相关 state / 自动展开组合以及全部 `catalogOwner*` 多语言键一并删除；显示的每一行都是官方，托管方过滤永远只有一个非空选项。curated / Hub 扫描的来源分组不受影响——那条轴讲的是声明，不是托管。
- **这是数据口径决策，不是渲染决策。** 内置表与刷新后的表都从 56 个仓库（36 官方 + 20 合作方）收窄到 36 个官方仓库；尺寸、摘要与固定 revision 仍从 Hugging Face API 按各仓库的 pinned revision 读取。ADR-0045 的「官方浏览 = 内置表」不变——内置表仍由插件包内的生成器重建，并验证 `no drift`。
- **核心不含引擎知识。** 锚点常量与过滤都在插件包内，核心无需知道哪个 HF 账户算「官方」。

回归面：`gen-catalog.ts --write` → 8 family / 57 行 / 36 仓库 / 0 合作方；运行时 `refreshMagnitudeCatalog()` → 8 family / 59 行 / 36 仓库 / 0 合作方；`bun run typecheck`、`plugins:check`（10/10）、前端 vitest（226/226）与生成器 dry-run（`no drift`）全通过。

## 修订 — 2026-12-09：目录的 Hub 主机由本地设置决定

生成器与运行时 SWR 各自带着一条模块级常量的回退链（`HF_ENDPOINT` / `OCR_HF_ENDPOINT` → 官方站点），构建命令还手工钉死过某个镜像。这等于在插件内部决定了「用不用镜像、用哪个」，而网关的单一真源是 `backend/src/local/settings.ts` 的 `resolveHfEndpoint()`（控制台 `hfEndpoint` → 环境变量 → 官方站点）。运行时那条常量更糟：设置页里保存的镜像完全不生效，而且不重启就改不了。

- **插件包内只有一处解析。** `catalog-shared.ts` 持有 `resolveHubEndpoint()` / `resolveHubToken()` / `ocrHomeDir()`，读的是**同一份** `<ocrHome>/local-settings.json`（`hfEndpoint`、`hfToken`），优先级与宿主一致，其次环境变量，最后官方站点 / 匿名。插件是 self-contained 包（ADR-0049），不能 import 后端运行时模块，因此读同一份设置**文件**，而不是另造一个真源。命令、注释、常量里都不再出现任何镜像 URL。
- **每次刷新解析，不在模块加载时解析。** `buildCatalog(hub)` 接收 single-flight 重验捕获的 endpoint；`catalog-cache.json` 把它记为 provenance，另一个镜像下写出的缓存不被采用，`magnitudeCatalog()` 一旦发现生效镜像与产出快照的镜像不同就立即重验。于是设置页保存镜像后，下一次读取即生效，无需重启网关。
- **`ocrHome` 用宿主的 `getOcrHomeDir()`。** 运行时缓存不再落到凭空写出的 `~/.omnicellrouter`（真实默认是 `~/.omnicell-router`）。
- **生成器仍保留环境变量通道**（上文「私有镜像属于生成器事项」的决策），但控制台设置同样优先；构建与验证命令一律不传镜像。

回归面：`resolveHubEndpoint()` 返回本地设置保存的镜像（`https://hf-mirror.net`），而环境里的 `HF_ENDPOINT` 是另一个（`https://hf-mirror.com`）；`gen-catalog.ts --write` 与 dry-run 均为 `no drift`；运行时 `refreshMagnitudeCatalog()` → 8 family / 59 行 / 36 个官方仓库，缓存标记 `endpoint: https://hf-mirror.net`；`bun run typecheck`、`plugins:check`（10/10）、前端 vitest（226/226）、`verify:vocabulary` 与 `check:matrix` 全通过。

## 修订 — 2026-12-09：Hub 兼容性按引擎归属，市场过滤器只点名一个引擎

市场的「仅引擎」过滤器此前对**所有**可启动引擎求并集，并给每一行渲染同一个
通用徽标，因此注册了多个引擎之后语义就含糊了：它保留了另一个引擎能跑的仓库，
而徽标不指明是哪个引擎。

- **探测结果是 `{ tier, engines }`。** `HfEngineCompat` 同时带整行总档位（任一
  引擎证明的最强档）和按引擎的映射；没有证明任何档位的引擎**缺席**，绝不默认
  为 `unsupported`。
- **只探测声明了 Hub 可读词汇的引擎。** 运行时须声明 `familyArches`、
  `archForModelType` / 目录 `architectures`，或目录 family 带 `layout`
  （`shape-pack` 后缀、`gguf-pack` / `gguf-inplace` 的 GGUF 锚点）。都没有的
  引擎永远无法作答，因此不进入过滤器。
- **声明是算出来的，不是列出来的。** `engineDeclaresHubCompat(engine)` 从运行
  时推导，`engineRuntimeInfo().hubCompat` 对外暴露；核心与控制台都不维护按引擎
  的手写表。
- **两条证据链各自独立，头部证据压过目录提示。** config 的 `model_type` 是弱证据
  （`possible`），shard 1 的 GGUF 头部是文件自身的身份（`verified`）。头部探测
  不能以「没有 config.json」为前提：同时声明映射与架构集的引擎此前一遇到
  config.json 就停在弱档，而只声明架构集的引擎则完全得不到档位。
- **控制台按引擎逐枚渲染 chip。** 未选择过滤器时，每个搜索结果行、推荐卡片和
  详情头都为每个证明过该仓库的引擎显示一枚芯片（文字是引擎名，档位在颜色与
  悬浮提示里）。选择某个引擎后，结果行与芯片同时收窄到该引擎；下拉框紧跟搜索页
  的类型 pill 之后，是同一批结果上的下一维过滤。

回归面：`backend/tests/local/hf-compat.test.ts` —— 原生 pack 归属其引擎、
inplace 锚点归属另一个引擎；只有原生 pack 的树让另一引擎缺席；config.json 映射
不到架构时，可服务的 GGUF 头部仍给出 `verified`；llama.cpp 不出现过滤器里。

## 修订 — 2026-12-10：上下文梯子只出现在真正读取它的启动上

Magnitude 的运行页把共享的上下文梯子画在一个根本不接收 ctx 输入的启动上：它的运行时声明
`placement: 'engine'` 且没有 `resolveCtx`，因此 `resolveLocalLaunch` 按
`min(maxCtx, LOCAL_DEFAULT_CTX)` 加载并忽略 `options.ctx`。而 `/plan` 仍然回显请求值，
且它自己的回退写法（`maxCtx ?? LOCAL_DEFAULT_CTX`）与 runner 的也不一致——预览承诺了启动
永远不会加载的上下文，正是 ADR-0043 禁止的 preview ≠ launch。

- **`EngineRuntimeInfo.ctxInput` 是推导出来的，不是声明的：**
  `placement === 'gateway' || typeof resolveCtx === 'function'`。网关放置自己规划 ctx；
  引擎自管放置只有通过它自己的钩子才读得到。为 `false` 时控制台隐藏梯子；旧网关缺少该字段
  时保持可见。
- **所有读者共用同一个解析器**（`local/plan.ts` 的 `engineOwnedCtx`）：runner、`/plan`
  与 tune 基线都调用它，因此请求既不会在预览里被回显，也不会在启动时被悄悄忽略。没有该钩子
  的运行时回答模型自身上限，并以网关默认值封顶。
- **Magnitude 不声明任何操作者启动输入。** 它那个只有单一选项的 `contextChoice` 下拉是一个
  改变不了任何东西的控件——引擎的 `spawnPlan` 从不读它——所以 profile 现在带 EMPTY groups
  （「操作者无需提供任何东西」的正式答案），并且 `pruneProfile` 会丢掉该退役控件的所有已存
  键。上下文窗口仍由引擎自管。

回归面：`backend/tests/local/plan.test.ts`（`engineOwnedCtx` 无钩子时忽略请求、有钩子时
交给钩子），`backend/tests/local/engine-registry.test.ts`（`ctxInput` 由运行时推导），
以及 Magnitude 包自身的 profile/prune 行为。

## 修订 — 2026-12-13：操作者的引擎顺序统领选择顺序与默认挑选

2026-12-07 的修订曾以「注册表是唯一的杠杆」为由，拒绝用一份显式排序列表来做默认挑选。
现在操作者拿到了这个杠杆，且范围受控：`local-settings.json` 新增 `engineOrder`（引擎
id，优先级从高到低），由 `/local-settings` 引擎卡上的上移箭头写入——单向上移即可
达成任意顺序：想下移，就把下一行往上移。

- **一个解析器，两处消费。** `sortEnginesByOperatorOrder`（engines.ts）把列出的引擎按
  存储顺序排在最前，其余行保持输入顺序跟在后面。目录端点把它叠加在 `consoleRank` 之上，
  因此每个控制台列表——包括运行页的引擎选择——都按操作者的顺序绘制；`/plan`、
  `POST /runs` 与 drafter 引擎的挑选把它应用到 `launchableEngines()`，自动选择因此遵循
  同一顺序。列表缺席 = 与之前的行为完全一致（列表用 consoleRank，挑选用注册序）。
- **它不是什么。** 它从不过滤、从不改变 `serves()`、也从不改写注册表：能力扫描保持自己
  的顺序，缓存的 `runnable` 徽章顺序不受影响。列出的引擎若未安装，自会通不过它自己的判定。
- **默认值以缺席存储。** 写入侧拒绝未知 id（笔误不得变成一行惰性记录）、折叠重复项，
  并在**生效顺序**等于目录顺序时不存储任何东西；读取侧会 trim/去重，并**保留**引擎当前
  未注册的 id——包引擎重装后必须回到原位，排序器会跳过没有任何行进账的 id。
- 注册序的各项不变量（§A、2026-12-07 修订、llm-asm 修订）仍作为**兜底**排序成立；一旦
  操作者存入顺序，它们不再是最终裁量。

回归面：`backend/tests/local/settings-route.test.ts`（已存顺序统领目录、部分列表把未列出
的引擎按目录顺序留在尾部、目录顺序以缺席存储、未知 id 被拒绝、手改文件在读取时被清洗且
未注册 id 被保留）。

## 修订 — 2026-12-13：附加文件弹框有两种模式——单独下载与随权重下载

模型市场的附加文件弹框曾用同一个标题（「随权重一起下载」）覆盖两个不同的入口，而从
「附加文件」按钮打开的入口其实不下载任何东西：确认后只是一个空操作，却承诺了一次
操作者从未要求的权重安装。现在由入口决定模式。

- **底部按钮 → 下载附件本身。** 弹框改题为「下载附加文件」，确认即启动**仅附件**的
  下载：不含权重、不写安装行。`downloadHfCompanions`（model-store.ts）复用安装管线
  的各个环节——`normalizeCompanions` → `companionDownloadFiles` →
  `diskGuardForFiles` → `downloadFiles`——并有意跳过 `registerInstalled`，因为附件
  永远不是锚点：它只能通过拥有它的模型被触达。路由为
  `POST /api/admin/local-models/models/companions/download`（NDJSON，事件/结果形状与
  模型下载一致）；传输 id 是 `companions:<repo>`，因此通用取消端点与底部的实时进度块
  原样可用。
- **点击下载模型 → 仍是随权重下载。** 自动弹出的弹框保持「随权重一起下载」，确认即
  启动权重安装，勾选的附件随行。两种模式通过 `companionInputs` 共享同一份勾选状态，
  操作者勾了什么，下一次确认就按什么执行。
- **字节落到安装将会查找的位置。** 单独下载把文件写到
  `<modelsRoot>/<owner>/<repo>/<path>` 并同样写入 `.sha256` 校验标记；之后对同一仓库
  同一勾选的权重下载会经校验标记短路跳过该文件，因此不会有任何字节被重复拉取。单独
  下载的勾选按模型被记住（`setCompanionPaths`），后续权重弹框打开时勾选框保持一致。
- **两个市场标签页，同一套拆分。** Hub 梯子（`RepoVersions`）与引擎目录条目
  （`CatalogTab`）实现相同的拆分；两者都不会再漂回静默空操作，因为底部槽位会在按钮
  原来的位置渲染传输进度（含取消）。

回归面：`backend/tests/local/companion-download.test.ts`（空选择在任何字节移动前被
拒绝；穿越路径与非法仓库 id 被拒绝；磁盘守卫拒绝后不留任何残留；磁盘上已验证的文件
被复用且**不**写安装行），以及既有的
`backend/tests/local/fresh-install.test.ts`、`backend/tests/local/hf-artifacts.test.ts`
与 `backend/tests/server/model-companion-route.test.ts`。

## 修订 — 2026-12-13：Strata 引擎只服务专用包；通用 GGUF 路线退役

一次 Ornith-1.5-35B-Q4_K_M 经 `gguf-inplace` 的启动被 ADR-0055 的主机内存守卫
拦下（可用 355 MiB，低于 1024 MiB 底线）：该路线把所有专家权重常驻在主机内存
（此文件 18.66 GiB），而 `--vram-reserve-mib` 在 Qwen 构建上是死参数，控制台提供的
唯一杠杆推不动这个数字。该路线还重复了 PolyStrata 引擎的使命（它的服务门覆盖
`qwen35moe` / `qwen4exp`），`gguf-pack` 又通过一次没人愿意伺候的重新打包重复了第二次。
Strata 卡片必须意味着「下载引擎自己的包」。

- **两种 kind，两个适配器。** `StrataLayoutKind` 只剩 `ready-pack | shape-pack`；
  `STRATA_ADAPTERS` 恰有这两行；`adapters/inplace.ts` 与 `adapters/packed.ts` 删除，
  `family-arches.ts` 一并删除（架构提示只用于匹配散装 GGUF）。`layoutKindFor` 把
  其他 kind（或无家族）映射为 `undefined`。
- **拒绝点名，且最先发生。** `resolveStrataLayout` 在工作区检查之前就回答
  `code: 'dedicated-pack-required'`，一句话点名 PolyStrata 引擎 / llama.cpp，控制台
  据此翻译（`engineVerdictDedicatedPack`），而不会把操作者送去修复一个并非问题所在的
  安装。`serves()` 与 `build()` 回答同一段文字；拒绝不带 `buildable`、不带 `part`——
  对这个引擎不会启动的文件，既不提供打包，也不归罪任何安装行。
- **匹配只认目录里的固定文件名。** `catalogFamilyFor` 用小写 basename 对照目录自己的
  文件清单。这里刻意没有架构兜底：兜底会让任何头部眼熟的 GGUF 悄悄复活已退役的路线。
- **市场只列专用包。** `strata-index.ts` 删掉全部通用行；剩下的五个家族是 NVFP4
  （ready-pack）与四个 shape 包（Qwen4-35B-A3B、Hy4-Flash、Inkling-2-Mini、
  Ling-3.2-Air）。随包发布完整 ready 包的 hub 树仍以完成标记识别
  （`hubNativePackMarker` = `pack/native_experts.txt`），`looksLikePack` 仍要求该标记，
  半成品包永远匹配不上。
- **没有打包器。** `build()` 不再打包权重：剩下的构建只有专用布局真正读取的两项派生
  输入——shape 家族的 tokenizer（`strata_tokenizer.py`；其文件不携带词表）与 ready
  布局的 MTP 草稿层链。`buildable` / `preparable` 仍走 `local/build-jobs.ts`（无端口、
  不收养进程、每模型+引擎同时只有一个构建），完成的构建仍调用 `rescanModelMeta`，
  引擎无需重启即翻为可用。
- **控制台也移除 Pack 词汇。** 已无任何引擎声明 `gguf-pack`（PolyStrata 与
  Magnitude 都直读 GGUF），因此从 `EngineCatalogLayout` 及其控制台镜像中删除该变体与
  `packArgs` / `packProfile` 字段，并删除目录的打包参数布局标签
  （`catalogLayoutPack`）。`gguf-inplace` 保留——那是这些引擎仍在声明的 kind。
  `META_SCAN_VERSION` 19 让缓存行重推导一次，通用 GGUF 上存过的 `serves: true` 或
  待打包按钮在启动时消失。

回归面：`plugins/strata-engine/tests/strata-runtime.test.ts`（无论头部说什么，通用
GGUF 都按名拒绝；构建路径同样拒绝）、`strata-index.test.ts`（只含专用家族；宣称能看
图的家族必须随包携带投影器）与 `strata-adapters.test.ts`（没有退役 kind 行；无家族
固定的文件只得到静态默认值，永远得不到 kind）。

## 修订 — 2026-12-14：本地拨号前检查引擎自身的 HTTP 边界

官方 llm.asm 原生服务的文本 HTTP 能力小于通用 `openai-chat` 协议；请求解析
成功时仍可能忽略工具和采样参数。按 ADR-0033，必须显式拒绝，不能静默丢失。

可选的 `EngineRuntime.validateRequest(CanonicalRequest)` 只返回拒绝数据
（`parameter`、`reason`）或 `null`。本地 provider 的共同转换入口在流式和
缓冲路径都调用它，命中 served-ID 缓存或没有 `resolveModelId` 时也不跳过。
核心将拒绝变成 `IrUnsupportedError`，由各 surface 输出自己的
`400 unsupported_parameter` 信封。拨号器不包含引擎名，插件不导入核心实现，
未声明钩子的引擎不变。

调度器也开始执行已有的 `tune.candidates`：候选补丁必须经引擎 normalizer
保留，以临时设置实际启动并测量，只保存胜出补丁。`unsupportedReason` 在创建
任务前拒绝；没有自定义候选的引擎仍走原有上下文／资源网格。官方 llm.asm 提出
FP16／FP32 KV 两个真实候选，不预先给某种精度捏造性能结论。

### 2026-12-14 修订：源码标识与编译宿主

`ResolvedRelease.kind: source` 随 availability 传递，完整固定提交不变，控制台
标为源码版本，只缩短显示。资产可声明翻译后的 `description` 安装说明。
2026-12-15 起，官方 llm.asm 集成收敛为原生 Linux 安装／推理，以及独立的
UEFI ISO CLI。撤回 Windows／WSL 编译入口，SSH 部署暂缓；核心不增加厂商执行分支。

### 2026-12-15 修订：插件拥有工具协议端点

validateRequest 可异步核对端点能力，并接收当前 runId、base 和模型事实。
核心在流式和缓冲路径都等待校验；Qwen3 工具模板、函数调用编解码和原生子进程
归插件端点所有。旧的纯文本运行不会仅因插件升级就被当作支持工具，必须由当前
端点声明能力。strict 强约束及其他尚未实现的语义仍明确拒绝。

### 2026-12-15 修订：引擎资源预算

estimateResources 可返回厂商显存字节预算和翻译说明；计划接口校验正有限值，
失败时不阻断合法启动，并传递与启动入口一致的 file_type 事实。控制台区分厂商
预算与实测速度，不套用其他引擎的分层公式。llm.asm 使用固定版本 vram-plan
计算 Qwen3 与 Qwen3.5 dense/MoE 的权重、KV 和循环状态，并核对厂商返回的内存布局，
不拿 packed-tensor 近似冒充后端分配。设进程超时及文件戳／ctx／KV 缓存边界，明确不含临时
缓冲和驱动开销。未指定 GPU 时，插件按宿主机 PCI 顺序选可访问设备节点。
estimateResources 还接收计划解析出的机器事实（EngineProfileWhere 中检测到的
显存、整机与可用内存）和解析后的上下文长度。PolyStrata 按厂商 setup.py 的内存
模型、以厂商系列表生成的目录字段计算：显存 = vram_beside_gb + 超过 32K 的
上下文行 + GPU 图像编码器 + 显卡可容纳的路由专家（十进制 GB）；内存仅计显卡
放不下的专家（由系统文件缓存承载）。该余量同时作为 ramResident 声明（按空闲
预算加厂商 2 GiB 余量判定是否放得下），不足时在启动前提示专家将从硬盘读取。
目录未收录但可服务的 GGUF（本地微调或其他量化）由插件读取自身文件头测量：
跨全部分片累加路由专家张量字节，专家编码未知时拒绝估算；vram_beside_gb 及
所属系列的上下文行／视觉字段取同架构最接近的目录规格，预算公式与余量判定不变，
文件头测量也不改变启动／配置解析。
Strata 对四个专用形状包家族（`qwen4-35b-a3b`、`hy4-flash`、`inkling-2-mini`、
`ling-3.2-air`）以纯 TypeScript 复刻厂商 CUDA 拟合公式（Ling-3.2-Air 的逐 rank
专家表内嵌在插件内，运行时不读取厂商目录）：显存取厂商占用值（权重／PLE／
Engram、KV 与循环状态、工作区以及显卡可容纳的路由专家），以显卡容量封顶；
内存计主机侧常驻需求（PLE／Engram 表、显卡放不下的专家、视觉／主机缓存），
不含系统与驱动预留及运行时临时缓冲。形状拟合的主机余量同时作为 ramResident
声明（按资源开关扣除 RAM 保留后的空闲预算判定是否放得下），不足时在启动前
提示。该数字是启动前估算，不是实时读数。预制包没有形状拟合，仍沿用包头声明。

工具格式按架构元数据选择，不依赖文件名或参数规模：Qwen3 使用 JSON 块，
Qwen3.5 使用原生 XML 函数／参数块，当前运行端点必须声明匹配的格式。
XML 参数按 schema 类型解析；顶层字符串混合类型或历史中的保留分隔符无法
无损表达时明确拒绝，不能猜测或静默改写。

llm.asm 插件明确声明缺省温度为 0（贪心生成），仅在请求缺失或为 null 时由
插件 HTTP 适配层补入，覆盖各后端族；客户端显式值保持不变。核心和 Playground
不注入这个厂商默认值。测速说明明确标出温度 0，不冒充其他采样设置的性能预测。

模型引擎配置可保存 defaultTemperature，重启生效。主进程启动计划通过
requestDefaults.temperature 声明实际默认值，监督器在启动时校验有限数值并
写入运行快照，运行列表和接管保持该值；缺失即未知。Playground 只显示当前
运行快照作为继承提示，不注入请求，也不从未重启的新配置猜测实际默认值。
