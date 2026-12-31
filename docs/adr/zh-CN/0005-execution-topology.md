# ADR-0005: 执行拓扑——纯直连执行、唯一候选咽喉、两级重试、缓存经济性

## 状态

已实现 — 2026-10-15（事实面语料重写）。范围：决策如何变成上游调用；启动池由什么构成；重试/failover 语义；流式；token-saver 压缩；成本真相。健康语义 = ADR-0004；寻址/成员制 = ADR-0003；凭证选择/亲和 = ADR-0002。2026-10-21 修订：手写 `config.yaml` `providers[]` 配置面退役——chat provider 仅来自定义文件 + 凭证库（ADR-0010）；原生 System One 上游支路（`systemoneUpstreams[]`、厂商直通）整体退役（ADR-0008 修订）——决策面仅经协议转换服务；`buildDirectPool` 失败不再回退到 config 内联 provider（注册表仅以 mock 模式启动）。2026-10-22 修订：原生支路以定义文件驱动的 wire 形式恢复（ADR-0008 §7）——解析 wire 为 `systemone` 的模型（定义 `protocol: 'systemone'`；遗留 `@ai-sdk/typesafe-ai` / opencode 段 `typesafe` 仅作只读别名，经 `providers/protocol.ts` / `opencode/provider-package.ts`）由厂商直通服务（`protocols/systemone/native.ts`）；`systemoneUpstreams[]` 仍保持退役。
- **2026-12 修订**：显式模型 failover 已退役——点名模型要么服务要么报错，执行链不再在其后追加梯队池（ADR-0014 修订；仅单次请求传 `router_options.failover: true` 可显式启用）。

## 决策

### 1. 纯直连执行——守护进程彻底退出推理路径

网关自己直发 provider HTTP 端点；请求路径上不存在任何对后台辅助进程的依赖（历史"daemon"被完整移出推理路径；`bootDirect` 之名是留存的证据）。`buildDirectPool` **仅在启动时**运行（`index.ts:124`；不存在池重建 HTTP 端点——provider 定义与凭证是启动作用域，梯队成员是活的，见 ADR-0003）。Mock 模式只在池为空时注入 `mock-lite/plus/pro/ultra`（`registry.ts:115-152`）。

### 2. 启动池的三个真源

`providers/boot-direct.ts`：(a) OCR 定义文件的 provider 节点（`<ocrHome>/providers.json`；ADR-0010——原 `opencode.jsonc` 读取：同形状同解析器，boot 一次性移植；节点级 `npm/options` 旧形状丢弃并上报；`env:[VAR]` 名单物化为 `{env:X}` 模板）。节点的 `models` map **就是**该 provider 的模型宇宙：空节点不路由任何模型（目录只是节点的**来源**，绝不是回落池；ADR-0010 修订案）；(b) 启动绑定的 CredentialStore 凭证链（ADR-0006）——`resolveKey/resolveKeyChain`，首位不变量 `chain[0].key === config.apiKey`，内联 key 前插于 store key 之前，裸 key 只驻**进程内**、永不序列化；(c) 目录（为已维护 id 提供 wire + 定价 + 能力元数据）。

失败教义：不可路由的 provider 被**排除并上报**（`db_unreadable | no_credential | no_baseURL | 全模型不可路由`），永不炸启动；OAuth 行列示挂牌、永不进链、永不被路由（`:163-209,323-326`）。线型派发**数据驱动**：npm 包优先级 `model > catalog entry > provider def > recommendation`——协议真身在目录数据里，不在代码表里（`wire.ts:1-11`）；每 provider 基座：openai-chat / anthropic-messages / openai-responses / google-gemini / systemone（System One wire 是 decision 协议执行器，**不是** chat 执行器——原生服务决策面，ADR-0008 §7，且被排除在 chat 池之外）。

### 3. 唯一的候选咽喉

`executeCandidatePool` 是所有入口模式（auto/显式/combo/升档）的**唯一**执行漏斗——所以在此施加的按 key 模型访问过滤覆盖一切，包括升档尾巴踏入被禁模型（`orchestrator.ts:1316-1331`；`policyDenied` → 诚实 403，`:939-946`）。逐候选次序被固定：selectCredential（健康+亲和+余量，ADR-0002/0004）→ 限流 PEEK → 消耗门 `canExecuteScoped`（请求路径上唯一的探针消耗点）→ 出站扣槽 → `registry.execute` 携所选凭证（未知选择器的抛掷不可达——陈旧绑定在**选择边界**恢复，绝不成 500）→ scoped 熔断记录。末位候选在闸门全禁时被无条件强试（all-unhealthy 保留 legacy 无前缀强试）；全 DISABLED **永不**强试（下架优先于可用性猜测，ADR-0004）。

### 4. 两级重试经济性

- **原地微退避**（同候选再来：默认 2 次——每个候选（含 pin 与链尾）的精确次数；指数 `backoffMs·2^attempt`，基数 200ms + 100ms 抖动，受每候选墙钟预算 `retry.inplace.budgetMs` 默认 2s 约束）：瞬时网络/5xx 抖动原地重试保住 prompt-cache 位置（10 倍代价的重试好过一次全量重 prefill 的 failover；瞬时 503 因此得到两次重试）；按因白名单放行（`retryOnCauses`——`server_internal_error` 刻意默认除外：含糊的 500 可能已执行）；短 RA 429 突发（`<= retry.inplace.maxRateLimitWaitMs`，默认 30s）合格；身后没有可到达替代候选的候选位可对裸 429 做有界猜测（仍受预算与监听 `opts.signal` 的可中断睡眠约束）；401/402 **永不**原地（无法归属/配额——绕行）。完整谓词与冷却联动见 ADR-0004 §2。
- **Failover 链走**：受共享的单请求级窗口 `retry.failover.windowMs`（默认 180 s，范围 1000–900000 ms；schema v26 退役了 `retry.failover.maxAttempts` 次数上限）约束，并受外层 `retry.totalBudgetMs`（默认 30 分钟）截止时间夹制——较早的截止时间生效，两者都在 lite → plus 级联（5A/5B）与直连池之间共享。链走在健康候选链上继续（梯队内），跳过不可用（熔断开启 / 不健康）的候选；链头在首次请求是策略选出的领先者，在后续轮次是指定模型（pin），两者都先走同一个每候选阶梯、再走同一个候选池链走。显式模型**绝不**被替换（链长恒为 1——2026-12 修订，ADR-0014；`router_options.failover: true` 是唯一按请求开启的选项）；combo 上限 = 链长（其组合即契约）；`tierCrossPolicy: same_tier_only | allow_escalate`——升档模式**只**给 lite 链附健康 plus 尾巴；严格防降级：高梯队链永不附低梯队尾巴（`:1227-1229,1311-1315`）。5B 升级池的第一次拨号只在 lite 断言失败后才跳过共享截止时间（已耗尽窗口的 lite 执行失败不再继续升级）。
- 结构断言级联（仅 auto + 结构化输出）：lite 先行 → **本地静态断言**（零额外 LLM；JSON 语法/required/type/enum）→ 失败则携失败输出 + `[System Assertion Error]` 纠正消息升 `fallback.escalateTier`（plus|pro|ultra）、temperature 压 0.1——显式模型、combo、`router_options.disable_fallback` 全部跳过。降级是诚实的（因果入 `reasonParams`），不是静默兜底。lite 先行阶段保持缓冲（其字节可能整轮作废）；升档调用的响应即终答（不再二次断言），按直连路径的提交点契约照常流式并同规记账 `ttftMs`/`genMs`（ADR-0008 §3）。
- 级联资格（2026-11-28 修订）：lite 先行仅在 auto 家族启用。可级联的轮次跳过执行前的 auto 抽取，因此每个实际服务的阶段（lite 先行、升档）恰好抽一次；effort 预览占位取池首，永不消耗轮转抽取。已持久化的会话 pin 提供执行前模型，但不压制级联（ADR-0003、ADR-0014）。

### 5. 客户端与上游流式是两个独立轴

`streaming.client.mode` 为 `allow | deny | always`；`streaming.upstream.mode` 为 `follow | stream | buffered`。3×3 posture 矩阵独立于协议转换：四个北向协议面均可输出 JSON 或 SSE，四个内置南向 provider 均支持缓冲 JSON 与原生 SSE。JSON 客户端配合上游 `stream` 时，把原生上游事件排干聚合成一个 Canonical IR 响应，不提交客户端字节，因此重试／failover 仍合法。SSE 客户端配合缓冲上游时，接收由最终 IR 合成的规范事件。原生中继逐事件转发，两种 node transport 都等待客户端 drain，不存在无界慢客户端队列。注册表累积**同一批**事件完成 usage 与终态记账，不维护第二条 Chat 形状的流。

提交点优先于可用性：响应头或首个 SSE 字节到达客户端后，失败只关闭流，不再发送第二个 JSON 终态，也不重试客户端可能已经持有的输出。提交前仍遵循普通两级重试。客户端离场逐方向检测、合成 499（nginx 惯例）记录、永不上游发送；迭代器提前退出会取消 body，正常中继排空则保留计费所需终态 usage。MITM 中不匹配 surface 表的流量走裸双向 splice（跳逐头双向剥离；ADR-0008）。资源上限、fallback 语义与可执行 12+12+48+9 转换／posture 矩阵见 ADR-0033 和 `docs/design/protocol-matrix.zh-CN.md`。

插件 wire 自带传输，核心无法把 buffered／streamed／idle 三档时限压到它身上：插件收到的 `host.constants.providerTimeoutMs` 被用作**单步**的整段墙钟，且不再随进度续期。该值取**流式**档（1 小时），绝不取更小的缓冲档（30 分钟）——一个真正思考或跑工具超过半小时的步骤是健康的，掐断它只会得到一个 504，并连带把整个 tier 冷却掉。在插件契约带上 `AbortSignal` 之前，核心侧的空闲看门狗不是安全的替代品（它会掐掉它本意要救的那段健康静默）。

### 6. Token-saver 压缩族——三段，全部 fail-open

路由前 `applyCompression`（`compression/index.ts:36-75`）：① **rtk** 工具输出压缩（git/grep/ls/logs/build 形态；确定性 ⇒ 同内容同字节同缓存键）；② **headroom** sidecar（`POST /v1/compress`，按网关**自家** sessionId 会话粘连 ⇒ 重放前缀字节稳定；fail-open）；③ **caveman** 输出风格注入（幂等 system-message 追加；`lite|full|ultra|wenyan-*` 档；约束：代码/路径/命令/URL/报错逐字保留、安全告警临时恢复全句、保持用户主导语言）。**压缩前指纹原则**闭环：客户端永远重发**未压缩**字节，故会话锚索引压缩前快照（`orchestrator.ts:491-505`；身份见 ADR-0002），而上游压缩前缀靠压缩器确定性 + 会话模式保持字节稳定。

**Sidecar 生命周期——关联而非拥有**（`compression.headroom.autoStart`，默认关闭）：网关启动时探测 `<url>/health` 并**收编**任何已在运行的实例；仅当无人应答时才以**分离进程**启动 `headroom proxy --host 127.0.0.1 --port <从url推导> --mode cache`（仅限 loopback 地址）并轮询就绪（≤20s），全程不阻塞请求面——期间照常 fail-open，仍在启动中的 sidecar 由下一次探测自然收编。被拉起的 pid 记录在 `<home>/headroom.pid`（进程级文件，ADR-0007 约定），网关退出**永不**杀 sidecar：headroom 的会话重放状态正是跨网关受控重启（ADR-0007）保上游前缀字节稳定的那一环，故 sidecar 天然比网关活得久。控制台面：`GET /api/admin/headroom/sidecar` + `/start` + `/stop`。停止不区分启动者：网关记录的 pid 直接终止；手动启动的**本机**实例按端口识别监听 pid（`Get-NetTCPConnection` / `lsof`；仅限 loopback——/health 探测刚刚确认该端口就是 headroom）后同样终止；拒绝保持诚实——远程实例（`not-loopback`）与无法识别的监听者（`pid-unknown`）以机器码如实上报、由控制台本地化，绝不瞎猜。

### 7. 成本真相，拒绝省钱表演

单请求成本 = 未命中×input + 命中×`cache_read` + output（仅当模型有 `pricing.reasoning` 才对 reasoning_tokens 加价）（`request-cost.ts:13-39`）。`cache_read` 是**目录价**（兜底 `input×0.25`）——无硬编码折扣常数。基线/节省额**刻意不计算**（legacy `savedCostUsd` 在重放时被剥除）：反事实基线不是度量。FinOps 梯队/token/延迟聚合是**进程内**的；只有 `totalRequests`+`fallbackCount` 持久（共享 `traces.db` 里的 `finops_totals` 表，WAL + `synchronous=NORMAL`、独立句柄、故障隔离先例）。出口 = trace 的 finops 块 + `GET /api/admin/metrics`(+reset)。不存在任何 `X-OCR-FinOps-*` 头。

### 8. 执行路径的观测平面

TraceTracker：环 20 000（`TRACE_RING_CAPACITY`）+ 按环境 `traces.db`（WAL、`synchronous=NORMAL`）持久化，保留 30 天（`DEFAULT_RETENTION_DAYS`）/ 3 GiB（`DEFAULT_TRACE_PERSIST_MAX_TOTAL_MB`），逐小时清扫；记录 = 请求摘要（安全 `clientHeaders` 子集）+ routing（reason/reasonCode/reasonParams 含驱逐归因，ADR-0002）+ execution + finops。热路径上的两个句柄（trace 与 FinOps）在每次请求完成时各提交一次，因此都以 WAL + `PRAGMA synchronous=NORMAL` 运行：文件仍保持崩溃一致，断电最多丢失最近的若干次提交——观测数据按契约 fail-open，不需要更高的持久化等级（默认 FULL 会为每个请求付一次 fsync）。管理面：traces 与 sessions（持久化 `traces.db` 是历史读源——`GET /api/admin/sessions` 枚举 环 ∪ 库 并重建回放窗口之外的冷会话，`GET /api/admin/sessions/:id` 返回同一重建行，trace 查询、单会话历史、按会话过滤的用量、非整点窗口与按凭据归因都读库；环只是热缓存与启动回放窗口，冷会话历史按需加载并受有界 LRU 约束）、logs（环尾 ≤ 5000）。Fastify 逐请求访问日志**刻意关闭**（UI 轮询噪音；onError 保 5xx 底）——请求观测是 trace/capture 平面的职责，不是 stdout 的。捕获接缝实名 `observability/http-exchange`（客户端方向）+ `observability/upstream-events`（`UpstreamEventContext` 贯穿 `process()`，provider 侧 emit 契约）——不存在其他事件汇抽象。

**出站是执行事实，在拨出时落戳。** trace 的 execution 块携带落定尝试的出站走向——`egress: 'direct' | 'proxy'`，经代理时另带 `egressProxy`（出站代理的脱敏 `scheme://host:port`）；词汇取自 ADR-0018，端点遵循 ADR-0022（mihomo 模式下 origin 是本机回环混合端口，不是上游出口节点）。它在尝试拨出前一刻解析，用的是执行器同一个 `resolveProxyUrl`，目标地址取自承载该尝试的 transport 自报的拨出基址（`LLMProvider.dialBaseFor`）——绝不取注册表级 provider 配置（dispatch provider 按 wire 拨不同基址），也绝不在写 trace 时解析（代理配置热生效，长流会跨过一次保存）。缺省即 UNKNOWN，不得读作直连：旧行与插件自有 transport（自握出站、不报拨出基址）一律显示为未知。读 `egress`，不要从它的缺席推断直连。

延迟词汇沿用业界 TTFT/TPS 拆分（OpenRouter：`Total = TTFT + output tokens / TPS`），在线上只测一次、处处派生。trace 的 execution 块携带 `ttftMs`（进程开始 → 落定尝试的首个转发 chunk——用户体感，含路由/排队/prefill 以及提交前的失败尝试）与 `genMs`（首 chunk → 流完全排干——解码窗口）。捕获平面在每个方向上打同一批时刻：流式响应事件（两个方向）携带 `firstByteTs`（上游 SSE 读端 / 网关 SSE 写端），`groupEventsIntoRequests` 由此派生每个方向的 `ttftMs`/`genMs`。

**控制台指标词汇（2026-11 修订；2026-12 为体感卡顿率指标增补）——三个已发布指标，均非臆造。** TTFT 与输出速率命名对齐 OpenTelemetry GenAI 语义约定，每个数字都能对应到一个标准仪器，无需翻译；卡顿率借用流媒体 QoE 的 rebuffering ratio 口径，标注为无 OTel GenAI 对应物的体感指标：

- **TTFT**（`gen_ai.server.time_to_first_token`；vLLM `time_to_first_token_seconds`）——逐轮 `ttftMs`，以 **P50 与 P95 百分位**报告，绝不用算术平均。延迟是长尾分布：一次 30 秒冷启动就能把 20 轮的均值拖到没人体验过的水平，而 P50 仍停在典型轮次、P95 承载长尾。所有公开延迟表都是这么报的（Artificial Analysis：中位数 + P95；OpenRouter：P50）。
- **输出速率**（output speed）——输出 tokens ÷ 解码窗口（`genMs`），即 `gen_ai.server.time_per_output_token` 的倒数（vLLM `inter_token_latency_seconds`）。聚合按 token 加权（`Σtokens ÷ Σwindows`），绝不是逐轮比率的平均。
- **卡顿率**（逐轮 `stalledMs`，会话 `stallRatio`；控制台标签"卡顿率"）——落定尝试的流中，客户端等待两块带流式输出的 chunk 之间 ≥1 秒停顿所占的流式时间比例。流式输出 = 正文、工具调用片段，**以及思考/推理增量**（`reasoning_content` / `reasoning`）：中继以 Canonical IR 流事件转发思考文本（`ir/stream.ts`），排除它就会把推理模型的整段思考算成停顿。只有 role 的开场、`finish_reason` 帧与结尾 usage 帧都不算输出。停顿逐轮累加（`stalledMs`），再除以该会话所有可测流式轮次的解码窗口之和（`stallRatio`）——与视频流媒体 QoE 的 rebuffering ratio 同一个量，只是作用在客户端收到的流上。用占比而非最长值，反复的小顿挫与一次长冻结落在同一把尺子上，答案长短也不会扭曲数字——这正是最长间隔取最大值表达不了的维度，也是它被替换而非扩展的原因。非流式轮次、或输出 chunk 不足两块时为 undefined（'—'）；`0` 表示已测量且平滑。占比达到 10% 标琥珀色。测量点在网关中继，客户端绘制与网络抖动不在窗口内。

窗口边界属于指标定义本身，因此凡出现该数字处都须说明：本速率**不含 TTFT**，与 OTel 的 `time_per_output_token`、Artificial Analysis 的每查询速度一致；OpenRouter 的 `Throughput` 从请求发出量到最后一个 token，**包含** TTFT（同一模型其数值更低——两者不可比）。

**不发布"预填速率"。** Prefill 是服务端内部测量（`vllm:request_prefill_time_seconds` 与 `vllm:prompt_tokens_total` 配对）；代理只看得见 TTFT，而 TTFT 融合了排队、网络往返、服务商排队、缓存读取、prefill 与首个 decode step。任何 `输入 ÷ TTFT` 的速率追踪的是缓存命中率而非模型吞吐（同一硬件上 99% 命中的会话可读到冷启动的约 100 倍），因此既不显示，也不用网关无法观测的阶段命名。

控制台的速率数字在**两个平面**上都只除解码窗口；端到端故事留在延迟列。缓冲式单发交换没有打点，渲染为 '—'——绝不由总延迟反造速率。

## 后果

- 单一执行漏斗 ⇒ 安全过滤、熔断记账、限流扣槽各只有一个是非之地；入口模式差异是同一机制上的策略字段。
- 缓存经济性逐层显名：原地重试、确定性压缩、会话粘连 sidecar、字节稳定指纹——成本数字保持为度量，不做营销。
- 降级全程响亮：排除上报、降级带因、空池告警。
