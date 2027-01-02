# ADR-0018：前向代理规则表

日期：2026-12
状态：已接受（九次修订——见下方各节「修订」）
治理对象：`backend/src/ingress-proxy/rules.ts`（解析器）、
`backend/src/ingress-proxy/egress.ts`（`ruleDecision` / `isRuleRejected` /
`ruleTunnels` / `isProxyRouted` / `resolveDialEgress`）、
`backend/src/ingress-proxy/server.ts` 与 `h2-forward.ts`（每条转发路径）、
`backend/src/config/index.ts`（`resolveIngressProxyConfig`）、
`backend/src/routes/console.ts`（lint + 试算 + 收紧端点）、
`backend/src/plugins/gateways.ts`（`listGatewayHosts`——声明集合，ADR-0017）、
`frontend/src/pages/ProxyIngressPage.tsx`（规则卡）。

## 背景

前向代理的策略曾分裂成四套部分机制，用互相重叠的词表描述两个问题。

**问题 A——这个主机的字节往哪走？**
1. `ingressProxy.viaOutboundProxy`——一个全局布尔，管所有非例外主机。
2. `ingressProxy.bypassHosts[].viaProxy`——逐条目的旗标，但只对「同时被排除接管」的主机可达。被接管（MITM）的主机根本没法单独指定出口：`transitProxyFor(host, port, force)` 在所有 MITM 传输上拿到的都是 `force === undefined`，只能跟随全局开关。（该 helper 已移除；今天的等价物是 `resolveDialEgress`。）
3. `proxy.includes` / `proxy.excludes`——provider/model 级列表，前向代理却用 `{ model: host }` 伸手进去，等于把主机名塞进 provider-model 匹配器。因此任何一次 `includes` 求值都会把转发流量静默改成直连——直到修订 4 用按主机生效的规则行整体取代了这套机制。

**问题 B——这条连接到底要不要被接管？**
4. `bypassHosts`（拒绝）与 `mitmHosts`（允许）——**同一个轴**上的两条列表，带一个空列表哨兵（「留空 = 除例外外全接管」）和固定的 `拒绝 > 允许 > 默认` 优先级。

没有办法拒绝一个主机。也没有办法说「除了这些，全部走代理」而不去动一个同时管隧道和转发的开关。而「`*.internal.com` 直连」和「`*.internal.com` 不接管」写在两个毫不相干的地方，没人能只看一处就知道一个主机的完整结果。

中间修订曾把它拆成两张有序表（`egressRules` + `decryptRules`）。那消掉了冗余，但没消掉操作者真正的抱怨：一个主机的结果分居两处，而「解密」成了配置里的一等概念。接管是这个产品的默认姿态，不是一种模式——所以它应该是一个**默认值**，而不是一张表。

## 修订 12——残留的 Wintun 网卡可以从控制台卸载

修订 11 让控制台列出本机的 TUN 网卡，并说明未连接的残留网卡无害。确实无害，但机器上会不断积累（实测的那台有五张，全是 `Wintun Userspace Tunnel`，来自每次运行都新建一张网卡的早期客户端版本），运营者要求提供一个清掉它们的办法。Wintun 网卡是一个 PnP 设备，删除需要管理员权限。

- **动作。** `POST /api/admin/proxy/global/tun-adapters/remove-leftovers` 在一次授权内卸载控制台**勾选**的网卡。非提权网关（ADR-0065 让它保持非提权）运行一段提权的 Windows PowerShell——`Start-Process -Verb RunAs … -Wait`——对每张网卡调用 `pnputil /remove-device`；已持有管理员权限的网关直接运行同一段脚本。只要列表里有可卸载的网卡，控制台就在列表上提供一个按钮；点开是一个弹框，由运营者勾选要卸载哪些。
- **哪些可以卸载**（`isRemovableWinTunAdapter`）：既未连接、也不承载流量，且设备实例 ID 拼写规范的 Wintun 网卡。绝不包括 TAP-Windows 网卡——在那里「未连接」是已安装 VPN 客户端的正常空闲状态，而这类客户端通常不会重建被删的网卡（OpenVPN 需要修复安装）——也绝不包括任何正在使用的东西。如今的 Wintun 客户端（mihomo、sing-box、Tailscale、WireGuard）启动时会创建或重新打开自己的网卡，所以未连接的那些正是早期版本留下的。
- **默认什么都不勾，且勾选只活在弹框里。** 运营者要求卸载必须是刻意的——一个按键就清掉全部残留的按钮被否掉了，太容易误触；随后又要求勾选不要摆在列表里：那张表是诊断用的，里面凭空出现一列复选框被否掉了，太突兀。按钮打开一个弹框，只列出可卸载的网卡（正在使用的网卡和 TAP 网卡根本不出现），所有复选框都是空的；表头的复选框可以一次勾上全部，勾了东西之前动作按钮不可点，按钮上写明数量。勾选归弹框所有：关掉弹框即弃，所以什么都不会从更早一刻的机器状态里带过来。
- **勾选只能收窄。** 请求体是 `{ devices: [names] }`——来自控制台自己那份列表的网卡名，绝不是设备地址。候选在调用那一刻从全新列表重新计算，勾选与之取交集：控制台列表与点击之间才启用的网卡已不再是候选，绝不会被尝试，并在 `skipped` 里报告；勾选的没有一个还是候选时，路由在询问管理员**之前**就回 409 `nothing-to-remove`；请求体不是一个选择（为空、不是名字、名字数量超过任何列表可能有的）则回 400 `invalid-devices`。控制台的列表（`GET …/tun-adapters`）为每张网卡带 `removable`，所以只有这些行能勾；设备实例 ID 绝不送到控制台（`listTunAdapters` 剥掉它，`listAddressableTunAdapters` 为卸载保留它）。
- **跨越授权的只有 ID**，拼写受严格限制（旧驱动的 `ROOT\WINTUN\000n`、当前驱动的 `SWD\Wintun\{GUID}`——实测），脚本只有一行且只用单引号；启动器把它作为 `Start-Process -ArgumentList` 中**一个**按 CRT 规则加引号的元素传递（ADR-0065 的引号规则——已用真实 PowerShell 对两种 ID 形状做过往返验证）。
- **结果从机器读回。** 之后重新列出网卡，每个候选按其是否消失来报告：`{ removed: [names], failed: [names], skipped: [names] }`，绝不采信 `pnputil` 的退出码。授权被拒是 409 `elevation-declined`（控制台保留弹框及其勾选，再试一次只需一下点击），会话无法弹出授权是 409 `elevation-unavailable`，勾选的没有一个还是候选是 409 `nothing-to-remove`（控制台随即重新列表：屏幕上那份列表描述的那一刻已经过去），请求体不是一个选择是 400 `invalid-devices`，其他平台是 400 `unsupported-platform`（`utun` 或 tun 设备只在进程持有期间存在——mihomo 在 Linux 上的 TUN 只以 `TUNSETIFF` 打开、从不设为持久，所以我们的核心不会留下一张），执行失败是 500 `removal-failed`。
- 回归面：`backend/tests/proxy/tun-adapter-removal.test.ts`（脚本拼写、启动器形状、勾选只收窄、读回、三种应答、已提权的网关、平台）、`backend/tests/proxy/tun-adapters.test.ts`（哪些可卸载、ID 拼写、控制台绝看不到设备地址）、`backend/tests/proxy/global-proxy-route.test.ts`（勾选收窄、畸形的选择、状态码）、`frontend/src/pages/proxy/GlobalProxyPage.test.tsx`（列表里没有复选框、弹框打开时什么都不勾、只列出可卸载的网卡、表头复选框、授权被拒后保留弹框及其勾选、状态变化的网卡被报告）。

## 修订 11——TUN 从任何持有者手中接管本机，且绝不与另一个 TUN 相争

下文「决策」里说该模式「与 OS 系统代理模式互斥（启用 TUN 先清空网关拥有的系统代理指针）」。两半均予修订（2026-12-27，与 ADR-0022 的退出修正是同一次改动）：

- **移交不以归属为前提。** OS 代理指针是全机唯一的资源，其他应用（Clash Verge、企业代理客户端）也会写它。原先启用 TUN 只清空 OCR 自己写过的指针，于是其他应用的代理留在原地，与 TUN 捕获并存——所有识别系统代理的应用继续走另一条路，而 TUN 接管其余流量。现在启用 TUN 会清空当前存在的任何系统代理，无论由谁设置。
- **移交只在捕获确认开启之后执行。** 原先清空发生在启动之前（所谓「TUN 前置条件」），于是一次被拒绝的授权或一次失败的启动，已经先移除了操作者原本可用的代理，让机器落入毫无捕获的状态。现在清空之前的一切——可用性检查、外来 TUN 拒绝、授权、核心启动以及控制器确认 TUN 已启用——都让此前的捕获保持原样；此后才清空指针。指针无法清空时回滚 TUN（清除标记、把核心协调回已保存的运行策略）并返回 `system-proxy-clear-failed`，因为一台机器上同时存在两种捕获模式，是比两者皆无更糟的唯一结果。本网关已在捕获时再次启用（幂等重启用）会再次清空指针：TUN 运行期间其他应用仍可能写入代理，操作者再次按下 TUN 就意味着这台机器归 TUN。
- **其他应用的 TUN 以设备名拒绝。** TUN 设备属于打开它的进程，无法接管；两个自动路由的 TUN 会争夺默认路由与 DNS 劫持，且没有可预期的胜者。因此在启动任何东西之前，`foreignTunCapture()`（ingress-proxy/global-tun.ts）询问 OS：上外网走哪张网卡——Windows 用 `Find-NetRoute`，macOS 用 `route -n get <address>`，Linux 用 `ip -o route get <address>`，每个地址族一个——启用被拒绝时返回 409 `tun-conflict`，其 `detail` 指名设备。问的是 OS 自己的路由查找，而不是猜测一份前缀列表：mihomo 在 Windows 上根本不装字面上的默认路由，而是一串嵌套前缀（`0.0.0.0/2`、`64.0.0.0/3` … `128.0.0.0/1`，度量 0——实测），其他客户端写 `0.0.0.0/0` 或一对 `/1`，它们回答的是同一个查找。网卡的**类型**同样不靠猜——在 Windows 上按接口类型与驱动识别（`IF_TYPE_TUNNEL`、`Wintun` / `tap*` 组件 ID），绝不看 `InterfaceDescription`：mihomo 把自己的网卡命名为「Meta Tunnel」，只有 Wintun 残留网卡才写着「Wintun Userspace Tunnel」，按描述筛选曾列出六张失效网卡，却漏掉唯一承载全部流量的那张（在本网关自身捕获运行时实测）。网卡仅仅**存在**不构成信号——机器上会积累每装过一个 TUN 客户端留下的已断开 Wintun 网卡（在一台有六张、无一承载路由的主机上实测）——所以仅凭存在绝不拒绝，有多张 TUN 网卡的机器也绝不会被反复提示。探测无法运行时回答「未见」：它用于防范冲突，其自身失败不得拒绝该功能。
- **控制台在打开 TUN 卡片时列出 TUN 网卡。** `GET /api/admin/proxy/global/tun-adapters` 从**同一份**列表（`listTunAdapters`）返回 `{ supported, adapters: [{ device, description?, status?, defaultRoute, own?, removable? }] }`，因此诊断与拒绝永远不会不一致。一条平台命令（Windows 上约一秒）：在卡片被打开时运行——页面加载落在它上面、每次切换到它——刚启用 TUN 之后再运行一次，「检测 TUN 网卡」按钮（刷新）和启用时也运行，绝不进入 5 秒状态轮询。页面列出网卡并指出哪一张正在接管；本网关捕获运行期间且恰有一张 TUN 网卡承载路由时，该网卡标记为 `own`（有两张时无从分辨，两张都不认领）。与拒绝不同，列表失败会被如实报告（500 `probe-failed`）——一个明确的诊断若回答「未见」，就是谎言——但报告在列表原处，绝不弹通知：没人点过的打开不该弹窗。按钮和下一次打开会重试。
- 回归面：`backend/tests/proxy/tun-adapters.test.ts`（各平台基于固定样本的列表、`/1` 路由的应答、own 标记、失败放开与失败如实报错）、`backend/tests/proxy/global-tun.test.ts`（确认之后才移交、失败的启动之后绝不移交、回滚、`tun-conflict`）、`backend/tests/proxy/global-proxy-route.test.ts`（`tun-conflict` 携带 `detail`；列表端点；状态载荷不含网卡列表）。

## 修订 10——TUN 权限可按需申请（ADR-0065）

下文「决策」里的前置条件列表（「权限（管理员 / root …）」→ `privilege-required`）予以修订。会话能显示授权对话框时，非提权网关不再被拒绝：`checkTunAvailability` 返回 `{ available: true, elevation: 'prompt' }`，启用 TUN 时通过提权的代理核心监管者启动核心——只弹一次授权，且在停止现有核心**之前**申请，所以拒绝授权什么都不会改变——`privilege-required` 只保留在什么都无法申请的地方（SSH、无显示器或无 polkit agent 的 Linux 会话），那里手动提权启动仍是唯一路径。409 家族新增两个码：`elevation-declined`（操作者关掉了对话框；什么都没变）与 `elevation-unavailable`（当前会话无法显示对话框）。「必须是由网关生成的核心」现在指网关**拥有**的核心——它自己的子进程，或监管者在它的心跳之下替它持有的核心；操作者核心仍绝不会被热重载进 TUN。在 `prompt` 路径上，ingress 就绪时会先清除标记（捕获已确认关闭），然后激活作为一次全新启用来执行，失败闭合的出口边界绝不会架在一个无人应答的对话框上。

## 修订 9——`egress: auto`：代理可用则走代理，否则直连

出站轴原先有两个显式值和一个隐含行为。`proxy` 在未配置出站代理的机器上是硬要求（拨号被拒、502——修订 5 的响亮失败），`direct` 从不走代理。但运营者常见的那句意图——「配了上游代理就走代理，没配就直接连」——此前只能靠把行留在 `proxy` 来表达，于是总开关一关就开始收到拒绝。新装兜底行恰好背着这份意图，也恰好这样失败。

`egress` 新增第三个显式值 **`auto`**：

- `direct`——直接从本机出网，永不走代理；
- `proxy`——走上游代理；**没有端点就是拒绝**，语义不变；
- `auto`——上游代理**可用**时走代理，否则直连。可用性与 `resolveDialEgressFrom` 已经读取的是同一个事实：`ingressProxyEndpoint()`——`proxy.enabled` 开启且解析出有效端点（`manual` 的 URL 或 mihomo 派生端点）。不做单独的实时可达性探测；已配置但后来不可达的端点，按任何代理拨号一样失败。

拆分仍留在代码原本的位置：`resolveHost` 报出的是声明的**意图**（`RuleDecision.action: 'auto'`），`resolveDialEgressFrom` 是唯一把意图与可用性对照起来的地方——`auto` 在 `isProxyRoutedFrom` 之前分支（后者对 `auto` 仍返回 false，因为它命名的是必须代理，不是条件意图）。TUN 启用时，现有封口监听规则仍通过 `proxyEgress` / `directEgress` 生效：`auto` 不是绕过 TUN 上游/直连监听器缺失的逃生门。

契约变化：

- `RuleEgress = 'direct' | 'proxy' | 'auto'`；`RuleDecision.action` 与控制台 `RuleExit` 扩展出 `'auto'`。插件/声明的出口词表（`inherit | proxy | direct` 以及声明阶梯的 `proxy | direct`）**不变**——声明仍然只指定确定的一侧，从不表达条件出口。
- `reject` 行仍必须 `egress: direct`；`reject + auto` 非法（`invalid-rule`，detail 为 `reject with egress auto`），与 `reject + proxy` 一致。
- `lintRules` 对 `auto` 行绝不报 `proxy-rule-without-proxy`：没有代理的 `auto` 正是它的预期行为，不是告警。`claim-owns-egress` 不变（被声明主机上的行无论值为何都是惰性的）。
- `osBypassHosts` 仍只收字面 `direct` 行：`auto` 行可能需要进入代理，OS 旁路列表继续排除它。
- 新装种子变为 `{ match: '*', ingress: passthrough, egress: auto }`。已保存的表**不迁移**——运营者显式写的 `proxy` 行保留其拒绝语义；只有新安装与新增行默认 `auto`。
- 控制台出站单元格从二态开关改为三选项选择器（`direct` / `proxy` / `auto`），`reject` 行置灰；规则探测弹窗与解析预览把 `auto` 渲染为独立的出口文案。

由 `backend/tests/proxy/ingress-proxy-rules.test.ts`（词表、规范化、reject+auto、lint 与 bypass 排除）、`backend/tests/proxy/ingress-proxy-claims.test.ts`（代理关闭或无效时 auto 直连、端点有效时走代理、loopback 永不例外）、`backend/tests/proxy/ingress-proxy-rule-table-load.test.ts`（种子）与 `frontend/src/pages/proxy/IngressPage.test.tsx`（选择器保存）钉住。

## 修订 8——声明对话框直接带插件级出口选择器

修订 5 把运营者的否决入口放在插件自己的设置抽屉里，并把声明对话框定为只读。那条理由仍然成立——一个开关属于插件，不属于某台主机，更不属于规则行——但入口不对：对话框本来就按插件分组，为了改一个插件级字段而跳去逐个打开插件抽屉，是在运营者正在读的这份列表上绕远路。

每个插件分组标题行现在直接带同一个三态选择（`inherit` / `direct` / `proxy`，沿用抽屉里的措辞），形式是无边框的紧凑取值选择器：标题行只显示当前值，三个选项按需展开。每个展开的分组都常驻一排三段开关，等于把同一组三按钮在整个对话框里重复铺开，还把默认态（`inherit`）画成屏幕上最显眼的主色；选择器保持控件始终可见、键盘可达，却没有这堵墙。它写的是同一个插件配置字段、走同一条路由（`PUT /api/admin/plugins/:id/config`，先 `GET` 是因为 PUT 携带完整 values 对象），因此保持同一套热生效、同一条 `proxy.enabled` 校验（未开启时拒绝保存 `proxy`）与同一条「运营者 > 代码 > manifest」优先级。`inherit` 仍然是「没有意见」，不是第四种出口。

契约变化：

- 预览响应的 `claimSources[]` 条目新增 `operatorEgress`（`inherit | direct | proxy`，取自合并后的插件配置），仅当包 schema 带有核心注入的开关时才出现。缺失即表示无可改项，对话框不为它绘制控件；
- 控件只放在分组标题行，绝不放主机行：存储字段是插件级的、覆盖它认领的全部主机，逐主机控件会误报作用范围；
- `inherit` 把该行的出口来源交回插件代码 / manifest（行单元格的悬停说明本来就标明层级）；显式选择在保存热生效后的下一次解析里即显示为 `operator` 层级，随后立即重跑预览——完全不涉及规则表的保存；
- 规则表保持不动：对话框仍然不写任何规则行，修订 5「不造第二份真相、卸载不留残余」那一半继续成立。

由 `backend/tests/proxy/ingress-proxy-resolve-claims-route.test.ts` 的 `claimSources` 断言与 `frontend/src/pages/proxy/IngressPage.test.tsx` 的对话框测试钉住。

## 修订 7——声明也回答入站轴（「可以读」不等于「需要读」）

修订 4 把「被声明」等同于「解密」：运行中的网关声明的主机在 `claims` 姿态下会被接管。那把「**可以**读」读成了「**必须**读」，还让运营者付了一笔没人要求的代价。有几个网关在它们声明的主机上可能根本无事可做——接管开关被关掉、没有配置模型映射表、没有监控目标——核心却仍然签发证书、解密整条流，并为每个请求调用一次 `handle()`，结果只是逐字节原样转发。只有网关自己知道它在这个主机上有没有活要干；核心不该去猜插件的配置键。

这是出站轴 `egressFor` 在解密轴上的镜像：`ClientGatewayPlugin.ingressFor({ host })` 返回 `'intercept' | 'passthrough' | undefined`，每个请求经 `claimIngressFor(host)` 实时询问。

1. **通配声明永不发起决定**（`'*'` 是对所有主机「可以读」的许可，不是对某一台主机的承诺），与出站轴一致：只被 `'*'` 声明的主机仍由规则表或姿态决定。但主机一旦被精确声明，通配包就是每台主机的共同读者，必须计入：一个精确声明者的 `passthrough` 不能把它弄瞎。它同样按主机被询问——只有它自己对该主机明确回答 `passthrough` 才放行；没有钩子、回答 `'intercept'` 或抛异常都是沉默，即需要这些字节。
2. **只有一致明确的 `'passthrough'` 才走隧道。** 某个声明者回答 `'intercept'`、返回 `undefined`、根本没有这个钩子、或抛异常，都保持解密。沉默是声明历来的默认（解密），绝不等于盲隧道：一个包需要这些字节，不能被另一个包的开关弄瞎；插件 bug 是沉默，绝不改变传输。
3. **只管入站轴。** `'passthrough'` 置 `tunnel` 为真，但声明仍然拥有出站——盲隧道仍按运营者开关 / 插件代码 / 清单声明的档位出站。`resolveHost` 把结果报为 `{ tunnel: true, reason: 'claim' }`，与被规则行遮蔽的声明（`tunnel: true, reason: 'rule'`）区分开，控制台才能说清是哪一种。
4. **优先级不动。** loopback 与 `reject` 最先；**具体规则行**在入站轴上双向优先于该钩子；无具体行的被声明主机除非 `claimIngress` 回答 `'passthrough'`，否则解密；`intercept: 'all'` 审计姿态**不覆盖**明确的 `'passthrough'`（对这台主机的明确表态高于一刀切默认，正如 `passthrough` 行本来就覆盖它一样）。

控制台的被声明主机弹窗对两种透传分开呈现：被规则行遮蔽的主机用告警色（「被透传规则遮蔽」），插件自己声明透传的主机用中性色，悬停给出插件自己的回答。同一事实也出现在运营者写下规则的地方：一条**具体**的 `passthrough` 行覆盖了被认领主机的，`lintRules` 会给出 `claim-ingress-blinded` 并点名主机，因此一条宽泛的 glob 行不能毫无提示地把已安装网关弄瞎。不需要任何配置：在本修订之前写的包没有这个钩子，因此保持原样解密。

开发树里已落地的包：`opencode-gateway` 在 `intercept` 关闭时回答 `'passthrough'`（此时声明只为逐字节转发、不派发），且按请求实时读取配置——控制台切换开关后下一条连接即翻转，无需重载；`antigravity-gateway` 除非配置了 `modelMappings` 或在其 v1internal 主机上配置了非空 `monitoringModel`，否则一律回答 `'passthrough'`。核心为声明具体域名的网关统一注入 `captureTraffic`（默认 `false`）：开启后 `claimIngressFor` 会把 `'passthrough'` 覆盖为 `'intercept'`，并由代理拦截器在插件外层将原始请求/响应字节录进 `<ocrHome>/plugins/traffic/<pluginId>/`，使各插件的 `ingressFor()` 只表达业务诉求、`dissect()` 保持纯读时解码器。目录/本地应答面始终工作的网关（`qoder-gateway`、`cursor-gateway`、`jetbrains-gateway`）保持默认（解密）。

由 `backend/tests/proxy/ingress-proxy-claims.test.ts` 中的 `resolveHost` 钩子测试、`claimIngressFor` 注册表测试与「插件声明透传确实走盲隧道」的 e2e、`ingress-proxy-resolve-claims-route.test.ts` 里按声明输出的 `outcomes`，以及网关自己的 `ingressFor` 测试套件钉住。

## 修订 6——准入上限会自愈

上限是传输层唯一的背压阀门，所以它不能依赖运行时投递任何一个 socket 事件。它曾经是：`admit()` 只在 `socket.once('close' | 'end' | 'error')` 里归还名额，除此之外什么都没有。于是计数只会静默上漂：一台真实的装机在只有约 32 条真实连接的情况下占着 512 个名额、在机器空闲时拒掉了 69% 的代理流量；而每个死条目还额外占着一个描述符（MITM 跳的 loopback 对端），因为 `splice()` 只在 `close` 里拆对端，而 loopback 的 keepalive 探测永远不会失败。要说清什么已被证实、什么没有：**漂移是实测的，具体缺失的那个信号不是**——干净关闭、粗暴关闭和 RST 三种形状在 loopback 上都能正常复现（`end` 会发出，`destroy()` 会置 `destroyed`），所以设计假设「存在某种形状什么都不投递」，并且拒绝对其中任何一种产生依赖。三条规则，按此顺序：

1. **每个终止信号都归还名额**——`close`、`end`、`error` 全部注册，重复归还是一次 no-op。`end` 不是冗余：Bun 在它不投 `close` 的地方会投 `end`。
2. **清扫把账本与 socket 状态对账**，丢掉运行时自己已经报死的条目——`destroyed`，或 `readyState === 'closed'`（`INGRESS_PROXY_ADMISSION_SWEEP_MS`，默认 10 秒）。账本因此是 `{ socket, admittedAt, lastActivityAt }` 的 `Map` 而不是 `Set`，因为对账需要它自己的时间戳。
3. **上限不会卡死。** 一次准入发现表满时，先清掉死条目，再按最久未活动优先退休旧条目，直到腾出位置（`INGRESS_PROXY_STALE_TUNNEL_MS`，默认 120 秒），静默从 relay 在每个数据块上打的时间戳算起。这条**只在上限已满时**运行：空闲隧道是合法的（IMAP IDLE 会安静 ~29 分钟），所以它永不因策略被超时，只在与「拒掉一个活着的客户端」之间做取舍时被顶替。两轮之后仍然留下的拒绝，用一个被 destroy 的 socket 加一行去重日志作答，于是它是可观测的，而不是一次莫名的挂起。

两个后果是刻意接受的，且都以「上限已满」为界：

- 对一条明文 HTTP 代理请求，条目的 `lastActivityAt` 由**准入**打一次，对隧道则由每个中继的块打一次。因此一条明文响应若能连续超过 `INGRESS_PROXY_STALE_TUNNEL_MS` 而没有该 socket 上的后续请求，它看起来就是静默的，可能就是被顶替的那一个。另一个选择——拒绝每一个新交换，包括那个真正活着的客户端——严格更糟，而 CONNECT 隧道（每个 HTTPS 客户端都用它）永远按块打时间戳。
- 一波把表填满、条目都在最近 `INGRESS_PROXY_STALE_TUNNEL_MS` 内准入且随后无事件地死掉的突发流量，暂时没有「够旧」的条目可退休，所以拒绝可能持续到该窗口的尽头。它被一个常数界定、在下一次准入时自清，并且每次回收都留日志。

准入名额只是**第一处**泄漏。一次代理交换拥有一整条描述符链——外层 CONNECT socket → MITM 跳 → 终结者 → 内层请求 → 源站连接——每一跳都需要它自己的属主侧边界，因为上一跳的死亡并不总是可观测的：

- **一个永不完成的半关闭就是一对死连接。** 对客户端已经消失的 CONNECT socket，Bun 投的是 `end`（不是 `close`），而 `splice` 只在 `close` 处理器里 destroy 对端，于是这一跳一直保持 ESTABLISHED。现在 `splice` 在任一侧半关闭时安排一次回收（`INGRESS_PROXY_STALE_TUNNEL_MS`），并且在第一次往运行时已报关闭的 socket 写入时就拆掉这对连接。
- **在途响应交换有一个墙钟上限**（`INGRESS_PROXY_MAX_EXCHANGE_MS`，60 分钟）。在 MITM 内层路径上，一个被杀掉的客户端**什么都不投递**——没有 `req` 的 'aborted'、没有 `res` 的 'close'、没有 socket 事件、没有写错误，而几分钟后 `res.socket` 仍读作 `destroyed: false, readyState: 'open'`，源站继续生产——所以没有任何事件钩子、也没有任何状态检查能找出它。它是一次交换的上限，不是空闲策略（ADR-0020 §2 把空闲这个问题留给内核探测）。`openOriginCallCount()` 暴露在途计数，而这正是泄漏当初对运营者不可见的原因。
- **控制台可以问。** `getIngressProxyStatus()`（在 `/api/admin/status` 之后）现在带着 `connections` / `originCalls` / `maxConnections`，每次调用都从运行中的 handle 实时读取（`setIngressProxyLiveCounters`），而不是在启动时快照——运营者怀疑泄漏时会拿它们和 `netstat` 对比，而这正是本次修订的调查当初不得不手工做的对比。

三道边界之后的实测结果：在流中途被杀的客户端不再留下任何描述符（此前：每次交换留下一对 ESTABLISHED 的 loopback 连接，12 秒之后、乃至代理 handle 关闭之后仍在）。

- **明文交换的单位是交换，不是连接。** 绝对 URI 请求到达的 socket 由 HTTP 服务器拥有，而在 Bun 1.3.14 上那是个 keep-alive 包装，**根本没有可探测的 handle**（`_handle === null`、`destroyed` 一直 `false`，客户端进程被杀时 close/end/error/timeout 一个都不发），所以「socket 关闭时归还名额」会按每条被遗弃的 keep-alive 连接漏一个——在一台真实装机上实测：代理端口上对着 **13 条真实 socket 占着 279 个名额**，以约 70/分钟增长。名额现在在交换结束时（`res` 的 'finish'/'close'）归还，而客户端在途中遗弃的交换——此时 `res` 的 'finish'/'close' 与 `req` 的 'close'/'aborted' 一个都不投递——由与它响应交换相同的墙钟界定（`INGRESS_PROXY_MAX_EXCHANGE_MS`）。CONNECT 隧道仍然在连接的生命周期内占用名额，因为那里连接**就是**交换。

一条占用一个名额的隧道还拥有**第二个**描述符（MITM 跳的 loopback 对端或源站拨号），所以这对连接也需要属主侧边界：`splice()` 会关掉两个方向**一个字节都没中继过**、且已持续 `INGRESS_PROXY_ABANDONED_TUNNEL_MS`（默认 30 秒）的隧道两端。工作中的隧道绝不会被误判——TLS ClientHello 或 HTTP 请求随第一个飞行包就到了——而已经说过话的隧道只保留原有边界（内核 keepalive 探测，`INGRESS_PROXY_KEEPALIVE_MS`）。

由 `backend/tests/proxy/ingress-proxy-admission-cap.test.ts` 钉住：静默隧道两端都被关闭；表满时拒绝且不消耗名额，并回收旧条目而不是拒掉活客户端；已经说过话的隧道在上限仍有空位时永不被回收。

## 修订 5——声明拥有它自己那几个主机的出口

修订 4 之所以把解密轴交给声明，是因为「这台主机值不值得读」是厂商知识。同一台主机上的出口是同一类事实再往下走一级：**这个厂商的端点在多数环境里直连就是不通。** 把这件事留给兜底行，等于让网关走不走出站代理纯属巧合——运营者因为别的原因把兜底行改成 `direct`，就把所有装好的网关静默挪出了代理。

所以另一根轴也做同样的反转：**一旦一个包声明了某台主机，这台主机下的出站 egress 就是这个包的事。** 运营者对自己装的代码保留最终话语权，但这句话一个插件只说**一次**——一个开关覆盖它声明的全部主机——而不是每台主机一次。

对一台**具体被声明**的主机，出口按声明的阶梯决定，顺序如下：

1. 运营者在该插件自己设置抽屉里的开关。core 把 `egress: inherit | proxy | direct` 枚举注入网关的 `configSchema`（`inherit` 是未改动的默认值，永远不是一个选择，所以没动过的开关不会压掉插件自己的回答），这个值由 core 消费，而不是作为新能力交给包；
2. 网关自己的代码——`egressFor({ host })`，每请求求值，所以它可以按主机回答、随时改主意；
3. manifest 声明的默认值（`PluginPart.egress`，写在 `parts[]` 或单条目平铺简写里）；
4. 谁都没说 ⇒ 规则表按原样决定：命中的 specific 行，否则兜底行，再否则 `direct`。

刻意放在阶梯**之外**的：

- **`reject` 是准入判定，不是一条 egress。** 「可以读」的许可永远不是「可以到达」的许可，所以任何声明意见都解不开 reject 行。
- **loopback** 保持 `direct` + 盲隧道（环路安全）。
- **`proxy.enabled` 是运营者的最后一道闸，阶梯打不开它。** 阶梯答出的 `proxy` 命名的是 **egress**，不是出口：它和任何 `proxy` 行一样经同一个出站端点解析（`egressEndpointUrl()`），所以一台没有配置出站代理的机器没地方可发。这种情况是**拒绝**，不是回退（2026-11-30 修订）：

  - `resolveDialEgress(host)` 是**唯一**把「路由说 proxy」与「端点存在」对照起来的地方，两者不一致时返回 `blocked`。每一条拨号路径（h1 直连/经代理、h2 会话、盲隧道、client-gateway 中继）都以 `EGRESS_UNAVAILABLE_MESSAGE` 拒绝——502，并在正文里写出修法。在这之前，每条路径分别问这两个问题，并在第二个问题落空时静默走直连：运营者声明「必须经代理」的主机就这样以本机地址发出去，没有日志、没有审计行、控制台也没有任何提示。
  - `claim-proxy-without-proxy` 在源头报出这个状况（规则 lint → 控制台横幅 + 启动告警），因为声明不是规则表行，行级的 `proxy-rule-without-proxy` 永远看不到它。
  - 在未配置出站代理时把插件的开关**设为** `proxy`，控制台路由会**拒绝**，在任何写入之前。开关是运营者自己的声明，所以自相矛盾的保存正是应该告知他的时刻——而不是等到第一个坏掉的请求。只有**变更**会被拒绝：已经落在磁盘上的配置（手改、旧安装、保存时代理还开着）仍然可编辑，也仍然在拨号时拒绝——为一条坏字段让整个网关起不来，代价远大于收益。
- **`ingress` 从不跟随阶梯。** specific 行的 `ingress` 仍然原样生效——声明拥有的是 **egress**，永远不是运营者把一台主机变盲的权利——控制台逐主机打印 `tunnel`，所以一条 `passthrough` 行把声明它的网关弄瞎时，这件事是可见的，而不是靠推断。

使它不至于变成第二套配置面的几条：

- **它指定的是某个 egress，永远不是地址。** `proxy` 和任何 `proxy` 行一样经 `egressEndpointUrl()` 解析（§4）——用的是运营者的 `proxy.enabled` 加 `proxy.url` / mihomo 端点。一个包无法把本机流量指向它自己选的地方。
- **它的作用域恰好等于声明集合。** 查表是小写主机精确匹配，不是 glob。**通配声明（`'*'`，ADR-0026）根本不允许携带声明**——manifest 校验直接拒绝这个组合，因为 `'*'` 不是一个主机，那样的声明会把本机可达的每一个主机的出口都钉住。通配网关不投票；两个网关对同一主机给出**相反**意见时结果是沉默，而不是选一个赢家：哪个包先加载不是运营者的决定。
- **表保留 `ingress` 轴和所有未被声明的主机。** 在被声明的主机上，行的 `egress` 是惰性的，所以 `lintRules` 对每一条「显式写了 `egress`、但值被声明覆盖」的行报 `claim-owns-egress`（`reject` 行和兜底行豁免——前者没有 egress 可被遮蔽，`*` 仍然路由每台没被声明的主机）。
- **同一个开关也覆盖模型服务插件（2026-12 修订）。** 一个包就算不认领主机，也拥有它自己 wire 拨出的那条 egress；而 spawn 厂商 daemon 的插件根本不受 `proxy.includes` 支配——子进程自己持有 socket。因此 core 把完全相同的 `egress: inherit | proxy | direct` 行注入到每个「拥有可声明出口」的包（有具体认领主机，或是有至少一条 wire 的模型服务），插件再通过唯一的出口 seam（`host.fetch` / `host.egressProxyFor` 的可选 `egress`）把值交回；解析阶梯由 ADR-0022 定义。阶梯的优先级与含义都不变：`inherit` 是「没有意见」，`proxy` 指定运营者的端点，`direct` 表示不需要，回环在任何状态下都保持直连。

有两个后果是解析器「唯一真相」性质的承重墙：

- `resolveHost` 保持纯函数：调用方注入 `ResolveOptions.claimEgress`，它是**回调**而不是快照，因为回答的层级可能是**本次请求**正在运行的插件代码。控制台的 dry-run 预览注入同一个回调（`/api/admin/proxy/ingress/rules/resolve`），`RuleDecision.egressClaim: 'operator' | 'code' | 'manifest'` 记录是哪一级决定的——即使行恰好写了同一条 egress，也会这样标，因为「声明拥有这个出口」两种情况下都是事实。
- `isProxyRouted` 保留「空表 = 历史上直连」这条逃生通道，但**只在表本身就是决定者的地方保留**。声明的 egress 不是一行表，所以空表不得吞掉它——否则中继走直连、而同一主机的每个预览都写着 `proxy`，那是同一个预览/现实分裂的另一面。

控制台的声明对话框对主机行因此是**只读**的：每台被声明主机的出口来自同一次解析调用（`claimSources[].outcomes`），运营者的否决入口是插件级的开关——在插件设置抽屉里，自修订 8 起也在对话框自己的插件分组标题行上（写同一个配置字段）。这里刻意没有「写规则行」的控件：一行「意思是声明拥有它」的规则会是第二份真相，而且卸载一个插件会在它身后留下残余。

声明这个契约本身归 `docs/adr/zh-CN/0017-client-gateway-plugins.md` §1；出口（egress）是它现在携带的唯一一条传输事实。其余传输仍然归核心（ADR-0017：`relayUpstream` 是唯一的拨号路径）。

## 修订 4——接管是被「声明」的（claims 姿态）

修订 1–3 都保留了一个没被审视的前提：**接管是默认值**，规则表的职责只是把例外写出来。一次整机流量普查（25 台被代理的主机里，网关真正需要读的只有 5 台）让这个前提的代价显露出来：约 92% 的被解密字节毫无理由地被解密，而附带伤害并非理论问题——

- IDEA 除了我们能打补丁的 JBR cacerts，还维护**自己**的按主机信任库（`<config>/ssl/cacerts`），于是 `analytics.services.jetbrains.com.cn` 弹出了「不可信服务器的证书：OmniCellRouter Forward Proxy CA」；
- `github.com` 被 MITM、返回 502，IDE 里 Junie ACP 那个 215MB 二进制的下载死循环；
- 拦截器的任何一个 bug 都变成整机 TLS 事故，只能靠 `connect (mitm setup failed, blind tunnel fallback)` 兜住。

前提现在被反转：**一台主机被解密，是因为有东西「声明」了它，而不是因为没有东西禁止它。** `IngressProxyConfig.intercept` 命名两种姿态：

```yaml
ingressProxy:
  intercept: claims   # 默认
  rules:
    - { match: "*", ingress: passthrough, egress: proxy }
```

`resolveHost` 按以下顺序判定（它仍然是纯函数——声明集合由调用方传入，模块本身不 import 插件注册表）：

1. **loopback** → `direct` + 盲隧道（不变量不变）；
2. **命中的是 SPECIFIC 行**（`match !== '*'`）→ 该行的 `ingress` 原样生效，`reject` 判定永远有效；该行的 `egress` 只在这台主机没有任何声明意见时才生效（修订 5）；
3. **该主机被 live client-gateway 插件声明**（`listGatewayHosts()`，ADR-0017）→ 解密，`reason: 'claim'`，出口按声明自己的阶梯决定（修订 5），声明没有意见时才用兜底行的；
4. **`intercept: 'all'`** → 兜底行的 `egress`，解密（审计模式）；
5. **其余** → 兜底行的 `egress`，盲隧道。

这个顺序带来的后果，逐条写清，因为每一条都是决策：

- **兜底行的 `ingress` 是「默认姿态」，不是「通杀指令」。** 在 `claims` 下，`{ match: '*', ingress: intercept }` 并不会解密任何插件没声明的主机——这一行读起来比它实际做的强，所以 `lintRules` 报 `catch-all-intercepts`（仅在姿态为 `claims` 时）。新装种子是 `{ match: '*', ingress: passthrough, egress: auto }`（修订 9）。
- **`reject` 语义不变。** 兜底的 `reject` 依然是它覆盖的每一台主机的准入门，任何声明都解不开它——声明是「可以读」的许可，永远不是「可以到达」的许可。要例外，就在它上面写一条具体行。
- **`egress` 不随姿态改变。** 姿态只碰一根轴；`proxy` 行依然是 `proxy`，每条转发路径仍然调同一个解析器。（修订 5 把**被声明主机**的出口从行移到声明的阶梯上；没有被声明的主机仍然由表决定。）
- **`reason` 增加 `claim`。** 账本与控制台探针现在能说清「这台主机被解密是因为插件声明了它」，而不是让人以为是运营者写了行。

### 为什么声明集合不是第二张表

被否决的设计是 `ingressProxy.decryptRules: [...]`——一张运营者手写的「解密这些」。它的形状是错的，理由有三：

- **条目是推导出来的，不是挑出来的。** `listGatewayHosts()` 是「装了什么、开了什么」的投影。手维护一份副本就是第二份真相，每次装插件都会漂（本仓库自己的 manifest 漂移——`AUTHORITIES` 里有而 `plugin.json` 里没有——就是同一个失败低一层的样子）；
- **做决策所需的信息在被需要时已经存在。** 一台主机被声明，恰恰是因为插件必须**读**它；「解密那些正被读取的东西」是推导，任何重述它的运营者列表只可能太窄（静默失效）或太宽（正是本次修订要消除的暴露面）；
- **第二张表会让一台主机被读两遍**——§1 与非目标对 `decryptRules` 提的正是这条反对。修订「默认值」就够满足这个能力，不需要第二个表面：例外仍然写在行表里，而且是双向的（一条具体 `intercept` 行加一台主机，一条具体 `passthrough`/`reject` 行减一台）。

运营者也没有失去审计姿态：`intercept: 'all'` 恢复整机解密，而且它刻意是一个**显眼**的开关——启动 WARN、开启期间规则卡里的警告横幅、以及收紧流程里的红色提示。一个常驻的整机 TLS 接管，绝不能只活在某个 YAML 值里。

### 老装机不被静默迁移

早于本次修订的安装带着 `{ match: '*', ingress: intercept, egress: proxy }`。在新姿态下这一行并不会多解密任何东西，所以安全方向已经生效——但文件现在写着它做不到的事。控制台报 `catch-all-intercepts` 并提供 `POST /api/admin/proxy/ingress/tighten`：把兜底行改写成 `ingress: passthrough`（保留其 `egress`）、把 `intercept` 设为 `claims`，并走常规的配置保存路径（热应用，无需重启）。启动时绝不改写运营者的文件；按钮本身就是同意。

改写范围是契约级的窄：只动兜底行的 `ingress` 与姿态，别的一概不碰——具体的 `intercept` 行继续解密（那是运营者自己写的例外），其余行逐字写回，第二次点击是无操作而不是再写一遍。按钮是一次性的**迁移**入口而不是常驻控件：它只在 `catch-all-intercepts` 这条发现里渲染，并随该发现一起消失——已经收紧的表没有可收紧的东西，一个常年置灰的按钮只会是噪音。

## 修订 2——两字段 `{ ingress, egress }` 行

上面的单词枚举只是中间形态：它把两个轴又压回了同一个词里，在控制台和配置文件之间切换的操作者得记一张心理映射表（「接管 + 代理 ✓」↔ `proxy-passthrough`）。行形状现在是两个**单轴**字段——控制台每行的控件与 YAML 行逐字同一套词表：

```yaml
ingressProxy:
  rules:
    - { match: "ads.example.com",  ingress: reject,      egress: direct }
    - { match: "*.pinned.example", ingress: passthrough, egress: proxy }
    - { match: "*.internal.com",   ingress: passthrough, egress: direct }
    - { match: "*",                ingress: intercept,   egress: proxy }
```

- `ingress: intercept | passthrough | reject`——进站怎么处理：接管并解密（默认姿态）、纯隧道透传、或准入即 403；
- `egress: direct | proxy`——被放行的字节从哪出：直接本机出网，或走「代理」页配置的上游代理。

`reject` 行必须带 `egress: direct`；`reject` + `egress: proxy` 是**唯一**的非法组合，lint 报出（`invalid-rule`，保持行位），不做静默重映射。`ForwardProxyRule` 携带两个字段；运行时 `RuleDecision` **不变**（由 `ingress`/`egress` 派生出 `{ action: 'direct'|'proxy'|'reject', tunnel, … }`），每条转发路径零改动。这一版当初随附了两种旧拼法的翻译——**修订 3 已把它们彻底删除**（见下）。下文凡出现 `-passthrough` 词形，一律读作 `ingress: passthrough` + 对应的 `egress`。

## 修订 3——只有一种拼法，不做翻译

修订 1 的 `{ action }` 矩阵、初版的 `{ action, tunnel }` 组合，以及 ADR-0018 之前那些 section 键（`viaOutboundProxy` / `bypassHosts` / `mitmHosts`）的折叠，**全部删除**。留着第二个读者是最糟的组合：它保有一套控制台渲染不出来的词表，让今后每次行形状变更都变成三方合并，还掩盖了「这个文件本来就需要重写」这件事。

取而代之的规则各自只有一处：

- 缺少 `ingress` + `egress` 的行就是**无效行**——保持行位，由 `lintRules` 报出（`invalid-rule`），绝不做重新解释；
- schema 未声明的 section 键在 `resolveIngressProxyConfig` 里**直接丢弃**（不折叠、不在下次控制台保存时重新落盘）。因此升级上来的安装从出厂的默认表开始，按唯一存在的那种拼法写出自己要的行。

`normalizeRuleTable` 就是全部契约：显式 `rules` 数组（哪怕是空表）优先，否则用出厂默认表。

## 修订 1——单词 action 枚举

最初版本把一行写成 `{ action, tunnel? }`——两个字段，而 `tunnel` 命名的是**机制**（盲隧道）而不是**效果**（不接管），且与三个 `action` 值不在同一个轴上。五种可能的结局本就是一个封闭集合，所以词表干脆就是那张矩阵：

```yaml
ingressProxy:
  rules:
    - { match: "ads.example.com", action: reject }
    - { match: "*.pinned.example", action: proxy-passthrough }
    - { match: "*.internal.com",  action: direct-passthrough }
    - { match: "*",               action: proxy }
```

| action | 出口 | 是否接管 |
|---|---|---|
| `direct` | 直连 | 接管（默认姿态） |
| `direct-passthrough` | 直连 | 不接管——纯隧道 |
| `proxy` | 出站代理 | 接管（默认姿态） |
| `proxy-passthrough` | 出站代理 | 不接管——纯隧道 |
| `reject` | 无——准入即 403 | — |

基础词是**出口**，`-passthrough` 后缀是「不接管」的显式选择，不带后缀的普通形式仍是默认姿态——所以那一版里不带后缀的行含义不变。`ForwardProxyRule` 删掉 `tunnel` 字段；运行时 `RuleDecision` 保留派生出的 `{ action: 'direct'|'proxy'|'reject', tunnel: boolean }`（出口 + 是否接管），每条转发路径零改动。（这一版随附的 `{ action, tunnel }` 翻译已被修订 3 删除——那种写法的行现在就是无效行，报出、绝不重新解释。）下文凡写 `tunnel: true` 之处，一律按 `-passthrough` 拼法读。

## 决策

### 1. 一张有序表，一行就是一个主机的结果

```yaml
ingressProxy:
  rules:
    - { match: "ads.example.com", action: reject }
    - { match: "*.pinned.example", action: proxy-passthrough }
    - { match: "*.internal.com",  action: direct-passthrough }
    - { match: "*",               action: proxy }
```

`match` 是**裸主机名**的 glob（`*` 跨点，所以 `*.internal.com` **不**覆盖 `internal.com` 本身——两个都要写）。不匹配端口：CONNECT 目标在解析前已剥掉端口。`action` 五选一——五种可能的结局就是词表本身：

| action | 出口 | 是否接管 |
|---|---|---|
| `direct` | 直连本机出网 | 接管（默认姿态） |
| `direct-passthrough` | 直连本机出网 | 不接管——纯隧道 |
| `proxy` | 走出站代理策略——`proxy.enabled` + 实际端点（ADR-0022） | 接管（默认姿态） |
| `proxy-passthrough` | 走出站代理策略——`proxy.enabled` + 实际端点（ADR-0022） | 不接管——纯隧道 |
| `reject` | 无——准入阶段直接回 403 | — |

基础词是出口，`-passthrough` 后缀显式放弃接管：字节照样发往那个出口，但什么都不解密。（历史注：本 ADR 最初把这个 opt-out 写成可选的 `tunnel: true` 旗标；后折入单词本身——见上方「修订」。）

**顺序就是语义。** 没有「最具体胜出」（`*.foo.com` 与 `foo.*` 谁更具体无法定义），也没有类别优先级（`direct` 高于 `proxy` 只是没人能从表里读出来的任意约定）。先命中的规则生效，控制台会报告**命中的是哪一条**。

**为什么是一张表而不是两张。** 两个问题确实独立（「接管但直连」「纯隧道但走上游代理」都真实存在），但其中只有一个有真正的默认值：接管。所以出口必填（每个主机都要有出口，或者被拒绝），「不接管」是可选的例外，绝大多数行根本不写（旧版把这个例外拼成可选的 `tunnel` 旗标，现折入 `-passthrough` 后缀）。拆成 `egressRules` + `decryptRules` 会让操作者为「一个主机的一个问题」去读两张有序表，还把机制词（「解密」）搬上了配置面。因此本 ADR 同时退役了中间那版两张表的拼法：`egressRules` / `decryptRules` 在加载时被剥离。

### 2. 规则表覆盖不了的两条不变量

- **loopback 永远 `egress: direct` + 透传。** `isLoopbackHost` 在查表之前判定：代理或接管 loopback 目标会招致环路（前向代理 → 上游代理 → 前向代理）并破坏本地开发。因此「拒绝 loopback」在语法上写不出来——这是刻意的。
- **未命中 = `direct` + 接管。** 兜底成 `reject` 会让漏写一条规则变成整机流量总闸断掉。
  *（已被修订 4 取代：未命中的主机仍沿用兜底行的 `egress`，但只有被声明或 `intercept: 'all'` 开启时才解密，否则一律盲隧道。这条不变量的 `reject` 一半仍然成立。）*

### 3. `reject` 是准入闸，先于接管判定

被拒绝的主机在任何隧道打开之前、任何证书签发之前回 403，三条路径都如此：CONNECT（裸 socket 403，不发 `200 Connection Established`）、明文 absolute-URI、MITM 内层服务（内层 `Host` 可能与 CONNECT 目标不同）。决策写进访问日志账本（`connect (rejected by rule)` / `rejected by rule`），所以「拒绝」是可观测的，不是莫名卡死。

#### 3b. 连接上限会自愈，绝不只靠事件

`maxConnections` 在准入处执行，其账本在每个终止信号上归还名额、在清扫时与 socket 状态对账、并回收已死或静默的条目，而不是卡死。（由修订 6 增补——规则与证据都在那一节。）

### 4. `action: proxy` 是主机级、终局的

`action` 通过 `egressEndpointUrl()` 解析代理 URL——只看 `proxy.enabled` 加上实际出站端点（ADR-0022）：`manual` 模式是 `proxy.url`，`proxy.mode` 为 `mihomo` 时是带派生凭据的回环混合端口 URL（见 ADR-0022 封口修订）。它刻意**不看** `proxy.includes` / `proxy.excludes`：那两张表回答的是「哪个 provider/model」，让 provider 级列表把主机级决策降级成直连，正是这张表要消除的静默谎言。

`proxy.enabled !== true` 时 `proxy` 是**拒绝**而非回退（2026-11-30 修订）：`resolveDialEgress` 返回 `blocked`，每条拨号路径都以 502 + `EGRESS_UNAVAILABLE_MESSAGE` 作答。因为规则表否则会显示一个谎言，这个组合被双重暴露：启动告警 + 控制台横幅。

### 5. 作用域：网关替客户端处理的流量

每条转发路径都查表：`forwardTo`（明文代理 + 接管后的 h1）、`tunnel`（盲隧道）、`Upgrade:` 中继、`forwardH2`（接管后的 h2 上游），以及 client-gateway 中继（`relayUpstream`，ADR-0017 §3 —— 同一道准入门与同一套 egress：插件自己拨号上游就会静默绕过两者）。网关自身的上游调用保留 provider/model 级的 `proxy:` 策略（`providers/*`、`systemone/native`、catalog 同步走 `proxiedFetch`）——`reject` 规则永远不可能把推理打断，两套词表也不会相撞。

**两条轴现在用同一种方式强制执行「要求了代理」（2026-12 修订）。** 主机轴一直如此：规则行要求代理却没有可用端点时答 `blocked` → 502/拒绝。provider 轴曾把同一情形（`no-endpoint`）折叠成一次普通的直连 `fetch` —— 在操作者显式列入的流量上静默泄露其真实地址。现在 `proxiedFetch` 对 `no-endpoint` 抛 `OUTBOUND_REFUSED_MESSAGE`（502），包括 `proxy.enabled` 已关但 include 仍点名该调用方的情形；没有任何 include 命中的 `disabled` 仍是诚实的直连。`forwardPlainViaProxy` 在端点无法解析时也回 502 而不是直连。两条轴一句话概括：**对代理的要求永不退化为直连** —— 失败是响亮的，操作者的地址永不暴露。

一次拒绝是**网关配置**的判定，不是上游事实；整条观测链都必须照此表述，否则操作者会去查错东西（2026-12 修订）：

- **它绝不给健康的模型降温。** `OutboundEgressRefusedError` 带 `status: 502`，若没有独立分支，`ErrorClassifier` 会把它当成「计入的网关故障」，于是一个写错的 `proxy.url` 就会把本身没问题的 provider 熔断。该错误**按类识别**（`code === 'outbound_egress_refused'`，绝不按文案），返回 `shouldTripBreaker: false` / `isInPlaceRetriable: false`（判定来自配置，重试不可能改变它），并保留 `isRetriable: true` —— include 是 provider/model 级的，因此故障转移到兄弟候选是合理的。
- **探活上报「拒绝」，而不是「主机不可达」。** `ProbeResult.egress` 表示**实际拨出**的 egress，而一次拒绝什么都没拨：`no-endpoint` 在判定里解析为 `direct`，所以只读 `egress` 会宣称一次根本没发生的直连。`egressRefused: true` 随之携带，hint 码为 `egressRefused` —— 一句配置层的话（「未配置出站代理」），而不是 `unreachable`（那会把操作者赶去查 DNS 与防火墙，而修法其实在代理页）。

放置位置带来的后果：规则表挂在 `ingressProxy.` 下，因此治理前向代理/中继流量。网关自身基础设施调用的主机级出站明确不在范围内；要覆盖它们，需要把规则表提升到顶层 `egress:` 并同步退役 `proxy.includes/excludes`。

### 6. 没有迁移面——退役键直接丢弃，不折叠

已被修订 3 取代。ADR-0018 之前的那些键（`viaOutboundProxy`、`bypassHosts`、`mitmHosts`，以及中间形态的 `egressRules` / `decryptRules`）不属于 schema，由 `resolveIngressProxyConfig` 直接丢弃；既不折叠，也不逐键告警——一个仍在读取死掉的表面的墓碑不是迁移，而是第二份实现。

仍带着它们的安装因此落到出厂默认表（`* → intercept + proxy`），并把行重写成：

| 旧表面 | 等价的一行 |
|---|---|
| `bypassHosts: [<host>]` | `{ match: <host>, ingress: passthrough, egress: direct }` |
| `bypassHosts: [{ host: <host>, viaProxy: true }]` | `{ match: <host>, ingress: passthrough, egress: proxy }` |
| `viaOutboundProxy: true` | 兜底行的 `egress: proxy` |

不升 schema：v1 磁盘 schema 本来就没声明过这些键，丢弃它们是收缩而不是版本变更。新装模板种子为 `enabled: false` + `rules: [{ match: '*', ingress: passthrough, egress: proxy }]`（修订 4——种子曾是全量接管）——一条兜底：全部盲隧道，出口走上游代理，只解密网关插件声明的主机。监听器是总闸，所以这条种子在操作者打开代理之前不路由任何流量。`reject` 永不出厂。

有一个退役键是「从不告警」这条规则的刻意例外（ADR-0008 §3，2026-12 修订）：`ingressProxy.requireCredential`，它的移除是一个 v9→v10 配置迁移步骤，会删掉它并发出一次性告警。它的消失不是收缩一个未使用的表面——它把一个「每条连接都要凭据」的监听变成了不做任何认证的监听——所以必须让操作者被告知，而不是自己发现。v10 布局不新增任何磁盘路径（该键是被删除，不是被替换）。

### 7. 控制台是契约的一部分

有序表只有在能被提问时才可读，所以 `POST /api/admin/proxy/ingress/rules/resolve` 针对**未保存**的表返回：

- `warnings`——lint 码（`invalid-rule`、`unreachable-rule`、`no-catch-all`、`catch-all-intercepts`、`proxy-rule-without-proxy`），带操作者所写那一行的下标；措辞由控制台通过 i18n 渲染，规则归后端所有；
- `decision`——探针主机的 `{ action, tunnel, reason, ruleIndex, match }`，由代理路径调用的**同一个** `resolveHost` 产出。自修订 4 起，响应还带上 `intercept`、`claimed`（live 声明集合，或请求体里未保存的姿态）与 `claimSources`（同一集合按插件归组，控制台用它回答「哪台主机是谁声明的」；每个条目还带上它的声明集合要的 egress（修订 5）和对话框逐主机打印的 `outcomes`（各自带 `egressClaim` 归因）），因为这两者现在决定了「没有任何具体行命中的主机」的 `tunnel`——预览若省略它们，回答的就不是代理真正在回答的那个问题。

控制台只说这一行**自己的两个字段**：一个下拉是 `ingress`（接管 / 透传 / 拒绝），一个开关是 `egress`（直连 / 代理），探针的回答也用同样的两个词——所以「UI 词表」不是另一套词表，它就是 schema 本身。这份镜像由 `ingress-proxy-console-vocabulary-parity.test.ts` 对着后端运行时的取值表（`RULE_INGRESSES`、`RULE_EGRESSES`、`RULE_WARNING_CODES`）做一致性校验；控制台没有对应句子可渲染的 lint 码会导致类型检查失败，而不是悄悄落到一句错的话上。

新增行插入在兜底规则**之前**并继承其 `egress`——追加在兜底之后将永不命中，那读起来是「功能坏了」而不是「你放错位置了」。重排用 ↑↓ 按钮而非拖拽：列表在滚动容器里，且必须保持键盘可达。

操作系统的代理集成（`global-proxy.ts`）现在从规则表推导绕过列表：字面（非 glob）的 `egress: direct` 行恰好就是「根本不该发给代理」的主机。`proxy` 行必须到达代理，`reject` 行必须到达代理才能被拒——所以 `reject` 即使 `egress` 是 `direct` 也被排除在绕过列表之外。这也修掉一个旧的不一致——`bypassHosts` 曾被写进 OS 绕过列表，哪怕它的出口是「经代理」。

> **修订——全局代理只有一个 OCR 目标：入站转发代理。** 早先的「系统代理」/双目标模型已退役，由独立的全局代理表面取代（`global-proxy.ts`、`/proxy/global`，位于「代理」分组第一项）。它通过系统代理方式接管整机 OS 代理，并唯一指向入站转发代理，也就是整机唯一的入口：机器上任何遵循 OS 代理的应用都会经过入站规则表，并按每行的 `egress` 决策转发，因此这些应用会沿着同一套策略走出站代理，而不是直接接入出站核心的混合端口。控制台、设置向导与 PAC 文档都只公开入站代理；出站核心的混合端口永不再作为系统代理、PAC 或 OS 目标出现，其生成配置携带由控制器密钥派生的认证凭据，未携带凭据的直接接入会被拒绝（ADR-0022）。因此绕过列表只有一份：回环加上字面 `egress: direct` 的行。
> 专用的「全局代理」页面（`/proxy/global`）以明确的捕获模式选择开场——系统代理或 TUN，且两种模式统一进入同一张入站规则表。TUN 捕获层由出站核心承载（ADR-0022）：生成的核心配置启用 TUN 设备、自动路由与 DNS 劫持到 fake-ip 空间，把捕获的 TCP 流量送入入站代理，拒绝 UDP/443 让 QUIC 客户端回退到 TCP，并通过嗅探 HTTP/TLS 还原主机名。入站代理是 HTTP 代理（TLS 走 CONNECT），因此非 HTTP 的 UDP 及依赖 UDP 的协议不在覆盖范围内。由于 TUN 会捕获整机流量，入站代理自身的 `direct` 出站不能再裸拨目标，否则会被 TUN 再次捕获形成回环：TUN 激活时核心额外生成一个仅监听回环、带凭据（由控制器密钥派生）的 HTTP 监听器，生成规则的第一条让该监听器直达 DIRECT，入站代理的 `direct` 拨号路径改走该监听器作为直通旁路。TUN 激活属于整机级归属：核心必须由网关拉起（已存在的运营者自有核心绝不被重载 TUN，避免网关退出后仍劫持整机），TUN 与系统代理模式互斥（启用 TUN 会在捕获确认开启后清空系统代理——无论由谁设置，见修订 11；启用系统代理或清空会同时退出 TUN），占用标记 `<ocrHome>/ingress-proxy/tun.json`（平台、入站端口、直通旁路端口与监听器名）用于崩溃/重启/入站就绪后的恢复。激活是否成功以核心控制器报告的 TUN 已启用为准，而不是仅凭健康探测；激活失败会把核心回滚到普通配置并清除标记。可用性按平台、核心二进制、权限（管理员 / root；Linux 还需 `/dev/net/tun`）探测：`GET /api/admin/proxy/global` 返回 `tun: { available, reason?, elevation, active, configured, selected, restoring, ingressPort?, directPort? }`，且仅在可用时把 `'tun'` 放入 `availableModes`。`selected` 表示操作者选定的捕获模式：它独立于 `tun.json` 标记，持久化在 `<ocrHome>/ingress-proxy/global-proxy-mode.json`，因此当一次启动无法恢复 TUN（拒绝授权、TUN 不可用、启动失败）时，失败闭合标记被清除而 `selected` 仍为 true；控制台会在除全局代理页以外的每个页面显示提示条，指向全局代理页，且该页的 TUN 卡片默认选中并提供启用按钮。`restoring` 表示一次自动恢复（启动恢复或看门狗自愈）正在进行——通常正等待系统授权对话框（期间 `enableTunCapture` 通过 `onBeforeTunActivate` 将写入 `tun.json` 推迟到授权通过之后、核心启动之前）——因此控制台不会把 `selected && !active` 当作已结束的失败：会显示「正在恢复」而不是「未启动」之类措辞，并在该次尝试结束前禁用启用按钮；同样的三个布尔值（`selected`、`active`、`restoring`）也以纯内存/缓存读取的方式附着在 `GET /api/admin/status`（`globalProxy.tun`）上，使全站提示条无需轮询 `/api/admin/proxy/global`、不触发任何 OS 代理子进程。显式的全局代理退出或切换到系统代理会清除或替换这条记录。`POST /api/admin/proxy/global/enable` 携带 `{ mode: 'tun' }` 时，前置条件失败返回 409（`ingress-not-running`、`platform-unsupported`、`binary-missing`、`privilege-required`、`driver-missing`、`system-proxy-clear-failed`、`port-alloc-failed`，以及 `detail` 指名设备的 `tun-conflict`，见修订 11），激活失败返回 500（`tun-start-failed`、`core-start-failed`），未知模式返回 400 `invalid-mode`。控制台据此展示具体不可用原因，且只有后端报告激活时才显示 TUN 已启用。
> 专用的「全局代理」页面（`/proxy/global`）是启用或清空 OS 指针的唯一表面；其余表面只保留状态、复制与清空动作，并链到该页面。快照槽仍然只有一份，且永远保存 OCR 之前的原始状态：首次启用记录它，重复启用只做刷新，绝不重读 OS（此刻那里的值是我们写的）；入站端口变化时只重写指针，保留 OCR 之前的快照内容。清空即退出全局代理：直接抹掉 OS 代理设置，而不是回放快照（2026-12 修正，见 ADR-0022）。旧「系统代理」模块留下的快照（`system-proxy.json`）作为迁移输入读取；其中 OS 仍指向已退役 Clash 混合端口的快照会在 sidecar 启动时恢复原始设置，而不是改指别处，因为该端口现已封口。启用以入站代理已启用且正在运行为前提——把 OS 指向死端口离断网只有一步。TUN 捕获遵循同样的门控以及上述归属、激活验证与回滚规则。

> **修订（2026-12）——TUN 捕获必须持续生效，且绝不能泄漏到另一种模式。** 激活时在持久化端口仍可绑定时复用它们，使标记永远不会指向核心并未持有的监听器；对健康且归属网关的核心重新启用时热重载（`PUT /configs`）而不是杀掉并重启核心，只有核心缺失或已退出才重新拉起。停用必须回读控制器报告的 TUN 状态加以确认（补丁返回 `204` 不能作为证据），并对回读重试；控制器卡死或忽略补丁时，强制停止归网关所有的核心（绝不动运营者自有核心）后才接受 TUN 已关闭。运行时看门狗每五秒探测一次标记与控制器状态，且永不抛出拒绝（未处理的拒绝可能拖垮整个网关）：健康核心丢失 TUN 时先热重载自愈，失败再走受控重启，带指数退避且连续失败最多三次后回滚并清除标记。入站代理在 TUN 可能仍在捕获时停止（或启动失败且没有安排重试）时，看门狗立即解除捕获，而不是把整机流量继续导向死端口；恢复与每次自愈都会重新校验持久化端口，若旧回环端口已被其他进程占用则分配新端口。标记丢失但生成配置仍残留 TUN 段时，同一轮探测也会清理。看门狗与显式停止/退出核心串行执行，并在其期间暂停，确保排队的自愈绝不可能在操作者停止后重新拉起 TUN。
> 模式互斥双向清理另一模式的残留：启用 TUN 前清空网关持有的 OS 系统代理快照与指针（清空后若指针仍指向入站代理则以 `system-proxy-clear-failed` 拒绝）；退出 TUN 时即使标记已不存在也会解除运行时 TUN 并擦净生成的核心配置，因为仍带 TUN 段的生成配置会在下次 reconcile 时复活捕获。停止核心（`POST /api/admin/proxy/mihomo/stop`）会把清除标记与擦净生成配置中的 TUN 段作为停止流程的一部分；运营者自有核心始终被拒绝且不改动。

## 后果

- 两个概念取代四套机制：逐主机「字节往哪走」与「这条连接要不要被接管」，由一张有序表的一行回答。
- MITM 传输的出站漏洞被补上：被接管的主机可以独立于其他主机选择直连、经代理或拒绝。
- 「拒绝」变得可表达，并且在账本里可观测。
- `h2-forward` 与 h1 转发器不可能再对出站有分歧（两者都调 `resolveDialEgress`）。
- 页面上三段式的出站 UI（全局开关 + 逐行勾选 + 一个经主机名伸手进去的 provider 级列表）与单独的 MITM 白名单，收敛成一张规则卡。
- 用 `mitmHosts` 的安装失去 opt-in 白名单模式；自修订 4 起白名单姿态**就是默认**（`passthrough` 兜底 + 插件声明集合），而 `intercept: 'all'` 是显式回到全量抓包的路。
- 解密跟随能力：安装一个 client-gateway 插件就是授予它接管的动作，卸载则在下一个请求撤销该授予（声明集合每次现读，绝不缓存）。
- 设置了 `proxy.includes` 并指望它门控转发流量的配置，现在会看到规则表胜出。这是有意的纠正，也是 `proxy` 经 `egressEndpointUrl()` 解析的原因。

## 非目标

- **给接管轴再开一张表。** §1 已否决——一个主机读两遍，还把默认值升格成机制。
- **把 `proxy.includes` / `proxy.excludes` 也改成第三张表。** 那两张表匹配的是 `provider/modelId`（一个字符串三种解释：裸 provider、裸 model id、子串），不是主机；共用 `match` 字段名只会制造混淆。它们也没有「第三套表征互相打架」的问题，而那正是本 ADR 的动因。若那个表面将来需要同样处理，它该有独立 ADR——包括「include 列表是**模型**白名单，所以未列出的调用方（catalog 同步、logo 拉取、探活）永远直连，空列表则完全不走代理」（ADR-0022 修订）这个已知特性。
- **CIDR / IP 段匹配。** `globMatch` 是字符串 glob，`10.0.0.0/8` 没有意义。IPv4/IPv6 字面量按普通字符串匹配。
- **端口级规则。** 规则只匹配裸主机名。
- **覆盖 loopback。** 任何规则都不能代理、拒绝或接管 loopback 目标。
- **逐规则元数据**（标签、备注、命中计数）。这是路由表，不是清单。

## 修订（2027-01-02）—— 已走代理的主机可由 `proxy.hostRules` 再调度

入站规则表仍然只决定该主机是否使用出站代理。一旦选定走代理（包括有端点时的 `auto`，以及强制 `forward.tcp=proxy` 的拨号），`proxy.hostRules` 可以把该主机名改成直连，或送到命名端点 / 代理分组（ADR-0022）。UDP 转发不变，仍走主端点。
