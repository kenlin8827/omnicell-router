# ADR-0038: 会话快照——面向对话交接的语义转录平面

## 状态

已实现——2026-12-02。

管辖：`backend/src/snapshot/{types,view,media,media-fs,store,bundle,write-worker}.ts`（新模块）、
`backend/src/pipeline/orchestrator.ts`（§2B' 请求冻结、§8B 逐请求快照写入）、
`backend/src/server.ts`（`/api/admin/sessions/:id/snapshot*`、`/resume`、导入）、
`backend/src/config/{types,index,schema}.ts` + `migrations/v10-to-v11.ts`（配置开关）、
`backend/src/config/comments-{en,zh}.ts`（控制台注释词典）、
`backend/src/config/env.ts`（`snapshotsDir`）、`backend/src/ir/media.ts`（共享 MIME 表）、
`backend/src/utils/session-file.ts`（共享会话文件名消毒器）。

## 背景

网关持有会话身份、路由状态与可观测性，但没有**可重放的转录**。现有三个平面都不服务于交接：

- **会话实体**（`session/session-manager.ts`）——只有路由状态。唯一文本字段
  `firstUserMessage` 截断至 200 字；system 提示、工具定义、助手输出按设计全部缺席。
- **Trace**（`trace/tracker.ts`）——`userPromptSummary`（≤200 字，仅 prompt-start 轮）
  与计数字段。`ExecutionTrace` 根本没有承载助手输出的字段。
- **捕获归档**（`capture/recorder.ts`，`requestCapture`）——字节级 HTTP 报文。
  它**确实**含 system 消息与工具定义，但作为调试平面在四个方向上不适合交接：
  默认关闭；平方级增长（每轮重发并重存全量历史）；7 天保留时钟 + 单会话封口；
  写入时强制不可逆脱敏（`redactSecrets: false` 被忽略），已掩码的值再也无法导出恢复。

`RespNode`（`session/resp-store.ts`）存规范 `input`/`output` 条目，但只存这两个——
不含 `tools` / `instructions` / `toolChoice` / `generation` / `text`（这些在
`CanonicalRequest` 顶层）。从它恢复会静默丢掉每一个工具定义。且它只覆盖 Responses
面、24 小时 TTL。

把一段对话迁移到另一实例（或交给另一个客户端）需要模型自己看到的视图：
`instructions`、system/developer 消息、工具**定义**及其 `toolChoice`、必须原样重放
的推理签名、以及调用/结果的关联 id。少了任何一项，要么上游 400，要么更糟——
语义被静默改写。

## 决策

### 1. 第四个观测平面，独立于捕获

`<env>/snapshots/`——**不在** `capture/` 下。每完成一次**模型请求**一行 JSONL
（增量，约 O(请求数)；一次含工具循环的用户回合会按请求各记一行，共享同一
`turnIndex`），外加内容寻址的 `media/` 目录。两个平面生命周期不同（捕获 = 7 天/调试；
快照 = 30 天/交接）、形态不同（字节级 vs 语义），共用目录会把一个保留策略绑到另一个上。
`EnvPaths` 新增 `snapshotsDir`，因此环境体积统计、沙箱重置与删除级联都像其它状态
目录一样看得到它。

> 2026-12-02 修订：本节原写「每**轮**一行 JSONL，约 O(轮数)」。实际交付的存储一直是
> 按**完成的模型请求**追加——一次工具循环会产生共享同一 `turnIndex` 的多行
> （ADR-0024）——控制台开关与配置注释词典沿用了错误的「按轮」表述，现已统一改为
> 「每次模型请求」（`settings.snapEnable`、`sessionSnapshots` 注释）。由于每行都内嵌
> 完整累积历史，**字节**总量仍按请求数平方增长，但常数远小于捕获（规范视图、压缩前、
> 媒体只存一份）；**行数**按请求数线性增长。是否把一次工具循环的多行折叠为每轮一行，
> 是留给存储层的**开放问题**——交接与恢复只读最后一条**已完成**记录，折叠只会丢掉
> 控制台仍展示的中断尝试片段（ADR-0040）。

### 2. 一行存什么——整份可重放请求，而非仅文本

`SnapshotTurn`（类型名保留了 ADR-0024 的 `turnIndex` 戳记，但一行是**逐请求**记录，
不是整个回合）= `{ schema, kind, sessionId, turnIndex, requestId, ts, servedModel,
request, response, media? }`，其中 `request` 是压缩前的规范视图（`model`、
`instructions`、完整 `input`、`tools`、`toolChoice`、`parallelToolCalls`、
`generation`、`text`、`reasoning`），`response` 是 `{ status, reason, output, usage }`。

`sessionId` 在每一行重复，因为文件名是消毒/哈希后的形态、无法反推——与捕获事件
各自标注 `sessionId` 的自描述纪律一致。

**刻意冻结的**：载体缓存控制（`cache` 断点、`prompt_cache_key` 等）与 `vendor` 袋
在部件与条目两个层级都被剥掉。KV 前缀缓存按字节**且**按服务方/账号命中，换实例
不可能命中；把过期断点带进交接着实只是招来一个误导性的命中率（与通用 OpenAI 兼容
上游用 `carrierExtensions: false` 同一理由）。所有承重件——`instructions`、
system/developer 条目、含 `strict` / `parameters` / `description` 的工具定义、
`toolChoice`、`ReasoningItem.signature` / `.encrypted`、工具调用 id 与
`tool_result.callId`——逐字保留。

### 3. 写入缝就是 trace 缝，且早于压缩

存储在 `processInternal` 记录 trace 的同一段（`orchestrator.ts` §8B）被喂入：那是
规范 `finalResponse` 与全部 id（`sessionId`、`requestId`、`turnIndex`、
`isPromptStart`）唯一同处作用域的地方。`ExecutionResult` 不携带 `turnIndex`，
传输层只看得到序列化字节——快照无法在下游重建，必须在此写入。

请求视图在 §2B' 冻结——在 `repairToolCallPairing` 之后（悬空工具结果会被上游拒收，
修复属于"实际发出去的东西"）、在 `applyCompression` 之前（压缩会就地改写工具输出，
那是网关针对这一个上游做的有损投影——交接要带客户端本意）。冻结是存储私有的一次深
拷贝，且只在平面开启时才做，故关闭时不占热路径开销。

> 2026-12-03 修订：记录的**组装在主线程之外**完成。`recordTurn` 只克隆响应输出并把
> 条目投递给写入 worker（`snapshot/write-worker.ts`——第二个编译入口，与历史删除
> worker 同一处理）；base64 解码 + sha256、内容寻址媒体写入（Windows 上 `rename`
> 重试是忙等）、上限判定与 `incomplete` 标记、`JSON.stringify`、
> `Buffer.byteLength` 与追加全部在其线程执行。同机实测：4 MB 文本回合里请求路径
> 的份额从 p50 ~4.1 ms / p95 ~23 ms 降到 ~0.36 ms / ~0.57 ms；全新的 2 MB 媒体
> 载荷从 ~6.1 ms 降到 ~1.9 ms（剩余部分是投递给 worker 的结构化克隆）。清扫安全靠
> **顺序**而非时序保证：worker 先**探测**摘要（sink 拒绝卸载，故不改写任何内容），
> 主线程在**任何**载荷文件出现之前把它们钉进 `pendingMedia`——即使墙钟跳变恰好落在
> 媒体写入窗口，也不可能收走该回合将引用的载荷。worker 无法启动或中途死亡时，串行
> 内联链接管；已投递给死亡 worker 的回合**直接丢弃、绝不重试**，因为 worker 可能在
> 死亡前已经追加了该行，而重复的转录行比缺失一行更糟（可观测性按失败开放处理）。
> 优雅关停会在退出前 **await** `flush()`——受 `SNAPSHOT_SHUTDOWN_FLUSH_MS`（2 s）
> 约束——因为组装搬到了另一个线程之后，fire-and-forget 的 flush 已无法跑赢
> `process.exit()`。

### 4. 截断的一条记录是**错误**的记录——存储改为停机

当某一次请求的记录超过上限（`maxTurnMB`，默认 8 MB——配置**键名**保留历史拼写），
存储写入终止性的 `incomplete`
标记（`kind: 'incomplete'`）并停止为该会话追加。导出与恢复对它一律拒绝（409）。
这是本设计唯一刻意偏离捕获归档 `...[TRUNCATED]` + `repairTruncatedJson` 姿态之处：
调试日志丢了字节仍是调试数据，但转录丢了一条工具结果或一段 system 就是模型会读错
的对话。静默交出它是最坏的结果。

### 5. 恢复 = 最后一条已完成记录自己的 input 加其 output

`resumeView()` 返回**最后一条已完成**记录的 `input`（它本就是完整累积历史——客户端
重发过）加其 `output`，并从媒体还原。它不折叠同一回合内跨记录的增量：最后一次请求
恰是客户端下一
轮会重发的东西，追加最后一条响应就复现了下一轮请求的历史，且无需重新推导边界
（ADR-0024：永不重推）。对不完整会话拒绝。

### 6. 便携包——它**自己**的信封，不是环境账本

格式 `ocr-session` v1，文件 `*.ocr_session.zip` = `manifest.json` +
`transcript.jsonl`（与存储的逐记录行完全一致）+ `media/<sha256>.<ext>`。环境归档
（`ocr-env`，ADR-0007）保留**封闭**的两键载荷白名单，明确排除捕获/会话字节——把
转录折进去等于重开那个"把秘密挡在可共享账本之外"的决策。会话包按会话、由运营者
发起，且绝不触碰环境归档管线。

导入在写任何东西之前校验全部：清单形状、`format`/`version`/`schema`、每个声明条目
的 `sha256`（被截断或被篡改的包整体拒绝，绝不半导入）、拒绝未声明条目（环境归档
守卫的白名单精神）、以及轮数一致。目标 id 冲突出 409——并入一个活着的会话会静默
追加到别人的历史里。

### 7. 配置：`sessionSnapshots`，默认**开启**（2026-12-02 修订）

`{ enabled, dir?, retentionDays=30, maxTotalMB=1024, maxTurnMB=8 }`。

**由最初的「默认关闭」修订而来。** 初版按 `requestCapture` 的类比推理——"转录含完整
对话原文，所以应 opt-in"。该类比不成立，因为两个平面的关闭代价不同：

| 平面 | 关闭时 |
|---|---|
| `requestCapture` | 只损失流量的**副本**。路由、会话、控制台照常工作。 |
| `sessionSnapshots` | 损失的是**功能**——控制台消息 list/tree 与整个交接面都无内容可读。 |

日志面默认关只损失一份副本；而作为可见功能**前提**的平面默认关，等于交付一个看起来
没实现的功能。这正是实际发生的事：消息视图对每个会话都显示"没有转录"，因为这个平面
从未开启过。另一个观测面 `tracePersist` 同样默认开启，理由一致。

磁盘/隐私边界并未因此变弱：30 天保留、1 GB 目录上限、单条记录 8 MB 上限。希望完全不
落盘
的运营者设 `enabled: false`——对"关闭即移除能力"的开关而言，显式选择退出才是正确方向。

**不做密钥脱敏，这是深思熟虑的决定。** `requestCapture` 强制脱敏凭证形字符串
（`redactSecrets: false` 会被忽略）。本平面**不**脱敏，原因明确：交接转录是**保真**
工具——恢复的对话应当携带模型实际看到的内容，而一刀切脱敏会静默改写被搬走的历史。
这里的隐私控制是保留窗口与容量上限，加上显式关闭；而不是改写内容。

Schema v10 → v11 以恒等变换加一行布局（`ops.sessionSnapshots` ↔ `sessionSnapshots`）
——沿 v5/v6/v8 先例：布局表里缺席的磁盘路径会在两个方向上被静默丢弃，所以那一行才是
让开关真正持久化的东西；升版让保存的文件声明它写入时的布局。与 `requestCapture` 一样
在配置保存时热生效。

## 影响

- 一段对话可以从一个实例导出、以忠实转录导入另一个实例；或作为传输中立的恢复载荷
  读出，供客户端在自己的线上重发。
- 转录保持可搬运：每完成一次模型请求一行（行数按请求数线性），媒体按摘要去重，
  重发的截图只落一份。字节总量仍按请求数平方增长（每行内嵌完整累积历史），但常数
  远小于捕获归档的报文体（规范视图、压缩前、无 base64 重复）。
- 保留期（默认 30 天）独立可调，**不**继承捕获归档的 7 天时钟。
- 删除控制台会话会级联删除其快照文件（媒体按摘要跨会话共享，故留给保留清扫）。清扫
  从存活转录推导媒体活性，绝不回收仍被排队（尚未落盘）的追加所引用的载荷——单靠宽限
  窗口挡不住写队列之前的墙钟跳变。
- 开启平面在热路径上每次模型请求增加一次请求深拷贝（受已准入的 body 大小约束）；
  关闭则零开销。
- 该平面**不是**路由输入、**从不**在请求路径上读取——与 trace、捕获平面一样是纯观测
  （ADR-0024 词汇）。
- 媒体卸载复用捕获归档的命名规则（`<sha256>.<ext>`、内容寻址、去重），经共享的
  `ir/media.ts` 表与 `utils/session-file.ts` 消毒器，故一个平面命名的载荷在另一个
  平面命名相同。

## 备选方案

- **把捕获归档复用为交接载体。** 否决：默认关、平方级、7 天时钟、单会话封口、写入
  时不可逆脱敏——调试平面无法改造为保真关键的传输格式。
- **复用 `RespStore` 节点。** 否决：无 `tools` / `instructions` / `toolChoice` /
  `generation` / `text`，只覆盖 Responses 面，24 小时 TTL。
- **并入环境账本（`ocr-env`）。** 否决：该信封的封闭白名单存在的意义就是把捕获/会话
  字节挡在可共享归档之外（ADR-0007）；会话包是不同生命周期、不同信任决策。
- **像捕获那样截断超大记录。** 否决：不完整的转录是错误对话，不是更小的对话（§4）。
