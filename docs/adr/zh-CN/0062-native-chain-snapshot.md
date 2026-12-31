# ADR-0062 — 协议原生上游消息链快照

- 状态：已采纳（已实现）
- 日期：2026-12-22
- 修订：2026-12-24 — 名称与规范参数仍一致时，可见对齐、回环证明与 overlay 忽略被重铸的 tool-call id，插件回放才能还原 Responses `encrypted_content`
- 修订：2026-12-31 — 第 6 步的外来不透明状态剥离适用于每次线型切换，包括从不开启快照的 Chat 形态插件线型
- 扩展：ADR-0033（厂商无关规范 IR）

## 背景

跨协议转换在两个方向上都是有损的。chat 客户端永远无法重放 Anthropic thinking
signature、Anthropic `redacted_thinking` 块、Responses `encrypted_content` 或签名
工具调用；任何只由规范 IR 作为 overlay 携带的协议原生不透明字段都是如此。旧的
签名重放桥只注入每个接入面各自的锚点包，当路由在目标协议之间切换（例如
Responses → Anthropic → chat → Responses）时，无法保留完整的上游对话。

网关不能要求每个客户端 agent 都理解一种外部协议并回传不透明状态。它必须在服务端
保留上游协议自己的消息链，把客户端可见的修改应用到该链上，并把上游响应同时渲染回
客户端可见历史与快照。

## 决策

仅对**有损的跨协议路由**，按目标协议作用域维护一份协议原生上游消息链快照。

### 1. 仅限跨协议边界

仅当规范化后的入站线型与规范化后的目标线型不同，且两者都属于四个原生客户端/上游协议面
（`openai-chat`、`anthropic-messages`、`openai-responses`、`google-gemini`）时，
才启用快照。覆盖全部 4 × 4 跨协议方向，包括 Gemini 入站：按路径寻址的
`/v1beta/models/:modelaction` 协议面（`:generateContent`、`:streamGenerateContent`、
`alt=sse`）与其他客户端协议面参与相同的附加/提交生命周期。同协议流量把不透明状态
保留在线路上，绝不开启快照；拦截它会把客户端故意省略的状态重新复活。`systemone`
与插件自有线型永不开启快照。

### 2. 作用域、隔离与身份

作用域由目标协议加实际服务的部署身份派生：模型、提供商、上游模型、端点指纹与凭据
指纹/前缀。`scopeId = sha256(canonicalJson(fields)).slice(0, 32)`。因此模型、凭据
或端点变化都会寻址到一个全新的作用域，而不是把状态挂到错误的部署上。

快照按 `(principalHash, sessionHash)` 分区，其中
`sessionHash = sha256("session:" + sessionId)`，主体哈希由已认证的密钥身份派生。
**任何快照路径或文档都不存储原始 API key、凭据材料或 session id**；只持久化哈希
与可展示的指纹。

### 3. 冻结的客户端可见事实来源

请求处理开始时，在 `repairToolCallPairing` 与任何候选压缩之前，先把规范化后的
客户端输入冻结为事实来源。单请求指令清洗仍然先行应用，从而快照准确记录客户端所发
内容。

每个快照节点存储：

- `native`：目标协议规范消息链段，包含不透明推理/签名/加密/厂商字段；
- `visible`：该段经过入站接入面的输出投影与缓存标记剥离后的精确客户端可见投影；
- `links` 与 `opaqueCount`：用于确定性结构匹配。

向上播放把保留的快照前缀与规范化后的客户端可见链对齐；system/developer 项单独保留
（指令由客户端每次调用重发，从不携带对话原生不透明状态）。匹配按项类型、角色、
工具名称/参数与顺序进行结构化匹配。工具调用 id 是载体元数据：Chat 投影、插件回放和
`uniquifyToolCallIds` 可以重铸它而不改变调用本身，因此只要名称与规范参数仍一致，
可见对齐、回环证明与 overlay 都忽略被重铸的调用 id。工具结果仍按自己的 call id 配对，
结果被对调时失败关闭。可选推理可以任一侧省略；两侧都出现但内容
不同的推理单元视为编辑，按失败关闭处理。缺少线路 id 的 Gemini 调用用名称、规范参数
与序号确定性关联。

为目标准备原生节点草稿时会剥离其它载体签发的不透明状态
（`stripForeignOpaqueState`）；只有目标协议有效的推理、签名、加密与厂商字段进入原生链。
回环证明在忽略不透明字段的情况下比较可见链（`visibleChainsMatch(..., { ignoreOpaque: true })`），
因此入站客户端无法渲染的签名不会造成误判不匹配，而内容、角色、工具调用与顺序的不匹配
仍然按失败关闭处理。

在附加原生状态之前，候选链必须通过入站接入面的精确输出投影证明自身一致
（`projectNativeChainToInbound` 与 `visibleChainsMatch`）。任何投影、数量、前缀或
回环不匹配都会丢弃快照并从客户端链重新建立基线（`prefix_mismatch`、`trimmed`、
`projection_item_count` 或 `loopback_mismatch`）。快照中的 system/developer 项绝不
恢复覆盖客户端的新指令。

### 4. 向下播放与提交

捕获原始的、**在**任何接入面剥离（chat 签名剥离、Anthropic 外来源签名剥离、
Responses 外来源签名剥离、Gemini 外来源签名剥离）之前的 `CanonicalResponse.output`。
响应节点从该原始输出起草，只有最终被服务的候选成功后才提交。Gemini 仅响应侧携带的
元数据（extension 项）不进入原生草稿，因为它没有请求侧重放表达。Gemini 内容 part 上
的思考签名保留在原生节点中，在任意外部入站协议面的可见投影中被剥离，并在附加候选时
恢复到内容匹配的消息 part 上。当入站本身就是 Gemini 时，这些 Gemini 签发的 part 签名
仍然属于目标协议有效状态，也会保留在客户端可见链上。

以下情况拒绝或跳过提交：轮次是 helper/非有状态调用、客户端没有 session、入站为
`store: false` 或带 `previous_response_id` 的 Responses、请求携带 `contextManagement`
或压缩触发、全局请求携带 `store: false`、响应不是 `completed`、客户端在提交前离开、
附加失败、或响应投影失败。只有最终被服务候选的恢复计划会被提交；候选故障转移尝试
从不提交。

成功提交会递增会话 revision，并删除同一会话中先前活跃的**不同**协议的快照；同协议
的其它部署作用域仍可寻址。清理数量会报告到追踪上。

### 5. 保留策略（Responses）

Responses 保留判断使用原始客户端的 `store !== false` 且不存在
`previous_response_id`，而不是派生的规范标志。带 `previous_response_id`、
`contextManagement`、关闭存储或压缩触发的 Responses 请求会禁用原生链附加与提交
（`previous_response_id`、`store_false`、`context_management`、`compaction_request`）。
响应控制字段（`store`、`include`、`contextManagement`、推理 `include`）会从拨号到
非 Responses 线型的候选中剥离。具有原生链计划且计划允许候选提交的 Responses 候选会
在 `include` 中加入 `reasoning.encrypted_content`；非 Responses 线型永不接收
`include`。

### 6. 候选流水线顺序

每个候选都是深拷贝，并且只选择一次拨号线型。冻结顺序为：

1. 钳制输出 token 上限；
2. 对非 Responses 目标剥离 Responses 专属控制字段；
3. 仅在候选副本上做临时工具调用配对修复；
4. 逐候选选择凭据；
5. 一次压缩：rtk → headroom → caveman，随后复用同一趟做网关上下文预算压缩；
6. 在跨协议/故障转移边界剥离外来的不透明状态；
7. 附加前严格结构扫描（拒绝属于结构跳过，不消耗尝试或限流槽位）；
8. 原生链附加放在最后；
9. 附加后严格校验（包含恢复的不透明状态）；
10. 限流器、熔断器与执行。

网关压缩永不改写冻结的客户端历史或快照；快照在压缩之后附加，并以结构化方式把恢复的
原生状态映射到压缩后的候选上。临时配对修复保留在候选输出中，但绝不进入快照。

第 6 步独立于快照资格：快照只覆盖四种原生接入面，但任何线型切换都会剥离目标无法验证的
不透明状态。因此 Gemini 线型客户端在函数调用上回放 `thoughtSignature` 访问 Chat 形态的
插件模型时，签名在进入插件边界前被移除（调用名与参数原样保留），而不是在严格的
`openai-chat` 校验处失败。

### 7. 压缩与失败候选

Headroom 接收的会话键由
`(principalHash, sessionId, scopeId, compressionConfigFingerprint, epoch)` 哈希而来，
绝不使用原始 session id 或凭据材料。epoch 是稳定的会话根摘要（取第一个已定稿 epoch
项的哈希，而非逐轮变化的请求后缀摘要），因此普通轮次保持同一个会话键，只有压缩交接或
新主题根才会轮换该键。不同作用域、候选、配置与会话根因此无法重放彼此的压缩前缀。
Headroom 只写回只读 Chat 投影中可安全压缩的纯文本：instructions 与
system/developer 项永不改写，不透明状态、缓存标记、工具元数据与非文本内容在规范化
候选中保持不变。失败候选绝不提交快照节点或 revision，其失败尝试也不会改变下一个
作用域的键。sidecar 可能在尝试失败后在该哈希键下保留确定性重放状态，但它限定于确切的
输入作用域与 epoch，无法泄漏到另一个候选、会话或凭据；网关自身除追踪计数器外不持久化
失败候选的 epoch 状态。

### 8. 存储、持久性与边界

布局：`<root>/<principalHash>/<sessionHash>/<scopeId>/`，包含不可变节点文件
`<seq>-<digest16>.json` 与只追加的 `index.jsonl`，外加每会话的 `manifest.json`。

内存是任何终止帧之前的同步提交点；磁盘持久化按顺序移出请求路径：

- 写节点文件 → 追加索引描述符 → 原子替换 manifest；
- 加载时校验每个节点摘要，并在最后一个有效描述符处截断索引，把损坏的尾部视为该尾部的
  未命中；
- 内存提交对 `(revision, incarnation)` 做 compare-and-swap，因此过期的并发候选会被
  拒绝（`stale`）；
- 存储按失败开放处理：读取/附加/持久化/提交错误只记录日志并返回无快照的响应；快照
  失败绝不把已服务的回答变成错误。

默认值（`ops.nativeChain`，按 100–256+ 并发会话规模设计）：TTL 7 天（读取命中与提交时
自动续期），总磁盘预算 4 GiB、最多 4,096 个磁盘会话，内存常驻 512 个轻量会话头并设
512 MiB 已加载节点载荷上限（超限时仅卸载冷作用域的大节点数组回磁盘，保留 `SessionState`
CAS 版本状态不丢失），每会话 64 MiB，每作用域 32 MiB，每节点 4 MiB，每作用域 2,048 个
节点。内存跟踪已验证的落盘节点文件名与带换行结尾的 `index.jsonl` 前缀，使常规轮次以
O(1) 次文件系统调用增量落盘而无需重扫目录，后台刷盘尖峰分批让出事件循环。作用域裁剪丢弃
最旧前缀并标记该作用域为 `trimmed`；`trimmed` 快照不会被回放（对齐从客户端链的
第一项开始），因此下一次请求会基于客户端链重新建立基线，已恢复的不透明历史随之
丢失。从头重新建立基线会清除该标记。删除会话或清空存储会级联到内存与磁盘。

后缀对齐（把被裁剪的快照对齐到客户端链的中间位置）是已知的后续工作，不属于本决策。

### 9. 终止顺序

流式中继在转发分块时抑制协议终止事件。最终被服务候选的原生链提交在编排器的
`process` 调用中同步完成：缓冲响应发生在任何响应字节发出之前；中继流式响应则
发生在该轮已转发的非终止分块之后、`process` 返回之前。随后接入面调用
`afterResult` 并发出 `streamEnd`（终止事件 + 汇总帧，并在会发送 `[DONE]` 的
线型上附带 `[DONE]`；Gemini 发出自己的终止分块与尾部 `ocr-summary` 注释，
不带 `[DONE]`）。缓冲响应在 `process` 返回后调用 `afterResult` 并编码响应。

### 10. 与 Responses 会话树的关系

有两个存储承载会话连续性，每个请求只有一个是权威：

| 客户端形态 | 权威链 | 丢失的代价 |
| --- | --- | --- |
| 无状态（Chat、Anthropic、Gemini，以及全量重发 input 的 Responses） | 原生链快照 | 降级：不透明历史重建基线，请求仍被服务 |
| 带 `previous_response_id` 的 Responses | `session/resp-store.ts` 会话树 | 硬失败：`previous_response_not_found` |
| `store: false` 的 Responses | 都不保留（客户端选择不留存） | 无 |

Responses 会话树节点和独立压缩来源按已认证的 API key id 隔离（未启用认证时使用匿名主体）。`previous_response_id` 与 `/responses/compact` 遍历的每个节点都必须属于该主体，但保留一条迁移让路：完全没有记录归属的行（在归属机制之前写入，或由没有 key 的传输写入）无法归给任何人，因此仍可被按主体读取，也随其会话一并删除。归属是证据，不是门槛——真正被拒绝的是明确属于另一主体的记录，其续写、压缩来源和会话删除都会被拦下。反过来把无法归属的行当成他人数据并不更安全：那些数据本就写于没有隔离的年代，而升级会让每条既有会话既续写不了也删不掉。控制台全局管理仍保持全局范围。按会话删除前逐个检查所有归档（快照转录、capture 归档、trace、原生链、Responses 节点）是否存在其他明确归属的主体，且任一存储读不出来时一律 FAIL CLOSED——档案不可读意味着"不许删"，而不是"允许删"。归属随恢复日志及冷索引保存，但不保存密钥。

若无法加载 Responses 恢复索引，删除预览标记为冲突，删除返回 409，推理仍可使用内存中的节点。冷归档的转录和原生链使用不同的主体哈希，只有通过已知的密钥 ID 确认两者同属一个主体，才允许删除。无法确认时返回 409。

`previous_response_id` 请求从不打开快照（`nativeDisabledReason =
'previous_response_id'`）。会话树已经保存每一轮上游的**原始**输出，包含不透明字段
和签发方标记，候选阶段再按条目剥离外来的不透明状态（§6 第 6 步），所以
Responses → Anthropic → Responses 的路径无需第二套机制就能保留各载体自己的状态
（`backend/tests/session/resp-store-cross-protocol.test.ts`）。同一请求若有两个
权威，就必须对账；每种客户端形态一个权威则不需要。

由于会话树的失败是硬错误，它的保留与并发边界（`ops.responsesChain`）比快照更严格：

- 保留期（默认 7 天）从会话最近一次活动起算，而不是逐节点计算，所以延长或读取一条活跃链
  不会让它自己的祖先过期；
- 最多 256 条并发活跃链同时钉住在内存中（链延伸原位替换旧尾槽位，受 256 MiB 驻留节点
  内存预算保护，超大工具输出超限时按 LRU 解除冷链钉住），冷链重建整条链复用单个文件描述符；
- 恢复日志磁盘预算（默认 4 GiB）整会话淘汰，最久未活动的先走；24 小时内活跃的会话受保护，
  预算在 1.5 倍（6 GiB）以内是软的，超过才淘汰（并给出警告）；
- 只有最近一个压缩屏障之后不可达的部分会被丢弃，因为重建在屏障处停止；
- 启动与压缩流式读取日志，内存不随日志体积增长。

## 可观测性

每条请求追踪可携带 `execution.nativeChain`：结果、协议、稳定原因码、恢复/丢弃项数、
提交标志与清理作用域数量。不透明载荷、签名与凭据永不出现于此。相同事实还作为
`X-OCR-Native-Chain-*` 响应头暴露，并由追踪器按会话聚合（结果计数、原因计数、
恢复/丢弃项数、提交与清理作用域）。会话控制台在行、卡片、时间线汇总面与每条请求行
展示该聚合，名称/原因放在悬停提示中。

## 后果

- 签名/不透明状态重放对每个跨协议方向都是同一套机制，而非逐接入面的锚点逻辑；旧的
  签名重放模块、存储、测试与响应头均已移除，且不保留兼容读取器。
- 切换目标协议会开启新作用域并清理同会话中先前活跃的不同协议作用域；同协议内切换
  部署则使用各自的部署作用域。
- 无法确定性投影的客户端可见编辑按失败关闭回退到重新建立基线，而不是把过期或不匹配
  的不透明状态发往上游。
- 跨协议流量获得有界、持久的每会话磁盘快照；同协议流量不付出快照成本。
- 回归面：`backend/tests/native-chain/native-chain.test.ts`、
  `backend/tests/native-chain/native-chain-store.test.ts`、
  `backend/tests/pipeline/native-chain-e2e.test.ts`（完整 4 × 4 协议矩阵）、
  `backend/tests/surfaces/surface-gemini.test.ts`（Gemini 入站）、
  `backend/tests/providers/plugin-chat-boundary.test.ts`（插件线型上的 Gemini 签名工具调用历史）与
  `backend/tests/ir/ir-matrix.test.ts`（4 × 4 请求、缓冲与流式转换）。
