# ADR-0047 — 客户端版本事实与更新检测队列

- 状态：已接受（已实现）
- 日期：2026-12-05
- 修订：ADR-0030（hook 的事实跟着 hook 走）、ADR-0042（包决定，引擎执行）
- 修订：2026-12-10——检查改为**按需**：控制台按钮是唯一触发源，名册读取只答
  缓存、绝不拨号（见第 4 节）。
- 修订：2026-12-10——版本探测会在继承 PATH 之上搜索知名的 POSIX CLI 用户空间
  安装目录，GUI 启动的网关不再把已安装的客户端报成 `missing`（见第 5 节）。
- 修订：2026-12-31——核心 `antigravity` 配置 hook 与包的代理 hook 对齐：两者都
  声明 `agy --version`，运行时元数据行携带同一探测和 hook 的真实配置文件
  （`~/.gemini/config/config.json`）；只有桌面应用 / IDE 的安装报告 `unknown`，
  绝不报告 `missing`（见第 1、3 节）。

## 背景

客户端接管名册（`/admin/clients`）回答「这台机器能接管什么、现在什么状态」。
关于客户端有两个问题此前没有诚实的答案。

**1. 「装的是哪个版本？」——以及「到底装没装？」**

`ClientHookStatus.version` 只在探测成功时写入（`cli/clients/index.ts` 里的
`if (current) status.version = …`），于是「字段缺失」同时意味着两件事：hook
没有声明 `versionCmd`，或者声明了但探测失败。协议不说，控制台就无法区分
「未安装」和「压根没问」；而用 `exists`（配置文件在不在）去猜是假信号——客户端
可以装了没有配置，配置也可以在卸载后残留。

更糟的是十个核心 hook 里只有两个声明了版本命令（`kimi`、`openclaw`），其余行
根本没有任何版本事实，控制台连「你跑的是哪一版」都显示不出来。

**2. 「有没有新版本？」**

没人问。网关自身的发布检查（`update/check.ts`）已经是可抄的形状——异步、缓存、
只做展示——但客户端版本检查多一个网关自身没有的难题：**去哪儿问？** 某个厂商
发布到哪个 registry 是厂商知识。在引擎里放一张 `{ claude: npm, grok: … }` 表，
正是 ADR-0042 在环境前置探查里拒绝过的按客户端分支，而且会让每次厂商渠道变更
都变成一次引擎发布。

## 决策

### 1. 声明了版本命令，就一定产出三态事实

`ClientVersionInfo.state` 为 `ok` / `missing` / `unknown`，且只要 hook 声明了
`versionCmd` 就一定写入该字段——不再以「成功」为条件。

- `ok` —— 命令跑通，banner 里有版本号。
- `missing` —— 这台机器上**没有这个命令**。这是控制台唯一可以渲染成「未安装」
  的状态。
- `unknown` —— 命令存在但没给出可用版本：5 秒期限、非零退出、banner 里没有
  版本号，或安装损坏（包被删掉的 shim 报的是模块错误，不是「没有这个命令」）。

这个区分在进程派生的那一步做出，而不是事后猜：`runCommand` 现在返回 `code` 与
`notFound`（POSIX `ENOENT`、Windows shell 的 "not recognized" /
`不是内部或外部命令`、cmd 的 `9009`）。被期限杀掉的进程 `code` 为 null 且永不
匹配，所以卡住的客户端永远不会被判成「缺失」。

`ClientAdapterHost.probeVersion` 保持 `string | null` 形状——按它写的包不受影响；
`probeClientVersionState` 是新的引擎侧读取口，10 分钟 stale-while-revalidate
缓存现在存的是三态探测结果。

### 2. hook 声明发布渠道，引擎只负责读来源

`ClientAdapter.updateSource` 是 `{ kind: 'npm', package }`、
`{ kind: 'github', repo }` 或 `{ kind: 'endpoint', url, pick?, page }`。引擎只
知道怎么读**别人给它**的发布来源（npm 的 `latest` 文档、GitHub 的
`releases/latest` 载荷，或厂商的 HTTPS 端点：正文要么是裸版本行——没有 `pick`，
即 xAI 安装器探测的形状——要么是 JSON，用点分 `pick` 路径取值），永远不知道哪个
来源属于哪个客户端：`cli/clients/update-check.ts` 里没有任何「客户端→渠道」表，
厂商换渠道是一次 hook/包发布（ADR-0042 的分工，落到发布渠道上）。

不是纯包名 / `owner/repo` 的声明，或不是绝对 HTTPS、带凭证的端点（`pick` 只允许
标识符段，绝不允许原型键），在发请求之前就被**拒绝**。控制台链接由**声明**构造
（`npmjs.com/package/<pkg>`、`github.com/<repo>/releases/latest`、端点声明的
`page`），绝不取自载荷字段——来源的响应不能决定浏览器打开哪个 URL。文本端点还
只接受以数字开头的首行，因此 HTML 错误页或门户劫持页只会变成一次检查错误，
绝不会变成「版本号」。

### 3. 只声明验证过的渠道

规则不是「桌面应用一定没有发布源」，而是「验证到什么就声明什么，绝不猜」。已找到
并声明：

- `grok` 读 xAI 自家安装器的探测地址：`https://x.ai/cli/stable` 的第一行就是
  已发布版本。
- `cursor` 读下载 API 的 `version` 字段
  （`https://cursor.com/api/download?platform=…&releaseTrack=stable`）。版本
  token 在各平台一致，而 API 强制要求 platform 参数（缺失即硬 400），所以 hook
  用本机平台去问。
- `qoder` 读 npm CLI 渠道（`@qoder-ai/qodercli`），因为卡片的版本事实**就是**
  CLI 版本（`qoder --version`；CN 的 `qoderclicn` 包发布同一 1.1.x 版本流）。
  桌面应用的 electron-updater `latest.yml` 属于另一个 0.6.x 产品线，刻意不混用。

保持沉默（找不到可验证的机器可读渠道）：

- `jetbrains` 有公开的按产品发布源
  （`data.services.jetbrains.com/products/releases`），但卡片只报**一个**版本
  事实，而该源是按产品分开的（IDEA / GoLand / RustRover 各有构建）；接入它需要
  按产品的更新事实，而不是一个家族级 chip。
- `workbuddy`（没有 CLI 的桌面应用）找不到本构建可验证的发布清单；它的包仍从
  厂商的 `versions/<app-version>` 安装布局读取**桌面版**已安装构建，布局不存在
  时保持沉默。
- `antigravity` 的 `app-update.yml` 指向一个通用 provider 清单根，但那里的
  `latest.yml` / `latest.json` 返回 404。

沉默才是诚实的答案：猜一个渠道会凭空制造「有新版本」的噪音，而一个永远失败的
探测会把**明明装着**的客户端渲染成「未安装」。

### 4. 一个队列、有界并发、已接入优先——按需触发：按钮是唯一触发源

`createClientUpdateChecker()` 只拥有**一个**队列，同时在途的来源请求最多
**两个**。优先级：已接入 `0`、已安装未接入 `1`、其余 `2`，同级保持名册顺序。
名册读取是**纯缓存读**——`snapshotAll` 绝不拨号注册表——检查因此不会产生
操作者没有要求过的流量，离线机器也不会只因控制台开着就白白重试。

检查**只做展示**且不在模型调用的请求路径上：绝不安装、下载、升级或拦截任何东西，
失败只是某一行的 `error` 字段——永远不是网关错误。
`POST /api/admin/clients/update-check` 是**唯一**触发源：控制台按钮对每个声明
了渠道的来源强制一次新检查并等待答案（每来源 8 秒）；它同时让名册快照失效，
因为盖章的行只有在名册重建时才会变。

### 5. 探测搜索继承 PATH 覆盖不到的用户空间安装目录

三态要诚实，前提是探测看得见操作者真实使用的机器。由桌面应用（Tauri sidecar）或
守护进程启动的网关继承的是 GUI 会话的 PATH——macOS 上只有
`/usr/bin:/bin:/usr/sbin:/sbin`——而 npm、原生安装器和 Homebrew 的 CLI 全都住在它
之外，于是探测把操作者明明装着的客户端答成 `missing`（「未安装」）。`runCommand`
接受 `pathDirs`，`runVersionProbe` 传入 `probePathDirs()`
（`utils/run-command.ts`）：把既有的知名安装目录——`~/.local/bin`、`~/bin`、
`~/.bun/bin`、`~/.npm-global/bin`、`~/.volta/bin`、`~/.cargo/bin`、`~/.deno/bin`、
pnpm 目录、`/usr/local/bin`、`/opt/homebrew/bin`、
`/home/linuxbrew/.linuxbrew/bin`，以及 nvm（`NVM_DIR` 或 `~/.nvm`）和 fnm
（`FNM_DIR` 或 `~/.local/share/fnm`）最新的 bin——前置到继承 PATH 之前交给探测
子进程，同时 `commandResolves` 按同样顺序查找，让 `missing` 始终是机器的事实而
不是网关启动方式的产物。Windows 不需要这套：GUI 进程从注册表继承用户 PATH，所以
`probePathDirs()` 在 win32 上为空。只搜索**存在**的目录，因此这次增强绝不可能
遮蔽原本就能解析成功的命令。

## 后果

- 一行现在可以**不撒谎地**说「未安装」：`missing` 是关于机器的事实，`unknown`
  是信息缺失，控制台把两者渲染成不同样子（虚线描边 vs 安静的「版本未知」）。
- 所有有 CLI 的核心 hook 都开始上报版本（`claude`、`codex`、`opencode`、`pi`、
  `omp`、`dsh`、`grok` 加入 `kimi` / `openclaw` 的行列）；声明了 `versionCmd` 的
  包 hook（cursor、qoder、antigravity）白拿三态。
- 没有 CLI 的桌面应用也能有版本事实：`workbuddy` 从厂商的
  `versions/<app-version>` 安装布局读取版本，并且只认带完成标记的构建——半途
  暂存的更新绝不会被当成已安装。
- 多种安装形态的产品不会被纯 CLI 探测误判为「未安装」：`antigravity` 同时以
  桌面应用、IDE 和 `agy` CLI 形态发布，核心配置 hook 与包的代理 hook 都声明同一
  `agy --version` 探测。当 `agy` 没有应答、但运行时元数据表检测到桌面应用 / IDE
  安装时，该行报告 `unknown`（版本未知）而非 `missing`；完全没有安装形态的机器
  仍然得到 `missing`。
- 更新检查只覆盖声明了渠道的 hook：八个走 npm 的核心客户端，加上
  `opencode-gateway`（代理传输读同一个 OpenCode 渠道）、`grok`（xAI 安装器
  探测）、`cursor`（下载 API）和 `qoder`（npm CLI 渠道）。`jetbrains`
  （按产品发布源、卡片只有一个版本事实）、`workbuddy` 与 `antigravity`
  （找不到可验证的公开清单）只带已装版本事实——控制台不会显示凭空捏造的
  更新 chip。
- 新的每行事实只在冷缓存时付一次子进程代价——既有的 10 分钟
  stale-while-revalidate 探测缓存吸收了名册轮询。
- 控制台只在操作者按下按钮时才拨号注册表：一次手动检查最多两路在途请求，
  且走 `proxiedFetch`，操作者的出站策略照旧生效。控制台不开——或开了但不按
  按钮——就零更新流量。
- 包只要声明 `updateSource` 就能获得更新 chip——无需引擎发布，也无需控制台改动。
