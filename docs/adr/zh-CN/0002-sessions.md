# ADR-0002: 会话——身份解析、单调棘轮、钉扎驱逐、凭证亲和

## 状态

已实现 — 2026-10-15。由代码事实推导（`backend/src/session/session-manager.ts`、`backend/src/pipeline/orchestrator.ts` 4B 接缝、`backend/src/pipeline/credential-selection.ts`）。语料重置中按现行代码重新推导（历史编号已退役；现行图谱：0001 路由、0003 寻址/成员制、0004 容错、0005 执行、0006 凭证、0007 环境、0008 接入面）。层级：跨切面（请求侧会话状态）。本篇一引用的健康词汇定义于 ADR-0004；亲和身份锚定定义于 ADR-0006。2026-10-29 增补 §1 第 8 层：厂商 header 兜底。2026-11-16 移除 §1 裸 `request.user` 身份层（用户粒度的取值不得命名会话；Junie 的常量 `user: "primary"` 会塌掉全部会话）；`request_user` 仅作为历史轨迹的只读值保留。2026-11-17 修正 §1 登记快照：回合结束的指纹是压缩前请求的深拷贝——按 role+content 重塑会丢掉 `tool_call_id` / `tool_calls`，工具循环一旦滑出探针窗口，每一轮都会重新 mint 一个会话。2026-12-16 修订 §2 `monotonic` 棘轮：将其峰值作用域限定在内容前缀纪元内，借助内存态最近 10 个规范前缀摘要 FIFO 缓存感知新纪元并重置（`session.ratchet_reset`）。

## 背景

每个被路由的轮次都要在无客户端配合的前提下回答两个问题：*这是哪段对话*，以及*该由谁服务*。无约束的逐轮换模导致智力退化（追问落到弱模型）并摧毁上游 KV prompt 缓存（缓存未命中要重付 80–95% 的输入成本）。会话子系统是这两个问题的唯一所有者；流水线其余部分只读它的裁定。

## 决策

### 1. 身份——分层零 Header 解析

优先级序（先中先得），`resolveSessionId`：

1. 显式 Header / `router_options.session_id`——客户端**自己的**会话 id，按优先级：`x-opencode-session-id`（OpenCode；必须优先于 `x-session-id`，因为 OpenCode 同时把后者当作剥掉 `ses_` 的**亲和别名**发送——在子会话上该值就是父会话，通用头会错误认领父会话）、`x-session-id` / `x-conversation-id`（显式契约、zcode、Codebuddy/WorkBuddy）、`x-claude-code-session-id`（Claude Code；子代理**共享**它并追加 agent id）、`x-grok-session-id`（Grok Build；其 `x-grok-conv-id` 与它并列发送，不是父会话）、`x-task-id`（Cline）、`x-deepseek-harness-session-id`（dsh）、`agent-session-id`（Goose）、`x-agent-task-id`（Copilot task）、`x-mavis-session-id`（mcode）、`session_id` + `thread-id` + `conversation_id`（Codex / pi / Zed / OMP 的 OpenAI 与 Responses 线），然后是遗留连字符写法。`x-session-affinity` / `x-opencode-session` 仅在没有其他 id 时作为**兜底自身 id**——pi 只在这里命名会话，OMP 的 OpenCode 后端可能承载共享缓存键——且**绝不能**当作父会话提示（OpenCode 的亲和值剥掉自身 `ses_` 前缀；按父会话读取会把每个主请求变成分支）。OpenCode 用 `x-opencode-parent-session-id` / `x-parent-session-id` 显式声明父会话。若裸 `session-id` 与本请求的 `x-client-request-id` 相等则忽略——pi 的 Codex websocket 传输把两者都盖成每请求 id，那是关联标识，不是会话标识。OMP 的 chat 线不发送会话 header；其 body `prompt_cache_key`（`promptCacheKey ?? sessionId`）是优先级最低的会话声明，其 Anthropic 线则把同一 UUID 放进 `metadata.user_id`。
2. 客户端内嵌会话 UUID——Claude Code `metadata.user_id` 的两种形态：旧版字符串 `user_{hex}_account_{uuid}_session_{uuid}` 与 2.x JSON 载荷 `{"device_id":...,"account_uuid":...,"session_id":"<uuid>"}`；两者的内层 id 同属一个对话 uuid 命名空间，统一映射到共享的 `cc_` 前缀。仅全形匹配：宽松的 `_session_` 后缀会把普通用户 id 提升为会话级；JSON 探测要求 JSON 对象且 `session_id` 为非空字符串（与控制台的 `formatSessionId` 同一语义）。
3. **已移除（2026-11-16）。** 裸 `request.user` 不再是身份来源。它是 OpenAI 的 *end-user* 字段——用户粒度，不是会话粒度——而客户端常发送常量（JetBrains Junie 发 `user: "primary"`，即它的 agent 角色），导致该客户端的所有对话、所有轮次塌进一个名为 `primary` 的会话。用户标识绝不能命名会话：两者是两个正交的轴。仍然被采用的唯一 user 字段值是 ADR-0025 的 harness-profile 档所提供的内层会话 UUID——那是承载在 `user_id` 里的**会话**标识，不是用户标识。第 2 轮起的连续性由内容锚点（4/5）、会话键（6）与客户端引用（7）负责；未命中的第 1 轮冷启动。`request_user` 作为**只读**值保留在 `SessionLookupType` 与 `CLIENT_NAMED_LOOKUP_TYPES` 中，使移除前写入的轨迹仍能反序列化并显示其原始 `idSource`；新的解析永不产生该值。
4. 链锚——历史头部截至每个 assistant 轮的前缀哈希（探针有界；命中分叉/重生成后仍共头的历史）。按**规范形**序列化（见下）：登记的 assistant 回音保留其 `tool_calls`，故 agent 工具循环能扛住客户端回传时的字节漂移重新锚定。
5. 尾锚——长度 ≥ 3、终于 assistant 边界的尾部窗口（截旧轮保上下文的客户端靠它回家）。
6. 会话键——`sha256(apiKey 身份 + 完整首条用户消息)`。仅在字节精确锚点落空后才走到（第 2 轮起，如重生成的 assistant 改写），且仅当该键**只有唯一候选**（无歧义）时才归队：内容派生的身份 outrank 客户端声明，故别名永远无法改道一个其开场白仍被键识别的对话。有歧义的键（两个活会话共享首条消息）交给下面的客户端引用裁决，否则冷启动——假性拆分可自愈，假性合并永不可逆。传输 IP 被刻意排除在输入之外：本地网关对所有人都是 `127.0.0.1`/`::1`（无区分度），且地址在两个环回族之间抖动（正是它破坏了再锚定）。这取代了原先的首条消息根映射：它把 turn-1 形态的重发直接短路到 mint（根本不查键），又把有歧义的根**墓碑化**——同题重问毒化键，再叠加下述 tool-call 漂移，之后每一轮都落到被毒化的键上重新 mint，把一条会话级联成几十个 session id。
7. 客户端会话引用（别名，绝非身份）——`router_options.client_ref` 是客户端为自己的对话铸造的 id，以**外键**形式绑到网关会话上，键为（客户端种类, apiKey 身份, id），故两个应用的相同字符串绝不合并。它排在字节精确锚点**与会话键之后**（冲突时内容优先：别名会被重新绑到内容证据持有的会话上），是两者都落空时的重新附着手段——被服务的 assistant 字节被改写、客户端截断了开场、或它压缩了上下文。turn-1 形态且携带已绑定引用的请求会重附到该会话（开场轮的重发按客户端自己的声明就是同一对话）；无声明时冷启动规则不变。映射是单向的：ratchet、钉选、轨迹与快照都以网关 id 为键，控制台把客户端 id 渲染在它**旁边**（`SessionRow.clientRefs`，由 `trace.request.clientRef` 派生），操作者可对照两个命名空间。首个载体是 Cursor 的 agent 线（`AgentRunRequest.conversation_id`，插件以 `router_options.client_ref` 转发——该进程内链路没有 HTTP 请求，故走 body 通道）；其 inference 线与普通 chat-completions 不带。厂商 `x-<app>-…-id` header **不是**别名输入：它已经为 mint 出的 id 命名（见下），header 客户端没有第二个命名空间需要映射。
8. 冷启动——全新随机 id（`sess_` + 8 随机字节 = 16 个十六进制字符，共 21 字符）。64 位是按**本地网关**规模选的：十万会话的生日界约 2.7e-10，mint 时的活表重试兜住这最后一点可能，而更短的 id 正好占一行（96 位形态在会话表里会从中间折行）。id 是不透明值：此前 mint 的 24-hex id 继续可解析，因此这是纯前向变更。无任何声明（无客户端引用、无厂商 header）时，turn-1 形态的重发**总是** mint 一个不同 id（守住"绝不假性合并"）；待各分叉从第 2 轮起有了自己的锚点后自愈。确定性出生 id 被否决：本地网关上共享模板开场白的会话会与它相撞。
9. 厂商 header 兜底（`header_fallback`）——精确名单落空后，任何 `x-<app>-(session|conversation)-id` header（`x-grok-session-id`、`x-my-harness-conversation-id` 等；app 段必须非空，故第 1 层的裸形态绝不在此重现）会在**两条** mint 路径上为新生 id 命名——turn-1 形态起步与第 6 层歧义重 mint——取代随机 id。该声明 outrank 内容歧义，正如第 1 层 outrank 一切：行为良好的客户端在歧义分裂时重附到自己的会话 id（控制台/归档关联不因 id 漂移断裂）；逐轮垃圾值也只重命名当次 mint（锚点从下一轮起重新接管）。它永远无法改道锚点已持有的会话。每个值受两道命名空间守卫约束：认领保留前缀 `ocr-internal:`（网关内部行）或超过 200 字符的值被忽略——探测落到下一个匹配 header，否则落到随机 mint。无 header 的分裂仍走随机 mint，"绝不假性合并"的保证原样保留。

**客户端会话引用——决断的取舍。** 别名方向与锚点使用同一种不对称：错误的重新绑定最多造成**拆分**（后续轮由内容重新锚定，别名随后跟随），绝不会把内容分开的两个会话合并。因此客户端把同一 id 复用到另一段对话最多付一次拆分的代价；而拒绝使用该 id，则在客户端历史不再像被服务的字节时每次都付一次拆分。每次解析都重绑别名（后写者胜），使它永远是产物而非输入：陈旧别名无法盖过字节精确锚点，被内容证据迁移的对话也会把别名一起带走。

tool-call 锚按**规范形**序列化——易变包装字段（`"type":"function"` 标记、arguments JSON 的美化 vs 重压缩、信封键序）被归一化抹平；对回传时重新序列化的客户端，整对象哈希会在每个 tool-call 边界落空。该保留的区分度照旧保留：纯 tool-call 轮仍按 id + name + arguments 区分，不同的调用绝不互撞（不可逆的假性合并方向）。**登记必须把客户端自己的字节交给这个序列化器**：回合结束的指纹是压缩前请求的深拷贝，绝非按 role+content 重塑——丢掉 `name` / `tool_call_id` / `tool_calls` 的副本会把每个含工具消息的边界登记成任何回传都无法复现的键，而解析只探测最近的边界，因此长工具循环滑出可匹配的开场之后，每一轮都会重新 mint 一个会话（`session-tool-anchor.test.ts`）。锚映射、会话键、客户端引用别名与分歧 id 的归并表持久化到按环境的 JSON 快照（`<env>/data/sessions.json`——只存内容哈希、带作用域的会话 id 与客户端 id，无明文；每次刷盘写 `v: 4`，`v: 1`–`v: 3` 文件加载其携带的映射），2 秒防抖 + 原子写、关停时刷盘；重启不再撕碎非配合型客户端的分组（仅内存态的 tier/钉选/亲和绑定会重建）。完整摘要式重写匹配不到任何锚，刻意开新会话。出生元数据（`origin`、`firstUserMessage`）先写先得、此后不可变。

**客户端辅助调用不是对话；子代理是父会话的分支。** 生成标题 / 步骤摘要 / 分类这类固定模板请求（无工具、与被服务的对话没有共同前缀）由辅助用途（`compaction` / `title` / `classification` / `other`，`backend/src/session/session-purpose.ts`）识别并以**无状态**方式接纳：绝不铸造会话、不跑棘轮、不分配回合、不写锚点、不绑定凭据。当它命名了一个**已存在**的会话（第 1 层 header / body `session_id` / client ref / OMP 缓存键；该会话必须有活跃实体）或内容台阶解析出某个会话时它就附上去；否则其轨迹携带请求级 `sess_util_<…>` id，不产生会话实体。未命中的新 id（OMP 每次辅助调用都把新的 ULID 放进 `x-session-id`）绝不被采纳为声明：它落回内容台阶，最终得到请求级工具 id，因此辅助调用无法凭空造出幽灵会话行。`omp` 的模板覆盖中/英文会话标题提示、委派任务标签、后台任务说明与实时状态组件设计（带 `respond` 工具，故模板声明 `allowTools`）；这些来自生产捕捉——当时每个未建模板的辅助提示各自铸出一个空的单请求行。capture 的会话列表与日期会话数同样排除 `sess_util_*` 归档——原始文件仍保留在磁盘上并计入字节数。把无法归属的辅助调用并进父会话依旧禁止——那正是这套锚点非对称性要防的假性合并。`GET /api/admin/sessions` 保留 `hideOneShot` 来隐藏真正的单轮对话（恰好只交换一轮的 CLI），在分页前过滤；子代理分支豁免，单轮子会话不会从父树里消失。搜索框匹配 `parentSessionId`、`rootSessionId`、`agentId` 以及行自身字段；`q` 命中后还会级联带回该会话的整条子代理分支（递归展开，与删除级联使用同一套后代遍历），因此搜索父会话 id 会列出它的全部后代。`hasChildren=1` 是子代理树筛选：保留每个拥有分支的会话及其整条后代分支（同一套递归级联，级联的孙会话同样可见），排除没有子会话的会话。删除会话（`DELETE /api/admin/sessions/:id`）级联删除整条子代理分支——沿 `parentSessionId` 链归属于它的全部后代，同时读取活跃实体与轨迹 `sessionTree` 事实，使重启后的分支同样被折叠——连同每个分支的轨迹、Responses 链节点、捕捉归档、快照转录与原生链快照一并删除；响应报告 `cascadedSessions`，删除某个分支会话不会动它的父会话。

搜索和删除仅沿同一 API 密钥下归属明确的关系展开。控制台通过 GET /api/admin/sessions/:id/deletion-plan 列出完整 ID，级联删除须携带 x-ocr-deletion-revision。分支变化或归属冲突时，在任何写入前返回 409。历史归档按外部 ID 共享，确认范围包含所有密钥下的同名历史数据。

线级辅助调用信号先于提示词模板判定：dsh 用 `x-deepseek-harness-compact` 标记压缩，Claude Code 的按需 `x-claude-code-request-class` 给出 `compaction` / `auxiliary` / `side_reply`。`auxiliary` / `side_reply` 归为 `other`（无状态，但仍可附着到已命名的会话）；未识别的 request class 按普通对话回合处理。
Claude Code 的 stage-1 阻断守卫是线级信号尚未覆盖的提示词模板情形：它是无工具、两条消息的旁路调用，共享主 `cc_` 会话 id，却显式选择更小的模型（`Err on the side of blocking…`）。它归类为 `classification` 并保持无状态，因此不分配回合；控制台的切换时间线只读取对话回合（`turnIndex !== null`），否则每次辅助/主请求配对都会被伪造出一次模型切换。

**子代理会话是确定性的子节点，不是新对话。** 携带 `gen_ai.agent.id` 的请求——`router_options.agent_id` 或 `x-ocr-agent-id`、`x-claude-code-agent-id`、`x-session-agent-id`、`x-agent-id` 之一——把基准会话解析为**父会话**，然后保持分支链接。只有当客户端同时命名父会话与 agent 时（Claude Code 的 Task/后台 agent，以及任何只发根会话 id 的 harness），网关才推导确定性子 id `sess_<hash(parent, agent, key scope)>`（`lookupType: 'agent_scope'`）。若客户端自己命名了**子**线程——Codex `thread-id` / `session_id` 加 `x-codex-parent-thread-id`（或 `x-codex-turn-metadata` 的父字段）、OpenCode `x-opencode-session-id` 加 `x-opencode-parent-session-id` / `x-parent-session-id`、dsh `x-deepseek-harness-session-id` 加 `x-deepseek-harness-subagent-parent-session-id`——保留该 id 并记录父链接，分支仍可用客户端自己的 id 寻址。Claude Code 子代理**共享**主 `x-claude-code-session-id`，靠 `x-claude-code-agent-id` 区分，因此其分支就是上面的推导子会话，绝不是新的根。dsh 还会用 `x-deepseek-harness-session-type: subagent` 声明类别；没有记录创建者 id 时，该行标记为以自身为根的分支，而不是猜一个父会话。线上没有父信号的 harness（Grok、Cline、WorkBuddy/CodeBuddy、Kimi）让每个子代理成为独立会话——网关绝不从亲和值、会话 id 或用户 id 臆造父链接。Grok 的 `x-grok-conv-id` 与 `x-grok-session-id` **并列**发送（轮次上相等；摘要与子代理上各用自己的值），绝不是父链接；`x-grok-agent-id` 是请求级 agent 实例，不是分支。父声明（body `parent_session_id` / `parent_agent_id`、`x-codex-parent-thread-id`、`x-opencode-parent-session-id`、`x-parent-session-id`、`x-deepseek-harness-subagent-parent-session-id`，以及用于归因的 `x-claude-code-parent-agent-id`）按链接校验，永不作为会话名铸造；亲和值永远是兜底身份，不是父会话。已经是分支的基准会话原样返回，子会话自己的 id 不可能再被推导成孙会话。子会话先到时父会话保留为占位行，树链接因此不依赖到达顺序。每个分支有自己的 ratchet、pin 与凭据亲和。轨迹写入 `sessionTree: { parentSessionId, rootSessionId, agentId, agentRole }`；控制台行暴露同样字段并在子行渲染父 id，使子代理的路由无需触碰父状态即可观测。客户端提供的 id 按发送它的 API key 作用域（`keyId`），网关铸造的 id 保持全局。

### 2. 梯队策略——三种可配置策略

- `monotonic`（默认）：会话在同一个内容前缀纪元内记住峰值梯队。升档放行（reasonCode `session.escalated`）；降档请求被拦截、会话保持峰值（`session.ratchet` / `session.preserved`）。理由：短追问（"谢谢""改这一行"）不得换掉大脑、不得作废缓存。
  - **内容前缀纪元重置**：每个会话在内存中维护最近 10 个规范内容前缀摘要的严格 FIFO 缓存（命中不刷新旧位次，不持久化进 `sessions.json` 且不进 `SessionRow` 白名单）。`serializeEpochInput` + `epochPrefixDigest` 严格基于客户端自身的规范化请求前缀计算摘要（前置存在历史项时裁剪尾部 `user` 项，绝不拼接 `response.output`），从而消除跨协议及多块流式输出与重发合并之间的非对称性，并排除 `system`/`developer`/`reasoning`、剥离 `cache` 断点、`tool_call` 归一化为 `(callId, name)`、`tool_result` 归一化为 `callId`、`compaction` 项保留指纹哈希。当带有用户提示且非尾部 `tool_result` 续写的 `monotonic` auto 请求与全部缓存前缀均未命中时，上游 KV 缓存必然已失效，编排器按主请求重新定档（`isPrimary: true` 并忽略旧峰值）并释放/重新钉扎棘轮（`session.ratchet_reset`、`sessionRatchetApplied: false`、写入 `ratchet_reset` 审计账本），同时保留会话实体、分支树、`turnIndex` 与凭证亲和。豁免范围：`sticky`、显式/强制/combo/辅助请求，以及带 `responsesCompactionOrigin` 的 Responses 加密压缩续写；已知压缩交接模板（`isCompactionHandover`）跳过 `route-entries` 查表与回写。
- `sticky`：每轮锁在会话天花板（`session.sticky`）。
- `stateless` / `enabled: false`：逐轮独立路由，零会话写入。

会话生命周期：闲置 TTL（`ttlSeconds`，默认 3600）与容量（`maxSessions`，默认 10000）在清理时按 LRU 驱逐；无定时器。

### 3. 模型钉扎及其驱逐——对话换模型仅有的两条路

会话钉扎一个模型（`pinnedModel`，棘轮在出生/升档时写入）。钉扎读取用活注册表；ratchet 模式下钉扎坐落在候选链首位。被钉扎模型发生**硬切换**（`repinModel`，先于执行在本接缝持久化）当且仅当：

```
evict(pin) = configForce ∨ healthForce
switch     = evict ∧ 健康着陆点存在 ∧ landing.id ≠ pin
```

- **configForce**——`pin ∉ getCandidateModelsForTier(pin.tier, healthyOnly=false)`：id 已离开注册表（僵尸钉扎——同接缝顺带修复）、**无 home tier**（从所有梯队成员表移除 / glob 不再认领，或自动策略不再把该模型准入其服务池，`pin.tier` 为 `undefined`，该钉扎不加入任何池），或被全局 `tiers.exclude` denylist 否决。**非**触发项：模型移入其他梯队（`reclassifyTiers` 原地改写 `m.tier`——钉扎仍命中"自己梯队"的池）；仍留在服务池内的纯排序变化（含自动模式按价格重排）；对手工配置模型（无 `autoTier` 戳记，其梯队是持久的，见 ADR-0003）的成员表编辑。
- **healthForce**——`modelHealthView(pin) === 'unavailable'`（ADR-0004）：模型 × 凭据元组断路器全部硬 OPEN / SUSPECT / 操作员 DISABLED 且无试飞在途（模型元组断路器的派生折叠——不存在独立的模型级状态机）。`recovering`（试飞在途——金丝雀槽位空闲**或被占**）永不驱逐：peek 视图会把忙碌的试飞读成宕机，而在距恢复只差一次探针的模型上移走钉扎，烧毁的 KV 缓存永久不回（没有任何回切逻辑）。Shadow 模式下自动跳闸永不驱逐：被 shadow 的断路器照常服务（`verdict()` 契约），视图同样按在服务折叠；MANUAL 与行政下架逐字生效。
- **着陆点**——`getModelForTier(actualTier, true)` ∧ peek 可用；请求梯队全空时跨层着陆合法且有日志（`reason=empty-pool`）；repin 永不触碰 `maxTier`。**无健康着陆点 → 被驱逐的钉扎继续服务**（安全失败：被清空的梯队不得搁浅绑定会话；每轮懒惰重判，有处可去即自动完成迟到的切换）。
- **范围**——仅 ratchet 模式。显式点名请求永不改道，仅为对齐回写钉扎（点名模型在天花板梯队实际服务；会话出生/升档时棘轮 resolver 收到的是**被点名模型本身**，绝非池代表——pool-less 部署下点名流量必须保持可调用；裸 `auto` 仍走池解析代表）。Combo 完全绕开钉扎（`sessionMode='bypass'`）：成员表逐调用现场重解析，combo 编辑下一个请求即触达所有对话——没有"绑定"需要撤离。
- **控制台面**——钉扎是路由内部状态，绝不出现在控制台会话行中：`GET /api/admin/sessions` 只报 `currentModel`（实际服务过该会话最后一轮的模型 id，照注册原样——由图录/梯队成员匹配而来的模型带 `provider/model` 前缀，手写注册的模型是裸 id）与服务商 `currentProvider`——活跃行与轨迹重建行共用同一套推导，`GET /api/admin/sessions/:id` 走同一份投影。故障转移的落点因此绝不会冒充会话锚点；重启后的重建行按设计不携带路由状态，渲染同样的执行视图而非编造一个钉扎值；且行是封闭白名单（`SessionRow`，`backend/src/session/session-row.ts`），未来新增的会话内部字段默认不外泄，不会顺着一处展开（spread）漏出来。行里的 `firstUserMessage`（会话 id 下方的标题行）在出生时采集一次、由同一份提取结果写往两处——活跃实体与会话轨迹（`request.firstUserSummary`，后续每一轮逐字重写，因此轨迹环淘汰出生记录也不会让标题消失）——因此轨迹重建行（重启后，或从不铸造实体的 combo/stateless 会话）用的是同一个值；读取时绝不查请求捕捉归档，捕捉关闭时标题依然存在。凭证亲和与 `boundKeyHashPrefix`（显示安全的 ADR-0006 身份）同行返回；路由还会从**实时**注册表凭证链解析 `boundCredentialLabel`——即该前缀上的运维标签，按服务的 `currentProvider` 限定——因此重命名无需改动任何会话即可反映出来。缺失时（凭证未命名，或已离开该链）只剩前缀，控制台以前缀作为回退展示。`idSource`（`'gateway' | 'client'`）说明 id 由**哪一侧**铸造：取自**出生**层的解析类型——活跃行用实体的 `origin.lookupType`，否则用现存最早一条轨迹——因此后续靠内容锚点重解析、或重启重建，都不会翻转该标记；没有任何轨迹记录解析类型时为 `null`。它存在的原因是 id 的形状不能当证据：第 1–3 层与第 9 层会逐字采纳客户端给出的值，那一列里的 36 字符 UUID 是客户端的选择，而网关自己铸造的（第 8 层）是 `sess_` + 16 hex。纯展示——不重铸、不改写、不加命名空间。`byModel` 同行返回，是从轨迹派生的按模型分解（`requests` / `costUsd` / `unpricedRequests`），**仅当**会话由多个模型服务过时才出现（单模型会话的总数已说明一切，且轮询列表须保持精简），使混合会话的花费可以归因，同时不改变路由视图；与这里其余字段一样，纯展示。
- **归因**——绝不新增 `reasonCode`（本轮代码属于 §2 的 `session.*` 词汇）；迁移走 `reasonParams`：`{ repin: 'config'|'health', repinFrom, repinTo }`，随 trace 持久化，在会话切换时间线渲染为显式尾部。
被否决：peek 式驱逐（把钉扎从恢复中的模型上搬走）；在 `executeCandidatePool` 过滤候选链首位（该池被显式/combo 共用——打破显式优先契约）；干等 TTL（最长一小时静默否决已提交的操作员编辑）。

### 4. 凭证亲和——切换是强制故障转移，绝非负载均衡

每个会话可绑定一个凭证（`boundKeyHashPrefix` = 显示安全的 `sha256(keyHash)` 前缀，身份定义见 ADR-0006）。契约（选择点的纯函数 `selectCredential`；持久化归编排器，且仅在成功服务之后）：

- 绑定的凭证健康且在该候选链中 → **永不**因再平衡而移动（本地速率封顶不得移动绑定——只有 provider 自己的 429 / 模型×凭据跳闸 / 下架才动它）；
- 绑定模型×凭据 OPEN / SUSPECT / DISABLED → 按链序取下一个健康凭证，**FORCED rebind** 在其成功服务后持久化；
- 绑定陈旧/过期/不在该链 → 视为未绑定 → 确定性新会话散布 `sha256(sessionId) % healthyPool`（被封顶凭证优先避开——整形只作用于**新落位**）；自 ADR-0006 权重修订起该散布为**加权**散布：同一哈希在 `[0, Σweights)` 里抽槽，再按权重前缀和走——权重 w 占 w 个连续槽（全部权重为 1 时与原落位逐一相等；权重绝不移动已保留绑定、绝不改变强制故障转移的落点——那里仍按链序——也不触碰棘轮）；
- 全部前缀不可用 → 不带前缀（legacy 强试）；全部 DISABLED → 移到下一候选（下架是决定，不是猜测）；
- 窗口懒惰过期（`credentialAffinity.cacheTtlMs`，对照 `lastActiveAt` 读取）独立于会话 TTL；恢复后不回切，模型凭证皆然。

模型 repin 从不重写绑定：连续性骑在选择边界（绑定前缀存在于新模型 provider 链则 keep，否则算 stale → 重散布 + 成功后 FORCED rebind）。模型维度与凭证维度严格分层：部分凭证禁用 rebind 的是凭证，永远不是模型。

## 后果

- 零 Header 客户端获得完整对话连续性；有了锚点/键快照，重启连分组也不再撕碎（只有内存态的 ratchet/钉选/亲和绑定会重建）。
- 身份锚定在 API-key 应用上（绝不用传输 IP），且 tool-call 锚能扛住客户端回传的字节漂移——正是这两处失败把一条 agent 循环级联成几十个 session id。每个捕捉事件都带 `conversationKey`（ADR-0008），档案可凭内容哈希按会话重组，与易变的 sessionId 无关。
- 客户端身份是**指纹**，绝非身份：每个请求的自声明提示（`x-ocr-client`，否则为厂商 IDE 身份头 `X-IDE-Name` / `X-IDE-Type`——WorkBuddy 的 agent CLI 会从模型请求中删除 `user-agent`，但每次调用都发送这些头）与其 User-Agent 一同随轨迹记录（`request.clientHeaders.clientHint` / `.userAgent`），并在控制台会话表上只读展示。两者均可被客户端伪造、均为纯展示——绝不作为身份或路由输入，与上文排除传输 IP 的理由相同。分类（`clientFamiliesOf`）按请求进行，且**优先采用提示头而非 UA**：浏览器 webview 在 `fetch` 时会静默丢弃脚本设置的 `User-Agent`（已由实测验证——服务端看到的是浏览器自带的 `Mozilla/5.0 …`），仅凭 UA 会让浏览器客户端留作匿名。自定义头可存活；无法识别的提示退回 UA；无法识别的提示且无 UA 仍得到具名（截断 token）家族而非空。控制台 playground 因此同时以 `User-Agent` 和 `x-ocr-client` 发送 `OmniCellRouter-Playground/<version>`，家族表将其命名为 `playground`。网关驱动的补全走同一条通道：`ClientGatewayHost.chat(..., { clientHeaders })` 只接收这份纯展示指纹（绝不接收原始 headers），`surfaces/gateway-chat.ts` 将其转成合成传输的 `user-agent` / `x-ocr-client` 头，使网关会话（`cursor-gateway`、`antigravity-gateway`、`jetbrains-gateway`、`opencode-gateway`、`qoder-gateway`）携带其入站线路声明的客户端家族。
- 旁路（combo）回合从不创建会话实体，因此按会话的回合编号使用独立的持久化计数器（`SessionManager.recordBypassTurn`，快照字段 `bypassTurns`）——纯展示用途的记账，绝不参与路由；缺少它时每个 combo 请求都会读到 `undefined + 1`，控制台请求明细表的每一行都被标成 #1。
- 操作员编辑（梯队成员表、denylist）下一轮即触达活会话；每个被驱逐会话恰好支付一次缓存重建——强制、可归因、只在有处可去时重试。
- 测试：`pin-eviction.test.ts`（两力、非触发、试飞豁免含双视图分歧、着陆守卫、范围回归）、`credential-affinity-orchestrator.test.ts`、`credential-selection.test.ts`、`session.test.ts`、`ratchet-prefix-reset.test.ts`、`session-tool-anchor.test.ts`（60 个工具往返的循环靠字节精确锚点始终归入同一会话）、`resilience*.test.ts`。
