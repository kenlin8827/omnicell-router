# ADR-0017：client-gateway 插件 — MITM 传输之后的入站原生协议接管

## 状态

已实现 — 2026-11-05。修订 2026-11-10：参考实现的厂商细节（协议语料与 RPC 集、抓取数字、operator 设置、测试开关）改由各插件自己的仓库记录 —— 本记录只陈述宿主契约，§4 降为指针加进程内 key seam。修订 2026-12-02：厂商中立清扫 —— 正文移除具体客户端与包名，示例改为通用表述。修订 2026-12-04：host SDK 增加不抽选的 `resolveModel` 寻址读取，使模型家族元数据可在首次补全之前陈述，且不推进轮询游标。再修订 2026-12-04：`resolveModel` 的答案给出 `rawModelId`（调用方传入的原 id）、`factModelId`（展开后的实际物理模型）与 `factModelName`（按 `factModelId` 从 provider def 反查的目录展示名），使注册 id 为不透明部署别名的模型仍可被识别。

## 背景

两条扩展轴中此前只有一条落地：

- 插件清单的 `type` 字段是声明好的扩展轴（`plugins/types.ts`），但只有一种类型 `'model-service'` —— 承载出站方向的厂商协议知识（原生传输、凭证链、vendored 厂商二进制）。
- ADR-0008 的入站 surface 表是封闭的：四个 wire 别名，其余一律 404。协议既非 OpenAI 亦非 Anthropic 形态的厂商客户端 —— 厂商原生 RPC 线，端点不可配置 —— 没有任何合法的入站路径。

这类客户端无法通过配置指向自定义端点 —— 它的 AI 流量硬编码到自己的 API 域名。唯一可行的集成拓扑是 TLS 拦截：让客户端指向入站 ingress proxy（ADR-0008 §3），然后应答/中继解密后的流量。这正是 `plugins/types.ts` 早已为插件保留的那类厂商协议知识：vendored 线路语料（锁定到已验证的客户端版本）、帧编解码器、版本漂移提取工具。它们不应进入 core。

## 决策

### 1. 第二种插件类型：`'client-gateway'`

client-gateway 插件声明接管入站 ingress proxy 上的整台 SNI 主机，并拥有这些主机解密流量的处置权。模块导出 `createPlugin(host: ClientGatewayHost): ClientGatewayPlugin`：

- `hosts: readonly string[]` —— 接管的主机。声明携带两条传输事实（ADR-0018）：这些主机的出站 egress（修订 5）——它指定的是某个 **egress**，永远不是地址；取值按「运营者的插件级开关 → 网关自己的 `egressFor()` → manifest 的 `egress`」决定；以及该包是否真的**需要**它声明主机的解密后字节（修订 7）——它自己的 `ingressFor()` 回答 `'passthrough'` 时，核心可以对这台只会被原样转发的被声明主机走盲隧道。SPECIFIC 行的 `egress` 对这些主机不生效；行仍然在声明回答之上双向决定 `ingress`。
- `match(info)` / `handle(req, res)` —— 每请求准入与完整生命周期。网关在 h1 传输看到 node-http req/res，在 h2 传输看到 http2 兼容层（同形 API）。
- `ClientGatewayHost` SDK（自包含，与 model-service host SDK 同规则 —— 打包插件永不按路径 import backend 模块）：`chat(body, sink, signal, opts?)` 让一次规范 OpenAI 形态的补全走与 `/v1/chat/completions` 完全相同的 `dispatchSurface` 管线（模型解析、tier、熔断、捕获全部生效）；`opts.clientHeaders` 转发纯展示用途的客户端指纹 —— 入站 User-Agent 和/或 `x-ocr-client` 提示头，绝不整包转发原始 headers（ADR-0002）—— 使网关驱动的会话在控制台与直连 HTTP 回合一样归类，`catalog()` 暴露路由面供模型目录类应答构造；`ocrHome()` 供工件状态使用。`resolveModel(modelId)` 用与 `chat` **完全相同**的寻址阶梯描述一个 id 指向什么 —— 只读取注册表，不抽选、不推进 tier/combo 轮询游标。显式引用（registered id / variant 兄弟 id / 裸上游名）指向**一个**物理模型；虚拟引用（tier 别名 / combo / auto）逐请求解析成员，因此不携带家族声明。需要在首次补全**之前**陈述模型家族元数据的网关从这里读取；没有物理模型就是真实答案，绝不猜。每个答案都回显 `rawModelId`；显式引用还会给出 `factModelId` 与 `factModelName` —— 后者是按 `factModelId` 从 provider def 反查的目录展示名（`models.dev` `name`），也是注册 id 为不透明部署别名时、provider 之前的家族信号。目录未声明的名字保持缺省，绝不猜。

  **`catalog()` 携带能力，而不只是 id。** id 只回答"有哪些模型"；而厂商客户端还会从同一个应答里取它的**上下文预算**和**思考级别控件**，所以纯 id 的 catalog 逼得每个网关自己编造这两项 —— 编造的 200K 窗口让客户端过早压缩一个 1M 上下文的模型，编造的"支持思考"标志又没有级别表，运营者根本无从选择。宿主因此把路由面本就掌握的事实投影成一张以网关可见 id 为键的 `capabilities` 表。这些事实通过**唯一**的注册项优先解析器解析，客户端元数据、`/v1/models` 与 `/v1/catalog.json` 共用同一规则：`contextWindow` / `maxOutputTokens` 优先使用正的注册项限额，再回退到 catalog 的 `limit`；`vision` 来自解析后的图像输入，显式注册输入会压制 catalog `attachment:true`；`supportedEfforts` 是该注册项**自己**解析出的级别阶梯，已按 ADR-0035 剔除 `none`。catalog 的 `reasoning:false` 具有权威性；已声明的 `reasoning:true`、非空解析阶梯，或始终思考的注册项（`reasoningDisableable:false`，即使没有级别表）都会发布 `thinking:true`，而始终思考事实会从注册项未覆盖的 catalog 选项中剔除 `none`/toggle。`capabilities` 记录刻意保持窄字段 —— `contextWindow`、`maxOutputTokens`、`vision`（三态）、`thinking`、`supportedEfforts`、`variants`、`defaultEffort`；`/v1/models` 为虚拟引用发布的更宽包络（模态、工具/结构化输出/温度标志、价格与展示名）留在该块，展示名由 `nameOf` 单独携带。投影与读平面其余部分一样分层（ADR-0009 立场）：具体 id 报告它的注册项实际会服务什么；固定变体兄弟继承基模型的限额、视觉与思考事实，但省略 `supportedEfforts`、`defaultEffort` 与嵌套变体；`defaultEffort` 只在 picker 阶梯确实服务该值时发布。虚拟 id（`auto` / tier 别名 / combo）解析其直播成员集：非空集发布 tier 别名与 `auto` 的声明档位窗口（ADR-0041）、combo 的安全最小限额、图像输入并集，以及宽松的全级别阶梯（`thinking:true`），因为网关逐请求钳制并通过 `X-OCR-Thinking-*` 报告实际服务的级别；空 tier 别名只发布其声明窗口且不做思考声称，而直播解析为空的 combo（缺失、禁用或已死）从发布的目录中省略、`/v1/models/:id` 回答 404，并在 API Key 的 combo 可见性中拒绝。别名与 combo 的展示名（`nameOf`）跟随首个直播成员。事实未知的 id **缺席**这张表，绝不填默认值；渲染客户端 picker 的网关回落到自己的历史常量，而**从未声明过的事实**（视觉）一律不予声称，而不是猜测。投影签名覆盖模型事实/级别/变体、combo 组成、tier 策略、`auto` 允许档位、`auto` 决策指纹与目录事实版本号；重建或目录来源失败时 `ensureFresh()` 拒绝，因此过期的能力记录绝不被物化。该接缝保持同步（它在请求路径上）：注册表漂移时后台刷新投影，开机后的第一次调用只答 id —— 即修订前的契约。

  **客户端选中的级别以 `reasoning_effort` 抵达网关。** 当网关发布了级别表，客户端会把选中的级别回传到请求里；网关的职责是把客户端自己的拼写 —— 请求参数信封、max-mode 标志、数字级别字段，无论该线路用哪一种 —— 收敛为 `chat()` body 上**唯一**的规范字段 `reasoning_effort`。此后钳制、模型 `effortMap` 与 `X-OCR-Thinking-*` 报告都归 OCR 管线；模型不服务的级别在网关处**丢弃**（厂商会拒绝它）而不转发，请求于是回落到模型自身默认。

  **每个网关都做投影，没有网关硬编码能力。** 投影在核心（`surfaces/gateway-catalog.ts`），网关只渲染拿到的东西，把它映射到自己线路的能力字段上。若网关改写成常量（参考包修订前都是这种形状），就是双重谎报：把 1M 上下文的模型按 200K 发布，又给纯文本模型声称支持推理。规则统一：**已声明的事实永远优先**，显式否认（`thinking: false`、无视觉）照实执行，只有**未声明**的事实才保留网关的历史回落值。线上协议根本没有能力字段的网关（只有 id + label 的目录，或 proxy 模式下不提供目录）没有可投影的位置，不受影响。该投影的失效签名覆盖注册项与目录事实（限额、模态、工具/结构化输出/温度/价格标志、级别阶梯与默认级、始终思考标志、变体与 combo），再加一个目录事实版本号；元数据驱动的模型表面刷新在读取同步 `catalog()` 快照前会等待重建成功完成，因此能力变化不会用上一份快照写出。目录来源失败会让直接投影标记 `catalogFetchFailed` 并让 `ensureFresh()` 拒绝，而不是保存过期快照；重建在写快照前发现注册表变化会抛出 `stale: registry changed during rebuild`；刷新失败时元数据写入会告警或失败，绝不重写客户端表面，也不调用网关的 `onConfigChange`。

  **选择器依赖的两个配套事实。**（a）只有应答开启了参数化选择器，级别表才会被渲染 —— 所以只要合并后的目录含任一 OCR 行，就把该开关打开；在开关关闭的应答里声明 `parameter_definitions` 什么都不会渲染，是个静默空操作。（b）注册表早已暴露的固定级别兄弟 id（`<id>-<variant>` / `<id>#<variant>`，各自是可路由 id 且固定自己的级别）既属于能力记录，也属于发布列表；它们是可路由 id，因此与被发布的其他 id 一样被归类为网关本地。至少有一个成员的已启用 combo 也会与它们一同发布（label 为 `id`）；variant 行继承基模型剩余的能力记录 —— 限额、视觉与思考能力 —— 但省略选择器的 `supportedEfforts` / `defaultEffort`。

  **只有级别表不可选 —— 每个成员都要有对应的 variant 行。** 2026-12-01 修订，依据是直接读取一份真实客户端选择器实现：选择器按**值**把点击的级别与各 variant 行的参数值做精确集合匹配，一旦没有任何行携带被点击的值，就回落到被标记为默认的 variant —— 因此对着一行空 variant 渲染出的控件会出现、能展开，却把每一次选择静默丢弃（这正是"级别出现了但选不了"）。另外两个事实共同决定目录的形状：（i）预选中的成员同样来自那个默认 variant，所以它的参数值必须**就是**目标级别，不能是"无所谓因此留空"；（ii）客户端会把没有枚举成员声明的参数**丢弃**，再重填**第一个**枚举值 —— 所以网关未固定级别时，合成的"不发送级别"成员（`default`）必须排在枚举首位；已固定级别时则由固定级别领衔。因此能力投影同时发布 `defaultEffort`（注册表的 pin，且仅当阶梯确实服务它时才承认 —— 管线会钳掉的 pin 不是这个 id 能声明的事实），而网关为每个枚举成员各发一行 variant，并给默认那行打上标记。`default` 行本身不带参数值：网关读取端只接受阶梯值，所以该行语义是"不发送、交给模型自身默认"。

  **上下文长度不是选择器。** 发布窗口是为了让客户端自己的压缩/预算计算正确；厂商客户端并不提供"选择上下文大小"的控件可供映射，网关也不会凭空造一个。

插件注册表（`plugins/gateways.ts`）为模块级，随插件宿主每个加载周期原子重建（stage → commit，镜像 model-service 注册表的交换模式），禁用/卸载立即热拔除。**host 作用域由注册表裁定，绝不信任插件**：`findGateway` 先按 `:authority`（h2 兼容层）/ `host`（h1）匹配、去端口、忽略大小写，然后才轮询插件的 `match()`。

### 2. 网关路由永不进入 ADR-0008 的 surface 表

SURFACES 表对直连 `/v1` 面保持封闭。网关路由是主机作用域的，只存在于 MITM 传输之后 —— 主机接管以插件安装为选择加入（安装即授权，信任模型不变）；被接管主机上的未知路径要么由网关自行中继，要么回落到透明转发。这就是厂商原生 wire 的合法归宿：不是表里额外的一行。

### 3. ingress-proxy 的 h2 传输 —— 传输层完备，不由插件门控

厂商的流式端点可能强制 HTTP/2（h1 客户端会被直接拒绝，464）；ingress proxy 的按主机 TLS terminator 此前只有 h1（Bun 无服务端 SNICallback，故沿用现有按主机 terminator 模式）。h2 同时是 gRPC/Connect 流量的通用底层传输，因此这层传输不是 vendor 特性：它属于代理本身，插件只拥有它接管主机上的 vendor **语义**。

- 每台主机都同时通告两种协议，差别在**顺序**。Bun 尊重**服务端**偏好（已验证：服务端 `['http/1.1','h2']` + 客户端 `['h2','http/1.1']` 协商出 `http/1.1`），所以未接管主机通告 `['http/1.1','h2']` —— 双栈客户端（curl、浏览器、多数 SDK）继续走 surfaces 管线熟悉的 h1 路径，**零回归**；而只给 h2 的客户端拿到 h2，不再被降级弄坏。被接管主机通告 `['h2','http/1.1']`，因为插件连双栈客户端也要走 vendor 的 h2 线。terminator 缓存按 主机+端口+模式 键控，运行时安装插件后下一个 CONNECT 即翻转通告。缓存里没有调用方 key（2026-12 修订）：入站准入不携带任何身份，两条连接不可能靠凭据区分。
- 到内环的路由在第一个解密块上判定：协商出的 ALPN 只是提示（Bun 在回调时刻不能可靠暴露服务端 `alpnProtocol`）；h2 连接 preface（`PRI * HTTP/2.0`）才是权威。h2 字节接先验 h2c 内环（`http2.createServer`，compat `request` API），h1 字节走既有内环。两个内环跑同一条 intercept 链，且 h2 回落同时接受 `:authority`（h1 用 `host`）。
- 透明转发会**重新发起它刚接受的协议**：h2 传输向上游也用 h2 中继（`ingress-proxy/h2-forward.ts` —— 会话池、`:authority` 按拨号目标重建、剥离逐跳头但**保留 `te: trailers`**（gRPC 要求端到端）、响应 trailer 经 `addTrailers` 转发、双向 body 带背压、客户端断开即取消）。上游若不会说 h2，则在任何字节到达客户端**之前**把这次交换交回 h1 转发器 —— 包括已经捕获的 body 字节，由 h1 传输先写出（Bun 的 h2 兼容 IncomingMessage 会丢弃无人监听时发出的块，所以 body 头部必须同步捕获）。
- 后果：**不装任何插件**时，gRPC/Connect 客户端被完整透明代理 —— 完整 HTTP/2 语义、完整 access-log 捕获 —— 而不是被降级成 464。vendor 语义（厂商的 RPC 路由、模型目录）仍然需要插件；属于核心的只是传输。
- 网关中继走同一条路径：client gateway 通过 host SDK 的 `relayUpstream` 中继其认领主机，该调用跑的正是这些转发器，带 ADR-0018 **准入**门（`reject` → 任何拨号之前先 403，返回 `{ rejected: true }`）、**实时**规则表 egress、ADR-0019 上游信任与 h2/h1 回落。上游 scheme 由调用方声明 —— `opts.secure`（缺省 `true` = TLS；`false` = 明文源站）—— 声明明文源站**不**绕过其他任何东西：准入门与实时规则表 egress 与 TLS 连接完全一致（明文路径本来就没有证书可信任），且 h2 传输仅支持 TLS，所以明文源站由 h1 传输服务。插件永不自己拨号上游 —— 裸 `http2.connect`/`https.request` 会静默绕过全部。

### 4. 参考实现、进程内 key seam 与环路护栏

若干参考 client-gateway 插件是这套契约的验收证据 —— 一条 h2 上的二进制 RPC 线，一条 gRPC 加 HTTP SSE 路径。它们各自是独立仓库，克隆在 `plugins/<id>/`（此处不跟踪）、经控制台安装，**不**随本仓库发行；因此它们的厂商知识（RPC 集与帧编解码、目录合并、抓取写路径与保留期、operator 设置、测试开关）记录在**它们各自的仓库**里，在那里变更无需修订本记录。本 ADR 只写宿主侧：网关被交付的 seam（§1）、不能认领什么（§2）、它骑的传输（§3）、它接入的观测切分（§5）与控制台面（§6、§7）。

- **环路护栏。** OCR 自己面向该厂商的 provider 拨的是同一批上游主机。provider 出站必须保持直连（或经外部代理）：把 `proxy.url` 或后端进程的 `https_proxy` / `grpc_proxy` 指到 OCR 自己的入站代理，网关就会截获 OCR 自己的出站拨号并递归 —— 准入门无法区分两者。

**进程内链路的 Key 绑定（2026-12 修订）。** 入站代理**不做任何认证**——只绑 loopback、不回 `407`（ADR-0008 §3）——所以补全的身份不再来自隧道。它只来自一处：插件在控制台选定的绑定 key（`accountKeyId`），派发时按实时配置读取。路由到 OCR 的补全（`host.chat`）**要求**存在该 key；没有则**拒绝**（401）—— 代理准入是传输层，模型使用必须带 key。有 key 时核心在派发前按 live 配置复查，消费该 key 的入站 `limits`（429 + `Retry-After`）、套用其 `modelAccess`（403），并把用量/抓包归属到它。vendor 原生请求逐字节中继、不进入该 seam（该线路上不存在网关 key），因此没有任何 key 也能透传。控制台卡片在保存模型面之前要求先选择 key。已退役的 `ingressProxy.requireCredential`（以及它所守护的 CONNECT 凭据优先级）不复存在：没有连接级身份可以压过绑定 key，所以 `accountKeyId` 是唯一真源，一台机器上多个应用共用这个代理时也是共用这一把 key，而不是按身份分开。理由：OCR 路由的回合属于网关自身的推理，不能绕开原生面已经执行的按 key 计量。

### 5. 流量观测 —— 抓取全保真，展示开窗口

想让自己的流量可见的网关注册的是**解析器**（dissector），而不是一个视图。Wireshark 模型，按阶段拆开：

- **抓取（插件，写路径）** —— 插件把每个解密块直接流式写入旁挂文件 `<ocrHome>/plugins/traffic/<id>/bodies/<YYYYMMDD>/<exchangeId>-<side>.bin`，并往当天的 JSONL 追加**一行**元数据（头、字节数、状态、`via`、文件引用）。内存里不缓冲任何东西：一次长流式 RPC 的代价是 O(chunk)，不是 O(body)。body **绝不为存储而截断** —— 唯一的天花板是插件自己声明的失控保护（具体数字随插件文档），它停下写入并打上诚实的 `truncated` 标记。按天目录的保留同样由插件自己的写路径清理。
- **解码（插件，读路径）** —— 后端在**读取时**用抓到的字节调用插件的 `dissect(exchange)`，返回具名的协议层。协议知识因此留在拥有那条线的插件里；控制台渲染它从未听说过的层。
- **展示（核心路由，读路径）** —— 路由每侧只读一个固定**窗口**（解析器 256 KiB，内联首帧 hex 预览 1 KiB），只下发字节数与文件引用，永不下发 payload；读取只按 body 实际拥有的字节分配，所以窗口是上限而不是每行的固定成本。抽屉从 token 指向的 body 里最多渲染 1 MiB —— 在打开时加载，从不随行下发 —— 因此即便尾部有 500 行，单行 payload 仍只是一个字节数。`/api/admin/traffic-body/:token` 流式返回完整抓取以供下载 —— 与 proxy 日志用的是**同一个**中立端点，所以控制台永不知道是哪个子系统存的字节；全保真一键可得，而浏览器的 DOM 永不会收到几兆的 body。
- **一条时间线，一套筛选** —— 被解析的行并入既有的 proxy access-log 表（不新开 tab，不新开视图）。各列分类的是传输，不是厂商：type（`http` / `connect`）、protocol（`h1` / `h2` / `ws` / connect-rpc）、host、method、path、status、duration、↑/↓ body 字节数。
- **实时与历史是作用域，不是存储** —— `scope=live` 读的是 proxy 环加各 feed 的有界尾部；`scope=history` 扫描持久化的 day JSONL。清空跟着作用域走：实时清空只移除环内行，并为插件行写入仅实时生效的墓碑（`<ocrHome>/plugins/traffic/live-hidden.json`，由实时读取应用）；历史清空只重写 day JSONL 与 body 旁挂文件。两者都不动对方的作用域，因此一边清掉的行在另一边可能仍被列出，直到该作用域自己的保留期/重放把它丢掉；只有显式全量清除（`/api/admin/traffic-clear`）才同时清空两边。**2026-12-02 修订：** 历史删除是**一个**单飞的后台任务，绝不随请求同步重写。路由先冲刷 proxy 持久化队列，然后应答 202（有任务在跑时答 409 —— 没有 job id，一条状态记录就是全部契约），控制台轮询该记录取得进度与各来源计数。重写跑在 worker 线程里，因为主事件循环上解析数月 day JSONL 会卡住所有在途 proxy 请求；每个文件经临时文件 + rename 替换，并在 rename 前重新 stat，读期间并发追加的行会被重读而不是丢失。
- **一个抽屉，一个解码器注册表** —— 每一行（proxy 或 gateway）都由**同一个**详情组件按归一化的单侧模型（头、字节、层、下载引用）渲染；行的种类只负责构建这个模型。一个 body 就是字节加上一串声称能解它的解码器：`hex` 是**兜底**解码器（Wireshark 的 `data` —— 永远适用，即回退项），内置 `text` / `json` / `image` / `pdf`，而每个插件解析层都排在它们之上。默认视图是排名最高且适用的解码器，于是协议知识无需 UI 里的排序逻辑就压过 hex，新增一种格式只是注册表里多一项 —— 永不新增一个分支。层输出由解析器打上**单侧标记**（`req` / `res`）：空响应 body 绝不能以已解码的样子出现。

后果：控制台永不学习厂商协议，未声明解析器的插件干脆不出现。feed 布局与尾部上限属于核心路由（另加控制台的按需清空/删除）；字节归属与写路径清扫属于插件。

### 6. 控制台归属

**修订 2026-11-22：** 下段成文于客户端 id 迁移之前。控制台/CLI 词表不再是封闭的 `SupportedClient` 联合——该类型已删除，客户端 id 是由各自包在运行时声明的字符串，适配器住在所属包里，不在核心。下文的 launcher vs config 词表分流仍然成立，但 launcher 卡片的各客户端文案取自包 manifest 的 `clientText`（`warningLabels` 机制），永不取自核心 i18n。

`/admin/clients` 为 launcher 型厂商应用新增代理接入客户端。setup 无法写厂商配置文件 —— 它 (a) 要求 `ingressProxy.enabled`，(b) 写应用启动器（该应用的 CLI 存在时再写 CLI 启动器），对 Chromium 进程设 `--proxy-server`，对 Node/gRPC 进程设小写 `http(s)_proxy`/`grpc_proxy` + `NODE_EXTRA_CA_CERTS` + `NO_PROXY`。控制台卡片的模型面属于插件：没有已加载的网关插件时，启动器只产出透明代理，不公布任何 OCR 目录。按应用启动器是刻意的：不接管系统代理（那会和 Clash/v2ray 抢同一组注册表键），也不上内核重定向器。CA 信任保持 ingress-proxy CA 原样（不新增信任材料）；安装仍是 operator 显式动作。状态探测按平台取证 —— Windows 查 Root 存储（`certutil`）、macOS 用 `security verify-cert` 走 SSL 信任策略、Linux 查锚点目录 + 合并 bundle + Chromium/Electron 实际读取的 NSS 数据库 —— 探测无法执行时返回 `unknown`，绝不猜。代理注入只在进程启动时生效：Dock / 开始菜单 / `.desktop` 启动会绕过启动器，已运行的单实例会吞掉后来的启动器调用。macOS 的 `.command` 以脱离方式启动应用（`nohup … &`），所以关掉双击它的那个终端窗口不会带走应用；Linux 的 `.sh` 保留 `exec`，因为它本身就是那个终端会话。teardown 只删除该适配器拥有的启动器，永不触碰 CA，永不触碰客户端自身文件；CLI 已不在时 setup 会清掉过期的 CLI 启动器。状态回显同时发布**两条**启动器路径（`configPath` 加 `artifacts` 里的 CLI 启动器 —— 仅当 CLI 已安装或此前 setup 留下的启动器文件仍在时才发布，否则 `artifacts` 缺省不存在），控制台卡片据此列出 setup 拥有的每一个启动器，而不是只显示 IDE 那一个。每个客户端的 `ocr <client>` 启动动词都是直通的：直接执行托管启动器（转发 stdio 与**启动器**的退出码，被信号终止时为 `128+signum`），不再另行推导 env —— 命令行与双击共用同一份契约。Windows/macOS 的 IDE 启动器是刻意脱离的（`start`/`nohup`），因此那里的退出码属于启动器，`--help`/`--version` 的输出属于它启动的应用而非 `ocr …` —— CLI 会明说这一点，而不是静默退出 0；Linux 的 `.sh` 与两个 agent 启动器保持挂接，转发真实退出码。

**家族适配器命名的是「产品集合」，绝不命名单个厂商产品。** 家族适配器覆盖同一平台家族的全部产品，因为每个产品的接线是**同一套可逆手术**：它自己的代理设置文件、它自己的信任库、它自己的用户 vmoptions、它自己按 config 名区分的 agent 目录。适配器因此发布 `getStatus().products[]`（逐产品版本、config 根、接管状态），`setup`/`teardown` 接收可选的 `product` id —— 缺省即所有检测到的产品。控制台只渲染**一张**家族卡片，内部每个产品一行，各自操作自己的 config 根；为每个厂商产品再开一张卡（或再开一个 adapter id）被**否决**，理由正是：同样的步骤会被复制 N 份，而操作者被迫在视觉上无从区分的卡片之间做选择。真正**逐产品**的是**状态** —— 一个 IDE 被接管时兄弟产品可以完全未动；真正**全家族唯一**、绝不能复制的是 agent 的全局模型列表与 OCR_HOME 下的信任库副本。探测同样逐产品：config 根、版本模式、安装布局各自只回答自己的产品，而安装目录自带的 `product-info.json`（`dataDirectoryName`）决定它实际写哪个 config 根。

> **修订 2026-12-02：** 同一厂商产品的多个**版本**（edition）出于同一理由加入家族模型：各自的可执行文件、用户数据根与 CLI，但接线是**同一套**启动器手术。一张卡片、每个版本一行产品、逐版本的启动器与启动动词；版本永不另开 adapter id，`--product` 动作绝不触碰操作者未点名的版本。

**控制台词表按 `hookKind` 分流（launcher vs config/service-env）。** launcher 的 setup 从不改动客户端 —— 它只写一个启动脚本，接管发生在 `ocr <client>` 启动那一下（进程启动注入，进程退出即消失）。**修订 2026-12-19：** 操作按钮对所有 `hookKind` 统一使用接管/拆除词表（「一键接管」/「重新接入」/「拆除接管」），launcher 卡片不再使用「生成启动器」/「删除启动器」按钮；只有状态徽标与启动脚本定位标题保留 launcher 专属词表（「启动器就绪」/「未生成启动器」/「启动脚本定位：」），提示语继续如实说明接管发生在启动那一下而非直接双击（机器级流量本就走全局代理）。config 与 service-env hook 确实持有持久接管状态（改写的配置文件或托管服务 env），所以保留接管/拆除词表。config / service-env hook 不新增启动动词：该 hook 在 setup 后即已生效，直接运行应用就走代理，加启动器式动词反而会暗示相反的事实。提示语如实写「照常运行即可」，并保留 hook 自身的环境变量例外（standalone / serve / shell CLI 一类绕过该 hook 的变体）。

**setup 绝不以该状态作为闸门。** 成功的 hook 在写入结果旁附带 advisory —— `ca_not_trusted` /
`ca_trust_unknown` / `proxy_not_running`（共享构造器，`cli/clients/base.ts` 的
`collectHookWarnings`）—— 并在 hook 时**绕过 TTL 缓存**重新探测 CA，安装前缓存下来的 `trusted`
绝不能压掉告警。CLI 逐条打印，控制台弹出 warning toast 并刷新 CA 信任 chip。绝不因为根证书尚未导入
就扣下启动器：安装根证书的向导在另一个页面，拦截只会造成死路。

词表归属与其他插件知识同一条分界线：上面的 code 由 core 共享并本地化；hook 若引入**自己的**
advisory code，就在本包 manifest 的 `warningLabels` 里声明文案（沿用 `description` 的 locale-map
契约）。插件拥有措辞，宿主拥有渲染 —— CLI 取 en-US，控制台按当前 UI 语言取值 —— 因此插件告警永远
不需要新增 core 的 i18n 条目或改 core 的文案。

**修订 2026-11-23（插件更新日志）：** 插件可在 `plugin.json` 声明 `changelog` —— 一个 `{version, date?, notes}` 数组，由控制台的「插件管理」页以行内操作打开抽屉渲染。`notes` 沿用同一套 locale-map 约定并按 markdown 渲染；条目按**manifest 顺序**展示（作者最新在前），控制台绝不从 git、`version` 字段或包归档推断发布历史：未声明的包就没有该操作。它只是展示数据 —— `PluginView.changelog` 把它带到控制台，加载器、路由与配置合并路径都不读它。校验在安装/加载时拒绝畸形条目（空 notes、非 `YYYY-MM-DD` 的日期、重复版本），否则它们会渲染成静默的空白块或被折叠的行。

同一页还能导出插件：`GET /api/admin/plugins/:id/package` 对已打包插件原样返回其安装 zip，对 dev 树插件则先将其入口 **bundle**（第三方依赖内联）再用与 `plugins:build` **同一个确定性打包器**压包——下回来的包可直接再 Install，且与构建产物逐字节相同。

插件包始终**自包含**：发行版宿主是 `bun build --compile` 单文件，编译态只从内嵌 snapshot 解析裸包名，**不**查磁盘 `node_modules`。因此纯源码包会在加载时被拒绝并给出重新打包提示；依赖解析属于打包期（作者/CI），绝不放在插件安装期。`plugin.json` **不**携带依赖清单：仓内插件把 npm 包声明在宿主仓库的 workspace `package.json`（打包器从仓库 `node_modules` 解析），仓外作者直接交付已 bundle 的 `index.js` —— 安装期唯一的契约是入口在零外部包的情况下可解析。bundle 按 **Node** 目标构建而不是 Bun，因为**两个**宿主运行时必须跑同一份产物：编译后的 sidecar 与 `node backend/dist/index.js`（README：Bun 或 Node >= 18）。`bun` 目标会为内联依赖里的 CJS 互操作发射 `import.meta.require` —— 这是纯 Bun API，曾导致包在 sidecar 里能加载、在 Node 入口直接抛 `__require is not a function` —— 所以 CJS 互操作改为发射 `createRequire`，而 bundle 里仍残留 `import.meta.require` 的包会在打包期被拒绝。每个包还带一个内容为 `{"type":"module"}` 的 `package.json`（仓库源码里的 `package.json` 会被替换、绝不随包发出）：入口是 ESM，而裸 `.js` 从 Node 20.19 / 22.7 起才因语法探测默认按 ESM 处理 —— README 仍支持的 Node 18 在没有这个标记时会把 `export` 当 CommonJS 解析并报错。

官方包与三方包共用**一个**加载器和**一种**包格式。优先级是确定性的：源码树（**仅当** `OCR_PLUGIN_SRC_DIR` 指定时才读——`bun run dev` 会为它自己的后端子进程指定 `plugins`，因为那正是编辑插件的命令；除它之外没有任何入口读检出目录，所以已安装或独立运行的网关列出的就是**已安装**的东西，装卸流程可测，而不是被幽灵行挡住；连 dev 默认也不要，就用空的 `OCR_PLUGIN_SRC_DIR=` 退出）> `<pluginsRoot>/bundled/*.zip`（应用自有层；仅由显式指明的来源投放，任何发行物都不携带——ADR-0032）> `<pluginsRoot>/*.zip`（operator 安装），同一根内按文件名排序；一个 id 归**优先级最高**的那一份所有——重复会告警并忽略低优先级副本，而**加载失败**的副本同样占住该 id（控制台一个 id 只一行，disable/uninstall 只有一个目标），因此永不依赖 `readdir` 顺序。

**修订 2026-12-06（源码树加载过滤）：** 检出目录下插件很多时，编辑某一个不必把整树都挂上。可选的 `<OCR_PLUGIN_SRC_DIR>/source-load.json`（JSON5）过滤**哪些目录**进入发现——`{ only?: string[], exclude?: string[] }`。有 `only` → 只考虑这些目录名；`only: []` → 源码树什么都不加载；`exclude` → 跳过这些名字（与 `only` 同时存在时先 only 再 exclude）。被过滤掉的 id **完全不可见**（不列出、不 import）——与仍会显示禁用行的 `disabled.json` 不同——因此同 id 的已安装 zip 可以胜出。该文件只约束源码层，从不碰 bundled / operator zip。文件不存在 / 空对象 / 读不了 → 不过滤（现状：凡有 `<id>/plugin.json` 的都加载）。仓库里跟踪 `plugins/source-load.example.json` 作样例；真正生效的 `source-load.json` 与 `plugins/` 其余内容一样本地、不入库。任何根内的包**文件名都是自由格式**：每个归属问题——是否有应用自有包占住这个 id、这次 install 是否算覆盖、这次 uninstall 是否写墓碑——都按 **manifest id** 判定，绝不靠猜 `<id>.zip`。`bundled/` 是应用自有层：想遮蔽它的 install 会被拒绝，`ocr-*` 前缀为它们保留且在 **install 期**即被拒绝（不只是加载期），卸载它们只在 `disabled.json` 写墓碑、不删除应用自有文件。卸载会删掉包、解包副本、账本条目、插件**注册**的 preset provider（仅当 defs 文件里的节点仍与插件写入时完全一致才删——operator 改过就归 operator，保留）以及 disabled 账本行；状态工件与「配置是否保留」的完整契约见下方修订。

**卸载：干净清空，但保留配置（2026-12-01 修订）。** 一个包拥有的不止是 zip：设备身份、token bundle、会话映射、启动器脚本与流量记录都写在 OCR home 下，留它们在磁盘上正是下一次安装会继承的污染。因此清单可以声明 `state` —— **本包**写入的路径，相对 `<ocrHome>`：要么在 `plugins/` 下（`plugins/clients`、`plugins/traffic/<id>`，或包自己的状态文件），要么是 `<id>.…` / `<id>-…` 命名的顶层条目（早于该信封的几个包用厂商中立的写法）。`resolvePluginStatePath` 是**唯一**读取点：打包器拒绝逃逸的声明（绝对路径、盘符、`..`，或整个安装根/账本如 `plugins/config` / `plugins/unpacked`），卸载扫描用同一份解析结果再删，所以手放的 zip 也删不掉核心状态。核心会额外补上包从不声明的那个工件——`plugins/traffic/<id>`，因为它是**控制台**写的；这同时修掉一个真实孤儿：`traffic-clear` 遍历的是已加载网关，卸载摘掉网关的那一刻这份记录就再也清不掉了。app-owned（`bundled/`）包改为写墓碑，其解包树随墓碑一并删除：文件归应用所有，绝不能留一份陈旧解包副本让后续发行（或取消禁用）接手。

**升级是覆盖安装同一个 id**，它会重新解包（mtime 是新的，模块缓存失效，无需重启），不动配置产物和 operator 改过的 provider 定义，并对它声明的 preset 做一次对账——**新版本删掉的** preset 会从 `providers.json` 退役（除非那条定义被 operator 改过，那就归 operator），因此升级不会留下任何属于旧版本、已不存在能力的 provider——并把 disabled 插件变回 enabled（安装本身就表达了“我要用”）。解包目录是**重建**而非合并：新版本删掉的资源文件随旧树一起消失。唯一把卸载做成可逆墓碑的是**应用自有包**：文件属于应用，重新 enable 时不该连带把配置丢掉。**默认不填充这一层**：插件一律可选，任何发行物都不分发插件包（ADR-0032），所以正常安装的 `bundled/` 为空，只有 `OCR_BUNDLED_PLUGIN_SRC` 指明投放来源、或 operator 自己有意放一份时才有内容；守卫只对实际存在的东西生效，而 `bun run plugins:build` 只把可安装产物写进仓库内的 `<repo>/.plugin-dist/`——它是仓库构建输出，既不写应用自有层、也不写运行时根：包是通过控制台上传完成安装的，构建步骤不去写 `OCR_HOME`。重载是分层的，边界就是模块缓存：`POST <prefix>/plugins/reload` 在进程内重新从磁盘导入，足以覆盖 `plugin.json`（schema、preset、展示）与插件**入口文件**的改动——每次导入都用入口 mtime 做 cache-bust，且 specifier 用**路径**而非 `file://` URL，因为 Bun 对 file-URL 模块只按 URL 记缓存、忽略 query，在 Windows 上会一直返回旧模块直到重启；但**被入口 import 的子模块**改动无法从外部 bust——它的解析 URL 不带 query，缓存会继续命中。那是 watcher 的职责：`bun run dev` 已经用 `bun --watch` 跑后端，加载图里任何文件变化都会重启进程并重建模块。**加载失败的包会被**丢弃**，绝不每次启动重复失败——而当它是作为**升级**上传时，先恢复此前在跑的那一版，所以一次坏的上传是幂等的（422 + 旧包回来、配置完好），而不是丢掉插件。被拒绝的 install 不写任何东西**——判定发生在触碰任何产物或账本之前。`plugin.json.apiVersion` 声明插件契约版本——一个正整数，宿主拿它和自己的引擎比较（规则以 ADR-0036 为准）：高于 `SUPPORTED_PLUGIN_API` 的值会被拒绝，拒绝语指明要升级的是**网关**；低于 `MIN_SUPPORTED_PLUGIN_API` 的值则指明要升级的是**插件**；今天这两个边界相等（只有一个契约，无遗留）。缺失或非整数字段都是非法包。install 在落盘前拒绝；**加载期**被拒绝的包仍留在磁盘上，成为一行可见的 `incompatible: true` 禁用行——绝不是静默丢弃——每次加载都重新判定，因此任一侧升级后无需 operator 操作即自动解除。给 host SDK **增加**能力（如 `pluginDir()`）属于增量、**不**提升该整数，只有删除或变更契约才会。`plugin.json.id` 必须是小写 slug（`a-z`、`0-9`、`-`，首字符为字母或数字），因为它**就是**目录名——`<pluginsRoot>/unpacked/<id>/` 与规范安装目标 `<pluginsRoot>/<id>.zip`（手工放进任一根的包保留它自己的文件名）——所以 manifest 校验器会在任何包能操纵这些路径之前拒绝一切路径形状的 id，大小写也无法在大小写不敏感的文件系统上绕过 `ocr-` 保留字。还有：manifest 不可读的包，只有**文件名本身**是 slug 时才会以一行形式浮出——id 是路径组件，所以名字任意、身份不明的文件只会被告警并忽略，绝不交给解包器。由于插件包是单个扁平化入口，随包分发的数据文件一律从 `host.pluginDir()`（插件的加载根）解析，**绝不**用内层源码模块的 `import.meta.url`——源码被打包后它的父目录已经不在包内，轻则提示词静默降级，重则 proto 语料直接加载失败。

### 7. 插件级配置

插件可声明面向 operator 的参数，控制台按声明通用渲染设置表单。三个来源严格分离：

- **声明** —— `plugin.json` `configSchema`：扁平数组，元素 `{key, type, default?, min?, max?, values?, enumLabels?, control?, section?, visibleWhen?, essential?, title?, desc?}`，其中 `type ∈ string|number|boolean|string[]|enum`，另外可选 `configSections` 分组。`title`/`desc`/`enumLabels` 沿用清单的 locale-map 约定（纯字符串或 BCP-47 键的字符串映射）；`enumLabels` 把一个已声明的 `values` 项映射到操作者看到的文案——机器值（`follow`）本身不是标签。`visibleWhen` 是**仅影响显示**的谓词——`{key, equals?|in?}`，且只能指向一个兄弟 enum/boolean 字段。`essential` 同样**仅影响显示**：标记了 `essential` 的字段出现在设置抽屉的**快捷**视图，未标记的只在**高级**视图；一个没有任何 `essential` 字段的 schema 没有快捷视图（抽屉不渲染切换开关）。两个视图共享同一份草稿，保存时 PUT 回全部 schema 键，因此切换视图与隐藏字段都不会丢操作者输入。`control` 从**封闭**的控制台控件词表（`text` | `textarea` | `model` | `models` | `segmented` | `apiKey`）里选一个控件，且必须能驱动该字段的类型（`model` 对 `string`、`models` 对 `string[]`、`segmented` 对 `enum`、`apiKey` 对 `string`——即控制台自己模式开关用的连体按钮形态，这样「不设置 / 自定义 / 跟随 Key」这类三选一不必硬塞进下拉框）；控件只改变取值的**编辑方式**，存储、校验、合并仍按类型驱动，所以 `model` 的值在产物里依然是一个纯字符串。新增控件属于控制台能力（注册表 + 渲染器 + 本 ADR），插件既不能自创也不能组合。`configSections: [{id, title?, advanced?}]` 用来把字段分组，**只声明一次**、由 `field.section` 引用（每个字段自带标题就是 drift twin）；声明了却无人引用的 section、字段指向未声明的 id，安装期即失败；一个 section 里的字段若全被 `visibleWhen` 隐藏，则不渲染该标题。`advanced` 让整组默认折叠——组内取值同样保留，与隐藏字段一致（快捷视图取消该折叠：essential 子集本身就是短表单）。这就是它的全部表面积：没有表达式、没有布局、没有顺序、没有分页、也没有插件自带的 UI 代码（那会以管理员凭证在控制台里运行）。**分组就是终点**：超出 sections 的表单应该是控制台的第一方页面，而不是更厚的协议。排列顺序为：已声明 section 顺序 → 组内 schema 顺序，无分组字段排在最前。排布权留在控制台；插件只声明条件，以及在默认控件不适配数据时从词表里点一个控件。被 `visibleWhen` 隐藏的字段**不清空也不跳过**——它保留取值，仍参与校验与合并，操作者切回某个模式不会丢掉已填内容。仅原始类型；刻意不引 JSON-Schema 引擎或布局 DSL —— 那会把任意 UI 复杂度邀请进插件协议。畸形 schema 在安装/装载时响亮失败（作者侧 API 不得静默降级）：未知或与类型不兼容的 `control`、无人引用的 section、字段指向未声明的 section、`visibleWhen` 指向未知字段、指向没有离散取值的字段、指向目标永远不会取的值、以及可见性成环，都是安装期错误。

  `placement` 声明控制台在**哪里**编辑该字段 —— `drawer`（默认）在插件设置抽屉，`card` 在钩子对应的 Client Hub 卡片，`none` 表示只存储并合并、不提供编辑器（对该钩子即死配置）。它与 `visibleWhen` 一样**仅影响显示**：所有已声明的键仍会被校验、合并并 PUT 回；卡片按同一份声明（label、hint、default、control）通用渲染其 `card` 字段。section 还可以带 `desc` —— 标题下的信息提示，沿用与 `title` 相同的 locale-map 约定。
- **存储** —— `<pluginsRoot()>/config/<id>.json` 只存 operator 的**生效值**（非默认值）。插件参数**永不**进入 `config.yaml`（ADR-0016：schema 冻结；插件生命周期状态随插件工件存放，disabled.json / registrations.json 先例）。
- **合并** —— host 逐字段校验存储值（未知键丢弃；类型/范围不符回落默认值并告警；坏工件永不导致装载崩溃），把合并结果通过 host SDK `config()` 交给插件。`''` 是合法的 `string` 值：声明为空的默认值可原样往返。调用时查询：控制台保存后永远是最新。合并结果按插件 id 缓存；每次插件重载使缓存失效，手改工件可被拾取。

控制台：`GET /api/admin/plugins/:id/config` 返回 `{schema, values}`，`PUT` 校验 + 持久化 + 触发插件可选的 `onConfigChange(config)`（钩子失败绝不回滚已持久化的保存；合并值无论如何都会通过 `config()` 到达插件）。无 schema 的插件不暴露任何字段并拒绝写入 —— 不存在自由参数袋。

**修正 2026-12-06（插件活动日志）：** model-service host 增加 `activity({ kind, message, level?, detail? })`，用于包希望操作者事后能找到的**作业级**观察（每日签到、目录刷新）——不是请求流量，也不是第二份 `gateway.log`。行追加到 `<ocrHome>/plugins/activity/<pluginId>/YYYY-MM-DD.jsonl`（本地日历日）。该树由 core 拥有，与 `plugins/traffic/<id>/` 同级：卸载时清扫；包从不在 `state` 里声明它。保留天数是硬上限（`DEFAULT_PLUGIN_ACTIVITY_RETENTION_DAYS` = 14）；每次写入都会修剪更旧的日文件与外来垃圾（失败开放）。`GET /api/admin/plugins/:id/activity` 与 `GET /api/admin/plugins/activity`（合并全部插件的账本，行附带所属 `pluginId`）返回最新优先的分页加上保留事实；`from`/`to`（YYYY-MM-DD；行的本地日历日即其所在日文件）在文件级过滤账本，`limit`/`offset` 分页，`hasMore` 由 limit+1 探测得出，控制台默认展示合并的全插件视图、按日期筛选并按需加载更早的页。`POST /api/admin/plugins/activity/clear`（全部账本）与 `POST /api/admin/plugins/:id/activity/clear`（单个）是操作者的手动清扫——与卸载执行的是同一棵 core 拥有的树的删除；body 的 `from`/`to` 可把清扫收窄到日区间（格式非法时什么都不删——错字绝不能把破坏性范围扩大成“全部”），控制台清空对话框选择插件范围（全部或单个）与时间段。消息有长度上限；`detail` 只接受扁平原始值——永不写令牌或正文。

网关用该机制承载它的整个 operator 面 —— 抓包、模型目录、循环、接管范围、测试开关。**哪些字段**属于插件的声明，记录在它自己的仓库里，绝不在此枚举：schema 增删或改名不该需要修订本记录。Client Hub 卡片只编辑该 schema 的模型目录子集；Plugins 页抽屉渲染其余字段。卡片从声明中推导该子集的词表——UI「不设置」对应的枚举值与承载所选 key id 的 `apiKey` 控件字段（host 的 `chat()` seam 按 `accountKeyId` 取绑定 key，所以**这一个** key 是契约；「不设置」的拼写不是）——保存时绝不写入另一网关的拼写：host 会按未知键丢弃或按枚举校验失败回落，静默丢掉操作者的模型列表选择。

**2026-11-22 修订（卡片契约、映射行）：** 对 §7 中 `card` 部分的两处更正，均来自真实钩子的实践：(a) Client Hub 卡片的共用模型列表块（模式 / 快照 / 替换 / 前缀 / 默认 / 强制）是**声明词汇**，不是固定装置——只有当清单声明了其中至少一个键时才渲染，保存也只写已声明的键；model 面是别的东西的网关因此不会再带一个无用的模型列表编辑器。(b) `mappings` 加入封闭控件词汇（仅 `string[]`）：`<客户端>=<目标>[#标签]` 映射行的表格，左边是客户端自己的模型 id，右边是网关真正执行的模型。它存在的原因是：客户端可以把模型表编译进二进制（任何新增 id 都不会执行），却仍允许网关给已发布的 id 换标签并改写它的请求——映射表就是编辑这个面的方式，而在这种客户端上它是网关**唯一**的模型面。

**2026-11-23 修订（映射行携带档位）：** 映射行的语法是 `<客户端>=<目标>[@<档位>][#<标签>]`。右边是 OCR 的模型**地址**，档位属于「这个客户端 id 意味着什么」的一部分：结尾可选的 `@<档位>`（取值属于 OCR 努力梯）会作为 `reasoning_effort` 钉在该行服务的每个请求上，因此优先于请求自带的 `thinkingConfig`——带档位后缀的客户端 id（`<model>-high`）即使客户端省略了该字段、或发来网关读不懂的拼写（枚举数字形式的档位只记 dropped，绝不猜成某个档位），也仍保住自己的强弱。`none` 是显式要求，不是缺省。推理链缺失的安全规则仍高于钉档位：assistant 轮次带 `tool_calls` 却没有 `reasoning_content` 时，无论行上钉了什么都不思考。只有**结尾**的梯级值才算档位——其他 `@` 属于模型 id，带 `@` 的上游 id 不会被截断。同一模型不同档位的两行各自保留不同的默认标题（`OCR · <目标> · <档位>`），这正是带档位后缀的选择器需要的。

**2026-12-03 修订（词表是 `mapping`，不是 `alias`）：** 机制未变，三个名字变了，因为 `alias` 在本仓库是**保留词**。它已经指虚拟模型——`auto`、`lite`/`plus`/`pro`/`ultra` 阶梯别名与 combo（ADR-0003、ADR-0041）——而每张同时发布两个面的网关卡片都会把「别名」的两个含义并排放着：保留含义（网关发布的选路名）与本表的含义（客户端**自己的** id 指向 OCR 模型）。三者一起更名，让 ADR、控制台与代码说同一件事：

| 原 | 现 |
|---|---|
| 控件类型 `aliases` | `mappings` |
| 插件配置键 `modelAliases`（唯一采用者：`antigravity-gateway`） | `modelMappings` |
| 前端行类型/函数 `AliasRow`、`parseAliasSpec`、`formatAliasSpec` | `MappingRow`、`parseMappingSpec`、`formatMappingSpec` |

不存在也不需要兼容路径：`PLUGIN_ENGINE_VERSION` 为 2，且没有任何已发布版本携带旧拼写，因此旧名**直接删除**，不做兼容读取。行语法 `<客户端>=<目标>[@<档位>][#<标签>]` 不变。未来的采用者只发 `modelMappings`。

**2026-12-18 修订（`modelMappings` 升级为清单校验的全局契约，由 `clientModels()` 供数，并支持按行启用/禁用）：** `modelMappings` 不再只是命名约定，而是强制契约——`validateConfigSchema` 会拒绝任何 `control: 'mappings'` 但键名不是 `modelMappings` 的字段（消除 `junieModelMappings` 这类自定义拼写，并保证每个插件最多只声明一张映射表），控制台在插件声明该键时直接按该契约键读写。行语法扩展为 `[!]<客户端>=<目标>[@<档位>][#<标签>]`：行首 `!` 表示禁用行，控制台将其原样持久化并保留编辑能力以便临时开关而不删行，各消费端网关在解析时跳过禁用行（不占位、全部禁用等效于空映射表）。同时在 `ClientGatewayPlugin` 上引入可选的 `clientModels()` 钩子（只读内存或轻量本地事实，禁止网络请求或起进程）返回 `{ id, label? }` 客户端模型列表；`GET/PUT /api/admin/plugins/:id/config` 随 `schema` 与 `values` 一并返回 `clientModels`，取代原有挂在 `ClientStatus.catalogIds` 上的侧路，Client Hub 卡片与插件设置抽屉共同复用同一个 `ModelMappingsEditor` 组件。

**2026-12-18 修订（映射表像组合成员列表一样编辑）：** `ModelMappingsEditor` 渲染真实行加**一条**常驻的末尾新增行——虚线框、槽位里是 `+`、每个单元格都可编辑——与组合成员列表同一模型，因此空表本身就是一个可以直接输入的行。专用的「添加映射」按钮、「还没有映射行」提示与通配符批量添加一并退役。批量添加（「按模式添加」，经 `matchMappingPattern`——2026-12-03 更名前叫 `matchAliasPattern`）把一个模式展开成**当时**已观测到的每个客户端 id 各一行，只是冻结了一份更短的名单：带 `*` 的 `<客户端>` 本身就是一行（`gemini-4-*` 服务整个家族，并持续匹配客户端之后上报的 id），由消费端网关逐请求解析。新增行是**编辑器本地**状态，只在客户端 id 落定后才交给父组件——先选的目标会在它上面等着——提交时正在输入的行成为最后一条真实行，下方同时出现一条新的空行（正在输入的行保住自己的 DOM 节点与焦点）。始终凑不齐 `<客户端>` 与 `<目标>` 的行永远不会被写入：`formatMappingSpec` 对它返回 `''`，Client Hub 卡片与插件设置抽屉两个消费方都会丢弃空规格。「空行不保存」的全部含义就在这里——它是序列化的性质，不是编辑器里的第二条规则。

## 后果

- 厂商入站协议可插拔，core 不再增长；proto 语料与其漂移工具随需要它们的插件走（安装即授权）。**传输**是另一半，而且它不动：h2 重发属于核心（§3），并通过 `relayUpstream`（ADR-0018 准入门 + 实时规则表 egress + ADR-0019 上游信任 + h2/h1 回落）暴露给网关，所以插件作者只需要写语义或观测——什么都不装的运维方同样得到可用且完整落日志的 h2/gRPC 透传。
- 网关中继永不静默绕过 ingress-proxy 策略：`relayUpstream` 是唯一拨号路径，应用 ADR-0018 准入门、实时规则表 egress 与 ADR-0019 信任。插件自己拨号上游是缺陷，不是优化。
- TransportContext 多了第三个实现（回调 sink 的网关 seam）—— 终端发送纪律由三个实现共同背书，插件补全对路由/熔断/捕获而言与原生传输补全无法区分。
- Bun http2 服务端的怪癖（terminator 回调时刻 `alpnProtocol` 不可靠）已固化为 preface 嗅探规则 —— 不要"简化"回纯 ALPN 路由。同一族的怪癖、同一条规矩：ALPN **顺序**是服务端偏好决策（实测，不靠假定），且 h2 兼容 IncomingMessage 会丢弃无人监听时发出的块 —— 所以 h2 请求体头部必须在第一个 await 之前同步捕获。
- 边界：离开被接管推理路径的客户端功能 —— Tab 补全、代码库索引、登录流量 —— 不被拦截（未接管主机/中继路径，客户端对这些继续打真实后端）；网关不承担厂商校验义务（它是服务端不是客户端）；个人使用，自己的机器，自己的账号。
- 不新增 config.yaml 节：网关生命周期状态随插件工件存放（disabled.json / registrations.json 先例，ADR-0016 姿态不动）；operator 设置的插件值存在 `<pluginsRoot()>/config/<id>.json`，永不进入 schema。

> **修订 —— 家族范围＝该家族 agent 的 IDE 插件能装载的全部产品。** 产品表从本记录落地时的两行，扩为该家族 agent 的 IDE 插件支持的每一个平台产品。范围判据是 agent 的官方支持列表而不是厂商目录，因为一个跑不了智能体的产品等于「发了代理、却静默没有 agent」的一行。两个逐产品字段让偏离平台默认布局的安装仍是**一行**而不是第二个适配器：它自己的 config 数据根与它自己的安装根；产品内部仍是共享的平台布局，表外不存在任何产品形状的分支。逐产品的版本下限字段记录 agent 的官方下限——仅是提示，出现在状态详情行，绝不构成接管拒绝，因为代理接管本身与版本无关。表的顺序是契约：本记录落地时的行留在索引 0 和 1（默认参数与测试夹具按槽位读取），新行只追加、永不重排。

**同一个信任面只会被「检测」，不会被「监测」（`GET /api/admin/proxy/ingress/ca/installed`）。** `ingress-proxy/ca-inventory.ts`（`listInstalledOcrCas`）枚举信任探测本来就认识的每一个存储——Windows 的 `CurrentUser\Root` 与 `LocalMachine\Root`、macOS 的登录/系统/苹果根证书钥匙串、Linux 的锚点目录（**递归**：厂商会把证书放进 `<dir>/<org>/x.crt`）、合并证书包与 NSS 数据库——并列出其中各自**持有**的 OCR 根证书，同一证书在几个存储里就是几行。它存在的理由很简单：CA 轮换后旧根仍然被信任，残留根证书依然为其私钥签发的任何内容背书，而此前没有任何办法看见一次安装累积了什么。三条规则让它保持诚实：

- **检测是一次性的 pass，不是状态。** 没有定时器、没有 watcher、没有缓存、不落盘：控制台的按钮只触发一次只读探测，页面刷新就不再保留。这里不许长出轮询——一个滞后的绿色「干净」标签正是本功能要消除的失败。
- **身份靠指纹，删除用存储自己持有的 SHA-1。** 根证书与 `<ocrHome>/ingress-proxy/ca.pem` 比对（只读，绝不调用 `ensureCa`——检测不得铸造它要报告的对象），回报的 `thumbprintSha1` 是存储里的那一个，也正是 `certutil -delstore` 与 `security delete-certificate -Z` 接受的参数；`CaMeta` 里的 SHA-256 是另一个值、另一个用途。CN 只用来**判定**是不是 OCR 根证书，白名单保留老拼写 `OmniCellRouter Forward Proxy CA`（在用安装可能仍带着它）。
- **读不到的存储是 `unknown`，绝不是空。** 工具缺失、工具在打印了一部分之后失败、列表只能**部分**归因、文件超过大小上限：逐存储回报机器可读的 `reason`（`toolMissing` / `notReadable` / `unparsed` / `tooLarge`），只有至少一个存储被真正**读到**时 `state` 才是 `ok`。部分读取里已经拿到的行照样保留（看得见的残留仍可处理），但该存储仍被标记，于是控制台能说「列过，但不完整」。真正为空的存储是 `ok` + 零行：**空**和**只读了一半**是两件不同的事，永不合并。

报告只**给**删除命令，不执行任何删除：backend 永不写系统信任库，因为唯一真正不需要提权的情形（Windows 用户级存储）在 macOS（sudo）与 Linux（发行版托管的证书包）上没有对等物，一个删除按钮在每个平台上含义不同。有两类行根本不给删除路径，而且都不是忽略 `isActive` 的 API 调用方能绕过的：**当前签发所用的那张根证书**（删掉它会毁掉所有持有其签发证书的客户端），以及磁盘上**没有 `ca.pem` 时的一切行**——没有可比对的身份，就没有任何一行能被证明「不是当前 CA」，此时给出删除列表等于猜。锚点目录由同一个共享助手（`ca-trust.ts anchorFiles`，深度 2）**递归**遍历，信任探测也用它：发行版包会把锚点放到 `<dir>/<org>/x.crt`，扁平 `readdir` 既会对验证器认可的根回答「未信任」，也会把清点里的存储报成干净。遍历没能进入的目录、以及超过深度上限的目录都会在报告中点名——「没人看过那里」永远不等于「那里什么都没有」。没有命令的原因（`elevation` / `sourceAnchor` / `nssNickname` / `noIdentity` / `unsupported`）由 backend 输出机器码、控制台负责本地化；控制台也会提示反方向的问题：磁盘上有 CA，但没有任何可读存储安装它（经过代理的所有客户端都会握手失败）。
