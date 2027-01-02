# ADR-0022: 出站代理——手动 URL 或托管的代理内核

日期: 2026-11-13
状态: 已接受
约束: `backend/src/config/types.ts`（`ProxyConfig`）、`backend/src/utils/proxy.ts`、
`backend/src/opencode/probe.ts`（探测出口戳记）、
`backend/src/plugins/types.ts`（`ModelServicePluginHost.fetch` / `egressProxyFor`、
`PluginWebLoginOptions.provider`、`ModelServicePlugin.egressOrigins`）、
`backend/src/plugins/host.ts`、`backend/src/quota/engine.ts`（插件自有的配额读取）、
`backend/src/utils/proxy-node.ts`、`backend/src/egress-proxy/mihomo-*.ts`、
`backend/src/egress-proxy/asset-download.ts`、`backend/src/routes/mihomo.ts`、
`frontend/src/pages/proxy/EgressPage.tsx`、`frontend/src/pages/proxy/MihomoPanel.tsx`、
`frontend/src/pages/proxy/ModelEgressRulesPage.tsx`。

## 背景

出站代理原来只有一个 URL（`proxy.url`）加上按 provider/model 的包含与排除列表。已经在用订阅客户端（Clash Meta / mihomo）的操作者只能手工把 `proxy.url` 指过去，控制台也不能切换节点。另外，`proxiedFetch` 把 `{ proxy }` 传给 `fetch`。这个选项在 Bun 上生效，在 Node 的 fetch 上被忽略，所以用 `node` 启动的网关会静默直连。

ADR-0018 的前向代理出口仍然只回答「走不走出站代理」，也仍然不看 `proxy.includes` / `proxy.excludes`。本记录只改变「出站代理」指的是哪个端点。

## 决策

### 1. `proxy.mode` 选择端点；默认是 `manual`

- `manual`（默认；`mode` 缺失或无法识别时也是它）——端点是 `proxy.url`，与从前完全一致。
- `mihomo`——端点是 `proxy.mihomo.mixedPort` 上带凭据的回环 URL（混合端口默认 7890），此时忽略 `proxy.url`。混合端口用由 `controllerSecret` 派生的 `authentication` 凭据封口，只有网关拨号与持有该凭据的客户端才能使用（见下方封口修订）。

两种模式都按原来的顺序应用 `includes`、`excludes` 和 loopback 绕过。loopback 包含 External Controller，所以控制器调用不会再被送回混合端口。`egressEndpointUrl()`（前向代理出口，ADR-0018）使用同一个端点，仍然不看包含/排除列表。

`proxy.enabled` 仍是总开关——针对**出站流量**。sidecar 是否运行是另一条轴：由 `proxy.mihomo.autoStart` 决定这个进程该不该存在。因此核心可以在出站直连时继续运行（订阅照常刷新、节点持续探测、混合端口仍被封在派生凭据之后且永不作为面向客户端的代理入口），也可以在 `mode: mihomo` 保持不变的情况下被停止。

> **修订——运行策略拆分。** 早期版本要求 `enabled` 为真且 `mode` 为 `mihomo` 才运行 sidecar。这把两个问题混为一谈——「出站流量去哪」与「这个进程该不该存在」——导致核心无法作为独立能力使用：手动 URL 方案下没法让它保持预热，任何一次配置保存都会杀掉手工启动的实例。现在由 `autoStart` 承载意图（`true` 运行、`false` 被手动停止、缺省 = 跟随 `mode`），控制台的「启动/停止」按钮会把它写回配置；缺省时行为与旧规则完全一致，现有配置无需迁移。

> **修订 — `proxy.includes` 是白名单，没有规则就不走代理。**
> 早期版本把空的 includes 列表当作「全部走代理」：只要打开总开关并配好 URL（或 mihomo 核心），所有上游调用都会被代理，直到操作者写出例外。对网关来说这是错误的默认值——它会悄悄改变没有任何人要求代理的流量里凭据的走向，而在操作者眼里「我没配任何规则」就是「不走代理」。现在 `resolveProxyUrl` 在列表为空时返回直连（`proxy.enabled` 本身不再产生任何代理流量），excludes 仍先执行且仍强制直连。控制台把该状态显式渲染出来（模型分流页的「未配置包含规则，全部直连」提示），字段标签与配置注释统一改为白名单措辞。按主机生效的 `ingressProxy.rules` 不受影响：`egressEndpointUrl()` 不经过列表门控（ADR-0018 §4），`{ egress: proxy }` 行仍然只代理它点名的主机。原先依赖「全量走代理」的安装只需在 includes 里加 `*`（或逐 provider 的规则行），否则保持直连。
>
> **没有匹配目标的调用永远直连，加 `*` 也不会改变。** 白名单以 `{ provider, model }` 为键，不带该目标（目录同步 models.dev / OpenRouter、provider logo 拉取、更新检查）的调用因此无论 includes 写什么都直连——这是「按模型点名」的必然结果，不是第二道门控。在这些主机只能通过代理到达的网络上，这是一次**可见**的失败（目录/logo 同步会报传输错误），而不是悄悄改掉带凭据的推理流量走向——这是本修订主动选择的取舍。连通性探测（probe）不属于此类：它带 `{ provider, model }`，因此和真实推理一样受白名单约束，配了 `*` 就会走代理。

### 2. Sidecar 是生成的配置加一个本机控制器

网关把 mihomo 配置写到 `<env>/mihomo/`（`mixed-port`、`external-controller: 127.0.0.1:<controllerPort>`、`secret`、每个启用订阅一个 `proxy-provider`、一个代理分组（默认 `select`，见 `groupType`）、`MATCH` 到该组）。控制器已经健康就接管，否则执行 `mihomo -d <dir> -f <config>`。pid 文件和 `owner` 标记（`spawned` / `adopted`）记录是谁启动的。显式停止会结束本机监听。离开 mihomo 模式不再停任何进程——运行策略由 `autoStart` 决定；需要停时，也只结束本网关自己拉起的进程。启动时按同一策略无条件对账一次：进程该不该存在由 `autoStart` 决定，与配置的是哪种模式无关。每个 provider 还可以带 `proxy: <节点|分组>`（mihomo 的 provider 级 `proxy`）：下载是一条按规则匹配的 INNER 连接，留空即进入分组——在出现可用节点前就是直连；被本机网络阻断的订阅站点（TLS 握手超时、SNI 重置）需要在这里指定一个可达节点或分组。该名字按自由文本存储，不与运行中的代理表校验，因为是否存在是运行时事实；控制台提供选择器，但名字所属的 provider 消失后它仍会保留，只有该 provider 的拉取失败，不会让整份配置加载失败。

> **修订——本网关拉起的核心是它的子进程。** 核心是网关启动的基础设施，因此绑定在网关的生命周期上，而不是反过来：
>
> - 本网关拉起的核心在网关退出时被结束，控制台重启也不例外（重启监督进程会存活，这个子进程不会）。收尾在同步的 `process.on('exit')` 钩子里通过 `stopSpawnedMihomoSync` 完成，它只认得本进程亲手拉起或收编过的 pid——操作者自己的 mihomo（`adopted`）没有登记，永远不受影响。结束成功的收尾同时清掉指向该 pid 的标记，状态目录因此不会声称一个已经不存在的核心。
> - 任何阶段的启动失败（spawn 报错、立即退出、未就绪、端口占用）都会回收刚刚拉起的进程并清掉指向它的标记（回收失败则保留标记，让下一次启动的自愈还能找到幸存者），因此被拒绝的启动绝不会给下一次留下一个聋掉的监听者。核心自己的输出指名了拒绝原因（`bind:` / `address already in use`）时，失败归类为带端口的 `port-in-use`，与 `port-collision`（配置的混合端口与控制器端口相同）分开：前者要「关掉占端口的程序」，后者要「改端口数字」，两种动作不能共用一条提示。
> - 接管是有意收编：上一次网关留下的标记（`spawned` + 存活的 pid）被视为本网关形状的孤儿，从此在退出时一并结束。操作者自己启动的核心（`adopted`、无标记）跨越任何网关生命周期都保持运行；`spawned` 标记若指向的 pid 已死，则属于过期标记，改写为 `adopted`——控制器后面活着的核心不是它记录的那个。
> - 记录的 pid 存活却既没占住混合端口、也没占住控制器端口，说明它绑定失败：它不应答任何请求，却让此后的每次启动都撞端口，因此在拉起替代进程之前先被回收。
> - 被硬杀的网关（taskkill、断电）跑不了任何钩子；幸存者在下次启动时按上述规则接管——聋掉的回收，健康的收编并在之后随网关退出而结束。

二进制查找顺序是 `proxy.mihomo.binaryPath`，然后 `<ocrHome>/bin/mihomo`，然后 `PATH`。从 MetaCubeX/mihomo 的 GitHub release 下载是显式的管理操作，绝不是启动副作用。`selectedNodes` 在启动后通过控制器恢复：首次尝试是同步的（分组已加载就立即切回上次选中的节点，无需人工操作），订阅节点尚未下载完成时在后台重试 30 秒——启动绝不等待慢订阅。生成配置里的 `profile.store-selected` 让核心也能从自己的缓存恢复同一选择。
这个恢复只属于手动选择器：`url-test` / `fallback` 下选择权归核心，而 `PUT /proxies/{group}` 就是 mihomo 的 `Set`——一个在节点存活期间优先于核心自身延迟排序的钉选。因此自动分组在启动时跳过恢复，其自身的 `selectedNodes` 条目在每次保存时被清掉；其它分组的条目保留。
删除手动节点时，指向它的 `selectedNodes` 条目在同一次写入里一并清除——否则每次启动都会重放一个核心无法解析的节点名。

安装端点（`POST /api/admin/proxy/mihomo/install`）返回 NDJSON 而非单个 JSON body：release 资产下载过程中逐行推送 `progress` 事件（`downloaded` / `total` 字节，控制台据此显示百分比；宿主未返回 `Content-Length` 时退化为 MB 计数），最后恰好一个 `result` 携带安装结果。release 查询优先走 GitHub API 并带上共享的 `GITHUB_TOKEN` 请求头；匿名每小时配额返回 403/429 时回退到 release 页面重定向里的 tag，因此二进制下载不再依赖 API 配额。

核心自己的输出不再被丢弃：stdout/stderr 经管道进入一个有界、仅存在于内存的环形区（500 行，最旧的先丢），控制台的日志小节通过 `GET` / `DELETE /api/admin/proxy/mihomo/logs` 轮询与清空它；读取可带可选的 `after=<行 id>` 游标，只返回比它更新的行，游标未知（已被挤出或已清空）时回 `reset: true` 并用整环重新灌满面板——于是 2 秒一次的轮询只转发增量尾巴，而不是每个 tick 重发 500 行。网关自己的 `core process started` / `exited` / `spawn error` 标记写进同一个环，因此即使面板里还留着上一个进程的遗言，重启也是可读的。这个环是进程生命周期证据，不是指标流：接管的核心不是这里拉起的，因此不贡献任何行；环刻意在核心崩溃后继续保留——退出前的那几行正是控制器给不出的诊断。核心的 `log-level` 仍是 `warning`，控制器密钥与订阅 URL 都不在它打印的内容里；网关在写入前剥掉 ANSI 颜色码并拼接未完成的行。

### 3. 密钥不进日志，归档默认脱敏

控制器密钥在为空时于首次启动生成，并经 `saveConfig` 写回。订阅 URL 可能内嵌令牌。两者都不写入日志。环境归档脱敏 `proxy.mihomo.controllerSecret` 和每条订阅的 `url`（扁平形状与 `upstream.proxy.mihomo.*` 都覆盖）。已登录的控制台仍然拿到 URL，因为操作者要在那里编辑。状态接口只报告 `secretConfigured`，不返回密钥本身。

### 4. Node 的 fetch 自己打开代理

在 Bun 上，`proxiedFetch` 继续使用 `fetch(url, { proxy })`。在 Node 上，HTTP 用绝对形式请求，HTTPS 用 `openViaProxy`（CONNECT）再在隧道上的 TLS 套接字上发送 HTTP/1.1。响应体是 web stream。重定向继续走代理，除非下一跳是 loopback。

### 5. 不提升 schemaVersion

新字段位于既有的 `upstream.proxy` 段内。缺失字段由 `loadConfig` 填默认值。这是值清洗，不是磁盘形状迁移（ADR-0016）。`schemaVersion` 保持 1。没有 `mode` 的文件维持 `manual`；但旧式的 `proxy.mihomo.enabled: true` 例外——这种形状早于 `mode`，仍然表示要启用核心。

## 后果

- 既有配置的代理行为不变。
- `egress: proxy` 的前向代理行使用同一个端点，因此 mihomo 模式也覆盖中转流量，不需要第二条 URL。
- 代理页按已配置的 `proxy.mode` 落在对应作用域：「代理设置」对应 `manual`，「代理内核」对应 `mihomo`——纯手动的安装因此不会一进来就停在「核心未运行」的卡片上。
- **探测如实上报它走过的出口。** `ProbeResult.egress`（`direct` / `proxy`）加上 `egressProxy`（脱敏后的 origin）随 provider 测试应答（`POST /api/admin/providers/:id/test`）一起返回，控制台在判定旁边渲染这条路径。include/exclude 页声明的是**意图**；只有探测声明**结果**，因为操作者会搞错的两种方式都是静默的——`ingressProxy.rules` 是 host 作用域，从不治理网关自己发起的流量（ADR-0018），而只有 exclude 的配置根本不代理任何东西，因为 `includes` 才是白名单。完全没有 host 接缝的 wire 让 `egress` 保持未设置（UNKNOWN），绝不是 `direct`：core 没有打开那个 socket，不能替它宣称一个方向。该值由 `resolveProxyUrl()` 在拨号时一次性解析，因此戳记不会与它所描述的路由决定漂移。模型分流页把同一条边界写成文案（`modelEgressRules.patternHint` / `defaultDirect`），那才是真正会犯错的地方。
- **插件 wire 与内置传输走同一个出口。** 模型服务插件不得用全局 `fetch` 拨它的上游：`ModelServicePluginHost.fetch(url, init, { provider, model })` 包裹 core 的 `proxiedFetch`，因此 `proxy.enabled`、`proxy.includes`、`proxy.excludes`、`manual`/`mihomo` 端点选择与回环旁路，全都像作用于四条内置 wire 一样作用于插件流量。`egressProxyFor(target, match, egress)` 是不拨号的孪生方法，插件的 `probe()` 读它来戳记自己走过的 egress；对于 core 无法代为拨号的调用者（插件自己 spawn 的厂商 daemon），它给出的就是**事实**——这个 egress 走不走代理、为什么、代理端点在哪儿——插件据此自行把流量指向操作者的出站代理。两者跑的是**同一个**解析器（`resolveEgress`），所以戳记绝不会与拨号不一致，且答案永不为「未知」：每条直连路径都给出原因（`EgressDirectReason`），调用者能分清「代理没开」和「你的规则把我排除了」。被 spawn 的 daemon 就是让这条契约落地的消费方（`plugins/qoder-cli-models`）：它把 `verdict.url` 直接交给 `startDaemon({ proxy })`，`direct` 变成 `undefined`——一行映射，没有第二个 seam，也没有 daemon 专属的变体方法（一个解析器上开第二个入口，正是 AGENTS.md 禁止的漂移孪生）。因为子进程自己持有 socket，两件事必然落在插件一侧（只有插件知道自己的传输）：daemon 的缓存身份包含这条路径，所以分流一变就按新 egress起新 daemon，绝不复用还在拨旧 egress的那个（子进程启动后无法改拨）；另一个 egress 下打开的实时会话在分流移动的瞬间被释放——与本机登录切换既有的处理完全相同，理由也相同。持久化的会话 id 保留，因为转录不绑定出口。换登录保持同一条路径：那是凭据的事，从来不是出口的事。这个 seam 本身仍是参考性的（见下文），所以这里没有任何一道闸。
  它补上的缺口是一个能力空洞，不是策略：调用全局 `fetch` 的插件无论操作者怎么配置都直连，探测也没有诚实的方向可报——这正是 trace 把它留成 UNKNOWN 而不是宣称 `direct` 的原因。自持传输的 wire 仍获准为自己负责，但它现在有了一个正确的「不这样做」的方式。两类请求刻意保持 DIRECT：回环目标，以及证据无法归类的任何调用。登录 / 刷新 token **不**属于这两类：控制台始终握着它正在连接的 provider 条目（就是路由的 `:id`），所以 `webLogin.start/poll/submit` 把它作为 `PluginWebLoginOptions.provider` 携带，插件像对待任何其它调用一样把它交给 `host.fetch`。厂商登录主机恰恰是操作者要经代理路由的那种被地理封锁的主机，所以让登录直连会使「completions 能用、connect 不能用」成为那些厂商的默认结果。省略 `provider`（确实没有的调用方）仍解析为直连——这个切分绝不发明一个 provider。
  插件自有的配额读取也被覆盖，且无需插件指名代理：`egressOrigins(providerId)` 声明它按条目拨号的上游，配额引擎把它们变成给 `probe()` 用的、受代理守卫的 `fetchImpl`——因此插件 wire 的 provider 的配额行遵守同一个切分。
- **插件级出口开关同样覆盖模型服务插件（2026-12 修订）。** ADR-0018 修订 5 给 client-gateway 认领的主机在它自己的设置抽屉里放了一个开关。模型服务插件在另一条轴上有一模一样的问题——它的流量走哪个 egress 由操作者付费，而一个 spawn 厂商 daemon 的插件（`qoder-cli-models`）根本不在操作者写的任何 `proxy.includes` 的射程内，因为子进程自己持有 socket。因此 core 把**同一个** `egress: inherit | proxy | direct` 行注入到每个「拥有流量」的包（`hasOwnableClaim`：有具体认领主机，或是有至少一条 wire 的模型服务），插件通过 `host.config().egress` 读到它，再在唯一的出口 seam 上交回——`host.fetch(url, init, match, egress)` 与 `host.egressProxyFor(target, match, egress)` 都收一个 `PluginEgressMode`，按 **egress** 命名（`egress`），绝不叫 `proxyMode`：本仓库的 `proxy.mode` / `ProxyMode` 已经指「手填 URL 还是 mihomo 核心」，是**端点**选择——由 `resolveEgress` 在读分流之前一次性应用：
  - **`'inherit'`（缺省值，也是省略参数时的含义）** 与历史行为完全一致：只由 provider/model 分流决定，没有别的。在这个改动之前写好的包一行代码都不用改就保持原样，所以 `PLUGIN_ENGINE_VERSION` 仍是 2。
  - **`'proxy'`** 即使没有任何 include 点名这个调用者，也解析到操作者的端点（`proxy.enabled` + `proxy.url` / mihomo 混合端口），并报 `reason: 'plugin'`，控制台因此能区分「分流点了我」和「开关点了我」。没有可用端点时它是 `no-endpoint`——**拒绝**（502 `outbound_egress_refused`），绝不静默改直连：在那里直连会把本机真实地址放到操作者要求走代理的流量上。
  - **`'direct'`** 表示这个包不需要代理，报 `plugin`。
  回环在任何模式下都保持 `direct`：环路保护不是一项设置，包不能让解析器去代理操作者自己的机器。这个开关只命名**一个 egress**，从不命名地址，所以它不会给包带来任何它原本没有的触达。
  core **不**替包预读这个开关：它是包自己的设置，只有知道自身传输的那段代码才能应用它（daemon 子进程必须在启动时就带上这个 egress，而 `host.fetch` 永远看不到这件事）。因此「省略参数」是写进文档的缺省含义，不是疏漏。
  **出口戳记是另一个问题，自持 socket 的包仍然保持 UNKNOWN。** 上面的开关告诉**包**操作者想要什么；它并没有让 core 替一个自己没有拨出的连接宣称方向。daemon 支撑的 wire 依旧让 trace 的 `egress` 留空——这条规则 `dialsViaHostFetch` 早就编码了，也正是这类插件的探测只报告**它自己**解析出的 egress、而不是 core 猜的 egress的原因。
- **`egressProxyFor` 交出的是事实，绝不是策略，也不是规则表**（2026-11-30 修订）。值是**唯一**的 provider/model 判定加上它所点名的端点：`{ mode: 'direct', reason } | { mode: 'proxy', url, origin, reason }`。三条边界属于契约本身，不是实现备注：

  1. **事实，不是规则。** 插件拿到的是已判决的 egress 及其原因，绝不是 `proxy.includes` / `proxy.excludes` 本身，因此没有任何插件会重新实现匹配（第二个求值器就是 AGENTS.md 禁止的 drift twin，而且会让控制台预览与访问日志不再描述现实）。`reason` 联合就是全部解释：`include` 是命中；`disabled` / `loopback` / `exclude` / `no-target` / `unlisted` / `no-endpoint` 各自对应操作者的不同修法，因为「你被显式排除」和「你从未被列入」要问的是两件不同的事（后者在 `unlisted` 里合并：两者对操作者的意思是同一个——加一条匹配的 include）。

     **`no-endpoint` 是拒绝，绝不是回落（2026-12 修订）。** 它的含义是：include 确实点名了这个调用方，却没有任何可拨号的端点——`proxy.url` 缺失/非法、`mihomo.mixedPort` 无效，或 `proxy.enabled` 已关但 include 仍在。provider 轴的拨号（`proxiedFetch`）此时抛 `OUTBOUND_REFUSED_MESSAGE`（502，`outbound_egress_refused`），而不是调用全局 `fetch`：直连会把操作者的真实地址放到他明确要求走代理的流量上，这正是主机轴早已用 `EGRESS_UNAVAILABLE_MESSAGE` 拒绝的静默泄露（ADR-0018）。纯 `disabled`（没有任何 include 点名该调用方）仍是诚实的直连——开关的含义是「什么都不走代理」，不是「一切都失败」。`excludes` 命中依旧压过 include，因为它本身就是一个显式的直连要求。
  2. **`url` 可拨号，`origin` 可展示。** 代理 URL 可能内嵌 `user:pass@`；`origin`（`redactProxyUrl`）的存在，是为了让插件在不持有凭据的情况下上报或渲染自己走过的 egress，而 `url` 绝不落盘、绝不写日志、绝不进导出（这正是 `redactProxyUrl` 在所有其它观测面上落实的规则）。把完整 URL 交给**同进程**插件，并不比今天已在 `ProviderConfig.apiKey` 里交给它的厂商密钥越界更多——插件现在就是拿那把钥匙去拨厂商的。
  3. **有一种组合刻意保持不支持：把带凭据的代理 URL 写进一个不由 OCR 拥有的进程**（被 spawn 的厂商 daemon 的环境）。密钥由此落在 ADR-0006 的生命周期与 `ingressProxy` 准入之外。无凭据的 `manual` 回环端点不受影响；mihomo 混合端口现由派生凭据封口，其带凭据 URL 只留在网关内部拨号，不写进外部进程。

这条轴是**咨询性**的，不是执法：`ingressProxy.rules`（ADR-0018）与它的 `reject` 判决治理的是**经过**网关的流量，而插件自己的 socket 从不经过——OCR 无法拦下一个它没拨的调用。需要这道闸的调用方必须走上方的 `fetch`。网关自己的入站代理同理不交出：把厂商 daemon 指向 OCR 监听器会带来流量回环，需要在第三方运行时里信任 CA（Go / JVM / Node 各不相同），并重新打开代理准入机制正要堵上的回环缺口。那个端点仍只有 client-adapter host 的 `ingressProxy()` 一个消费方。

> **补充 —— 开关必须被**读取**，client-adapter 也需要一条 seam（2026-12-01）。** 上面这条修正案之后还漏了两处，且都是静默的：
>
> - **一个没人读的注入开关不是开关。** core 会给每个拥有流量的插件注入 `egress` 那一行，但只有 `qoder-cli-models` 真的读它。`qoder-models` 与 `workbuddy-models` 在任何拨号上都没传 `egress`，于是 `proxy` / `direct` 被存下、被渲染在抽屉里、被忽略——运维对这个 egress 的说法不改变任何字节的走向。现在两个包各自通过**唯一**的读取点读开关，并串到每一个拨号点（认证换发 / 刷新 / 轮询 / OpenAPI、目录拉取、region 发现、推理、额度授信读取、探针、CLI 登录的轮询与刷新），且每个包都在回归测试里钉住了这个参数。要照抄的样板是 `plugins/qoder-models/egress.ts`：一个读取器，host 缺席时防御性地按 `inherit`，绝不抛错。最大的那个包里有十处拨号共用一个读取器，正是让下一次改动不会再留下「尊重 `proxy` 却不尊重 `direct`」的那一处。
> - **hook 的下载根本没有 seam。** `ClientAdapterHost` 交出了 `ingressProxy()`、`caTrust()`、密钥库——一个 hook 写客户端配置需要的一切——却没有拨号的方式。`jetbrains-gateway` 用全局 `fetch` 下它的 ~200MB agent 归档，那对 `proxy.enabled`、分流规则与本包自己的开关一无所知：在被墙的网络里，这一步就是一个控制台无法归因的超时。宿主现在提供与 model-service 线路**同一条** seam —— `fetch(url, init, match, egress)` —— 只有宿主较旧时 hook 才退回全局 `fetch`。
>
> 两者都是**增量**的：没有方法被移除、没有回答形状被改变，所以 `PLUGIN_ENGINE_VERSION` 仍是 2，不读开关的包照常加载（只是仍只服从分流规则）。两个 model-service 包与 `jetbrains-gateway` 按它们本就声明过的契约重新发布。

**引擎版本。** 用本 seam 取代原先的 `resolveProxy` 属于契约变更（移除了一个方法、改变了它的回答形状），所以 `PLUGIN_ENGINE_VERSION` 升到 2，所有 `apiVersion: 1` 的包都会被以"更新插件"那句话拒绝——也就是 ADR-0036 §4 定义的 `incompatible: true` 禁用行。旧方法在这棵树内没有消费者，所以这里一行都不用改；这正是升版诚实的理由而非仪式性的理由——可能被破坏的包，恰好是这棵树看不见的那些。迁移步骤与夹具规则（用 `apiVersion: SUPPORTED_PLUGIN_API`，绝不写字面量）见 ADR-0036 修正案 2。

  > **改名 `outboundProxy` → `egressProxyFor`（2026-12）。** 这个方法带判别参数（`target` + `match` + `egress`）才能知道该回答哪个 egress，因此遵循宿主 SDK 的 `XFor(y)` 约定——旁边的无参 getter（`ocrHome`、`pluginDir`、`config`、`ingressProxy`）直接用名词本身命名。`For` 后缀同时把**方法**与探针上报的 `egressProxy: string` 字段（脱敏后的 `scheme://host:port`）分开，于是 `host.egressProxyFor(...).origin` 与 `result.egressProxy` 不会是同名两物。
  >
  > `PLUGIN_ENGINE_VERSION` **没有**再动：改名落地时版本 2 尚未发布，世界上不存在会被作废的已发布包。
  >
  > 核心侧的辅助函数是**合并**掉的，不是改名：`egressEndpointUrl()` 现在叫 `egressEndpointUrl()`，它是「把 `proxy.enabled` + 实际端点变成一个可拨号的字符串」的唯一位置（它本来就代理到 `globalProxyEndpoint`，所以这一对是同一个概念的两个名字）。「Outbound」一词从此只属于宿主 SDK 那条轴；核心说 `egress`，与 `resolveEgress` / `EgressVerdict` 一致。`isOutboundProxyEnabled()` 随之改为 `isEgressProxyEnabled()`。
- **`provider/*` 指整个 provider，不论有没有 model。** 一条 pattern 会对着 `provider/modelId`、裸 provider、裸 model id，以及——当调用根本不带 model 时——provider 自己的 `provider/` 前缀来测试。最后一个目标之所以存在，是因为配额读取、目录拉取与登录交换都没有 model 维度（`RunProbeOpts` 没有可给的），所以没有它，`qoder/*`——「这个 provider 下的一切」的自然写法——会静默地**只**匹配推理，而让同一个 provider 的配额与登录流量直连。MODEL 作用域的 pattern 仍绝不会命中无 model 的调用：`workbuddy/gpt-*` 无法代理一个没有 model 可测的调用，而猜一个会比直连更糟。`excludes` 始终压过每个目标，兄弟前缀也排除在外（`qoder-work/*` 够不到 `qoder-work-cn`，它的前缀目标是 `qoder-work-cn/`）。
- 管理面是 `/api/admin/proxy/mihomo/*`，以及代理页的六个小节（基本设置、订阅、节点、规则、连通性、日志）。依赖控制器的操作（选节点、测速、更新订阅）保持可点击；核心未运行时接口返回 409 `not-running`，控制台把它显示为本地化的“未运行”提示并跳转到基本设置标签的核心卡片（安装 / 启动），绝不直接显示传输层英文原文。控制器在传输层不可达（密钥已存在时）同样归为 `not-running`，而不是单独的传输错误。同一规则覆盖所有核心/安装失败码（`disabled`、`binary-missing`、`port-collision`、`port-in-use`、`spawn-failed`、`not-ready`、`spawn-exited`、`kill-failed`、`pid-unknown`、`unauthorized`、`reload-failed` 以及下载类码）：后端消息保留为日志用的英文诊断，控制台按 `code` 查 i18n 表，八种语言都有译文。核心运行期间混合端口与控制器端口输入框锁定（端口只在启动时生效，运行中修改会让控制台与进程状态静默不一致）；卡片会说明这一点，操作者停止核心后才能修改。代理页只有两级导航，绝不出现两排连续标签：页面自己的标签是「代理设置」（总开关、手动 URL、白名单与排除列表）与「代理内核」，代理内核的六个小节（基本设置、订阅、节点、规则、连通性、日志）是第二级里的左侧竖向菜单——切换小节是导航，因此读起来是菜单，而不是叠在页面标签下面的第二排 tab；导航条只包住自己的六行（不撑到页面底部），小节卡片撑满剩余页面高度并在内部滚动，文档本身永不滚动。基本设置里只有字段滚动：保存行是面板的 footer，钉在面板底边，操作因此永不离开屏幕（这里的字段才是高的那半，固定它是对的）；其余小节仍是整张卡片内部滚动，动作随卡片一起滚。核心操作按钮跟随核心状态：运行中「启动」禁用，未运行「停止 / 重启」禁用（各自以本地化提示作为 tooltip），核心运行期间「下载二进制」禁用（不能替换活进程的二进制），二进制已存在时按钮改称「重新下载」。操作者能读到的每个标签都写 **代理内核**，不写第三方产品名 Clash，也不直接写核心发布名「mihomo」：见 2026-12-19 的更名修订。核心名保留在配置键 `proxy.mihomo`、`mode: mihomo` 字面量、管理路由 `/api/admin/proxy/mihomo/*` 与二进制/缓存路径（`<ocrHome>/bin/mihomo`、`<env>/mihomo/`）——那是操作者必须亲手输入或到磁盘上找的事实，不是产品文案。ADR 正文在指核心进程本体时仍用「mihomo core」这个架构名词。节点列表按分组应答（`GET .../proxies?group=<name>`）：每行的类型与测速都从控制器实时快照解析；操作者切换分组时控制台重新拉取，而不是拿另一组的行去映射——那种映射会把新选中组的每个成员都标成「Unknown」（节点类型只有快照这一个真相）。节点表可按「测速」列排序（点表头在升序/降序之间切换，默认仍是配置顺序）；未测速不是 0 毫秒——`—` 行在升序和降序里都排在所有已测速节点之后，降序也不会把未测速的尾巴顶到最前。每条订阅都标出自动更新节奏（mihomo provider 的 `interval`）：只有核心运行期间才会按该间隔重新拉取，运行中保存订阅会重启核心使新间隔生效。每条订阅还指定自己下载时使用的代理（`proxy`）：跟随规则（进入 `MATCH` 分组）、本机直连（`DIRECT`——核心自己拨号，不读系统代理，这一点与 Geo 同步的「本机」路径不同）、策略组，或某个节点。选择器列出配置里的手动节点与核心已加载的订阅节点；已保存但当前列表给不出的名字仍以单独一行显示，而不是伪装成空值。订阅站点被本机网络阻断时，选一个可达节点即可修复。订阅面板把两个动词分开：列表上方的表单只负责新建（半填的新建表单不会再被误当成待保存的编辑），编辑某一行打开弹框，每行自带启用开关——启用/禁用是落在该行上的一次点击状态切换，不是藏在表单里的字段：停用的订阅仍留在列表里，但不会写进生成的 `proxy-providers`，也不参与自动更新；拨动开关即刻重建 sidecar。订阅时间戳按本地格式展示；从未拉取过的 provider 在客户端边界就丢掉时间戳——Go 把 `time.Time{}` 序列化成 `0001-01-01T00:00:00Z`，那是协议零值而不是远古日期，绝不能进入渲染出来的文案。 网关自己提供 PAC 文档（`GET /proxy.pac`，位于 `/api` 之外，在鉴权 preHandler 白名单里——它只是一个生成的脚本，不含任何密钥）。每次请求都按实时配置生成，并指向入站转发代理端口这个整机唯一入口，因此它携带的直连清单是入站的那一份：回环与字面 `egress: direct` 行返回 `DIRECT`，其余一律返回 `PROXY 127.0.0.1:<入站端口>`，随后由入站规则表及其 egress 决策决定去路。PAC 永不公开出站核心的混合端口，提供 PAC 也不要求核心正在运行。`proxy.includes` / `proxy.excludes` 不会映射进 PAC：它们匹配的是 provider/model 名，不是主机名。代理模式页的快捷添加是一个多选弹框，只来自**当前已连接**的 provider id（`<provider>/*`）；勾选只会**追加**规则行，绝不改写操作者手写的规则。不种任何预设：includes 为空等于不走代理（见下方修订），控制台绝不自造机器上不存在的厂商名。控制台（代理内核面板 → 基本设置）把该 URL 放在按钮后面：点开弹框显示地址并提供复制。地址由网关按请求自身的 Host 头加网关端口拼出（`pacUrlFor`），绝不采用控制台文档的 origin：在 Vite 开发服务器下 `window.location.origin` 是 5174 的开发源，会随终端一起消失，也绝不是 OS 或浏览器该被指向的地址。因此状态载荷带上 `pacUrl`（旧网关不带该字段，按钮保持禁用），远程打开的控制台给出的仍是它被访问时的地址——URL 是参考资料而不是配置项，不该在表单里长期占一个只读输入框。

出站模式是 mihomo 自身的开关，与 `proxy.mode`（手动 vs. 核心）严格区分：`proxy.mihomo.routingMode` 取 `rule`（默认）/ `global` / `direct`。生成的配置只注入一条 `MATCH,<group>` 规则，因此当前 `rule` 与 `global` 的路由结果完全相同——仍然暴露这个选择器，是因为 `direct` 是比停止核心更轻的断流开关（控制器与订阅自动更新继续运行），且这是 mihomo 原生概念。控制台修改后既写入配置字段，也 `PATCH /configs {mode}` 热生效，无需重启；核心未应答时只保存、下次启动生效，并回 `live: false` 加提示，绝不假装已应用。读取时把保存值与核心实际报告的模式（`liveRoutingMode`）比对，不一致就显式提示，而不是让选择器谎报运行中的进程——但操作者自己的写入在途期间除外：选择器是乐观更新的，写入前的快照会被误读成偏离，于是每次切换都闪一下提示；等紧随其后的状态读取落定再恢复比对，真实偏离（核心拒绝、别的客户端改走）照样显示。字段与其他配置一样走白名单：未知字符串回落到 `rule`，绝不进入生成配置。PAC 只在客户端决定直连还是走代理，出站模式决定到达核心之后的流量怎么走——两者都存在，所以 PAC 的提示文案从不声称携带规则。

保存是**卡片页脚**，不是页头操作：按钮位于它所写入的那张卡片内、紧贴上方字段的左缘，后面跟「未保存的修改」徽标，作用域说明放在按钮旁的 InfoTip 里（页脚长段落没人看，还会和操作抢位置）——一次保存写的是整个 `proxy` 段（本卡片 + 另一个设置作用域），所以它不能被读成「保存这个字段」，也不该待在多作用域共用、但并非每个作用域都会写入的角落。

当前实际使用的节点是**所有作用域都会显示的页头微标**（运行中分组的 `now`，附协议与最近一次延迟），不是一条设置行：点它会切到 Mihomo → 节点并锚定到该行，该行在表格里带强调色竖条与「当前」徽标。因此「我现在走哪个节点」既不需要切页签，也不需要在上百行里找，筛选条件也遮不住这个答案。

节点页支持按订阅筛选与按协议类型筛选：两者都以真实值作键（provider id、协议名），且相互收窄——选了某个机场就不该再列出只属于另一个机场的协议。协议名不做翻译，`Vless` / `Hysteria2` 是用户要拿去和订阅对照的线路名，不是界面文案。某个筛选值的最后一个成员消失后，该筛选自动失效，而不是留下一个看起来空掉的分组。

节点也可以手工添加：`proxy.mihomo.manualNodes` 是白名单列表（`{ id, name, type, server, port }` 加上该协议自己的字段），渲染进生成配置的 `proxies:` 段，并与订阅节点的 `use` 一起加入策略组——不需要订阅，也不需要联网。协议白名单为 `ss` / `vmess` / `vless` / `trojan` / `hysteria2` / `http` / `socks5`；缺少该协议凭据的行在加载时被丢弃，绝不交给核心，因为一个畸形代理会让整份配置加载失败。控制台通过 `POST/PUT/DELETE /api/admin/proxy/mihomo/nodes` 增删改，每次写入都保存并重建 sidecar（与编辑订阅一致）；`GET .../proxies` 带 `manualId`，节点表只对自有行提供编辑/删除。节点名不得与内置项（`DIRECT`/`REJECT`/`PASS`/`GLOBAL`）或所选策略组同名，且手动节点之间唯一。密码与 uuid 属于凭据：环境归档脱敏，绝不写入日志。

节点行也可以直接录入 Clash 代理定义：控制台解析后把规范化映射存为 `yaml`，渲染时原样输出，因此原始映射在归档中整体脱敏。一次粘贴多个映射（或订阅文件的 `proxies:` 段）要么整批写入、要么整批拒绝；身份字段的校验与表单录入完全一致。编辑以表单为主，并且由同一张字段表（`manual-node-spec`）驱动三个方向：清洗表单草稿、把草稿渲染进映射、把已存映射反向投影回表单。`GET /api/admin/proxy/mihomo/nodes` 用这张表投影出表单字段（含 `reality-opts`、`ws-opts`、`grpc-opts`、`h2-opts`、`client-fingerprint`、`alpn`、`udp`、`tfo`、`ip-version`、ss 插件与 hysteria2 混淆/端口跳跃），所以粘贴录入的节点打开时表单是填满的；响应同时给出表单未建模的键名（`unmodeled`），控制台据此明示「这些键只在『原文』页签编辑」，而不是悄悄藏起来。表单保存只覆盖这些键：清空的字段从映射中删除，未建模的键原样保留；白名单之外的协议只允许改名称/服务器/端口。非法输入返回 `400 {code: 'invalid-node-field', field}`，控制台把提示落到对应控件上。`GET .../nodes/catalog` 暴露协议/字段/枚举表，控制台不再手抄后端白名单。控制台对原文入口的定位：添加节点对话框的第二页签是「粘贴导入」，只用于一次粘贴多条、订阅 `proxies:` 段或带未建模键的映射——示例是列表形式，粘贴导入不显示直连检测（它面向批量，而探测接口只接受恰好一条映射；保存后在节点表测速），单条节点走表单与表单侧的直连检测。编辑以表单为主，只有该行存有原始映射（粘贴录入的行；表单录入的行没有 `yaml`）时才出现「原文」页签，因此表单创建的节点不会出现空白的 YAML 页签；原文保存整体替换节点定义，表单保存只覆盖表单字段并保留未建模键，这层差别写在原文页签的提示里。

每个节点行还带一个 `source` 字段：`{ kind: 'subscription', id }`、`{ kind: 'manual', id }`，或 `{ kind: 'builtin' }`（mihomo 自有条目：DIRECT/REJECT/PASS，以及不对应任何已声明订阅的 provider 名）。控制台把它渲染为节点表的「来源」列，并用它构造来源筛选，因此手动节点和机场一样可筛选，不会在只有 provider 的筛选里消失。

添加节点对话框可以在写入前探测未保存的节点：此时核心还没有该节点的路由，因此对 server:port 做一次**直连 TCP**（5 秒预算；裸 socket 不读 `HTTP_PROXY`/`HTTPS_PROXY`，也不经过本网关的前向代理），只报告「可达/不可达」——不声称凭据或隧道可用。完整测速仍在节点表里对已保存的行做，那条路径才是刻意经过节点的。

失败的测速不是一次测量：mihomo 会把它报告为 `0`（history 条目、单节点测速或分组 map），客户端层把 `0` 归一为「未测量」，控制台因此显示 `—` 而不是误导性的 `0 ms`；批量测速还会清空响应里没有测到的行。整组批量测速在没有任何成员成功时回 504（`get delay: all proxies timeout`），旧构建对同一失败回 408；客户端把两者归一为同一个稳定的 `timeout` 码，控制台因此显示本地化的超时提示、把这些行结算为「超时」，而不是把控制器的原始状态码当成操作失败抛出来。
测速的路由由名字「住在哪里」决定。mihomo 的 `/proxies/{name}/delay` 只在自己那份代理表里解析——生成配置的 `proxies:` 段、策略组和内置条目；proxy-provider（订阅）成员只存在于自己的 provider 里，因此对这条路由会返回 404 `Resource not found`，哪怕节点本身完全健康。客户端因此先判定归属：配置内代理走配置作用域，provider 成员改走 `/providers/proxies/{provider}/{name}/healthcheck`（同一个 URL 测速，只是换到 provider 作用域），两边都不认识的名字报 `node-not-found`，而不是被当成「节点不可达」。

测速地址是**一个**配置项 `proxy.mihomo.testUrl`（http/https、不得内嵌账号密码，默认 gstatic 的 204 地址，即 mihomo 自身的 `DefaultTestURL`），不是列表：生成的策略组只有一个 `url`，"这次延迟是对谁测的"必须无歧义。控制台提供 Google 204 / Google / YouTube / Cloudflare / GitHub / X (Twitter) / Telegram / Discord / Wikipedia / Steam / OpenAI / Anthropic / Gemini 预设作为快捷方式，但输入框可自由填写；测速请求可以携带输入框里的当前值，因此未保存的修改立即生效（mihomo 的延迟测试接受任意 HTTP 状态码，带鉴权的端点同样能证明连通性）。

两种检查绝不混用：**测通**用核心的 delay 接口，经当前选中的节点去请求配置的 URL——同时证明隧道和 URL；**测速**测的是节点本身，未保存的节点只能直连 `server:port` 做 TCP 探测（不经过代理，因为核心还没有它的路由）。控制台按此区分展示，测通结果会注明经过的节点，以及核心实际请求的那个地址（输入框留空时即默认地址），因此结果永远不会描述一个操作者看不到的端点。测通失败不会另起一套「逐 URL 测速」的界面：它指向节点页的批量测速——那条路径已经回答了「这个地址是所有出口都不通，还是只有当前节点不通」。
候选端点的批量测通仍属于这**一个**字段的探路：一次动作把预设加输入框当前值经**当前**节点逐个探测并各自给出结果，结果只留在页面，选中赢家仍是一次普通的字段编辑——探测绝不改写核心健康检查所用的地址；反过来「这个地址是否所有出口都不通」仍交给节点页的批量测速，不另起测试界面。

节点表的「测速」列永远不是一个裸数字，而是五种状态之一：未测、测试中、超时、错误、已测量。mihomo 对不通的节点回的是延迟 0，若让它落进单元格就成了「0 ms」的谎话；同理，某一行正在测试时也不能继续显示上一次的数字。批量测速开始时把全部成员先置为「测试中」，结束后一起结算，因此结果陆续返回时排序不会跳动。测量值按 < 250 ms / < 400 ms / 更慢分档着色，而所有非测量状态在两个排序方向上都排在测量值之后——降序也不会把「—」顶到最前。控制台测得的读数按节点缓存 30 分钟，过期即丢弃，因为过了这个时长的数字已经不描述该节点。测速预算收敛成一个常量（`MIHOMO_DELAY_TIMEOUT_MS`，5 秒），控制器客户端的默认值与两个控制台接口共用它；接口各自接受按请求覆盖，覆盖值上限 20 秒。

选谁当节点是另一条轴：`proxy.mihomo.groupType` 取 `select`（默认，由控制台的节点选择决定）/ `url-test`（实测延迟最低者胜出）/ `fallback`（第一个可用的成员），配套 `groupInterval`（秒，30..86400，默认 60）与仅 `url-test` 使用的 `groupTolerance`（毫秒，0..5000，默认 50）。这个间隔是**故障检测窗口**而不是显示刷新：失效节点在下一轮测试前仍会继续承载流量（延迟读数也陈旧这么久），因此网关默认 60 秒而不是 mihomo 自身的 300 秒——后者意味着一个刚测完就挂掉的节点最多要等五分钟才被换掉。30 秒下限则避免「每个成员每轮一次真实请求」在大型订阅上变成对测试地址的模板攻击。生成的代理分组沿用同一类型、指向共享的测速 URL 并带上 provider 列表。自动分组刻意不含 `DIRECT` 成员：直连路由实测约 0 ms，`url-test` 会每一轮都选中它而静默绕过隧道，`fallback` 则会在某个节点失败时把全部流量交给它；手动分组保留 `DIRECT`，因为那是人主动选的。改动走配置保存（分组写在生成配置里，需要重启核心——不同于可直接 PATCH 热生效的出站模式）。节点页从代理列表响应里的 `groupType` 读取**运行中**分组的类型，自动分组下禁用手动选择并给出说明，控制台不会给出核心会忽略的点击。三个字段与其他配置一样走白名单与区间钳制，未知值回落到 `select` 与出厂默认。
手动批量测速不是第二条选择路径：它把每个成员在共享测速地址上的最新延迟写进核心，核心在下一次排序（受自身数秒级结果缓存约束，而不是等 `groupInterval`）时按同一容差重新排序；节点失效后跑一次批量测速，就是操作者缩短检测窗口的手段。

控制台还展示**正在运行的核心**实际加载的规则表（Mihomo → 规则，`GET /api/admin/proxy/mihomo/rules`，数据来自控制器的 `GET /rules`）：类型、匹配内容、出站目标都读自核心而不是网关写下的配置，因此被拒绝或丢弃的规则会显形，而不是靠假设。这也让 provider 的边界可核对：`proxy-providers` 只贡献**代理**，订阅文件自带的 `rules:` / `proxy-groups:` 一律不导入——屏幕上那张表就是网关生成的那张。核心未运行时接口回 409 `not-running`，控制台把它渲染成空表加一条本地化的「未运行」说明，绝不弹错误框。需要自己的分流时由操作者自己写：`proxy.mihomo.rules` 是一个**有序**列表（`{ type, payload, target }`），渲染在最后一条 `MATCH,<group>` 之前，先匹配先赢。目标保持符号化——`PROXY` 在渲染时才解析为当前配置的分组名，因此改分组名不会让某条规则悄悄指向一个不存在的名字。类型白名单是刻意收窄的：`DOMAIN`、`DOMAIN-SUFFIX`、`DOMAIN-KEYWORD`、`IP-CIDR`、`IP-CIDR6`、`GEOIP`、`GEOSITE`、`DST-PORT`、`SRC-PORT`、`PROCESS-NAME`、`PROCESS-PATH`。`GEOIP` / `GEOSITE` 依赖显式下载的地理数据库（见下方修正），缺库时保存与启动都会被拒绝；`RULE-SET`（加载时远程拉取）和逻辑规则直接拒收，因为求值不了的规则要么让配置加载失败，要么静默落到下一跳，而静默落空会改变出网路径。带列表分隔符的匹配内容同样丢弃。编辑器（`PUT /api/admin/proxy/mihomo/rules`）写整张列表并让核心按新配置生效，并且与上面那张只读表并存而不是取代它：可编辑的草稿和核心真正加载的内容是两个不同的事实。
订阅自带的规则可以**一次性**导入，接口是 `POST /api/admin/proxy/mihomo/rules/import`（`source: 'subscription' | 'text'`）。导入是一个**草稿**操作：解析订阅文件，把指向订阅自有 `proxy-groups` 的目标一律压平成 `PROXY`，跳过核心无法求值的内容（`RULE-SET`、逻辑规则）并计数，去重后把行返回给控制台，由控制台合并进可编辑列表——既不写盘也不下发给核心，只有操作者保存后才生效。网关不认识的出站目标默认映射为 `PROXY`（控制台提供勾选改为直接丢弃），避免机场自己的分组名变成死目标。刻意不做实时绑定：机场改一次订阅文件就会在控制台显示着另一种状态的同时悄悄改变出网路径，而规则的目标恰恰是这种意外代价最大的地方。
文档本身优先取自核心自己的 provider 缓存（`<workDir>/providers/<id>.yaml`）：那正是运行中配置实际使用的那一份，可离线工作，也能扛住订阅站点 TLS 链被本运行时拒绝的情况——而这恰好就是让联网导入不可用的那种失败（`fetch` 报 `unknown certificate verification error`，而核心早已成功接受同一个地址）。网络只作为兜底，并且控制台会明确告诉你这次用的是哪一种来源，而不是让你猜。
每条规则带一个 `source` 来源标签（`manual`、订阅名、`paste`，以及内置标签 `default` / `preset`）。它只是元数据——不写进 YAML、不参与求值——存在只为一件运维上的事：把来自同一处的规则归到一起，删掉某个订阅时可以按来源筛选后批量清理。导入是两段式的：先出可勾选、可筛选的预览，只有勾中的行才进入草稿；解析很便宜，改出网路径不便宜。规则章节一次只显示两个视图之一——「生效规则」（核心实际加载的）或「规则编辑」（草稿），绝不叠在一起：叠放时操作者判断不出哪些行真正在生效。长列表只在各自限高的容器里滚动，保存按钮固定在卡片底部，对话框本体不加滚动，因为嵌套滚动会藏行，还会让滚轮落到错误的容器上。

> **修正——界面上只叫 Clash。** 早先的版本把界面标成「Mihomo (Clash)」，让两个名字同时出现。这是错的：「mihomo」是核心的发布产物名，不是操作者认得的词，双名标签还让控制台看起来像有两个产品。所有面向操作者的文案——导航项、页面标题、模式选项、状态卡片、每条错误提示，以及写进 `config.json` 的注释——现在一律写 Clash。其余一概不动：配置键仍是 `proxy.mihomo`，`mode: mihomo` 字面量仍是 `mihomo`，管理路由仍是 `/api/admin/proxy/mihomo/*`，二进制仍用上游名，因此下载、查找与 PATH 解析都不受影响。

> **修正——局域网直连默认内置，国内分流是一键预设，地理数据是显式安装。** 规则表不靠操作者手写也有用，且没有任何规则依赖磁盘上不存在的文件：
>
> - `proxy.mihomo.rules` 缺失时 ⇒ 生成的配置带上局域网直连基线（`MIHOMO_LAN_DIRECT_RULES`，`source: 'default'`）：回环、RFC1918、CGNAT、链路本地，以及 IPv6 ULA / 链路本地网段 → `DIRECT`。这个键一旦存在（包括显式的空列表），保存的列表就是权威，基线永不回填，操作者删掉的默认行保持删除。「默认规则」对话框把操作者勾选的行（去重、只进草稿）补回来——这是它们唯一的回来方式。
> - 国内分流（`GEOIP,CN` + `GEOSITE,cn` → `DIRECT`，`MIHOMO_CN_DIRECT_RULES`，`source: 'preset'`）是**一键预设**，绝不是默认。核心规则作用于混合端口的全部客户端——包括 ADR-0018 中 `egress` 为 `proxy` 的转发代理行——因此一条默认的国内直连会让被操作者刻意走出口的国内厂商主机悄悄改走直连。预设对话框把这一后果写出来，而不是藏起来。
> - `GEOIP` / `GEOSITE` 在白名单里，但地理数据库（`geoip.metadb`、`GeoSite.dat`，共数十 MB）是向核心工作目录的**显式下载**（`POST /api/admin/proxy/mihomo/geo`，NDJSON 进度，与二进制同一个 MetaCubeX release 源，64 MB 上限；已有的非空文件保留，部分失败后重试只补缺的那个）。mihomo 自己会在解析需要它们的配置时下载这两个文件——而下载失败（离线机器、GitHub 被拦）会让核心**致命退出**，把网关自己的出网路径一起带走。因此两侧边界都在文件缺失时拒收带 geo 规则的列表：规则保存在落盘**之前**回 400 `geo-missing`（先写盘再失败会让配置和进程在之后每次启动时都对不上），sidecar 启动在 spawn 之前返回 `geo-missing` 码。生成的配置关闭 `geo-auto-update`；装好的文件离线使用、永不重复拉取。预设对话框先读 `GET /api/admin/proxy/mihomo/geo`，在行进草稿之前完成下载，代价以进度条呈现，而不是一次失败的保存。
> - 导入器把 `GEOIP` / `GEOSITE` 当作普通白名单类型（渲染时归一大小写：GEOIP 大写、GEOSITE 小写）；`RULE-SET`（加载时远程拉取）与逻辑规则既不在白名单也不在导入器里，按跳过计数。
> - 两组预设由后端提供（`GET /api/admin/proxy/mihomo/rules/presets`），与全新配置的种子读同一份声明；控制台侧再抄一份就是种子行的漂移双胞胎。

> **修正——测通有两条路径，不是一条。** 核心的 delay 接口回答「当前节点能否把这个 URL 拉回来」，回答不了「这台机器裸连通不通」；只有一个结果时，操作者无法把节点/订阅的故障和本机网络的故障分开。因此 `POST /api/admin/proxy/mihomo/test-url` 增加 `mode: 'tunnel' | 'machine'`（缺省 `tunnel`，即历史行为；任何其它值都是 400，绝不悄悄回落）。本机路径回答的是「这台机器自己的出网会怎么处理这个 URL」：系统代理启用时就走系统代理（`readOsProxyEndpoint`——WinINET 的 `ProxyEnable`+`ProxyServer`、macOS 当前启用的服务、或 GNOME 手动模式），并遵循该代理的绕过列表（`osProxyBypasses`：回环永远直连、`<local>`、WinINET 通配、CIDR、后缀域名、精确主机）；没有系统代理时裸直连。它不需要核心在跑。传输是裸 `net`/`tls` 写出的 HTTP/1.1（直连用 origin-form；经代理用 absolute-form，或 CONNECT + TLS，userinfo 转 `Proxy-Authorization`），之所以不用现成 HTTP 客户端，是因为在本运行时上 `fetch` **和** `node:http`/`node:https` 都会读环境变量里的 `HTTP_PROXY` / `HTTPS_PROXY`，而裸 socket 什么都不读（实测：死掉的环境代理会同时拦下 `fetch`、`fetch(url, { proxy: '' })` 与 node 的 HTTP 客户端），用客户端栈回答的就成了「命令行环境说什么」而不是「系统配置做什么」。环境代理被刻意忽略——它只是启动环境的产物。PAC（`AutoConfigURL`）在这里无法求值，回落为直连。响应带上 `via: 'direct' | 'system-proxy'`，走代理时还带实际使用的 `host:port`。控制台在测通页顶部放一个两态开关（经代理内核节点 / 本机网络），结果按 (URL, 路径) 分开存，切换不丢另一侧的答案。刻意没有第三个「经代理内核的 DIRECT 出站」模式，也不以系统代理归属设门：本机路径在任何状态下都回答一个有意义的问题。当全局代理持有系统代理时，本机路径必然与节点路径重合——页面用一条琥珀色说明点破，让这一对结果读作「整机全链路对照」，而不是与节点无关的基线。

> **修正——页面叫「Clash面板」，核心仍叫「Clash 核心」。** 导航项、面包屑与页内子导航标签由「Clash 核心」改为「Clash面板」。旧名只点出一个部件，而这一页装着核心启停、订阅、节点、规则、连通性五块，且在开发语境里容易被读成网关自身的 core。不选「控制台」：它在本项目里指整个网关管理界面（登录、访问控制、所有页面都在其内），在代码语境里又指终端，Clash 生态里的「控制台」还是 yacd / metacubexd 那类实时流量看板，与这一页的表单形态不符；不选「管理」：上级分组已叫「代理管理」，叠词且语义偏空。「面板」具体，又不抢这两个词。三层语义就此定死：**控制台**＝整个网关界面，**Clash面板**＝其中一个页面，**Clash 核心**＝被管理的进程。因此状态卡片、每条错误提示以及写进 `config.json` 的注释仍称运行中的进程为「Clash 核心」。i18n 键名、`/proxy/clash` 路由、`proxy.mihomo` 配置键与二进制名一律不动。

> **修正——全局代理集中到一个页面，且只有一个 OCR 目标。** 代理内核面板不再提供「设为系统代理」：指派 OS 指针属于「代理」分组下专用的「全局代理」页面（`/proxy/global`，位于分组第一项），且指针只指向入站转发代理（见 ADR-0018 修订——单一快照槽、旧快照清理；退出动作以 2026-12 清空修正为准，见下）。全局代理使用 OS 系统代理作为接入方式。出站核心的混合端口永不作为系统代理或 PAC 目标，因此机器上其他遵循 OS 代理的应用仍从入站规则表进入，并按其规则走出站代理。该操作即时生效，刻意排除在任何页签的配置保存之外；启用以入站代理已启用且正在运行为前提。其余表面只保留状态——入站卡片及其设置向导、代理内核面板、出站页显示状态、绕过 / 环境变量文案与清空动作，并各自链到全局代理页（`/proxy/global`）。
> **修正（2026-12）——全局代理的退出动作是清空 OS 代理，绝不回放快照。**原来的还原动作把 OCR 之前的快照逐字写回，而回放有两个快照自身看不到的失效模式：被恢复的代理可能早已不在运行（运营者要求 OCR 放手后，OS 仍指向死端口）；且在 `stale` 状态下，它会把 OS 当前指向的任何值覆盖掉——包括 OCR 归属失效后其他应用刚重新写入的代理。因此退出动作（`disable`、控制台的清空按钮、启用 TUN 前的系统代理移交——移交的时机已由 ADR-0018 修订 11 改为捕获确认开启之后）改为直接清空 OS 代理——关闭代理、抹掉各字段，并连同归属期内出现的 PAC 一并移除——快照只在清空成功后才删除，失败可原动作重试。机器退出全局代理后永远处于直连状态。快照的其余角色不变：唯一的 OCR 前记录（归属期内绝不重读，仅在状态载荷中作参考）、崩溃检测的 `stale` 标记、以及退役 Clash 的启动期恢复——该路径仍然「还原」，因为被困在已封口混合端口上的机器应回到真实的 Clash 前状态。无快照即无操作的底线不变：没有快照，全局代理就不曾持有指针，绝不会误关一个不是 OCR 设置的代理（2026-12-27 起被取代：退出现在同样会清空其他应用设置的代理——见下文「退出不问代理是谁设的」修正）。实际损失按构造就很小——本生态中的代理应用会在启动时重写自己的系统代理——且 OCR 前记录留在磁盘上以备手动恢复。控制台词汇随行为走：动作在各处命名为清空（`sysClearBtn` / `sysClearBar*` / `gpModeTunErrClear`），TUN 前置错误码为 `system-proxy-clear-failed`（自 2026-12-27 起不再是前置条件——清空在捕获开启之后执行，见 ADR-0018 修订 11）。
> **修正（2026-12）——退出路径合并为唯一入口 `/api/admin/proxy/global/exit`。** 原先分开的 `disable` 与 `reset` 端点合并为单个 `POST /api/admin/proxy/global/exit`，接受 `{ deep?: boolean }`。普通退出保留上文的快照门控语义（停止 TUN 捕获、清空 OCR 持有的 OS 代理、无快照即无操作；快照门控已于 2026-12-27 取消——见下一条修正）。`deep: true` 是面向 Windows 代理设置的显式操作者重置：移除用户/系统级 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `FTP_PROXY` / `NO_PROXY` 环境变量、WinINET 系统代理与 WinHTTP 代理——包括 OCR 从未写入的值——在其他平台上以 `unsupported-platform` 拒绝。深度清理排在快照退出之前执行，使其 WinINET 探测仍能看到并报告即将清除的代理；仅当请求带 `deep` 时响应才携带 `cleanup: { cleared, skipped, failed }`。控制台页头只暴露一个收尾动作：OCR 持有捕获时是危险样式的「清空代理」按钮，确认弹框在 Windows 上附带深度清理复选框（默认不勾）；无捕获且为 Windows 时变为行业惯例的「重置代理设置」走普通确认；无捕获且非 Windows 时不显示按钮。控制台词汇按行业惯例统一为 `gpExit*` / `gpCleanup*` 键（退出即「清空代理」，空闲重置即「重置代理设置」）。此处的「重置」指把 OS/环境变量代理配置重置为直连，绝不回放 OCR 前的快照。

> **修正（2026-12-27）——深清理跨平台，且最多请求一次提权。** 上面的清空修正把 `deep: true` 限定在 Windows，其他平台一律以 `unsupported-platform` 拒绝。深清理现在在 win32、darwin、linux 上都可用（400 只保留给这三个之外的平台），并按各平台自己的层次执行：环境变量里的 `HTTP(S)_PROXY` 类变量（Windows 用户级 + 机器级、macOS launchd 用户环境、Linux systemd 用户环境），以及 Windows 的 WinINET/WinHTTP、macOS 各服务的 `networksetup`、Linux 的 GNOME `gsettings`。各平台所需的特权每次运行最多请求一次，且只在确有设置需要时才问——授权、脚本常量与读回规则见 ADR-0065 的 2026-12-27 深清理修正。响应的 `cleanup` 新增 `elevation: 'none' | 'granted' | 'declined' | 'unavailable'` 与 `manual`（完成剩余事项的可复制命令，干净的机器上为空）；控制台的深度清理复选框（仍默认不勾）与空闲时的「重置代理设置」按钮现在在每个受支持主机上都提供，不再限于 Windows。

> **修正（2026-12-27）——退出不问代理是谁设的。** 上面的清空修正保留了一道闸门——「没有快照，全局代理就不曾持有指针」，于是退出是空操作——而这道闸门恰好在它为之设计的那一种情形下让操作者失望：另一个应用（Clash Verge、企业代理客户端）设置了 OS 代理，控制台读作 `external`，「清空代理」却无处可按。同样，启用 TUN 只清空 OCR 自己写过的指针，把那个代理留在了 TUN 捕获旁边（ADR-0018 修订 11）。OS 代理指针是**全机唯一**的资源，这里的切换与退出必须盖过最后一个写入者，无论它是谁：
>
> - `disable`——普通的 `/exit` 与控制台的清空动作——清空当前存在的代理，不问归属。只有在什么都没设置**且**没有快照时才是空操作，因为那时无可写。OS 读取失败且没有快照时同样不写（去清一个本进程读不到的键只是瞎猜）；状态报告 `unreadable`。有快照时清空照常执行，失败时快照照常保留，与此前完全一致。
> - 控制台在 `external` 状态下也能到达「清空代理」。确认框说明该代理由其他应用设置，OCR 只是从 OS 设置中清除它、不会改动那个应用（它可能再次设置），成功提示说系统代理已清除（`gpClearExternal*`），而不是说退出了某种捕获模式。
> - 测试绝不把操作者的真实设置交给退出动作：Windows 把 WinINET 键重定向到一次性键，macOS 与 GNOME 经注入的执行器应答（`setMacExecForTests`、`setGnomeExecForTests`），TUN 控制器的移交由 `setTunSystemProxyTakeoverForTests` 应答。
> - 回归面：`backend/tests/proxy/global-proxy-hardening.test.ts`（各平台上清空外部代理、什么都没设时什么都不写、清空失败时保留快照）、`backend/tests/proxy/global-proxy-route.test.ts`（普通退出与真实键隔离）。


> **修正——混合端口封口。** 生成的 mihomo 配置携带由持久化 `controllerSecret` 派生的 `authentication` 条目（`ocr:` 加带固定域分隔符的密钥 SHA-256 摘要），使回环混合端口拒绝未携带凭据的 HTTP 与 CONNECT 客户端。网关拨号用同一个辅助函数拼出带凭据的 URL——出站代理、不依赖控制器的节点探测与走节点路由的 Geo 同步——而展示给操作者的脱敏 origin 仍不含 userinfo。密钥仍只生成一次并持久化在 `proxy.mihomo.controllerSecret`，不引入新的存储凭据。惰性生成密钥后 sidecar 会刷新运行时配置快照，确保任何请求路由之前拨号就带上了凭据。这封住了已退役的系统代理目标与 PAC 曾公开的混合端口直连入口：所有外部客户端都从入站代理进入，由规则表决定拦截与出口。

> **修正——地理数据按操作者的指令同步，走操作者选定的路径。** 安装是显式的，更新同样是：两个数据库绝不自行重拉（`geo-auto-update` 保持关闭）；已安装的一对文件超过 `MIHOMO_GEO_STALE_DAYS`（30 天）后，`GET /api/admin/proxy/mihomo/geo` 报 `stale`，控制台显示「建议同步」徽标——只是提醒，永不阻止启动，数据陈旧的核心照常能起。基本设置新增 Geo 卡片（文件、大小、更新时间、陈旧徽标、一个同步按钮、本机/节点路径切换），下载不再只能作为国内预设的副作用触达。
>
> `POST /api/admin/proxy/mihomo/geo` 接受 `route: 'machine' | 'node'`（缺省 `machine`；其它任何值都是 400，绝不悄悄回落）与 `refresh: boolean`。本机路径是默认，因为它总能作答：系统代理启用时就走系统代理（与测通本机路径同一对 `readOsProxyEndpoint` + `osProxyBypasses`，按 URL 逐一判断，重定向到 `objects.githubusercontent.com` 时按它自己的主机判断绕过），否则直连——核心没跑也能用。节点路径走混合端口，因此只要真的会发生下载就要求核心**正在运行**（`getMihomoStatus`，而不是仅凭配置了控制器）；核心没跑时路由在发出任何下载请求之前就返回 `not-running`。有一个取舍直说而不藏：本运行时上的直连下载仍然会遵循环境变量里的 `HTTP_PROXY` / `HTTPS_PROXY`，与本进程里其它 `fetch` 完全一致。系统代理才是这条路径的定义，环境变量只是启动残留。
>
> 「同步」意味着**替换**：`refresh: true` 时即使文件已在也重下两个文件，各自先写临时文件再改名覆盖，刷新失败保留可用的旧文件——操作者的同步绝不拿可用的数据库换一个坏的。不带 `refresh` 时，已存在的非空文件被跳过；这正是国内预设走的方式（只补缺的，不重拉已有的）。

> **修正——下载中断可以续传，字节要被校验。** 两处下载都是从 GitHub 拉数十 MB，而这条链路上中途 503、连接重置是常态；从前失败即整段作废：下一次点击从零重拉，发起它的那个控制台页签还在后台继续下载，因为没有任何东西观察到操作者已经离开。规则还各写各的——二进制用 `.download` 暂存且完全不校验，地理数据库只有上限与改名。
>
> `proxy/asset-download.ts`（`assetPartPaths`、`downloadAssetToFile`、`cleanupAssetPart`、`withAssetLock`、`parseAssetDigest`、`AssetSidecar`）把一个资源的传输收在一处，规则只说一遍。暂存文件是 `<target>.part`，旁边的 sidecar `<target>.part.json` 记 `{ url, etag, lastModified, sha256?, size, savedAt }`——分段与让它得以安全续传的验证符同行，绝不单独留下其一。只有在 sidecar 未超过分段保留期（24 小时）、指向同一个 URL、且至少带一个响应原样回送的实体验证符时，才发出 `Range: bytes=<size>-`；刻意不用 `If-Range`，比较在代码里明写。206 的 `Content-Range` 总长与记录值不符 ⇒ 分段作废、从零重来；总数一致的 416 是主机在说「你已经有了」⇒ 从磁盘重走校验。字节进度按 `size + written` 计，续传条从操作者离开的位置开始走。
>
> 校验锚在发布方，绝不是拿同一份响应自证一致。mihomo 的 release API 为了定版本本来就要回资源清单，每项自带 `digest`，因此校验二进制不多花一次请求；meta-rules-dat 在数据库旁边发布 `geoip.metadb.sha256sum`，地理侧尽力取那个同目录兄弟文件。主机不给摘要时退化为实体验证符，绝不停下下载；摘要对不上时分段销毁并回 `checksum-failed`——重试救不了，所以控制台说出是哪个文件、什么原因，而不是一句「安装失败」。
>
> 失败保留分段，因为下一次点击会接着传。例外——超出体积上限、写盘失败、校验不符、sidecar 过期或不匹配、显式重新同步、以及一个字节都没落盘的取消——各自删除分段，坏分段绝不让调用方陷入死循环；下载校验都过却解不开包的资源由调用方同样销毁。`installMihomoBinary` 因此先写入校验通过的压缩字节，再在 `withAssetLock(<part>)` **之内**解包，两段一起串行：从前两个页签会交错写同一个目标，并把撕坏的文件改名就位。
>
> 取消是穿透的，而且是**显式**的。`signal` 沿 `api.installMihomo` / `api.downloadMihomoGeo` → NDJSON 路由 → `installMihomoBinary` / `downloadMihomoGeoAssets` → `downloadAssetToFile`。做不到的是察觉操作者离开：在 Bun 1.3.14 加 Fastify 5 上实测，客户端丢下一个被 hijack 的 NDJSON 响应不管怎么表现——不关 socket、reader 被后台页签冻住、只隐藏不卸载——请求、响应、socket 三者的 `close` 在响应自然结束之前一个都不会触发，排在已接受但没人读的 body 后面的 `write()` 回调同样永不执行。于是只被隐藏的页签留下一段下载在无人接收地继续跑，下一次点击也接不上它的位。路由把在途的 controller 记在按传输 id 命名的登记表里（`liveTransfers`，键为 `core`、`geo:machine`、`geo:node`，传输开始登记、handler 结束销账），并暴露 `POST /api/admin/proxy/mihomo/transfers/cancel { transferId }`：一次调用只 abort 那一个传输，传输不在跑就回 `cancelled: false`——键写错或者早已过期，是无操作，不是报错。ProxyClashPage 在操作者按取消、以及页面卸载时调用它，卸载那一次带 `keepalive: true`，因为后台页签的 reader 会被冻结，页面自己的流 promise 就不是可靠的离开信号。同一条路径上的第二次点击会先等这次 cancel 被确认、再交出新 signal——等待是有上限的，确认悬住只是让同一个资源锁短暂重叠，不至于把按钮卡死；卸载那一次是发了就不管，因为组件已经不在了。`raw.on('close')` 保留，作为真会上报断开运行的兜底：它必须跳过正常结束（`writableEnded`——干净的 `raw.end()` 同样触发 `close`），并且带原因 abort。
>
> 停下来的字节必须活下来，否则续传就是假话。传输被中途切断时写盘队列是 flush（`end()`）而不是丢弃：实测带着缓冲字节 destroy 一个写流，只留下 0 字节的 `.part`，取消后重新点击反而整段重拉。一个字节都没落盘的分段不留 sidecar——孤零零的验证符会让从零重来看起来像续传。

> 取消是**结果**，不是失败，而且只属于一个传输。每个 `abort()` 都带原因：路由以 `client disconnected` abort，页面说出自己的原因（`<transferId> download cancelled by the operator`、`page closed during the <transferId> download`）；每个传输在模块级注册表里各占一个条目（`lib/transferStore`），所以点 Geo 同步再也打不断正在跑的核心安装。不带原因的 `abort()` 正是那句引擎原文 "signal is aborted without reason" 被包成笼统"操作失败"的来源。两条 abort 路径都回 `download-aborted`，控制台按"传输已中断、下次点击接着传"渲染；路由的 catch 把 `signal.aborted` 映射到同一个 code 而不是 `install-failed`；流 promise 以 abort 拒绝时什么都不弹。
>
> 新代码沿用既有结果形状：`download-incomplete`、`download-aborted`、`checksum-failed`（两条路径同一个码——字节栽在同一条检验上），安装结果另加 `resumedFrom` / `verified`。
>
> **保留的前提是「还有下一次重试」，所以分段不能活得比这个理由更久。** `PART_TTL_MS` 只决定一段已存前缀还能不能拼进新的尝试；而一个再也不会被下载的资源留下的分段，从前没有任何东西回收，它也**没有 registry 行可以删**。于是中断的传输会永远躺在 `models/<owner>/<repo>/` 或 `engines/downloads/` 里。`backend/src/local/part-sweep.ts` 补上这一半：`sweepAbandonedParts` 在启动时与每小时各走一遍两个暂存根，把 mtime 超过 `ABANDONED_PART_AGE_MS`（7 天）的 `.part` 连同 sidecar 经 `cleanupAssetPart` 回收。判据是**时间而不是锁**：`withAssetLock` 的键各调用方不同，锁探测对其中至少一个是错的；而超过窗口的分段不可能是进行中的传输，写流每写一块都会更新 mtime。窗口刻意**长于**续传 TTL：回收一段重试本来还能用的前缀就是一次无声的几十 GB 重下，所以清扫只删续传路径本来就已经拒绝的分段。暂存字节数以 `partialBytes` 出现在 models 与 engines 的读接口上，模型卡片渲染在「占用磁盘」旁边。

`.download` 作为**传输暂存名**退役：再没有东西往它里面下载，地理路径直接把校验过的 `.part` 改名就位，数据库因此不再回读进内存。它在另一处换了含义继续存在——安装路径把**解开后**的可执行文件写到那里再做最后一次改名，因为那些字节与 `.part` 里装的压缩包本就不是同一样东西。地理路径旧文里「各自先写临时文件再改名覆盖」的说法由这句替换：`refresh: true` 依然不会拿可用的数据库换一个坏的。

> **修订——控制台关闭后的模型下载归网关侧任务。** 关闭或刷新控制台页签不得中断几十 GB 的模型下载。本地模型下载路由（`backend/src/routes/local-models.ts`）保留 `liveTransfers` 登记表用于显式取消，但 `startEngineTransfer` 现在只把 `raw.on('close')` 当作进度流脱钩：浏览器离开后服务端任务继续拉取、校验并登记模型。同一 transfer id 的第二次请求会取代旧尝试（`abort` 原因 `superseded by a new transfer`），避免两次尝试写同一个 `.part`；新尝试按 ADR-0022 规则用 `Range` 续传。因此 `frontend/src/lib/transferStore.ts` 不再在 `pagehide` 发 `cancelLocalTransfer`，只有操作者的取消按钮能停止传输。`backend/src/local/model-store.ts` 增加重试守护：瞬时 `download-failed` / `download-incomplete` 最多重试 8 次（2s→20s 指数退避），每次都续传保留的 `.part`/sidecar；校验失败、超限、写盘失败和显式 abort 永不重试。代理/mihomo 传输保持原有页面卸载取消契约。

> **修订——刷新后的控制台会重新挂接网关侧下载。** 进度流可脱钩后，页面刷新会让任务继续跑但进度条消失。`startEngineTransfer` 现在为每个传输保留最近一次 `stage`/`download-start`/`progress` 数值，并缓存 10 秒内的结束结果；新增 `GET /api/admin/local-models/engines/transfers` 返回 `{ transfers, finished }`。`frontend/src/lib/transferStore.ts` 在存在订阅者时轮询该快照，为页面没有本地流的任务重建进度条目（本地流优先）。重新挂接的条目不提供暂停/继续（那需要原请求闭包），只提供取消，取消会直接调用网关取消接口。重新显示进度条绝不会发起第二次下载。

> **修订——切换镜像仍可续传带 sha256 的分段。** 修改 Hugging Face 端点会改变下载 URL，过去 sidecar 的 URL 校验会失败并删除暂存 `.part`，几十 GB 只能从零重下。`readableSidecar` 现在在 sidecar 与调用方都钉住同一个 `sha256` 时接受不同 URL（字节按内容寻址，任何提供该摘要的镜像都有相同的尾部）；没有钉住摘要时不同 URL 仍从零重下。续传源与记录 sidecar 的来源不一致时，`downloadAssetToFile` 不发送 `If-Range`（外来源的验证符只会换来 200 并丢掉前缀），改由下载完成后的 sha256 校验兜住任何错误拼接。同 URL 重试行为不变。

> **补充——请求配方查找覆盖所有目录引擎。** 下载条是全局的，而市场的 `catalog` 状态只保存当前显示的引擎表（非模型目录标签页默认取第一个目录引擎，如 strata）。未保存配方的重新挂接 Qwen 下载因此匹配不到模型，只能显示取消按钮。控制台现在会扫描每个目录引擎的表（带缓存与短失败退避）来补全模型配方，所以无论打开哪个标签页或引擎，暂停/继续都会出现。

> **修订——代理内核面板并入出站代理页，位于模式选择下方。** `/proxy/clash` 不再作为独立页面存在：原代理内核页面改为 `frontend/src/pages/proxy/MihomoPanel.tsx`（`MihomoPanel`）组件，自带 `proxy.mihomo` 草稿、脏状态键与合并写入保存（仍只拥有共享 `proxy:` 段中的 `mihomo` 切片，因此仍可独立维护与测试）。`EgressPage` 是一张撑满页面的卡片：顶部一行工具栏放独立的总开关与模式选择器（`手动代理 URL` / `内置代理内核`），两者切换后以合并写入方式立即保存（手动代理的保存按钮位于下方 URL 表单内，只有输入的 URL 是草稿）；所选模式决定下方渲染哪块面板——`manual` 显示 URL 表单，`mihomo` 则在同一张卡片内嵌 `MihomoPanel` 并撑满剩余高度，面板内部布局保持不变。可见性跟随所选模式，核心生命周期仍独立于出站模式（如前所述）。生效的模式通过 `mode` 属性下传，使状态轮询与自启动默认值跟随屏幕上的选择器，而不是过时的配置快照。不再有第二层页签：顶部一个模式选择，下方一个面板。`/proxy/clash`、`/proxy-clash`、`/proxy-mihomo` 与 `/proxy/mihomo` 均重定向到 `/proxy/egress/mihomo/dashboard`，旧拼写 `/proxy/egress/clash/<section>` 规范化到 `/proxy/egress/mihomo/<section>`；代理导航分组只保留「出站代理」一项。此前把代理内核面板描述为独立页面或第二页签的说法由本条取代。

> **修订——生成的配置默认使用防泄漏 DNS（2026-12-19）。** TUN 与非 TUN 配置现在都渲染 DNS 段，由 `proxy.mihomo.dns`（`{ viaProxy, nameservers }`，清洗后默认 `viaProxy: true` 与加密解析器 `https://1.1.1.1/dns-query`、`https://8.8.8.8/dns-query`）驱动。解析器条目只接受 IP 字面量（裸 IP，或主机为 IP 的 udp/tcp/tls/https/quic URL）或 `system`；域名解析器与 `#proxy` 片段被拒绝——解析域名解析器本身就需要先做一次明文查询。条目去重并设上限；空列表或全部无效时恢复默认值，保存永远不会抹掉防泄漏保护。`viaProxy` 开启时，渲染器为每条加密条目追加出口片段——存在 TUN 上游代理时用上游出口，否则用生成的分组——取代旧的硬编码 `nameserver: ['system']`；关闭时直连解析器（操作者的显式选择）。`proxy-server-nameserver` 仍为 `system`，只用于引导解析代理节点域名；TUN 手动代理主机名同样通过 `nameserver-policy` 映射到 `system`，LAN/localhost 名称（`+.lan`、`+.local`、`localhost`、`+.localhost`）作为 fake-ip 豁免继续走 `system`。TUN 保留 fake-ip 与 DNS 劫持；非 TUN 渲染相同的上游与策略集合但不启用 fake-ip，且保持 `ipv6: false`。代理内核面板的基本设置页新增 DNS 卡片暴露这两个字段；全新安装模板自带该段，schema v20 升级时在 `dns` 键缺失的情况下写入默认值（已存在或只写了一半的操作者配置绝不覆盖），运行时清洗器继续作为手改文件的兜底。明说的限制：Global Proxy 的系统代理模式下，系统在流量到达核心前就完成了 DNS 解析——只有 TUN 捕获能拦截这些查询。

> **修订——DIRECT 出站的域名在两种模式下都走系统解析器（2026-12-27）。** 上面的 DNS 段让 `nameserver` 成了核心**唯一**的解析器。它的条目按设计经由出站分组拨号，而分组是 `select`：当它停在 `DIRECT` 上，或选中的节点不可达时，加密上游就从本地网络直连出去——而 1.1.1.1 与 8.8.8.8 在本地网络通常被封锁——于是核心根本解析不出任何名字。这在系统代理模式下看不见（系统在流量到达核心前就完成了 DNS 解析），在 TUN 之下却是致命的：核心就是全机的解析器，每个连接的真实解析都失败，连网关自己的密封出口 `ocr-direct` 也包括在内，也就是整机断网；订阅拉取（`dial DIRECT mihomo → <订阅主机>`）同样失败。现在两种配置都在 `nameserver` 之外渲染 `direct-nameserver: [system]`。凡是 DIRECT 拨号的域名都在系统解析器上解析——与网关在没有 TUN 时自己的直连解析完全一致——在每种模式下、不论 `viaProxy` 如何都如此；直连连接本来就是在本地网络上明文的，这不会泄露任何连接本身没有泄露的东西。防泄漏保护在它适用的地方不变：走代理的域名仍然永不在本地解析（由节点远端解析），`nameserver` 原样未动。有了它，加密上游失效在 TUN 下的退化方式与没有 TUN 时完全一致——只有需要代理的目标会失败——这也是启用 TUN 时**不**设“DNS 必须可用”前置门禁的原因（ADR-0065，同日修订）。没有任何 TUN 规则解析 IP（端口、入站类型、`no-resolve` 的 CIDR），所以 TUN 下 `nameserver` 只服务于 fake-ip 豁免名。已对固定版本的核心做过隔离验证：上游失效时临时核心 5 秒后返回 502，加上 `direct-nameserver` 后 35 ms 返回 200（`proxy/mihomo-config.test.ts` 固定了两种配置块）。

> **修订——带时限 debug 租约的 DNS 解析日志来源（2026-12-19）。** 代理内核面板新增独立的「DNS解析」小节（`/proxy/egress/mihomo/dns`，导航项「DNS解析」），把原在基本设置中的防泄漏 DNS 设置卡片与下方的解析日志卡片合在一起；日志小节只保留核心日志，不再放来源切换。DNS 行只在 debug 级别输出，因此打开 DNS 小节会通过 `PATCH /configs { "log-level": "debug" }` 提升**运行中**核心的日志级别——仅运行时生效，绝不写回生成配置——并由 `POST /api/admin/proxy/mihomo/dns-logs/capture { active: true|false }` 持有 10 秒租约（`mihomo-dns-capture.ts`）。每次 `GET /api/admin/proxy/mihomo/dns-logs?after=` 轮询都会续期；离开该 DNS 小节、控制台清理时发 `active: false`、租约到期、以及任何 sidecar 启动/停止/重启/退出都会重置租约并恢复 `log-level: warning`（sidecar 生命周期只做本地重置，不调用控制器；重启后的核心按配置的 `warning` 启动）。采集只对在本网关拉起并接通管道的核心有意义；被接管的核心显示接管空态提示且不会激活。
>
> DNS 行从管道输出的 logrus 文本（`time=... level=... msg=...`）解析进独立的 1000 行纯内存环（`MIHOMO_DNS_LOG_RING_CAPACITY`，`{ id, ts, level, text }`），匹配 mihomo 的 `[DNS]`、`[DNS Server]` 与 `DNS [` 消息。非 DNS 的 debug 行整条丢弃，DNS debug 行也绝不进入核心日志环，因此提升 debug 不会挤掉进程遗言；非 debug 的 DNS 行同时进入两个环。`GET` 以与核心日志环相同的 `after` 游标契约返回 `{ lines, reset, active, expiresAt }`，`DELETE /api/admin/proxy/mihomo/dns-logs` 只清空 DNS 环。开始一次捕获会话会清空该环，结束捕获（显式停止或租约到期）或任何 sidecar 生命周期重置也会再次清空：DNS 日志只归属于当前捕获会话，不作为持久档案保留。`POST .../capture` 在没有运行核心时回 409 `not-running`，控制器 PATCH 失败时经 `controllerFailure` 回 502。控制台按镜像容量限制本地合并后的 DNS 副本，并像核心日志面板一样跟随尾部滚动。

> **修订——spawn 路径校验控制器身份（2026-12-19）。** 就绪探测拨的是回环端口，任何以控制器密钥应答 `/version` 的监听者都能满足它——两个共享密钥的 OCR 实例（书集间复制的配置）或任何已占端口的核心，会在我们刚 spawn 的子进程死于绑定拒绝时替它应答，启动于是为一个从未绑定成功的核心报告成功。ready 分支现在执行与启动自愈路径相同的身份规则（记录的 pid 必须真实持有端口）：控制器端口上的监听者 pid 必须是刚 spawn 的子进程（`pidByPort` 接缝，尽力而为——查询返回 null 时容忍，可解析的陌生持有者以 `port-in-use` 判失败、同时点名两个 pid，并连同标记 reap 掉误生的子进程）。spawn 前的收养路径不变：收养已在应答的健康核心是有意的 ADR-0022 语义。

> **修订——DNS 解析测试对话框与 IP 归属地信息（2026-12-19）。** DNS 小节的解析日志卡片标题行右侧新增「测试解析」按钮（核心未运行时禁用并用提示文案标明），点击打开对话框，域名输入框默认填入 `www.google.com`（`DEFAULT_DNS_TEST_DOMAIN`）；点击「解析」或回车提交 `POST /api/admin/proxy/mihomo/dns-query { name, type, lang }`。路由先校验域名（`DNS_QUERY_NAME_RE`，去除末尾点并转小写）且只接受 `A` / `AAAA`（默认 `A`），否则回 400；没有控制器客户端或核心未运行时在调用控制器之前回 409 `not-running`，控制器失败经 `controllerFailure` 映射为 502。查询调用运行中核心的 `GET /dns/query?name=&type=`——与生成配置相同的解析器与代理路由路径——返回 `{ status: 'ok', name, type, rcode, answers[] }`，每条记录为 `{ name, type, ttl, data, geo }`（数字 RR 类型映射为 A / AAAA / CNAME 等名称）。`rcode !== 0`（如 NXDOMAIN）仍是携带 DNS 状态的 200 成功响应而非 HTTP 错误，让控制台能点出失败原因。控制器 500 若报告解析器超时（`context deadline exceeded` / `i/o timeout`）映射为 504 `dns-timeout`，`DNS section is disabled` 映射为 502 `dns-disabled`，均由控制台本地化显示；其它控制器失败继续走 `controllerFailure`。
>
> 对每条 `A` / `AAAA` 记录，路由通过 `egress-proxy/ip-geo.ts`（`lookupIpGeo`，免密钥 `https://ipwho.is/<ip>?lang=<lang>`）附上尽力而为的归属地信息；控制台语言按 ipwho.is 支持集合映射，不支持的语言回落英语，`lang` 放在请求体中传入。查询绑定到核心的节点路由（`geoFetchFor('node', …)`），因此在该公开端点只能经出站代理访问的机器上也能用；超时 5 秒，任何失败都返回 `geo: null`——归属地查询失败绝不掩盖已解析出的地址。非 IP 记录 `geo: null` 且不发起归属地请求。对话框展示每条记录的类型徽标、值与 TTL，IP 记录另显示国家 / 地区 / 城市与组织/ISP + ASN，`geo` 为 null 时显示本地化的「归属信息不可用」提示。查询结束后控制台刷新解析日志，使本次解析出现在日志卡片中（捕获激活时）；离开 DNS 小节会关闭该对话框（控制器生命周期长于页签）。

> **修订——界面改称「代理内核」，路由使用 `mihomo`（2026-12-19）。** 面向操作者的产品名由「Clash」改为**代理内核**：导航项、页面标题、模式选项（「内置代理内核」）、状态卡片、错误提示、后端诊断文案、生成的 `config.json` 注释、控制台路由与组件文件统一改名。原因是合规：「Clash」不是网关分发方的产品名，内置核心是 mihomo（前 Clash.Meta），而 `mihomo` 是代码、配置键与二进制的内部词汇。「Clash」只保留在两类位置：格式名称（Clash 规则、Clash 代理定义 / YAML）与持久化的历史标识（`proxy.mihomo`、`mode: mihomo`、`/api/admin/proxy/mihomo/*`、二进制名、退役系统代理的 `owner: 'clash'` 标记及其启动恢复）。本条取代此前「界面上只叫 Clash」与「页面叫 Clash面板，核心仍叫 Clash 核心」两条修正；三层语义不变：**代理内核**指被管理的整套表面，**代理内核面板**指出站模式选择下方的那一页（`/proxy/egress/mihomo/<section>`）。组件位于 `frontend/src/pages/proxy/MihomoPanel.tsx` 与 `frontend/src/pages/proxy/mihomo/`（控制器 `useMihomoPanelController`）；旧地址 `/proxy/egress/clash/<section>` 解析后重定向到 `mihomo` 拼写，`/proxy/clash`、`/proxy-clash`、`/proxy-mihomo`、`/proxy/mihomo` 重定向到 `/proxy/egress/mihomo/dashboard`。i18n 键、配置键与管理路由均未移动；sidecar 日志前缀改为 `[Mihomo]`，错误文案改称「代理内核」。

> **修订——经当前节点的 IP 纯度测试（2026-12-19）。** 代理内核面板的「节点选择」页（`/proxy/egress/mihomo/nodes`）卡片头部在「全部测速」旁提供「IP纯度」次级按钮，点击打开对话框（组件 `IpPurityDialog`）检测当前选中的节点，不再单独占用导航项，也不内嵌到「端点测通」页。点击检测调用 `POST /api/admin/proxy/mihomo/ip-purity`：内核未运行时回 409 `not-running`，运行时经代理内核混合端口（`mihomoMixedProxyEndpoint`，派生凭据）访问 ippure.com 内部接口，因此结果描述的是实际选中的节点，而非本机出口。`egress-proxy/ip-purity.ts` 建立一条 CONNECT 隧道 → TLS（ALPN h2）→ 单个 HTTP/2 会话：接口对未签名请求回 `{"ok":false}` 并在响应头给出 `x-k` / `x-t` 挑战，只接受**同一 h2 会话**上的 HMAC-SHA256 签名重试（`GET-<fullUrl>--<timestamp>`，`x-t: <ts>-<sig>`）。先以 `/api/info/ip-risk/8.8.8.8` 探测出口 `my_ip`，再读取该 IP 的风险系数、基础 ASN/归属地/属性，以及尽力而为的 ASN 人机流量比。路由返回 `{ status: "ok", result }`，规范化为 `{ ip, riskScore, riskLevel, asn, geo, traits, botRatio, checkedAt }`；超时（504 `ip-purity-timeout`）、代理隧道失败（502 `ip-purity-proxy`）与上游失败（502 `ip-purity-upstream`）均有稳定错误码供控制台本地化，错误中绝不含代理凭据或 URL。对话框按站点分段映射风险等级（0–15 极度纯净 … 71–100 极度风险），标注 ASN 类型（`isp` 住宅 / `hosting` 与 `business` 机房 / `enterprise` 商业宽带 / 教育 / 政府）、IP 来源（`is_broadcast` → 广播/原生）与 WARP 标记，展示优先 MaxMind 的归属地（依次回落 DB-IP、IP2Location）及人机流量条；该功能只读，不写入任何配置。内核未运行时节点页按钮禁用并以上述离线提示作为标题；新检测开始前或所选节点变化前保留上一次结果（结果描述的是获取时的节点）；离开节点选择小节会关闭对话框；数据来源链接到 ippure.com。

> **修订——端点测通改为节点页对话框（2026-12-19）。** 端点测通不再是代理内核面板侧栏的一个分区：探测界面（组件 `EndpointTestDialog`）改由「节点选择」页头的「端点测通」按钮打开（位于「IP纯度」旁），基本设置页的探测地址行也保留直达入口。它本就是关于当前节点 / 本机的诊断，与节点测速、IP 纯度同族，不再单独占用导航项。探测逻辑与路由不变（两条路径按 (URL, 路径) 分开存、预设只存本机浏览器、不写配置）；预设管理作为独立弹框叠在端点测通对话框之上（共用 `Dialog` 维护叠层栈，Escape 只关闭最上层，下层端点测通对话框保留）。离开节点选择小节会关闭对话框。退役地址 `/proxy/egress/mihomo/test`（及 `/clash/test`）重定向到 `/proxy/egress/mihomo/nodes` 并自动打开该对话框。

> **修订——对齐经典 Clash 分流：可配置 `MATCH`、DNS 分流、黑白名单预设与离线 `RULE-SET`（2026-12-26）。** 在守住 OCR 离线安全、显式下载与可审计边界的前提下对齐经典 Clash/Mihomo 分流能力（不升级 `schemaVersion`）：
>
> - **可配置 `MATCH` 兜底（`proxy.mihomo.matchTarget`）。** 默认 `PROXY`（解析为 `selectedGroup`），允许 `PROXY` / `DIRECT` / `REJECT` 或任意已配置自定义分组名（大小写不敏感规范化，失效引用回落 `PROXY`）。`select` 自定义分组现允许包含符号引用 `PROXY`（与 `DIRECT`、手动节点及订阅节点并列），方便搭建包含 `[PROXY, DIRECT]` 的经典 `FINAL` 漏网之鱼分组；自动分组（`url-test` / `fallback`）绝不包含 `PROXY` 或 `DIRECT`。
> - **`GEOIP,PRIVATE,no-resolve`。** 私有地址段 geoip 行自动附加 `,no-resolve` 避免多余 DNS 查询；国家 `GEOIP` 行（如 `CN`）保持不带 `no-resolve`。
> - **区域中立的 DNS 分流（`proxy.mihomo.dns.splitMode`、`directNameservers`、`directCountry`）。** 三种模式：`off`（默认，全部经远端加密 DNS）、`rules`（`respect-rules: true`、`direct-nameserver` 默认 `['system']`，未填两位 ISO `directCountry` 时完全区域中立且不依赖 Geo 数据库）、`geo-fallback`（`direct-nameserver` + 主 `nameserver` 走直连，辅以远端 `fallback` 与按 `directCountry` 过滤的 `fallback-filter`）。仅在选中 `CN` 时在 `nameserver-policy` 下附加 `geosite:cn`、`geosite:gfw` 与 `geosite:geolocation-!cn`（避免使用 mihomo 已弃用的 `fallback-filter.geosite`），其他区域不继承任何 CN 假设；已退役拼写 `cn-direct` / `cn-fallback` 作为只读别名归一到 `rules` / `geo-fallback` + `directCountry: 'CN'`。所有非 `system` 直连解析器均附加 `#DIRECT` 防止 TUN 回环。仅在 `splitMode` 为 `geo-fallback` 或 `rules` 且设置了 `directCountry` 时要求 Geo 数据库；`geo-fallback` 未填两位 ISO `directCountry` 时拒绝保存（`dns-country-required`）。全部前置校验（`dns-country-required`、`geo-missing`、`ruleset-missing`）在 `PUT /rules`、`POST /api/admin/config` 与 `POST /api/admin/config/raw` 上统一生效。
> - **全球与区域分流预设。** `GET /api/admin/proxy/mihomo/rules/presets` 提供局域网基线、可选 `?country=XX` 任意国家/地区直连规则（`buildRegionDirectRules`），以及面向中国大陆用户的可选 `blacklist` / `whitelist` 预设。预设弹窗在全球语言下默认选中「仅局域网与私有网段」，`zh-CN` 界面下默认预选「区域直连 + CN」，提供 `系统 DNS` / `1.1.1.1 / 8.8.8.8` / `中国大陆 DoH` 快捷填充、可选创建 `FINAL` 漏网之鱼分组、按规则感知自动启用 DNS 分流，以及 `machine` / `node` Geo 下载路由选择。
> - **离线托管 `RULE-SET`（`proxy.mihomo.ruleProviders`）。** 规则集经 `POST /api/admin/proxy/mihomo/rule-providers/sync`（NDJSON、支持 `machine` / `node` 与断点续传）显式下载至 `<workDir>/rulesets/<id>.<ext>`，渲染给 mihomo 始终为 `type: file`（启动绝不在线拉取）。下载落盘前校验内容合法性（拒绝 HTML 错误页、JSON/文本报错体、缺少 `payload` 数组的 YAML 及包含二进制字节的 `text` 列表，返回 `ruleset-invalid-content` 并保留旧文件）。批量同步按单条隔离故障（某个 URL 失败不中断其余规则集，返回 `updatedIds` 与 `failures`）。`mrs` + `classical` 在清洗器、路由与前端均被拒绝。修改规则集格式时先保留旧扩展名文件以便断网无损回退，直到新格式下载校验成功后（或删除规则集时）才清理旧文件；修改已引用规则集返回 `needsSync: true`（前端自动触发同步）。只要本批中有任意已引用规则集更新成功（即使同批其它规则集失败），都会对运行中核心执行 `forceReload: true` 热重载。仅被 `RULE-SET` 规则实际引用的已启用规则集才会写入 `rule-providers`。缺文件拒绝保存/启动（`ruleset-missing`）；删除或停用被引用的规则集返回 `409 ruleset-in-use`（`?force=true` 一并移除关联规则）。规则集 URL 与订阅 URL 一样在环境归档中脱敏。本地规则集可通过 `GET /api/admin/proxy/mihomo/rule-providers/:id/content` 离线查看（服务端解码 Zstandard `MRS\x01` 域名 LOUDS Trie 与 IPv4/IPv6 CIDR 区间，以及 `.yaml` / `.list` 文件），支持关键词搜索、分页与基于 mtime/size 及 5 分钟空闲 TTL 的 LRU 缓存；解码在独立工作线程执行，不会再让一次大 `.mrs` 解码卡住网关事件循环。预览超过 32 MB 上限时保留自身的 `ruleset-download-failed` 说明，而不是笼统的拉取失败。
> - **SWR 实时规则集目录。** `GET /api/admin/proxy/mihomo/rule-providers/catalog` 与 `POST /api/admin/proxy/mihomo/rule-providers/catalog/refresh` 基于非递归 GitHub Git Trees（`meta:geo/geosite` 与 `meta:geo/geoip`）维护 MetaCubeX `.mrs` 磁盘缓存目录，支持 `ETag` / `If-None-Match`（`304 Not Modified`）条件续期与限流错误提示。读取时立即返回缓存（或内置精选兜底）并在过期时后台刷新，刷新失败保留既有缓存。目录项支持在添加前通过 `GET /api/admin/proxy/mihomo/rule-providers/catalog/:id/content` 按需预览（优先读取本地已下载文件、仅限目录白名单 ID 防 SSRF，并带 5 分钟空闲 TTL LRU 预览缓存）。

> **修订——对齐 Clash 生产级代理分组：DAG 嵌套、整订阅正则筛选、`load-balance` 与规则直指手动节点（2026-12-26）。** 在保留环路防护、离线安全与前后端一致性前提下全面对齐 Clash/Mihomo 代理分组模型（`backend/src/egress-proxy/mihomo-groups.ts` 为单一真相来源）：
>
> - **无环 DAG 嵌套与 `mainGroupGroups`。** 自定义分组的 `proxies` 支持嵌套其他自定义分组与符号引用 `PROXY`（限 `select` 组）；主分组可通过 `proxy.mihomo.mainGroupGroups` 纳入自定义分组。自动分组（`url-test` / `fallback` / `load-balance`）仅允许嵌套其他自动分组，绝不接受 `DIRECT` / `REJECT` / `PROXY` 或 `select` 子分组。使用三色 DFS 检测环路：保存接口返回 `400 group-cycle` 拒绝成环；兜底清洗与渲染期丢弃回边并执行不动点空组裁剪（如整条依赖链均指向已停用订阅时整链跳过，绝不让 mihomo 拒绝加载）。
> - **整条订阅 `use` 与正则筛选。** 自定义分组支持整条纳入订阅（`use`）并配可选 Go/mihomo `filter` / `excludeFilter` 正则（不用 JS `RegExp` 校验，以保留 `(?i)` 等 Go RE2 语法）。正则里的反引号会被转义为 `\x60`，避免 mihomo 按反引号把操作者写的正则切成多个 OR 模式。禁止在同一分组混用整条订阅 `use` 与任何单节点选择（同一订阅或不同订阅；保存返回 `400 group-mixed-subscription`）——解析器在 `use` 非空时会丢弃 `subscriptionNodes`，接受这种组合只会静默忽略节点选择。
> - **`load-balance` 负载均衡分组。** 主分组（`groupType: 'load-balance'`、`groupStrategy`）与自定义分组（`strategy: 'consistent-hashing' | 'round-robin'`）均支持负载均衡；与其他自动分组一致，`selectedNodes` 永不钉选。
> - **手动节点规则目标与严格保存校验。** 自定义规则与 `matchTarget` 除内置策略与自定义分组外，现可直接指向已配置的手动节点名（大小写不敏感规范化）；节点重命名/删除会级联同步 `groups`、`mainGroupGroups`、`selectedNodes`、`rules`、`matchTarget` 与 `subscriptions[].proxy`。`POST /api/admin/config` 严格拒绝非法（`group-invalid`）、空组（`group-empty`）、混用（`group-mixed-subscription`）与成环（`group-cycle`）配置，并在保存成功时返回权威的 sanitized `proxy` 避免控制台状态漂移。
> - **嵌套分组实时观测。** `GET /api/admin/proxy/mihomo/proxies` 将嵌套分组标记为 `source.kind: 'group'`，附带当前 `now` 目标，并将 `LoadBalance` 映射为 `load-balance`；`POST .../test-url` 沿嵌套 `now` 链（带防环 visited 集合）解析最终叶子节点。

## 修订（2026-12-27）— 第三种归属：`supervised`（ADR-0065）

`owner` 标记在 `spawned` / `adopted` 之外新增 `supervised`：由**提权的代理核心监管者**持有的核心，让 TUN 捕获在本网关保持非提权的情况下工作。本进程既不能 wait 也不能 kill 它——`pidAlive` 会把提权核心报告为已死亡，因为该探测以终止权限打开进程——所以存活、停止与退出簿记都走监管者的状态文件，而这里写入的心跳就是让核心继续存活的东西。

上文“随网关而亡”的规则改由其他方式保证：心跳停止后 30 s 拆掉核心，除非受控重启在这段时间内重新接管了会话（不再弹第二次授权）。停止是一次请求，必须由监管者离开 `running` 来确认；未被确认的就是 `kill-failed`，绝不是“已停止”。退出钩子从不停止受监管的核心；`restartMihomoSidecar` 对活着的受监管核心走控制器热重载而不是停止。`mihomo.pid` / `owner` 对所有归属都由网关写入——在 POSIX 上，root 属主的标记是非提权网关再也无法替换的。见 ADR-0065。

## 修订（2026-12-28）— URL 模式多端点 + 按模式分流的模型路由

**模式更名。** 有歧义的模式名 `manual`（手动）更名为 `url`：两种模式现定义为 **`url`** 与 **`mihomo`**，控制台标签即为「URL」与「Mihomo」。旧拼写 `'manual'` 作为读取侧别名，在所有读取路径（配置清洗器、出站代理页加载、mihomo 面板控制器加载、模型分流页策略读取）统一规范化为 `'url'`——不升级 `schemaVersion`，预修订文件以新拼写原样往返。

URL 模式原先只有一个 `proxy.url`。为满足「多 URL 维护、每条带名称标签、可选主用、按模型关联到指定端点」的运维需求——即 URL 模式下对 mihomo「代理分组 + 规则指向分组」的对应——在不升级 `schemaVersion`、且**不污染 mihomo 配置域**的前提下，新增两个网关自有的配置表：

- **`proxy.endpoints: { id, name, url, primary? }[]`**。每行是一个普通 HTTP/SOCKS 拨号器：`id` 为稳定标识（`[A-Za-z0-9_-]{1,64}`，端点内唯一），`name` 为被 `proxy.routes[].endpoint` 引用、控制台展示的名称标签，`url` 同 `proxy.url` 的 scheme 规则（含 `user:pass@` userinfo，鉴权经现有拨号层 `Proxy-Authorization` / SOCKS RFC 1929 发出），`primary` 标记裸 `includes` 命中时落到的端点（清洗器保证**恰好一个**：首个标记者，未标记则取首行）。列表非空时**取代** `proxy.url` 成为网关自身请求、入站原始 TCP/UDP 与出站转发的有效端点；列表缺失或蒸发时回落 `proxy.url`，预修订文件原样往返。`mode: 'mihomo'` 忽略此表。
- **`proxy.routes: { pattern, endpoint }[]`**。每行把一个模型 glob（词法与 `proxy.includes` 一致：`provider/model` 组合、裸 provider、裸 model）关联到一个**含义随模式而定**的目标：`url` 模式下是 endpoint `name`；`mihomo` 模式下是代理分组名（符号 `PROXY` 或主分组实际名称 → 主分组；否则为自定义分组，大小写不敏感匹配）。路由命中**同时**视为 `includes` 命中（即授权走代理，`includes` 无需重复该 pattern）**并**把目标从默认精化到命名项；悬空名称回落默认（URL 模式：primary 端点；mihomo 模式：基础混合端口凭据）而非拒拨（路由是精化，非硬绑定）。`excludes` 仍优先于路由。

**配置域独立性（本修订的硬约束）。** `url` 模式下，`endpoints` / `routes` 由网关出站层在 egress resolver 内用裸 HTTP/SOCKS 拨号落地（`globalProxyEndpoint()` / `namedProxyEndpoint()` / `resolveEgress()`，`backend/src/utils/proxy.ts`），**绝不**注入 mihomo 的 `config.yaml`——`subscriptions` / `manualNodes` / `groups` / `rules` / `ruleProviders` 一行不碰（`routeGroups` 仅在 `mode === 'mihomo'` 时传入渲染器）。URL 端点是拨号目标，不复用内核分组引擎。

**mihomo 模式的分组定向：同一混合端口上的派生 `IN-USER` 层。** `mihomo` 模式下路由命名一个代理分组，网关把模型定向到该分组**无需额外监听器或端口**：生成的内核配置为每个被定向的分组增加一条 `authentication` 凭据和一条 `IN-USER,<username>,<group>` 规则，网关用该分组的凭据拨号*同一个*回环混合端口。渲染与解析两侧通过共享助手（`mihomo-auth.ts`）从 `(controllerSecret, groupName)` 确定性派生 `(username, password)`（用户名 `ocr-route-<sha256(group)>`，密码 `sha256(secret + ":mihomo-route-auth:" + group)` 截断为 32 个十六进制字符），因此渲染器与解析器永不漂移。派生规则位于 TUN 层之后、操作员规则与 `MATCH` **之前**，被路由的模型无论主机规则如何都强制落到其分组；`IN-USER` 只匹配各自的路由用户——普通混合端口流量（基础 `ocr` 用户）不受影响。该派生层写在网关生成的内核配置里，这*正是*操作员选择启用的 mihomo 域；操作员自己的 `proxy.mihomo.rules` / `subscriptions` / `groups` / `ruleProviders` 一行不碰（加性层）。实时规则表把这些行标记为 `system: true`（`isGatewayRouteRule`，以 `ocr-route-` 用户名前缀为稳定标记），控制台将其与可编辑规则分开分组。已在真实 Mihomo Meta v1.19.34 内核上验证：用路由用户凭据拨号报告 `{rule: "InUser", chains: […, <group>]}`，基础用户走 `Match`。混合端口不可用（非整数、越界、或等于控制器端口）时拒拨（`no-endpoint`），绝不静默直连。

**鉴权。** 每个 endpoint 的凭据在各自 URL 的 userinfo 中独立维护——primary 与命中的命名 endpoint 可用不同凭据——并在 resolveEgress 的 `url`（含凭据，供拨号）与 `origin`（`URL.origin` 脱 userinfo，供展示/日志）两份中分别携带。环境归档（`env-archive.ts`）按 `proxy.url` 既有的「userinfo 含密码才脱敏」规则，对 `proxy.endpoints[].url` 与 v1 盘 `upstream.proxy.endpoints[].url` 逐行脱敏；TUN 的 `upstreamServesProxy()` 在比对 `proxy.url` 之外，也接受任一 endpoint URL 视为「本机已渲染的 OCR-UPSTREAM 出站」。无 schemaVersion 升级、无破坏性字段（additive），`includes` 仍是纯 `string[]`。

**控制台落位沿用既有的页面归属划分。** 命名 `endpoints` 表属于*端点控制*，落在出站代理页（`EgressPage` URL 面板），紧邻旧的 `url` 字段。模型侧路由表落在模型分流页（`ModelEgressRulesPage`，`/proxy/model-egress-rules`）：既有的「走代理」区块**本身就是**这张路由表——不另设第三段。每行是一个模型通配符加一个**随当前模式填充**的目标选择器：URL 模式提供 `proxy.endpoints[].name`，默认「（主用）」；mihomo 模式提供内核代理分组（主分组在前、自定义分组随后），默认「（内核规则）」表示不做路由精化、交由内核自身规则决定。两种模式对悬空名称都标「（已失效）」。保存时该页把路由表拆回存储切片——两种模式同一拆法：指向默认的行存为 `includes` 模式，指向命名目标的行存为 `routes` 条目（命中路由本身即 include 匹配，无需重复写入）；读取时两个切片合并为一张表，`routes` 条目为同名模式标注目标。两页各自只 patch 自己拥有的切片（`{ proxy: { endpoints } }` 与 `{ proxy: { excludes, includes, routes } }`），服务端合并保留另一切片、URL、总开关与 mihomo 块不动。该页的导航入口位于「代理管理」组、紧随「出站代理」之后：规则表编辑的是 `proxy.modelRules`，其状态也只取决于出站代理的开关与端点，因此入口与它所依赖的控制放在一起。

**端点名与分组名共用一个命名空间。** `proxy.routes[].endpoint` 在 URL 模式下引用端点名，在 mihomo 模式下引用分组名。两种名称均允许 1–64 个字符，包括中文、空格和标点，但不允许英文逗号或控制字符；英文逗号是 mihomo 规则分隔符。首尾空白会被去除，匹配不区分大小写，名称必须唯一。切换模式后另一侧存在同名目标时分流继续命中；目标不存在时回落默认。磁盘已有端点名仍保留。认证用户名使用分组名的 ASCII SHA-256 摘要，避免特殊字符进入 URL 凭据和规则用户名。

**修订（2026-12-31）—— mihomo 模式的目标是代理分组，不是单个节点。** 每条走代理规则都显式指定出口：`@ocr,primary`（即主分组，显示为「主代理」）或已配置的目标——mihomo 模式为自定义分组（`proxy.mihomo.groups`），URL 模式为命名端点；不再有「模式默认」选项。已存的空出口行（v27 `includes` 迁移产物）以及写着主分组名（`PROXY` 或选中的主分组自身名称）的行，按 `@ocr,primary` 显示并保存；在 mihomo 模式下这会把该行从「交给核心规则」改为显式指向主分组（`IN-USER` 规则）。订阅节点不可选：mihomo 在加载时按已知代理解析规则，规则直接写订阅节点名会被拒绝（`proxy [name] not found`），因此节点级分流要表达为选中该节点的自定义分组。模型分流页在「出口」列标题旁的 InfoTip 说明该范围，并链接到代理内核的「分组」页（`/proxy/egress/mihomo/groups`）以创建该分组。

**TUN 多 URL 端点。** 生成的核心配置为每个已配置 URL 渲染一条出站。封口的混合监听器为每个完整 URL 认证一个独立用户，TCP 连接通过各自的 `IN-USER` 规则选中对应出站；新配置的 URL 无法用旧核心的配置认证，因此重载窗口内是失败关闭的。每个远端代理主机同样获得其拨号所需的 TUN 绕过与 DNS 处理。mihomo 不在 UDP 数据报上保留认证用户，所以 UDP 转发面只使用主端点（凭据绑定当前主 URL，其它端点的 UDP 请求被拒绝）。这些按 URL 的 `IN-USER` 行由网关注入：实时规则表将其标为 `system: true`（`isGatewayTunRule`，按 `ocr-upstream-` 用户名前缀识别），控制台因此把它们与可编辑规则分开。上游 URL 的主机名包含英文逗号时渲染直接拒绝（TUN DIRECT 豁免的 `DOMAIN` 子规则以逗号分隔）。

## 修订（2027-01-01）—— 所有额度传输通道按 provider 作用域走模型出站规则

所有额度 HTTP 请求都走 `quota/transport.ts` 中的共享 provider 作用域传输：内置与运营者 DSL 条目、MiniMax adapter（含每个回退 URL），以及注入的插件 adapter——无论是否声明了 `egressOrigins`。这些调用携带 `{ provider }`，从不猜测 model。与推理相同的 `proxy.modelRules` 解析器决定出口：`provider/*` 覆盖额度探测，模型级规则不覆盖；直连规则优先；未命中则直连。走代理规则若没有可用端点，会在拨号前被拒绝。插件自持的拨号经 `host.fetch` 保留其显式插件设置；默认同样遵循上述 provider 规则。直连判定保留共享传输的 TUN 绕过与运行时环境语义；本次修订不改变 TLS 信任，也不关闭证书校验。注入的测试传输仍为显式覆盖。请求输入在传给 adapter 时保留其 method、headers、body、取消信号与 init 覆盖项。

回归：`resilience/quota-egress.test.ts` 覆盖所有内置 DSL provider、运营者条目、MiniMax 回退尝试、带与不带 origin 声明的插件 adapter、仅模型级不匹配、直连优先、命名代理目标、不可用代理拒绝，以及 Request 保留。

## 修订（2027-01-02）—— 端点测通可按代理分组选择

每个代理分组都有自己的当前节点，因此 `EndpointTestDialog` 现在显式指明隧道探测所走的分组，而不是隐含使用「节点选择」页当前显示的分组。隧道路径下对话框带有一个分组选择器（`testProbeGroup`），列出运行中的分组（主分组 + 自定义分组）——与节点页的分组选择器同源；选择它同时切换这个共享的“当前分组”，使「当前节点」读数保持真实——并把所选分组作为 `group` 传给 `POST /api/admin/proxy/mihomo/test-url`。探测结果在隧道路径下按 `(route, group, url)` 存、在本机路径下按 `(route, url)` 存（本机路径不看分组），因此切换分组既不会显示、也不会覆盖其它分组的答案；批量测通进行中分组选择器禁用，保证一批不会混用多个分组。后端无需改动：`group` 本来就通过 mihomo 的 delay 接口解析该分组的选中节点并回报最终叶子节点。

## 修订（2027-01-02）—— 每个代理分组都有自己的测通入口，共用一个弹框

端点测通弹框是同一个组件，挂载在 `MihomoPanel` 根部（不再挂进某个标签页），
每个入口打开时都已经带了分组作用域：节点页头部探测当前显示的分组；分组页的每张
分组卡片（主分组与各自定义分组）都带一个自己的「端点测通」按钮，调用
`openEndpointTest(groupName)`，把当前查看的分组切到该分组并拉取它的节点，使
「当前节点」读数和隧道探测都描述这个分组。弹框内的分组选择器保留——不关闭弹框
也能切换作用域——批量测通进行中同样禁用。弹框只在离开「节点」和「分组」两个标签页
时才自动关闭。探测结果仍按 `(route, group, url)` 存取。

## 修订（2027-01-02）—— 清空时区分系统代理和 TUN

清空系统代理仍然不问是谁设置的，包括其他应用设置的代理，确认框会说明这一点。TUN 是另一种捕获：只有 TUN 正在运行、标记残留或正在恢复时，确认框才说会停止 TUN 捕获。仅仅保存了 TUN 选择、捕获并未运行时，不把它说成 TUN 捕获；此时若系统代理是其他应用设置的，仍按系统代理来说明。

## 修订（2027-01-02）—— 自定义测通站点与内置预设并列

站点管理（`TestSiteManagerDialog`，由「管理站点」打开）是紧凑的双列勾选清单，而不是卡片网格：端点测通里的卡片承载探测状态与动作，而这里唯一的控件是勾选框——做成卡片会用一整张卡的空间放一个复选框，还把一半站点推到折叠线以下。管理框同时管理操作者自己的站点清单：自定义站点由名称（可选，留空回落为主机名）与 http(s) 地址（裸主机自动补 `https://`）组成，地址无效或与内置/自定义站点重复时拒绝（探测结果按 URL 存，重复项会共用结果），支持行内编辑与删除。自定义清单与勾选结果都只保存在本机浏览器（`ocr_proxy_test_custom_sites` 与既有的 `ocr_proxy_test_presets` id 列表，后者现在也可包含 `custom:` id），从不写入网关配置；「恢复默认」只重置内置站点的勾选，保留自定义站点。自定义卡片在端点测通里使用中性地球图标，并与预设一起参与批量测通。

## 修订（2027-01-02）—— 分组测通对准订阅和当时的节点

隧道测通解析所请求分组的当前叶子节点。叶子若来自订阅，延迟测试在该分组实际使用的订阅内执行。两个订阅发布了同名节点、而分组无法收窄到其中一个时，拒绝测通，而不是测最后写入索引的那个提供方。操作者切换分组之后才返回的节点列表会被丢弃。测通结果与测通当时选中的节点一起保存，换节点后不再显示上一个节点的答案。保存站点管理时，尚未确认的行内编辑一并提交。

单节点延迟测试（`POST .../proxies/test`）接受该行所属的 `provider`，并在该提供方的健康检查路径上测这个节点名；未带 `provider` 且节点名归属多个订阅时，路由以 `code: 'ambiguous-node'` 拒绝（控制台本地化该错误码），只有唯一归属才回落到扁平名称查找。

## 修订（2027-01-02）—— 站点规则只调度已经走代理的调用

`proxy.hostRules` 是 `proxy.modelRules` 的主机侧对照表。每行是 `{ pattern, egress: direct | proxy, endpoint? }`，`pattern` 按裸主机名匹配（不带通配符时精确匹配，带 `*` / `?` 时按锚定 glob 匹配）。直连行优先，代理行再按保存顺序匹配。这张表本身不授权走代理：网关的模型调用仍需命中走代理的模型规则（或插件显式 `egress: proxy`），入站拨号仍需入站规则表选择出站代理。选定之后，命中的主机行可以把该目标改成直连，或送到命名 URL 端点 / Mihomo 代理分组。未命中时保持模型规则或主端点已经选定的出口。Mihomo 模式为主机规则目标注入与模型规则相同的按分组 `IN-USER` 凭据。UDP 转发仍走主端点，因为混合端口不会在数据报上保留认证用户。控制台在 `/proxy/host-egress-rules` 编辑这张表。
