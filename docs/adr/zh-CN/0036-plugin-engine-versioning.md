# ADR-0036 — 插件引擎版本机制：一个整数，一个被拒绝的插件包

- Status: Accepted (implemented)，修正案 1 —— 引擎版本即契约版本；修正案 2 —— 引擎升到 2；修正案 6 —— 按插件类型独立契约版本（`PLUGIN_AXIS_API`）；修正案 7 —— 各轴契约统一到 4 + 顶层 `apiVersion` 镜像
- Date: 2026-11-24
- 修正: 2026-11-27 —— `engines` 语义化窗口被**移除**，见下方"修正案 1"。本文档的背景、控制台/安装/加载的后果，以及每一处用户可见行为仍然有效；原决策的第 1–3 节被取代。

## 背景

`apiVersion` 原本只回答一个问题：*这个插件包是按哪一版插件契约写的？* 在本文档之前，它是一道**严格相等**的闸门——`apiVersion !== SUPPORTED_PLUGIN_API` 即在安装与加载时拒绝。这是**悬崖**而不是声明，两个代价都由运维方承担：

- **拒绝是不可诊断的。** 被拒绝的包只在加载时抛出一句话，磁盘上不留别的痕迹：升级之后运维看到的是"集成消失了"，控制台里没有任何一行说明是哪个包被拒、该怎么做。
- **反方向同样是静默的。** 清单里没有任何字段说明一个包是**针对哪一版引擎**构建的，因此也无法在它导入失败之前提醒运维"这个包在这里跑不起来"。

本文档的第一版用"给引擎一个语义化版本号（`PLUGIN_ENGINE_VERSION = '1.0.0'`）+ 让每个包在独立的 `engines: { plugin: '^1' }` 映射里声明语义化**窗口**，由内核解析比对"来回答这两点。修正案 1 移除了窗口；它引入的拒绝机制全部保留。

## 决策

### 1. 引擎版本就是插件契约版本

`PLUGIN_ENGINE_VERSION`（`backend/src/plugins/manifest.ts`）是**一个整数**，并且与 `SUPPORTED_PLUGIN_API` 是同一个数字——由构造保证（`SUPPORTED_PLUGIN_API = PLUGIN_ENGINE_VERSION`），不是巧合。

独立的引擎发版号只可能靠两种方式携带信息，而两种都经不起推敲：

- **这次发版没有改变插件面。** 那么对一个包而言它就不是另一个引擎，包声明它等于什么都没说。
- **这次发版改变了包能察觉的东西。** 那么按定义它就是一次契约变更，而 `apiVersion` 正是已经声明这件事的字段。`createPlugin(host)` 没有第二个维度可供包去依赖。

因此语义化的 minor/patch 只能靠作者**手动收窄自己的窗口**（`>=1.4.0`）才起作用，而那正是作者在断言一个网关无法核实的兼容性。整数把这个事实只说一次。

**升版纪律。** 插件面变更唯一需要的动作就是提高 `PLUGIN_ENGINE_VERSION`：声明旧值的包随即被拒绝，拒绝语指明**哪一侧**落后。内核中没有任何其他地方读这个常量——没有窗口要重算，没有下界表，没有上界。

### 2. 包在 `apiVersion` 里声明引擎，没有第二个字段

```json
{
  "id": "qoder-models",
  "version": "0.5.0",
  "apiVersion": 2
}
```

`apiVersion` 是正整数，且必须落在 `[MIN_SUPPORTED_PLUGIN_API, SUPPORTED_PLUGIN_API]` 内。

本文档第一版引入的 `engines: { plugin: <语义化窗口> }` 映射**已被移除**。它唯一能做到的事，就是用第二套词汇重述上面那个整数——一个事实两个真相，而本仓库按名字禁止这种事（AGENTS.md"单一来源常量——不做漂移副本"）。仍然带着这个键的包**不会**因此被拒绝：该键就是不被读取，与任何未知清单键一样，因为拒绝它会让包为一个曾经必须的字段而失效。

`MIN_SUPPORTED_PLUGIN_API` 从下方界定契约——今天等于 `SUPPORTED_PLUGIN_API`（只有一个契约，没有遗留），日后上调即按拒绝"过新"契约的同一方式退役 `[MIN, SUPPORTED)` 里的老契约。

### 3. 一道闸门、两个方向、各一句话

`pluginEngineCompatibility()` 是这条规则**唯一**的读取点（加载器、安装器、控制台都经由 `pluginEngineRefusal` 到达它）：

1. `apiVersion` **高于** `SUPPORTED_PLUGIN_API` —— 包是针对本构建不存在的插件面写的。`contract-too-new`。解药是更新**网关**；重装同一个文件毫无作用。
2. `apiVersion` **低于** `MIN_SUPPORTED_PLUGIN_API` —— 它针对的契约已退役。`contract-too-old`。解药是安装该包的更新版本。

其余情况都能加载。没有第三道闸门，没有窗口，没有下界，没有上界。两句话都由**内核**产出（`pluginEngineRefusal`），绝不由插件包产出：它们是关于运维必须做什么的指令，并且必须指明该动哪一侧。

语法也不再需要 fail-open 的例外，而这本身就是收益的一部分：本该是整数的地方写了字符串，两侧在同一刻被 `validatePluginManifest` 拒绝——打包侧（`plugins/pack.ts` 的 `bundlePluginDir` 会校验它即将发出的清单，因为 `collectPluginAssets` 是原样复制 `plugin.json`，除此之外没有任何环节能在运维拿到包之前拦住一个非法声明）与加载侧（无法读取的清单按失败行处理，一贯如此）。

### 4. 加载：被拒绝的包是一行"已禁用"，不是崩溃

闸门在**导入之前**（以及 `ensureUnpacked` 之前）**且早于"已禁用"台账的检查**运行，因此被拒绝的代码永不进入模块缓存、不会留下解包目录，而且一个既不可兼容、又被关掉的包，仍然会报告那个"开关修不好"的原因。这一行（`incompatibleView`）是：

- `disabled: true`、`loaded: false`、`incompatible: true`、`error` = 内核句子；
- 没有 `wires`、没有 preset、不承载任何流量；
- **不写**入禁用台账——写进去会比不匹配状态活得更久，把已经恢复兼容的包继续关着；
- 每次加载都按磁盘上的清单重新判定，因此升级任一侧后无需运维操作即自动清除。

包仍然**占着**它的 id：同 id 的低优先级副本不得悄悄在旁边加载。`loadInstalledPlugins()` 仍然只返回**加载成功**的部分（契约不变）；被拒绝的行追加进 `lastViews`，也就是 `listInstalledPlugins()` 与控制台看到的内容。

### 5. 安装：字节留在磁盘上

`installPluginPackage` 不拒绝不可兼容的包，而是把它**停放**下来：字节写入磁盘、不解包、由加载器把它列为一行 `incompatible: true` 的已禁用行（2026-12-01 修正，见修正案 3）。任一侧升级后，这一行就地接收该包。

剩下的唯一拒绝，是**顶掉一个本机能够运行的安装**（`assertInstallablePluginApi`）。安装是覆盖式写入——上一个包文件被替换，而下面的回滚路径刻意跳过不可兼容行——所以在能用的安装上停放，等于用一枚死插件换掉一枚正在运行的插件，且没有任何副本可以恢复。用一个停放行替换另一个停放行是允许的：两份都跑不了，也就没有需要保护的东西。

这是与"加载失败"包的刻意区别：失败包会被丢弃（并回滚到上一版本），因为每次启动都失败对谁都没好处。而停放只是一个等待另一侧跟上的普通安装，丢弃它只会让运维在升级后重新上传同一个文件。

### 6. 控制台指出该升级哪一侧

`PluginView.incompatible` 是这一状态的 API 契约（前端镜像为 `PluginViewInfo.incompatible`）。插件页将它渲染为 `Incompatible` 徽章，显示指向动作的本地化提示，并隐藏禁用/启用开关——该开关只改台账，而拒绝来自加载器。卸载与设置仍然可达：被拒绝的包依旧是运维的文件，其 schema 在不导入代码的前提下也能读取。

## 修正案 1 —— 窗口已移除（2026-11-27）

上述第 1–3 节最初规定的是：语义化的 `PLUGIN_ENGINE_VERSION`，加上由 `parseWindow` 解析的 `engines.plugin` 窗口（`^`/`~`/`>`/`<`/`||`/连字符区间），并对未声明任何窗口的包缺省为 `^apiVersion`。

移除的理由：

- **它与 `apiVersion` 重复。** 一个引擎版本恰好实现一个契约，所以窗口最多只是那个整数换了个马甲。读者无法判断哪个字段是权威的，也没有任何规则保证两者一致。
- **那套高级语法买不到任何东西。** `>` 与 `>=`、上界、`~` 与 `^`、`||` 并集、连字符区间，全部由测试覆盖，却没有任何生产清单使用：所有随附的包都声明 `^1`，也就是契约整数。只有测试能看见的复杂度不是特性。
- **它的逃生门在两个方向上都是假的。** 解析失败的窗口必须在加载时被容忍（"没有意见"，以免手改文件把安装弄废），这意味着一个笔误就能发出一个声称了从未声明的兼容性的包——而堵这个洞需要新增一道打包闸门，而那道闸门存在的唯一理由就是看管一套没人需要的语法。

原样保留的：两个方向的拒绝与两句不同的话、那一行的形状（`incompatible`、`wires: []`、不写台账）、闸门早于禁用判定、闸门早于 `ensureUnpacked`、安装时动盘前拒绝（其中**安装**那一半后来被修正案 3 收窄；**加载**那一半仍然成立），以及控制台徽章。它们才是目的；窗口只是载体。

**兼容性说明。** 当时没有任何随附的包需要改动才能继续加载：7 个包全部声明 `apiVersion: 1`，被移除的 `engines` 键是被忽略而非被拒绝。修正案 1 本身没有迁移步骤，也没有 schema 版本升级（修正案 2 有）。

## 修正案 2 —— 引擎升到 2：宿主出口 seam 取代了一个方法（2026-11-30）

`PLUGIN_ENGINE_VERSION` 现在是 **2**，`MIN_SUPPORTED_PLUGIN_API` 随之抬高（两个边界仍然相等——只有一个契约，无遗留），所以声明 `apiVersion: 1` 的包在加载期被以 `contract-too-old` 拒绝（安装期则是停放，见修正案 3），成为一行 `incompatible: true` 的禁用行，字节保留。这就是机制按设计工作；下面说明它凭什么被触发。

**被破坏的是什么。** `ModelServicePluginHost.resolveProxy(url, match?) => string | undefined` 被**移除**，取代者是 `outboundProxy(target, match?) => EgressVerdict`（ADR-0022）。两件事同时变了，任一件单独都足够构成契约变更：

- **名字**（`resolveProxy` → `outboundProxy`，直接标明它回答的是哪条轴——**出站**那条 egress——并且不再与无关的 `ClientGatewayPlugin.egressFor({ host })` 撞名：后者是**另一个平面**上按主机的认领回答。一个问「我自己这次拨号走哪个 egress」，另一个问「客户端连到我认领的这台主机，走哪个 egress」）；
- **契约**：旧契约回答一个裸字符串，其中 `undefined` 表示直连——正是 ADR-0009 的词汇与 provider 轴都禁止的那种"用缺席表达事实"——而且它说不清调用方为什么是直连。新的判定是 `{ mode: 'direct', reason } | { mode: 'proxy', url, origin, reason }`。

仍然调用 `host.resolveProxy(...)` 的包不会降级运行：它的 `probe()` 第一次执行就会抛 `TypeError: host.resolveProxy is not a function`。核心没有该旧方法的消费者（已核实：零个非 fixture 调用点），并且 `plugins/` 里的 8 个包在同一轮中一并重建——它们就是今天存在的全部包，所以这个集合之外没有任何东西需要动。

> **它不是与 `ingressProxy()` 对称的一对。** 本文早先的草稿把这两个宿主方法称作一对（「入站半边 / 出站半边」）。不是，这里把措辞纠正掉，以免后来者再推一遍：三个名字活在**三个不同的平面**上。
>
> - `ClientAdapterHost.ingressProxy()` —— **入站监听器**的端点（`url` / `port` / `caPath`），交给 Client Hub 的 hook 去写客户端的 `HTTP_PROXY` 或启动脚本。它是「本网关开了哪个 socket」这一配置事实，完全不回答「字节从哪儿出去」，而且住在 client-adapter 宿主上——与拥有 `outboundProxy` 的不是同一个 SDK。
> - `ModelServicePluginHost.egressProxyFor(target, match, egress)`（升版当时名为 `outboundProxy`）—— 单次上游拨号的**出站 egress**，走 provider/model 轴（ADR-0022）。它回答「我这次调用走哪个 egress」，服务对象是自己拨号的包。
> - `ClientGatewayPlugin.egressFor({ host })` —— 对**已认领**主机（ADR-0018 修订 5）按主机的出口回答。它与规则表同一轴，与「插件自己拨的号」不同轴。
>
> 一条连接真正的入站/出站词汇是前向代理规则行上的 `ingress` / `egress`（ADR-0018）——那一对是真的，而且说的是**同一条中转连接**，不是这几个宿主方法。`ingressProxy` 本身是「前向代理」这个行业的既有术语（对应反向代理），因此刻意**不**改名叫 `inboundProxy`。

**把代价说清楚：这次升版是选择，不是被迫。** 下面的静默直连缺陷属于核心拨号路径，与本 seam 无关——保留 `resolveProxy` 不动、在旁边新增 `outboundProxy`，一行都不需要升版（ADR-0017 §6 把「给 host SDK 增加能力」明确算作增量）。选择移除有两个理由，且都不是「修复需要它」：

1. 一个废弃别名，其 `undefined` 混淆了五种不同的直连原因，正是本记录要避免的遗留——`MIN_SUPPORTED_PLUGIN_API` 刻意等于 `SUPPORTED_PLUGIN_API`（「一个契约，无遗留」），而接口面不该为同一个问题保留第二种会骗人的问法；
2. 那个别名没有任何消费者可保护，所以它买到的兼容性是假设性的，而它的代价（契约面上永远两个入口）是真实的。

假如存在一个真正有用户的三方包在调用 `resolveProxy`，同样的推理会指向相反结论：两个都留、不升版、标注废弃。

**迁移，全部内容。** 重新发布包，声明 `apiVersion: 2`，并把读 `host.resolveProxy(...)` 的地方换成 `host.egressProxyFor(...)`（升版当时名为 `outboundProxy`，见 ADR-0022 的改名说明）。读 `mode` 取代对字符串做真值判断；`origin` 取代调用方自己调 `redactProxyUrl`；`reason` 是新信息，不是改名。重装同一个文件毫无作用——拒绝语写明"更新插件"，那是唯一的修法。

**不属于契约变更、因此不升版的**：ADR-0018 里的出口**语义**修复（路由写 `proxy` 而没有出站代理时，现在回 502 而不是静默直连）。包的声明（`egress: proxy`）读起来与从前完全一样；变的是核心在无法履行该声明时做什么——那是核心行为，不是包能看见的接口面。

**测试夹具规则。** 本仓库的测试一律用 `apiVersion: SUPPORTED_PLUGIN_API` 声明引擎，绝不写死字面量，所以下一次升版不需要改它们。测试里出现字面量 `apiVersion: 1`，现在要么是在有意测试已退役的契约，要么就是错的。

## 修正案 3 —— 安装期改为"停放"；只保护能用的安装（2026-12-01）

§5 原本要求：不可兼容的包在**动磁盘之前**就被拒绝。这个判断对**加载**是对的（被拒绝的代码绝不能运行），对**安装**是错的：文件是运维自己选的，包本身没坏，而拒绝买到的唯一东西就是升级后重新上传同一份字节。更糟的是，它把一条关于代码的事实——"本构建与该包对插件接口面的认知不一致"——表述成了运维无权做出的决定。

改动的部分：

- `installPluginPackage` 对不可兼容的包改为**停放**：字节写入、不解包、不 import。控制台的呈现与"网关被降级后盘上包变得不兼容"完全一致——已禁用、`incompatible: true`、内核句子指明是哪一侧落后。控制台无需新增任何东西：徽章、本地化提示、隐藏开关、不 import 也能读 schema，这些在加载期场景里本来就有。
- `assertInstallablePluginApi` 保留**唯一**的拒绝：会**顶掉一个本机能运行的安装**的包。安装是覆盖式写入，而安装路由的回滚刻意跳过不可兼容行（§5），所以在能用的安装上停放，会让运维用一枚死插件换掉正在运行的插件，且没有任何副本可以恢复。句子说的是这件事，解药是明确的"先卸载"，而不是"你不许装"。
- 停放行可以被另一个停放包替换：两份都跑不了，自然没有要保护的东西。

**没有变**的：加载闸门（仍在 import 与 `ensureUnpacked` 之前）、行的形状、禁用台账豁免、两个方向的拒绝语，以及"把 `apiVersion` 当作关于代码的事实来判断、而不是作为偏好交给运维"这一条。作为第三种选项被否决的是"加载 + 警告"：那等于运行一个只能靠自身报错来暴露不匹配的包。

促成升版的 ADR-0022 seam（`resolveProxy` → `outboundProxy`）不受影响；本修正案讲的是安装器如何处理一个它拒绝运行的包，而不是哪些包会被拒绝。

## 后果

- 插件面变更现在只需一次编辑——提高那个整数——其效果在下次加载时对所有已安装的包可见。
- 下一次引擎升版是一次真实、公开的破坏：所有声明旧契约的包都会停止加载，且以运维看得见、能处理的方式停止。
- 被拒绝的包永不静默。旧行为（抛一句、然后列表里没有它）已移除；自修正案 3 起，运维还可以主动把这样的包停在磁盘上，而不必等修好之后再上传一次。
- 一个包针对什么，只有**一处**声明；也只有**一个**读取点——这正是窗口给不了的属性。

> **修正案 4（2026-12-01）：类型闸门覆盖**每一个**包轴。**
> `scripts/typecheck-plugins.ts` 原本会跳过 `parts` 全为 `model-service` 的包，理由是入站那两个轴更容易漂移。这个空缺恰好付出了闸门本该防住的代价：`qoder-models` 与 `workbuddy-models` 仍在声明**已退役**的 `LLMProvider` 执行器（`request` 参数是 `ChatCompletionRequest` 而现行 `ChatPluginProvider` 要 Chat 契约，并且完全缺 `sessionId` 形参——即 ADR-0033 引入的那个），而 `bun run typecheck` 全程是绿的。它还有第二层隐身：`qoder-models` 自己的 7 处 backend import 层级写深了一层，类型解析失败，漂移藏在了隐式 `any` 后面。Bun 只做转译，运行时不报错；适配器是按结构调用的。
>
> 引擎整数与任何包的 `apiVersion` 都不因这次移动。现行契约一直都要求这些形状——是这些包**不符合**契约，而不是它们针对了更老的引擎——两个包按它们**本来就声明**的同一契约重新发布（`qoder-models` 0.5.6、`workbuddy-models` 0.4.3）。闸门看不见的轴就是没人检查的轴；现在它会类型检查每个带 `plugin.json` 的 `plugins/<id>/index.ts`，新增的包轴必须在引入当天就纳入。
>
> 同一轮还清掉了一个被跳过的闸门一直摆在明面上的缺陷：两个包都在读 `UpstreamEventContext.sessionId`，而该字段已变成私有（`#sessionId`）且仅在开启 request capture 时才存在。于是会话 seed 恒为 `undefined`——每次调用都新铸一个 wire session id（打断 prompt-cache 前缀，并让 `cache_retention` 的按会话闩住永不生效），且 `"undefined#<轮次>"` 让**所有会话**的第 N 轮共用同一个请求 id。标识现在取自执行器的 `sessionId` 形参——核心一直在传，而这些包忽略了它；上下文只提供它真正拥有的字段。

> **修正案 5（2026-12-09）：引擎升到 3，兼容下界首次启用。**
> ADR-0049 新增第四条插件轴 `local-engine`：`createPlugin` 多了一条分支（一个最小宿主对象），`PluginEntryResult` 多了 `engine` 成员。这是包所能**声明**的插件面的新一代，因此 `PLUGIN_ENGINE_VERSION` 升到 **3**，第一个走新轴的包 `magnitude-engine` 声明 `apiVersion: 3`。ADR-0049 §5 初稿以「新轴纯属增量」为由把整数留在 2，此处推翻该判断：**对已有轴的增量**不等于**没有新契约**；闸门叫不出名字的代际，闸门也就无从推理。
>
> **不会**发生修正案 2 那种批量拒绝。`MIN_SUPPORTED_PLUGIN_API` 与 `SUPPORTED_PLUGIN_API` 解绑，固定为 **2**——这是 §2 的下界第一次不是用来退役契约，而是用来保留契约。引擎 3 完整实现契约 2 能看见的一切：没有移除任何宿主方法、没有改变任何回答形状，新轴也只有声明它的包才够得着。因此仓内 9 个 `apiVersion: 2` 的包逐字节照常加载，无需重新发布、不会出现停放行、运维无需任何动作。两份实现都在网关手里，所以只有网关有资格说「哪些旧契约我还在跑」。
>
> 这**不是**恢复修正案 1 移除的包侧 `engines.plugin` 窗口。包依旧只声明**一个**整数，绝不替自己断言与未知更新引擎的兼容性；`[MIN, SUPPORTED]` 是**宿主侧**窗口，唯一的读取点仍是 `pluginEngineCompatibility()`。两个拒绝方向不变：`1` 是 `contract-too-old`（「更新插件」，如今写明 `2–3`），`4` 是 `contract-too-new`（「更新 OmniCellRouter」）。行的形状、禁用台账豁免、安装期停放、以及测试夹具规则（一律用 `SUPPORTED_PLUGIN_API`，绝不写字面量）全部保留。日后要退役契约 2，只需一次编辑——抬高下界。

## 修正案 6 —— 按插件类型独立契约版本（`PLUGIN_AXIS_API`，2026-12-18）

修正案 5 暴露了全局单区间 `[MIN, SUPPORTED]` 的局限：四条扩展轴（`model-service`、`client-gateway`、`client-adapter`、`local-engine`）各自依赖正交的宿主契约（`ModelServicePluginHost`、`ClientGatewayHost`、`ClientAdapterHost`、`EngineHostSdk`），演进节奏不同。全局单区间无法在不连坐其它三轴旧插件的前提下，单独淘汰快速演进轴（例如 `local-engine`）的旧契约。

变更内容：

- **按轴维护独立窗口（`PLUGIN_AXIS_API`）。** `backend/src/plugins/manifest.ts` 改为按 `PluginType` 查表：
  - `model-service`：`2–4`
  - `client-gateway`：`2–4`
  - `client-adapter`：`2–4`
  - `local-engine`：`3–4`
  编号沿用历史全局引擎 3，确保既有已发布插件无需修改即可加载；日后仅某条轴发生破坏性变更时，只调整该轴的窗口。（`PLUGIN_ENGINE_VERSION`、`SUPPORTED_PLUGIN_API`、`MIN_SUPPORTED_PLUGIN_API` 保留为 `@deprecated` 派生兼容常量。）
- **多部件包按 `part` 声明版本（ADR-0028）+ 顶层镜像。** `parts[]` 中每一项独立声明正整数 `apiVersion`。顶层 `apiVersion` 可省略，或声明为等于 `max(parts[].apiVersion)` 的兼容镜像，使旧版网关（上限 3）能正常解析清单并以 `contract-too-new` 优雅拒载，而非当作损坏清单；单部件包继续在顶层 `type` 旁声明 `apiVersion`。
- **完整向后兼容旧插件。** 既有单部件包（如 `apiVersion: 2` 的 `model-service`、`apiVersion: 3` 的 `local-engine`）以及使用顶层 `apiVersion` 的旧版多部件包（`parts[]` 未声明 `apiVersion`）仍可通过 `normalizePluginParts` 继承顶层声明并正常加载运行；若多部件包顶层 `apiVersion` 与 `max(parts[].apiVersion)` 不一致则直接拒绝，防止漂移。
- **拒绝提示指明具体轴 & 契约升至 4。** `pluginEngineCompatibility()` 逐 `part` 校验 `PLUGIN_AXIS_API[part.type]`，`pluginEngineRefusal()` 在错误句中明确点出不兼容的插件类型。仓内全部 13 个插件统一标记为 `apiVersion: 4`，避免旧引擎误加载新插件。

## 修正案 7 —— 各轴契约统一到 4 + 顶层 `apiVersion` 镜像（2026-12-18）

对修正案 6 的两点收紧，与 6 同一版本落地：

- **每条轴的 `current` 都升到 4。** 下界不动（三条客户端/模型轴为 `2`，`local-engine` 为 `3`），契约 4 不新增、不修改任何宿主方法或回答形状——它只是一个版本戳，不是新表面。这个版本戳是专为旧网关准备的：先于按轴窗口的网关只读顶层 `apiVersion` 并对照全局上限 3，若按轴包仍标 `3`，它会被当作「兼容」照常运行，而那台网关根本无法裁决包内的按轴部件。标为 `4` 之后，这类网关会以 `contract-too-new`（「更新 OmniCellRouter」）拒绝它，而不是错误地跑起来。
- **多部件包的顶层 `apiVersion` 是镜像，不是第二份真理。** 本条**取代**修正案 6 的「禁止混用」条款。旧版多部件包本就携带顶层 `apiVersion`，而先于按轴窗口的网关**只读**这个字段——所以它必须等于最高的 `parts[].apiVersion`，否则旧网关会按一个新网关并不认可的数字去裁决这个包。`validatePluginManifest` 强制这一相等性；镜像低于最高部件时被拒绝（「必须等于最高的 `parts[].apiVersion`——它是旧网关读取的兼容性镜像」）。