# ADR-0013：失败事件账本——模型调用失败观测

## 状态

已实现 —— 2026-10-21（2026-12-31 修订）。范围：新的观测平面（`failure_events` 账本 + 控制台失败观测页），外加路由判官错误路径上的一处 fail-fast 修复。账本先例 = ADR-0009 的 `quota_events`；trace 平面「只记已执行轮次」的规则 = ADR-0005；熔断状态词仍 confined 于 CircuitBreaker 层（ADR-0004）。修订：控制台为未读失败行亮角标，打开失败观测页即视为已读；（2026-12-29）行内新增 `tripScope`/`tripBasis` 记录该次尝试实际施加的熔断裁定；（2026-12-31）失败事件 GET 在读取时把每行的 `keyHashPrefix` 与该 provider 的实时凭证链关联（`credentialLabel`/`credentialMaskedKey`/`credentialMachineLogin`），控制台据此显示运营者设置的凭证标签（或本机登录固定名称），否则显示展示安全的脱敏密钥（`maskSecret`），再否则显示 `#prefix`，脱敏密钥与 `#prefix` 始终在悬停提示中显示。

## 背景

运营者的问题「**哪些**模型调用失败了、什么原因」此前没有任何平面能回答：

- trace 表只记已执行的轮次——失败的一轮没有 turn，失败调用无处落盘。
- 熔断器只保留跳闸**状态**（`available/recovering/unavailable`），没有逐次失败的原因与时间线；它的兄弟账本（rate-limit event log）明确把上游 429 划入熔断器领域，而那里没有原因。
- 日志尾部是原始未聚合文本；LogsPage 答不了「哪些模型」。
- 路由判官的线上失败被一个完全静默的 catch 吞掉——配额耗尽的决策模型唯一产出就是「缺失的 tier 决策」（触发本 ADR的生产事故：决策模型烧光月配额，每个 `/auto` 请求都在无声降级）。

评审中否决的备选：

- **扩 trace 表**——语义错位：失败调用没有 turn、没有会话轮次形态，还会污染所有 trace 消费者的不变量。
- **汇入 LogsPage**——原始尾巴无法按模型聚合，问题依旧无人回答。

## 决策

### 1. 一本账，每次失败的上游模型调用一条事件

新增 `backend/src/observability/failure-events.ts`。记录形状：`{ id, ts, lastTs, count, model, provider, keyHashPrefix?, errorClass, status?, message, role, sessionId?, tripScope?, tripBasis? }`，身份是**模型×凭据**（provider × model × 凭证），而非仅模型——健康模型上死掉的钥匙是凭证故障，只按模型记的行会把“哪把钥匙死了”藏起来。`keyHashPrefix` 是限流面与配额面已在使用的展示安全凭证身份（ADR-0006 的 key-hash 身份；原始密钥永不入账）。它**可选**，缺失是诚实的而非缺陷：无凭证链的 provider（P3 前烘焙钥匙）、凭证选择之前就失败的调用、以及路由判官被放弃调用的 `TIMEOUT`（错误对象从未返回，无处盖戳）都是模型域的观测。`errorClass` = 错误分类器的 `ErrorCategory` 词汇（与熔断规则、网关错误面同一种语言），外延 `TIMEOUT`——被放弃的路由判官调用没有可分类的 HTTP 状态。`role` 区分发射者：`serving`（候选池尝试）、`judge`（路由判官线上调用）与 `probe`（主动健康探测，由 `resilience/health-prober.ts` 发射）。`tripScope?` 与 `tripBasis?` 携带该次尝试得到的熔断裁定：熔断器实际施加的爆炸半径（`model`/`model_credential`/`credential`/`provider`，即 ADR-0004 的 `TripScope` 词汇）以及是什么定下了它 —— `classifier`（错误分类器自己的诊断）、`rule`（熔断规则按类的 `scope` 覆盖）或 `escalation`（多模型 429 升级，`trip.rateLimit.escalate`）。两者在未施加任何熔断裁定时**缺失** —— 原地重试的一梯、被豁免的错误、`circuitBreaker.enabled: false`、被规则关闭而丢弃的错误、以及 `counting.clientErrors` 关闭时的 `CLIENT_ERROR`（400） —— 这是诚实而不是缺口：没有施加任何半径，行就不声称有。

### 2. 两个发射点，构造上即 fail-open

- **业务（serving）**——编排器候选池的逐候选 catch，恰在分类器判定已在手的点位：每个被诊断的失败都随类别、状态、消息与所属会话入账，**无论**后续候选是否救回本轮（failover 结果是路由的事；调用失败是事实）。凭证取自选中的候选，回退到 registry 的 `usedCredentialKeyHashPrefix` 错误戳（熔断器读的同一个戳）。原地重试的失败与任何重复一样走合并。
- **路由判官（judge）**——路由判官线上调用的 catch（与任何上游错误同样分类，凭证取自错误戳）与截止时间分支（`errorClass: 'TIMEOUT'`，无凭证——调用被放弃、没有响应，故该行是模型域的）。截止时间已赢下竞速后迟到的 rejection 绝不重复入账——超时分支独占那次观测。两类路由判官行都携带触发轮次的会话 id（`routeAsync` → `evaluate` 穿透传入），死掉的路由判官可归因到受害会话——与路由判官的捕获身份不同，这条归因不依赖 capture 总开关。

不入账——账本观测的是**调用**，不是拒绝：策略拒绝、被熔断跳过的候选、被禁用的凭据、空池（都没出网）；内容级失败同样不入（200 但答案不可解析——那是 /auto last-outcome 面的辖域）。

### 3. 风暴合并——限流账本的同一规则

同 model+provider+keyHashPrefix+errorClass+role 的连续重复在 10 秒窗口内折叠为一行：`count` 递增、`lastTs` 前移、按稳定 `id` UPSERT；`message` 与 `status` 刷新为最近一次出现（首次命中的身份仍留在 `ts`/`id`/`sessionId`），同一窗口内变化的上游错误正文不会被首条掩盖。熔断裁定按同样规则刷新 —— 最新一次为准 —— 而一个从未触达熔断器的重复会**清掉**这两个字段，因此行永远不会声称一个其最新一次并未施加的半径。凭证是身份的一部分：同一模型的两把钥匙永不折叠，因此钥匙 A 的 429 风暴无法掩盖钥匙 B 的配额死亡。折叠仍是连续的（只与 ring 头比较）——交错轮询的池因此产出两行模型×凭据行，那正是它该显示的事实。一场 429 风暴是一个不断增长观测，而不是几百行。错误 `message` 为日志级英文、携带完整的脱敏后上游错误正文（诊断上限 16 KiB，与 `UpstreamError` 的 message/errorBody 及上游失败捕获共用；超限时同样以省略号截断）——足以在不打开捕获的情况下排查上游 400/422，同时一行仍是一个观测，不是 wire body 的档案。

### 4. 存储与 quota_events 完全同构

进程内 ring（500 行）+ 共享 `traces.db` 中自有 `failure_events` 表的持久镜像，独立 `bun:sqlite` 句柄（WAL、分句柄故障隔离）。启动时先把最近 500 条重放进 ring 再接流量；非 bun 运行时退化为纯内存；所有方法 fail-open——失败观测绝不能破坏它所观测的请求路径。无配置开关：像 `quota_events` 一样常开。

### 5. 路由判官静默修复——节流告警

路由判官的失败路径（线上错误、超时、不可解析答案）现在会在竞速失败分支按失败模型发一条节流告警（去重 + 窗口限幅，共享 warn-throttle），而 /auto 的 last-outcome 记录继续承担「永远最新的一次判定」。catch 不再是黑洞：日志、/auto 卡片与账本各自承载与自身粒度相称的信号。

### 6. 控制台面

`GET /api/admin/failure-events`（等值过滤 `model`/`provider`/`keyHashPrefix`/`errorClass`/`role`，可选 `limit`，最新在前）+ `POST /api/admin/failure-events/clear`（ring + 镜像；熔断/限流状态不受影响）+ `DELETE /api/admin/failure-events/:id`（单删一条——ring 行与镜像行同生共死；合并 ×N 的观测是一行、整体消亡；与 route-entries 删除同一 `{ removed }` 契约）。失败观测页在**同一份过滤视图**上渲染两段：上方按**模型×凭据**聚合条（模型 × 凭证、失败总数、原因构成、最近一次），下方合并后的事件列表——聚合条与表格永远回答同一个问题。表格带一列 Credential 显示运营者设置的凭证标签（或本机登录的固定名称），否则显示展示安全的脱敏密钥（`maskSecret`），再否则显示 `#prefix`（模型域行仍淡显并以“未归因”为提示，RateLimitPage 的同一先例）。GET 路由在每次读取时把每行的 `keyHashPrefix` 与该 provider 的**实时**凭证链做关联（`boundCredentialOf`，与会话行同一套关联），补上 `credentialLabel?` / `credentialMaskedKey?` / `credentialMachineLogin?`；账本本身仍只持久化 `keyHashPrefix`（ADR-0006），因此改名在下一次轮询即生效，无需改写历史。单元格绝不显示原始密钥或指纹：已命名凭证显示标签，未命名凭证回退到展示安全的脱敏密钥（`maskSecret`），再回退 `#prefix`；悬停提示始终给出脱敏密钥与 `#prefix`（有标签时加上标签）。页面本身仍不拉取凭证库——关联在服务端完成。事件表是 `ScrollTable`（仓库标准：表头是滚动体**外**的普通行，体拥有两个滚动轴），行操作列**固定**在右侧（`sticky`）且只有一格（查看（眼睛按钮）+ 复制 + 删除）——两格 sticky 都落在 `right: 0` 会重叠，而一格就是整行的点击面。消息列是**唯一弹性轨道**（其余七列声明 px 宽度）：表格因此填满窗口，而不是永远索要横向滚动；多余的宽度（或不足的宽度）都落在唯一「内容本来就有损」的列上，并带 240px 下限——再窄，两行截断就只能显示碎片。由于该钉住列只能靠横向滚动触达，表体滚动条是这一页最主要的操作入口，因此 `.scroll-table-viewport` 只放大**命中区**到 10px，而绘制的滑块仍是全站那条 6px 细条（2px 透明边框 + `background-clip: content-box`，Chromium 仍按滑块命中），并仅在悬停时加深——大的是抓取目标，不是条本身。眼睛按钮的存在理由：只靠“点行打开”是不可见的可发现性问题（SessionsPage 的同一先例）。合并计数 `×N` 渲染在时间格内，是时间戳的**不可压缩兄弟**（时间戳先省略），因此带日期的行永远不会把计数画到 Role 徽标上。点击行打开只读详情抽屉（`frontend/src/components/Drawer.tsx`），按 id 从表格正在渲染的**同一个**实时 `FailureEvent[]` 解析——不二次取数，故面板不可能与账本漂移，行消失（删除/清空）时自动关闭。它存在的理由：表格必须把消息夹到两行，而消息**就是**账本留下的载荷（至多 16 KiB）——抽屉给出完整可选中文本，外加 role、原因、状态、累计次数、provider、凭证、首次/最近出现与会话，并提供「复制为 JSON」便于开 issue。当该次尝试询问过熔断器，抽屉会多出两格：`熔断范围` —— 半径，沿用 guardrails 的作用域标签措辞，使两页对同一个元组说同一件事 —— 与 `判定来源` —— 分类器诊断、熔断规则覆盖还是多模型 429 升级。主要信息是**一张**带边框的描述表（label / value 单元格），消息是该表的一整行，落单的一项（会话）横向占满整行。标题命名**记录本身**——`<事件详情> - <事件 id>`——副标题以 `<provider>/<model> <凭证>` 的形式命名模型×凭据（空白分隔，不用点分隔）：账本存的是注册 id，部分 provider 会命名空间化成 `<provider>/<model>`、部分不会，因此抽屉总是渲染**限定形式**——单写 `qoder` 不是模型，脱离 provider 的裸 `dfmodel` 也不是——而列表保留账本记录的原样（它没有 provider 列可依靠）。只有一项**故意不**作为描述表的一行出现：事件 id——它是记录的句柄，属于标题（也在「复制为 JSON」载荷里），不该占一行。同样不出现的还有列表本身的会话列（九列已把消息挤出窗口；会话 id 属详情镜头字段，仍可搜索）。熔断、配额与限流状态**故意不**在此复刻——那些面拥有自己的真相，第二处读数只会制造第二个缓存。

**未读提醒。** 外壳即使在运营者停留于其他页面时也轮询同一本账，并在失败观测导航行——以及观测分组的轨道图标上，折叠轨道时仍能看见——标出未读行数。一行未读，是因为它的 id 从未被标记，或合并 ×N 在标记之后推进了 `lastTs`。打开 `/failures` 即回执：每一条仍在账上的行按当前 `lastTs` 写入按书集名隔离的 `localStorage`。此后角标熄灭；已读行不再提醒，除非出现新 id 或已标记行再次推进。提醒只是角标，不是反复弹出的通知。该标记只用于展示，绝不参与路由门控。

## 后果

- 「哪些模型失败、为何、多频繁」从考古挖掘变成一眼可读的页面；配额耗尽、死 key、5xx 连击与路由判官超时共享同一条带角色归因的时间线。
- 每次上游失败都跨重启持久（有界于 ring 预算）——账本是观测，不是档案。
- 路由零影响：没有任何消费者拿账本做门控；写入 fail-open；平面只展示。
- QPS 下死掉的路由判官产出：每模型一条节流告警、/auto 卡片最新判定、合并后的账本行——三个诚实信号取代沉默。
- 一个死掉的钥匙不再能藏在健康的模型后面：模型×凭据行直接指名凭据当前的运营者标签（或本机登录固定名称），否则回到脱敏密钥，再否则 `#prefix`——只要存在身份就绝不显示空洞的未命名占位；悬停提示补上标签（有则）、脱敏密钥与 `#prefix`，控制台可以把它对照限流/配额面，既不必再猜是哪个 provider 出的问题，也不会让指纹挤占单元格。
- 测试：`failure-events`（record/合并/列表过滤/清空（含凭证轴的拆分与过滤），持久化往返含启动重放，经真实候选池的 serving 发射（预置凭证链），路由判官线上错误（带凭证戳）与超时（无凭证、模型域）的发射，裁定随行通过合并与持久化往返，以及管理端读取的 credentialLabel/credentialMaskedKey/credentialMachineLogin 实时关联含改名即时生效）与 `breaker-rules-ratelimit`（`recordFailureScoped` 报出的归属：升级前是 model_credential/classifier，升级后是 provider_credential/escalation，按类覆盖时为 rule）。
