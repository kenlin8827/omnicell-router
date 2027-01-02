# ADR-0065 — 按需为代理核心提权：网关不提权也能用 TUN

- 状态：已接受（已实现）
- 日期：2026-12-27
- 取代：无。扩展 ADR-0022（核心归属新增第三种取值 `supervised`），并修订 ADR-0018 的 TUN 权限前置条件与 ADR-0060 中“提权仍为手动”的表述。

## 背景

整个产品里只有 TUN 捕获需要操作者账户默认不具备的权限：创建 TUN 设备并接管整机路由（Windows 的 Wintun、macOS 的 utun、Linux 的 `/dev/net/tun` + `CAP_NET_ADMIN`）。其余一切——CA 信任探测、系统代理开关、所有端口、CLI shim、安装器——都已经有按用户运行的路径。

在此之前，这份权限是为**整个网关**申请的：控制台的 TUN 引导让操作者退出后以提升权限重启（“以管理员身份运行”、`sudo ocr start`），而后端的权限探测按网关进程记忆，所以不提升整个网关就什么都过不了。这正是“桌面版加一个始终以管理员启动的选项”看起来有吸引力的原因。但那是错误的形状：它把 WebView、控制台、后端执行的每一个插件、它拉起的每一个本地推理引擎、它打开的每一个浏览器链接都放到了提权令牌之后；而且在 Windows 上会让 Run 键自启失效（Windows 8+ 在登录时静默跳过需要提权的条目），并让安装器无法停止正在运行的实例。

三条事实约束了设计：

- mihomo 控制器没有 shutdown 接口（只有 `POST /restart` 与 `PUT /configs`），而一个非提权进程无法 wait、signal 或 reap 它提权启动的进程。谁持有能开 TUN 的核心，谁就必须是能停掉它的那个进程。
- 在健康核心上启用 TUN 是一次控制器热重载；停用是 `PATCH /configs {tun.enable:false}`。权限是用来**启动**核心的，不是用来开关 TUN 的。
- `pidAlive` 是 `process.kill(pid, 0)`，而 libuv 打开进程时带终止权限：非提权网关会把一个活着的提权核心看成已死亡。这种核心的存活不能靠 pid 探测。

## 决定

### 1. 只提权核心——且全局退出绝不重启它

网关、桌面壳和 WebView 永不提权。当需要 TUN 而本网关自身没有权限时，核心由一个**提权的代理核心监管者**启动，而不是作为网关的子进程。关闭 TUN **不会**让这个核心退役（同日稍后修订，见下文）：全局代理退出只动系统层——TUN 关闭、标记清除、核心热重载——因为直接连到入站端点的应用依赖经由核心的“入站 → 出站”链，重启会掐断经由它的每一条在途流。提权核心在下一次核心重启或网关退出时回落为网关自己的非提权子进程。已经以提升权限运行的网关（`sudo ocr start`、操作者手动“以管理员身份运行”）保持现有的子进程路径不变。

### 2. 监管者就是同一个二进制加 `--proxy-core-supervisor <spec>`

`egress-proxy/core-supervisor.ts`，在 `index.ts` 中与 `--cli` 入口并列分发；不初始化任何网关服务。提权不会把环境变量带过边界，所以该角色的一切都来自 spec 文件（`core-supervisor-spec.ts`，文件名、节奏与上限的唯一声明处）：

    core-supervisor.spec.json      网关 → 监管者   运行什么（绝对路径）
    core-supervisor.heartbeat      网关 → 监管者   “我还活着，保住核心”
    core-supervisor.stop           网关 → 监管者   “拆掉核心并退出”
    core-supervisor.status.json    监管者 → 网关   状态 + 核心 pid
    core-supervisor.log            核心的 stdout/stderr

五个文件都放在核心工作目录，与 `mihomo.pid` / `owner` / `config.yaml` 同级，并且都绑定到一个随机的按会话 `token`：上一次会话遗留的心跳或停止标记既不能让新监管者存活，也不能杀掉它。

该角色按顺序执行：拒绝 spec 没有指明的一切（严格形状；核心二进制必须仍与网关解析时的摘要一致；Windows 上加载器会选中的 `wintun.dll` 必须是固定摘要的官方版本——提权进程执行被替换的用户可写二进制，正是这个角色使之可能的全部攻击面）；等待（`waiting`）网关的第一次心跳——同意不等于交接，在此之前机器上什么都没变；以自己为父进程启动核心并上报 pid（`running`）；在停止标记、心跳过期或核心自行退出时拆掉它。POSIX 上会先把工作目录交还操作者账户（`chown`），root 核心刷新过的 provider 缓存不会变成非提权网关无法覆盖的文件。

监管者只写状态文件和日志。`mihomo.pid` 与 `owner` 对所有归属都由网关写入。

### 3. “申请”是一条平台命令，由系统自己的授权界面作答

`egress-proxy/core-elevation.ts`：Windows `Start-Process -Verb RunAs`（被提权的程序是我们自己的二进制，绝不用 cmd 包装，UAC 对话框显示的就是真正被提权的东西）；macOS `osascript … with administrator privileges`，监管者在特权 shell 里后台运行；Linux `pkexec` 前台运行。结果三态——`granted`、`declined`、`unavailable`——两种拒绝靠代码而不是靠本地化消息文本区分（`ERROR_CANCELLED` 的 HRESULT、AppleScript `-128`、pkexec 的退出码加其“无 agent”措辞）。`canRequestElevation()` 事先判断会话能否显示对话框（SSH 一律不能；Linux 还需要有显示器和可解析到的 `pkexec`）。

### 4. 同意发生在停止之前

`restartMihomoSidecar` 在停掉正在运行的非提权核心**之前**先申请一个暂停的监管者。因此拒绝授权什么都不会改变：核心继续服务，TUN 标记的回滚针对的是一个健康的核心，控制台报告 `elevation-declined`。只有在同意之后，网关才停掉子进程并写入用于交接的心跳。

### 5. 归属新增第三种取值：`supervised`

工作目录下的 `owner` 现在是 `spawned` | `supervised` | `adopted`。此前每一处 `=== 'spawned'` 判断点都重新审视过：对非自有核心的 TUN 拒绝、孤儿接管、`stopUnlocked`、状态里的 `managed`、`confirmSpawnedMihomoCoreStopped`、`mihomoCoreIsSpawnedOwned`、对聋掉的已记录核心的 `reap`，以及退出时的拆解。

- 受监管核心的存活以监管者的状态文件为准（新鲜、`running`、且指向该 pid），绝不看 `pidAlive`。
- 停止是一次请求：停止标记写明 token，“已停止”只能由监管者自己的终态判定来确认——在该 token 下的 `stopped` 或 `exited`——绝不能把状态的沉默认作确认（见第二份修订）。监管者已不在时会留下一个本进程无法触及的提权孤儿——报告为 `kill-failed`，绝不声称已停止。
- 网关的退出钩子从不停止受监管的核心。心跳只是停止；监管者在心跳过期（30 s）后拆掉核心——除非受控重启在这段时间内重新接管了会话，这正是重点：`ocr restart`、控制台重启和环境切换都不会再弹第二次授权。
- 原先由子进程 `exit` 事件完成的簿记（捕获不再由我们担保、指向该核心的标记清除、DNS capture 租约重置）改由会话定时器依据状态文件驱动，同一定时器还把监管者的日志尾部喂进控制台的核心日志环。

### 6. TUN 前置条件改变含义

`checkTunAvailability` 不再拒绝非提权网关。会话能显示授权对话框时返回 `{ available: true, elevation: 'prompt' }`；网关本身已持有权限时返回 `{ available: true, elevation: 'granted' }`；只有在什么都无法申请的地方（SSH、无显示器或无 agent 的 Linux）才保留 `privilege-required`——那里手动提权启动仍是唯一路径，控制台保留引导。409 家族新增两个 `TunCaptureError` 码：`elevation-declined` 与 `elevation-unavailable`。`gp.tun.elevation` 随 Global Proxy 状态下发，控制台能在启用之前就说清楚启用 TUN 会发生什么。

### 7. 启动与恢复

`reconcileGlobalTunAtBoot` 照旧保留有效标记，并把 TUN 记录为选定模式。在 ingress 就绪时，新鲜的受监管会话被重新接管并通过热重载恢复（不弹对话框）。否则在 `prompt` 路径上，标记会**先**被清除——捕获已确认关闭——然后激活作为一次全新的启用来执行：失败闭合的出口边界不能架在一个操作者可能几分钟都不理会的授权对话框上，而拒绝授权只会让捕获保持关闭。在 `granted` 路径上，原有的恢复逻辑不变。凡是一次启动、恢复或自愈清除了标记而操作者并未主动退出全局代理，选定模式记录都会保留（捕获关闭期间 `gp.tun.selected` 仍为 true）：控制台会在除全局代理页以外的每个页面显示提示条，指向该页的「启用 TUN 模式」操作，而 TUN 卡片默认选中并提供启用按钮。显式的全局代理退出或切换到系统代理会清除或替换这条记录。当该次恢复仍在进行时——通常正停在授权对话框上，期间 `enableTunCapture` 通过 `onBeforeTunActivate` 把写入 `tun.json` 推迟到授权通过之后、核心启动之前——`gp.tun.restoring`（以及 `GET /api/admin/status` 上零子进程开销、供全站提示条使用的 `globalProxy.tun` 摘要）为 true：控制台会显示「正在恢复」（中性提示条、「正在恢复…」徽标、不提供第二次启用），而不是已结束的失败。

## 修订（2026-12-27，同日稍后）——全局退出只动系统层

第 1 节起初写的是“只在 TUN 开启期间：TUN 关闭时该核心被退役，核心回到网关自己的非提权子进程”，`disableTunCapture` 也确实是停掉受监管核心再重新拉起。这是错的，在这条链路第一次真实跑起来时暴露出来：

- **它切断了“入站 → 出站”链。** 应用直接连到入站端点（`HTTP_PROXY=127.0.0.1:<port>`），它们的出站要经过核心。全局代理退出——关掉 TUN、切回系统代理、控制台的重置——必须只改变**系统**层：TUN 设备、路由、DNS 劫持、系统代理设置。核心重启会掐断经由它的每一条在途流，并在替代进程开始监听之前拒绝新连接。因此全局退出绝不重启核心：通过控制器关闭 TUN、清除标记、把核心热重载回已保存的运行策略——这正是提权网关一直走的那条路。提权核心保持提权，在下一次核心重启（需要重启的设置变更）或网关退出（心跳过期，≤ 30 s）时回落。被否决的做法：“空闲时”退役核心（`GET /connections` 为空）——它只是把拒绝窗口缩小，而没有消除，而这个不变量不容许任何窗口。
- **接受的后果：** 权限比 TUN 活得更久——直到下一次核心重启或网关退出。保留下来的是真正要紧的性质：网关、桌面壳和 WebView 永不提权，且不安装任何东西。作为交换，在同一次网关会话里关掉 TUN 再打开，是两次热重载，不会再弹第二次授权。
  - **同一次运行还暴露了生成 DNS 配置里的第二个缺陷：** 核心把所有公网域名都经出站组走 DoH 解析，而出站组选的是 `DIRECT`，并且 1.1.1.1 / 8.8.8.8 从那个网络不可达——于是核心解析不出任何名字，在 TUN 之下这就是整机断网，连网关自己的密封直连出口也不例外。它在生成配置里修复（两种模式都加 `direct-nameserver: [system]`——ADR-0022，同日修订），并且**刻意不**用前置门禁：有了它，上游失效在 TUN 下的退化方式与没有 TUN 时完全一致——只有需要代理的目标会失败——两个模式保持一致。

## 修订（2026-12-27，对首版实现的评审）——单元套件看不见的四个缺陷

对首版实现的评审发现了四个缺陷。每一个都先复现再修复——第一个用一次 `Start-Process -Verb Open` 实跑，中间两个用套件之外的临时测试，最后一个以注入 root 身份运行该角色——现在套件把每一个都钉住了。

- **Windows 的启动会把任何带空格的路径拆开。** 在 `-Verb` 下，`Start-Process` 把 `-ArgumentList` 的元素用空格拼接后交给 ShellExecute；子进程按 CRT 规则解析，其中只有双引号成组。元素当时用的是单引号（PowerShell 自己的字符串语法），于是用户目录名带空格时 spec 路径被拆开，监管者因读不到 spec 而退出——而此时对话框已被同意，健康的非提权核心已经被停掉。现在每个元素都是按 CRT 规则加引号的参数，本身再写成 PowerShell 字面量；测试用 CRT 自己的规则解析结果。
- **角色读到的 spec 绑定到网关写下的内容。** `binary.sha256` 与 `binary.path` 同处一个用户可写的 spec，而授权对话框停留的整个期间它都可写：两者可以一起被改写，摘要校验照样通过。命令行现在是 `--proxy-core-supervisor <spec> <sha256>`：网关对它写下的确切字节取摘要，角色在运行任何东西之前先拒绝摘要不符的 spec（状态里写 `spec-mismatch`）。
- **停止由判定确认，而不是由沉默确认。** 此前把“监管者离开了 `running`”读作“已停止”，而一个过期的状态文件——监管者已死、其提权核心仍在应答——同样满足这个条件。现在请求只写给活着的监管者，并且只由它所指明 token 下的 `stopped` / `exited` 确认。相应地，角色在自己的核心挺过了拆解时写 `stop-failed` 而不是 `stopped`；两者在这里都读作 `kill-failed`。
- **启动失败不再把失败闭合的标记困死。** 回滚向运行时要“已解除”的证明，但一次在回收自己的子进程之后——或在监管者确认拆解之后——失败的启动，既没有可 PATCH 的控制器，也没有可确认的归属标记：TUN 标记作为失败闭合的边界留在一台根本没有核心的机器上，而同样需要这个证明的 `disableTunCapture` 也无法清除它。现在，当 sidecar 自己确立了没有我们的核心还在运行（且没有更早的核心存活）时，失败的启动会声明 `coreStopped`，控制器以这个声明为证明。套件里的 fake core 过去在被“杀掉”之后仍应答控制器，这正是两条启动路径上把它掩盖过去的原因。
- 同一次评审里三个较小的问题：`canRequestElevation()` 在每个平台都拒绝 SSH 会话（Windows 的过去被放过，那里启动器的“已取消”被读作操作者的拒绝）；`restoreOwnership` 绝不跟随符号链接，且只交还仍然**解析**到工作目录内的目标（root 过去会把植入用户可写工作目录的任何链接的目标 chown 掉，而在 `readdir` 列出之后被换成链接的子目录也会被走进去）；同步抛错的启动器解析为 `unavailable` 而不是 reject。

## 修订（2026-12-27，同日，深清理代理残留）——一次性提权维护的范式

深清理（全局代理页的「重置代理设置」，`POST /api/admin/proxy/global/exit` 带 `deep: true`）此前只支持 Windows，且完全无法申请提权：网关以普通用户运行，于是机器级环境变量与 WinHTTP 代理以 `skipped` 返回，控制台没有任何途径把它做完。

现在它在三个平台上都套用本 ADR 已经确立的范式——一次授权、一段固定脚本、一个读回后的判定：

- **权限按平台划分，且只在需要时才问。** Windows 清除用户级变量与 WinINET 不需提权；机器级变量与 WinHTTP 需要管理员，一次授权覆盖两者——而且先探测再决定：没有需要特权的项就不弹窗。macOS 清除 launchd 用户环境不需提权，仅在操作者不属于 `admin` 组时才为 `networksetup` 写入请求管理员。Linux（GNOME 设置 + systemd 用户环境）从不需要特权，也从不弹窗。
- **已经持有特权的网关不弹窗。** `gatewayHasTunPrivilege()` 就是 TUN 路径与 Wintun 网卡移除所用的同一个带记忆的探测；已提权的网关直接运行特权命令。
- **跨过授权边界的每段脚本都是固定常量、单行、只用单引号**（`winEnvCleanupPs`、`WIN_PRIVILEGED_CLEANUP_PS`、`darwinPrivilegedClearScript`）：没有任何操作者输入到达提权命令行，其中 Windows 那段还能按上文的 CRT 引号规则作为单个 `Start-Process -ArgumentList` 元素通过。macOS 脚本以 `exit 0` 结尾，使 `networksetup` 的失败不会被 `elevationOutcomeFor` 读作授权被取消。
- **判定从机器读回，而不是来自退出码**：重新运行环境变量探测、重新读取 `netsh winhttp show proxy`、重新列出 macOS 服务——只有真正变了的才报 `cleared`，留下的报 `failed`。
- **拒绝被如实上报，不被隐藏。** `MachineProxyCleanupResult` 新增 `elevation: 'none' | 'granted' | 'declined' | 'unavailable'`，控制台因此能区分是哪一种拒绝（操作者的「不」还是会话无法询问），而不是笼统的「可能需要管理员权限」；同时新增 `manual`：在该平台上完成剩余事项的命令（由同一份掌握设置的模块生成，控制台从不重述平台知识）——干净的机器上为空，有剩余时在重置动作下方带复制按钮展示。

对 API 与控制台的影响：深度退出的 `unsupported-platform` 400 现在只适用于 win32/darwin/linux 之外的平台；重置按钮在每个受支持主机上都显示；新增两条文案键（`gpCleanupDeclined`、`gpCleanupUnavailable`）上报两种拒绝。

回归面：`backend/tests/proxy/global-proxy-deep-cleanup.test.ts`（每段脚本的形状、环境变量探测、macOS 管理员组判定与引号处理，以及注入探测/启动器后的各平台流程：无特权项时不弹窗、有则只弹一次、已拒绝/无法询问、已提权网关、Linux 从不查询特权），以及更新的 `proxy/global-proxy-route.test.ts`（受支持平台接受深度退出，无清理能力的平台返回 400）。

## 后果

- 每次以提权身份启动核心弹一次授权：启用 TUN 时，以及 TUN 开启状态下的每次网关启动或登录。受控重启会重新接管会话，不再弹窗；在同一次网关会话里关掉 TUN 再打开同样不弹（提权核心还在）。拒绝永远安全。
- 权限由核心从获得授权起持有，直到下一次核心重启或网关退出——绝不因全局代理退出而释放，那是一次热重载（见上文修订）。
- 桌面壳、托盘、安装器和自启均未改动，保持非提权；Run 键自启继续可用，因为自启的东西都不需要提权。
- `MihomoStatus` 新增 `supervised`（含于 `managed`）；`GlobalProxyTunInfo` 新增 `elevation`。
- 控制台文案：`gpModeTunElevationNote` 在弹窗出现之前解释它；`gpModeTunErrElevationDeclined` / `gpModeTunErrElevationUnavailable` 说明发生的是哪一种拒绝；`gpModeTunReq` 与 `gpModeTunReasonPrivilege` 现在把手动路径描述为它本来的样子——兜底。
- 本次修订接受的已知限制：
  - 会话无法申请的地方，手动提权启动仍是路径，且 `canRequestElevation()` 会事先说明：各平台的 SSH；无显示器或解析不到 `pkexec` 的 Linux；以及 Linux 的 **AppImage**——其 FUSE 挂载只有挂载用户可读，root 永远无法执行其中的后端（环境变量 `APPIMAGE`）。`.deb` 安装到 root 属主的 `/usr/bin`，没有这个限制。网关若运行在 logind 会话之外（systemd 用户服务、cron），则无法事先检测：那里 `pkexec` 同样返回 126 + “Not authorized”，与对话框被取消一模一样，只有 helper 自己的 `AUTHENTICATION FAILED` 行能区分“操作者说不”和“没人能提问”——前者是 `elevation-declined`，其余都是 `elevation-unavailable`，两者的补救都是手动路径。
  - 在 Windows 上做过验证：单元级别，以及操作者的一次端到端实跑（授权 → `waiting` → 心跳 → 核心带 TUN 起来 → 控制器关闭 TUN → 确认停止）：正是那次运行发现了上文修订里的两个缺陷。现在这版的退出——保留提权核心的热重载——与修复后的 DNS 配置，只对固定版本的核心做过隔离验证（一个带着失效上游的临时 `mihomo` 复现了断网，加上 `direct-nameserver` 后返回 200），尚未在开着 TUN 的真机上跑过。macOS 与 Linux 上一行都没有执行过；每个平台上的第一次手动验证，才是把“为三个平台设计”变成“在三个平台上可用”的那一步。
  - 监管者被硬杀会留下提权核心直到注销或重启，或直到提权的 `taskkill` / `kill`——Bun 无法设置 Job Object 或 `PDEATHSIG`。下次启动会把这种孤儿当作操作者核心（可用，但不会被热重载进 TUN，也不会被声称已停止）。
  - 标准用户以他人管理员凭据同意时，核心以该账户运行（Windows 文件 ACL、POSIX 文件属主）。
  - Windows 上被提权的程序未签名，UAC 显示“未知发布者”——这对所有提权启动都是既有情况。
- 被否决的替代方案：
  - 常驻特权服务（Clash Verge 的服务模式、`SMAppService` 守护进程、systemd 单元）：能去掉每次启动的弹窗，是正确的后续方向，但它是一个按系统各写一套安装/卸载的工程，还有自己的升级风险；本设计不需要安装任何东西，三个平台是同一份代码。
  - Windows 上用一次性“最高权限”计划任务免提示启动：可作为日后在 Windows 上叠加的优化，不是正确性所需。
  - 直接提权 mihomo 而不要监管者：那就再也无法停掉它（控制器没有 shutdown），网关崩溃后整机会一直被捕获。
  - 提权整个网关（之前“始终以管理员身份运行”的想法）：见背景。
- 回归面：`backend/tests/egress-proxy/core-supervisor.test.ts`（spec 严格性、token 绑定、摘要拒绝——既对核心二进制也对 spec 本身、waiting / 交接 / 停止 / 心跳过期 / 核心退出路径、`stop-failed`、跳过符号链接的属主交还）、`backend/tests/egress-proxy/core-elevation.test.ts`（三种命令拼写、Windows 参数的 CRT 往返、结果分类、截止时间、同步失败的启动器）、`backend/tests/proxy/mihomo-sidecar-supervised.test.ts`（暂停监管者交接、先同意后停止、热重载与重新接管不弹第二次、以状态文件为准的存活判定对治 `pidAlive` 误判、退出拆解、会话定时器簿记、未被确认的停止、针对过期状态的停止、不留下标记的失败启动、全局代理退出是一次既不停提权核心也不再询问的热重载）、`backend/tests/proxy/mihomo-config.test.ts`（两种模式下的 DIRECT 解析器），以及更新后的 `proxy/global-tun.test.ts`（核心被杀后即沉默时的失败启动标记）/ `proxy/mihomo-sidecar.test.ts`。

## 修订（2027-01-02）—— 看门狗自愈按恢复的同一顺序征求授权

看门狗只在 TUN 归属标记仍在时恢复 TUN，不读取也不清空操作系统的系统代理。在 `prompt` 路径上，自愈先解除捕获并清除标记，再弹出授权，然后按一次全新启用来激活——与启动恢复相同——这样授权对话框无人应答期间，网关出口不会停在失败闭合上。
