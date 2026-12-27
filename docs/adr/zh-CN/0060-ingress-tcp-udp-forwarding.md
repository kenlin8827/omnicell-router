# ADR-0060 — 入站代理的原始 TCP / UDP 转发（SOCKS5 入口 + 转发开关）

- 状态: 已接受（已实现）
- 日期: 2026-12-17
- 扩展: ADR-0018（入站代理规则表）、ADR-0022（mihomo 出站核心）、ADR-0008（入站回环免认证契约）。

## 背景

入站代理原本只有 HTTP 代理监听器：承载 HTTP/1.x、HTTP/2 与 CONNECT 隧道的 HTTPS。两种整机流量捕获模式——系统代理与 TUN——因此只能把 HTTP(S) 流量送进规则表。原始 TCP（SSH、数据库、IMAP）与 UDP（QUIC、DNS-over-UDP、游戏/语音）没有穿过同一策略的通道：系统代理模式从不写 OS 的 SOCKS 设置；TUN 模式把所有 TCP 送进 HTTP 监听器（无法解析非 HTTP 字节），并直接 REJECT 捕获到的 UDP。

要求：**两种捕获模式都必须能把 TCP 与 UDP 转发到出站代理，且由可配置开关控制**，同时 HTTP/HTTPS 继续按有序规则表（解密或盲隧道）处理。

## 决定

### 1. 回环 SOCKS5 入口共享规则与出口策略

`ingressProxy.socksPort`（默认 **4556**）在 HTTP 入站同一进程内启动一个仅回环、免认证的 SOCKS5 监听器（`ingress-proxy/socks.ts`）（端口变更经监听器生命周期生效，见下方 2026-12-19 修订）：

- 支持 **CONNECT**（RFC 1928）与 **UDP ASSOCIATE**。BIND 被拒（`0x07`），不支持的地址类型被拒（`0x08`），UDP FRAG 分片直接拒绝而不重组。非零 ASSOCIATE DST.PORT 把回包钉在 TCP 对端与该端口上；端口 0 则由 TCP 对端的首个数据报钉住。
- 它调用与 HTTP 入站**相同**的准入闸门（`isRuleRejected`）和出口解析器（`resolveConnectEgress` / `resolveUdpEgress`）——只有一个策略点。
- 仅回环绑定沿用现有免认证入站契约：`host` 必须是字面回环地址，非回环绑定启动时拒绝。

### 2. `ingressProxy.forward.{tcp,udp}` 开关

新增配置段：

```yaml
ingressProxy:
  socksPort: 4556          # 默认；不得与 port 相同
  forward:
    tcp: rules             # rules（默认）| proxy | direct
    udp: reject            # reject（默认）| proxy | direct
```

- `forward.tcp = rules` 逐主机按有序规则表决定（未命中主机保持直连）。`proxy` 强制走出站代理，未配置出站端点时**拒绝**（`blocked`，SOCKS5 `0x03`）。`direct` 强制直连。回环目标永远直连，`reject` 规则永远优先于开关。
- `forward.udp = reject` 拒绝 UDP ASSOCIATE（`0x07`），QUIC 回退到 TCP。`direct` 直接转发数据报。`proxy` 经支持 UDP 的出站端点转发；没有时直接拒绝，绝不静默丢弃或泄露为直连。
- **UDP 需要支持 UDP 的出站代理**：仅 `proxy.mode=mihomo`（混合端口，凭据由控制器密钥派生）或 `proxy.mode=manual` 且 `proxy.enabled=true` + `socks5://` URL。HTTP/HTTPS 代理无法承载数据报。`saveConfig` / `saveRawConfig` 在缺少此类端点时以明确错误拒绝 `forward.udp=proxy`；未知开关值回落默认值（`rules` / `reject`）。
- `forward` 逐请求读取实时运行时配置，保存即热生效。保存后的 `socksPort` 变更经监听器生命周期（2026-12-19 修订）重新绑定，不再等待网关重启；在「立即应用」之前，运行中的监听器仍停在已经绑定的端口上。

### 3. 出站拨号支持 SOCKS5 与 HTTPS 代理

`egress.ts`（`parseProxy` / `openViaProxy`）在 `http://`、`https://` 之外新增 `socks5://` / `socks5h://`：

- SOCKS5 出站：greeting、可选 RFC 1929 用户名/密码认证、CONNECT。`socks5UdpAssociate` 打开上游 UDP 中继并封装/解封 RFC 1928 UDP 头。
- `https://` 代理：先与代理本身做 TLS（IP 字面量省略 `servername`），再发 HTTP CONNECT。
- `socks5-wire.ts` 由出站拨号器与入站 SOCKS5 监听器共用，地址编解码只存在一处。

### 4. 系统代理模式同时把 OS 的 SOCKS 设置指向该入口

接管系统代理期间，OS 快照/还原除 HTTP(S) 外也覆盖 SOCKS：

- Windows WinINET：`ProxyServer` = `http=<target>;https=<target>;socks=<socksServer>`。
- macOS `networksetup`：`-setsocksfirewallproxy <service> <host> <port>`（关闭时还原或置 off）。
- GNOME `gsettings`：`org.gnome.system.proxy` 的 `socks.host` / `socks.port`。
- 旧版快照缺少该字段时只还原其记录过的内容。已拥有同一目标时再次启用会幂等地重写指针（保留接管前的快照载荷），使迁移后的 `socksPort` 生效。状态负载暴露 `socksServer` 与转发开关。

### 5. TUN 捕获：密封的 mixed 直连监听器 + TCP/UDP 规则

TUN 捕获生成的 mihomo 配置新增：

- 一个**密封的回环 `mixed` 监听器**（`ocr-direct`，`udp: true`，凭据由控制器密钥经 `mihomoAuthParts` 派生），第一条规则 `IN-NAME,ocr-direct,DIRECT`。它是网关自身直连出口在两种传输上的绕行通道：TCP 用 HTTP CONNECT，UDP 用 SOCKS5 UDP ASSOCIATE。否则本进程的直连 TCP 或原始 `udp.send` 在 TUN 激活时会被再次捕获并送回入站代理（成环）；mixed 监听器在 TUN 之外直接 DIRECT 出网。
- 一个指向入站监听器**当前已绑定** SOCKS 端口的 **SOCKS5 出站** `OCR-SOCKS`（`udp: true`），并与 `mixedPort`、`controllerPort`、`ingressPort`、`directPort` 一起参与端口冲突检查。监听器运行期间，保存 `ingressProxy.socksPort` 不会移动 `OCR-SOCKS`；「立即应用」重新绑定监听器，并把 sidecar 重渲染到新端口。
- 规则顺序（存在 SOCKS5 出站时）：
  1. `IN-NAME,ocr-direct,DIRECT`
  2. `AND,((NETWORK,UDP),(IN-TYPE,TUN)),OCR-SOCKS`（`forward.udp !== reject` 时），否则 `...,REJECT`
  3. `AND,((NETWORK,TCP),(IN-TYPE,TUN),(DST-PORT,80)),OCR-INGRESS`
  4. `AND,((NETWORK,TCP),(IN-TYPE,TUN),(DST-PORT,443)),OCR-INGRESS`
  5. `AND,((NETWORK,TCP),(IN-TYPE,TUN)),OCR-SOCKS`

HTTP/HTTPS TCP 仍进入解密的 HTTP 入站（由规则表决定解密或盲隧道）。其余 TCP 端口属于原始 TCP，按 `forward.tcp` 进 SOCKS5 入口。捕获的 UDP 按 `forward.udp` 进 SOCKS5 入口（或拒绝）。`IN-TYPE,TUN` 保证 OCR 代理自身经混合端口的流量不会命中这些规则。不带 `socksPort` 的直接渲染（旧调用方/测试）保持原有的三条规则且 UDP 拒绝。

## 后果

- 原始 TCP 与 UDP 在系统代理和 TUN 两种模式下都走同一套有序准入/出口策略，且每种传输有独立开关。
- SOCKS5 入口免认证且只监听回环，与 HTTP 入站一致，不得放宽。
- 缺少 SOCKS5/mihomo 出站时 `forward.udp=proxy` 在保存配置时即失败，而不是逐包失败。
- TUN 激活时直连 UDP 经密封 mixed 监听器中转，避免捕获环路。
- 发往 80/443 的非 HTTP TCP 仍进入 HTTP 入站（其会窥探 TLS/HTTP，必要时盲隧道转发）。

## 修订（2026-12-19）— 监听器生命周期：诊断、重试、免重启应用

两个监听器过去只在启动时拉起一次（fire-and-forget）：启动失败只在状态里留一句 Bun 原文 `Failed to listen at 127.0.0.1`，唯一的恢复手段是重启整个网关——即使原因是端口被占，而占用者（另一个 OCR 实例、别的程序）迟早会退出。启动冻结字段（`enabled` / `port` / `socksPort` / `host` / `caDir`）的修改也要等同一次重启。这套契约的两端都移入 `ingress-proxy/lifecycle.ts`——它是入口运行时状态的唯一写入者：

- **两个监听器同生共死。** 一次启动、一个决策：SOCKS 绑定失败会关闭已绑定成功的 HTTP 监听器，并且报告里说明这一点（`errorDetail.closedListener`）——只怪 SOCKS 端口的状态会掩盖整个入口已下线的事实。
- **先分类，再上报。** `startIngressProxy` 在创建任何资源之前（端口被占时不做数据目录迁移、访问日志初始化、CA 工作），先用临时绑定对两个端口做绑定闸（`probeIngressPorts`）；每个失败都带机器类别——`port_in_use`（尽力给出占用者的 pid 与进程名）、`bind_refused`（操作系统拒绝的 errno）、`start_failed`（其余一切）。控制台对已知类别本地化，未知类别回落英文原句。
- **绑定类失败只要配置说代理该跑就一直重试。** 退避 1s/2s/5s/10s/30s，之后每 60s 一次，无上限——占用者随时可能退出；每拍只花两次被拒的绑定（先探测，端口被占时不创建任何东西）。配置类失败从不在定时器上重试：只有保存会改变其原因，而保存会 reconcile。
- **保存即 reconcile。** 每次成功的 `saveConfig` / `saveRawConfig` 之后（它们是启动冻结字段仅有的写入者）：已启用且未运行 → 立即拉起；已停用 → 取消排队的重试并清除失败记录。运行中的监听器绝不会被一次保存停掉——停用保持「待停止」状态，因为杀掉它会切断在途的客户端隧道。
- **免重启立即应用。** `POST /api/admin/proxy/ingress/restart` 先探测新端口：绑不上就拒绝（409），绝不动正在工作的监听器；否则先关旧、等关完、再起新（h2 连接池是进程级的，顺序固定）。开关为关时即停止监听器。TUN 语义不变：启动失败仍解除捕获，主动停止以自己的原因解除捕获，这里不会自动恢复捕获。
- **可重复启动的前提。** `initProxyAccessLogPersistence` 现在每个目录只初始化一次（过去重复启动会把已持久化的历史重复追加进环形缓冲、并每次调用叠一个 24h 清理器），公共监听失败时会连同内部监听一起清掉准入清扫定时器。
- `utils/port-holder.ts` 是唯一的「本机这个端口谁在监听」查询（异步、有超时）；两个 sidecar 里的拷贝已删除。

## 修订（2026-12-18）— 密封上游旁路与所有权 fail-closed

只排除回环地址不能阻止 TUN 成环。`proxy.mode=manual` 下，网关连接**远端** HTTP/HTTPS/SOCKS5 代理的第一跳会经物理默认路由离开，本机再次被 TUN 捕获后，可能不断送回同一入站和代理。全局 `DST-PORT` 排除也不是正确修复：它会误放行业务目的地恰好使用相同远端端口的正常流量。

- **两个由核心持有的密封监听器。** `ocr-direct` 继续作为 DIRECT 旁路；TUN 状态新增 `upstreamPort`，对应 `ocr-upstream`，其 `IN-NAME,ocr-upstream,OCR-UPSTREAM` 规则紧随 DIRECT 规则。非回环 manual `proxy.url` 会渲染为真实的远端 HTTP/HTTPS/SOCKS5 出站（HTTPS 带 `tls`/`sni`，SOCKS5 带 `udp: true`）。网关只连接带认证的回环监听器，由具备 `auto-detect-interface` 保护的 mihomo 连接远端代理及最终目标。TCP CONNECT 与 SOCKS5 UDP 共用此设计，不在网关内手工嵌套 UDP 中继。
- **规则顺序属于安全边界。** 密封 DIRECT、UPSTREAM 规则最先匹配；精确的 `(IN-TYPE,TUN + 代理主机/IP + 代理端口) -> DIRECT` 只作为遗留原始拨号的最后兜底；UDP、TCP 80/443 和其余 TCP 规则排在其后。TUN 配置还排除 `127.0.0.0/8`、`::1/128`，并把 manual 代理域名加入 `dns.fake-ip-filter`，防止豁免的直连拿到 fake IP。不增加私网、局域网、网卡名或全局监听端口排除。
- **网关所有出站共用同一决策。** 非回环 DIRECT TCP/UDP 走 `ocr-direct`；当前配置的远端 manual 代理第一跳重写到 `ocr-upstream`（无关的显式代理会被拒绝，绝不静默送往错误出站）；字面回环 URL 始终直连。覆盖 h1/h2、CONNECT、SOCKS5、UDP、Bun/Node `fetch` 以及基础设施、目录和插件请求。`openViaProxy` 内部也强制重写，不能由调用方绕过。
- **持久标记而非易失运行时布尔值才是安全边界。** 只要 `tun.json` 存在，孤儿核心或重载中的核心就可能仍持有 OS 路由。监听器、控制器密钥或端点缺失时返回 `tun-direct-unavailable` / `tun-upstream-unavailable`，绝不回退原始直连。reconcile 不再于重载前提前清除 runtime-active 标志。
- **只有确认解除捕获才能清除所有权标记。** 停用、启用/恢复失败、启动 reconcile 和入站启动失败，只有在控制器接受 `tun.enable=false`，或明确确认此前由 OCR 启动的核心已停止（拥有者 PID 已失效且控制器不再存活）后才清除标记。单纯健康探测失败不是进程退出证据。否则保留标记并 fail-closed；显式停用失败报告 `tun-stop-failed`，外部核心无法解除捕获时同样遵守。
- **旧标记显式升级。** `upstreamPort` 仅在读取旧状态时可选。enable/resume 会补充分配，并强制现有核心 reload/restart，不能把刚补写的标记误认为运行时已经监听。

### 修订（2026-12-17）— 网关自身出站 SOCKS5 + TUN 完整性

- **网关自身的出站请求也支持 SOCKS5。** `globalProxyEndpoint` 在 `http(s)://` 之外接受 `socks5://` / `socks5h://`，因此 `proxy.mode=manual` 的 SOCKS5 URL 同样作用于 `proxiedFetch` / `fetchViaProxy`，不再只限于入站拨号。Bun 原生 fetch 的 `proxy` 选项在这里只支持 HTTP 代理，所以 SOCKS5 端点无论 Node 还是 Bun 都走 `nodeProxiedFetch`：HTTP 目标先 SOCKS5 CONNECT 再发 origin-form HTTP/1.1（仅 HTTP 代理用 absolute-form），HTTPS 目标复用 `openViaProxy` + TLS。展示用 origin 用 `scheme://host[:port]` 推导（WHATWG `URL.origin` 对 SOCKS 方案返回 `"null"`）；凭据只留在可拨号的 `url` 中。
- **TUN 补齐 IPv6 捕获。** 生成配置在 TUN 时设置顶层 `ipv6: true`、DNS `ipv6: true` 与 `fake-ip-range6: fc00::/18`；现有 `IN-TYPE,TUN` 规则与地址族无关，IPv6 TCP/UDP 因此进入同一入站/SOCKS 路由，不再从隧道外泄。非 TUN 配置保持历史的 `ipv6: false`。
- **TUN DNS 劫持覆盖 TCP DNS。** `dns-hijack` 为 `['any:53', 'tcp://any:53']`。
- **Windows `wintun.dll`。** 二进制安装器把 release zip 中的 `wintun.dll` 与 `mihomo.exe` 同目录落盘（其余条目仍忽略；`InstallMihomoResult.extras` 报告落盘的伴侣文件）。`checkTunAvailability` 在权限通过后若找不到可接受的 `wintun.dll`，返回 `driver-missing`。副本只有在字节匹配该架构固定的官方 DLL 摘要时才计入，System32 与 PATH 上的副本同样如此。
- **控制台 TUN 运行环境安装器。** `POST /api/admin/proxy/tun/install`（NDJSON，传输 ID `tun`）补齐 `checkTunAvailability` 报告的缺失项，用户无需手工放文件：`binary-missing` 时安装 Clash 核心（尊重配置的 `proxy.mihomo.binaryPath`），Windows `driver-missing` 时安装驱动（MetaCubeX 归档只含 `mihomo.exe`）。Wintun 0.14.1 归档从 wintun.net 下载并校验固定 SHA-256，按宿主架构解压后原子写入核心同目录。Linux 的 `/dev/net/tun` 与提权仍需手工处理；控制台只会在下载能解决该拒绝原因时显示安装按钮。
- **TUN 下始终校验 SOCKS 出口端口。** sidecar 渲染始终传入 `socksPort`，mihomo 始终生成 `OCR-SOCKS`（`forward.udp=reject` 时其余原始 TCP 仍需要它），因此 `socksPort` 现在始终参与 TUN 端口冲突检查，而不是仅在开启 UDP 转发时。
- **TUN 启用时复查 UDP 出站能力。** `enableTunCapture` 在 `forward.udp=proxy` 但无 mihomo 混合端口 / `socks5://` 手动端点时抛出 `udp-egress-missing`（HTTP 409，控制台有独立本地化报错），覆盖绕过保存校验的手改配置。

## 修订（2026-12-21）— TUN 使用已绑定 SOCKS 端口、回环探测、校验后的 Wintun

- **捕获模式指向已绑定端口。** 入站监听器运行期间，全局代理状态/启用、TUN 启用/恢复/渲染、PAC 脚本与客户端入站端点都使用 `liveIngressListenPorts`（`getIngressProxyStatus().port` / `.socksPort`）。保存并改动 `port` / `socksPort` 不会挪动该绑定，直到「立即应用」。成功的 `POST /api/admin/proxy/ingress/restart` 随后把 sidecar reconcile 到新绑定，并把仍在运行的 TUN 标记改到新的 HTTP 端口。
- **「立即应用」在关闭监听器之前拒绝非回环主机。** `probeIngressPorts` 在任何临时绑定之前执行 `assertIngressProxyBindSafety`，因此保存成 `0.0.0.0` 这类主机会被拒绝，正在工作的监听器保持运行。应用接口回答 `409 ingress-bind-refused`。启动仍记为 `start_failed` 且不重试宽绑定，因为 `bind_refused` 只留给重试阶梯能够自行恢复的操作系统拒绝绑定。
- **重叠的「立即应用」会排队执行。** `restartIngressProxy` 把并发的控制台应用排成一队，每一次探测、关闭和启动都等上一次结束。两次重叠探测若都把当前端口当成自己已持有，会关掉第一次启动刚绑上的监听器，HTTP 与 SOCKS 随后一直下线，直到重试阶梯把它拉回。
- **`wintun.dll` 只有匹配固定的官方摘要才会被接受。** zip 的 SHA-256 校验下载；各架构 DLL 的 SHA-256 校验 TUN 将加载的文件，无论它位于核心旁、System32 还是 PATH。自行写入的 `.sha256` 旁路文件不是信任根。未通过校验的核心旁文件会从经过校验的下载替换。
- **网关捕获会脱敏 UTF-8 正文。** 请求与响应旁路文件在写入 `.bin` 之前，用请求头调用 `redactUpstreamBody`（`maxChars: 0`，`collapseWhitespace: false`）。二进制正文保持字节不变。
- **SOCKS5 UDP ASSOCIATE 在客户端声明了端口时遵守该端口。** 非零 DST.PORT 把关联钉在 TCP 对端地址与该端口上。端口 0 仍由 TCP 对端的首个数据报钉住。之后来自另一个本地套接字的数据报不能抢走该关联。

## 修订（2026-12-27）— 提权不再是手动的（ADR-0065）

“Linux 上 `/dev/net/tun` 与提权仍为手动”这一表述予以修订：提权改为按需申请，且只为代理核心申请。`/dev/net/tun` 检查不变，仍先于权限判断。原来的“权限”现在是 `elevation`——网关自身已提权时为 `granted`，可以请系统启动提权核心监管者时为 `prompt`——而 `privilege-required` 只保留给无法显示授权对话框的会话（SSH、无显示器或无 polkit agent 的 Linux 会话）。

“所有权只在捕获被确认关闭后才清除”不变。对受监管的核心，“已停止”的正面证明是其监管者的状态离开 `running`，因为本进程根本看不到被提权的 pid。
