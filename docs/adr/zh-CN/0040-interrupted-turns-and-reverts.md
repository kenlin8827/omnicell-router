# ADR-0040: 中断的轮次与回退——结局、分支与撤退

## 状态

已实现——2026-12-02。

管辖：`backend/src/snapshot/types.ts`（`SnapshotTurnOutcome` /
`SnapshotAbortReason`、`SnapshotTurn.outcome`）、`backend/src/snapshot/store.ts`
（`recordTurn` 结局管道、`resumeView` 以完成轮次为锚）、
`backend/src/snapshot/tree.ts`（可重放前缀基准、`reverted` 标记）、
`backend/src/snapshot/handoff/transcript.ts`（完成锚定）、
`backend/src/pipeline/orchestrator.ts`（§2B' 中断缝、§8B 结局）、
`backend/src/surfaces/{types,transport-fastify,chat-pipeline}.ts`
（`didClientLeave`），以及控制台消息视图（`SessionMessageView`）。

依赖 ADR-0038（快照平面）与 ADR-0039（消息树、交接）。

## 背景

ADR-0038/0039 默认每一条存下的轮次都是**已完成**的。三种真实客户端行为打破了这个前提，
每一种处理错了都是静默的：

1. **客户端中断（用户点停止）**。对一个慢速 SSE 上游做端到端实测：中断的轮次过去
   **什么都不写**（`recordTurn` 只在成功路径调用——抛出直接进了 surface 的 catch），
   而更糟的是，当网关把上游跑完后，这一轮被记成 `completed`——转录于是声称模型交付了
   完整回答，而用户只看到了一小部分。
2. **中断后重发**。客户端把它手上那截残片当作普通的 `assistant` 消息重放。对着朴素的
   前缀测试，这看起来像"本轮延伸了上一轮历史"，但这是错的：**那段残片从来不是完整回答**，
   不能成为比较基准。
3. **回退 / 改后重发**。客户端退回到更早的点：新输入是上一轮历史的**严格、更短的**前缀。
   这不是分支（分支在一个**新**条目处分叉）——这是撤退；把两者混为一谈会误导控制台，
   更糟的是会把被回退的分支留在迁移后的转录里。

## 决策

### 1. 轮次记录它**如何**结束，而不是靠"有没有写"来暗示

`SnapshotTurn.outcome: 'completed' | 'aborted' | 'failed'`，外加 `abortReason`
（`client-abort` / `upstream-error` / `client-native-error`）。只有 `completed`
可以作为历史前缀重放。`aborted` 保留当时已有的输出，但绝不呈现为完成的回答。
`response.partialChars` 区分"中断于 N 个字符后"与"完全没有回答"。

### 2. 中断的轮次被**记录**，绝不丢弃

`process()` 用 try/catch 包裹 `processInternal`，快照平面开启时自行记录一条终止轮次：
已经向客户端提交过字节则记 `aborted`，否则记 `failed`。`recorded` 与成功路径去重。
用户的停止是关于这段对话的**事实**——丢掉它就丢了"我放弃在哪里"，而后续重发若丢掉
残片，其来源便无从解释。

### 3. 比较基准是最后一条 **completed** 轮次

`buildMessageTree` 维护 `prevReplayable`＝最后一条 `completed` 轮次的（input + output）。
中断轮次的残片永远不成为该基准，因此：
- 丢掉残片的重发**延伸**了最后的完成历史 → 不是分支；
- 保留残片的重发同样延伸（残片在两侧都是输入条目）→ 也不是分支。

没有这条规则，每一个中断后的轮次都会被读成分叉，控制台的分支徽标会在普通重试上误报。

### 4. 撤退是 `reverted`，区别于分叉

`TreeCommit.reverted` 在本轮输入是上一可重放历史的**严格前缀**且更短时为真。
`branched` 现在只统计真正的分叉（`!extendsPrevious && !reverted`），
分支徽标因此不再在每次回退时误报。

### 5. 恢复与交接都以"完成"为锚

`resumeView()` 以最后一条 COMPLETED 轮次为基准；若最近全是中断轮次则回落到最后一条
完成的，且没有完成轮次的会话无处可恢复。`buildHandoffTranscript` 先过滤出完成的轮次
再锚定，因此半截回答绝不会作为另一客户端的"历史"离开网关。两者都让中断轮次**在控制台
里**保持可见——这只约束被重放或导出的内容。

### 6. 运行时限制，如实说明

在 **Bun 1.3.14** 上，流中途的客户端中断在应用层**不可观测**：以真实中断实测，
`req.raw.destroyed` 对每个请求都是 `true`（请求体已读完），`res.destroyed` /
`socket.destroyed` 保持 `false`，`socket.writable` 保持 `true`，`write()` 持续"成功"
地写进一个死对端，且请求或响应上**都不**触发 `close`/`error`/`end`。所有试过的
socket 探测（`destroyed`、`writable`、零字节写入、轮询 `req.raw`/`reply.raw`）
都无法把中断与正常的 keep-alive 轮次区分开。

由此产生的后果，是**刻意接受**而不是掩盖的：
- **Node** 上 transport 的 `close` 监听会触发，`didClientLeave()` 报出中断，轮次记为
  `aborted`。
- **Bun** 上 transport 设置不了该标记，因此一个上游已跑完、但socket 已被遗弃的轮次会
  被存为 `completed`。承重保证仍然成立：中断缝（完全没有输出 → `failed`）与可重放基准
  规则（残片永不作为恢复或迁移的锚）。Bun 上唯一丢失的只是"已完成但无人收到"这一细微
  差别——而挂断的客户端从未收到终止帧，它自己的下一次请求就是重建真相的依据。
- 只要运行时**信号**存在，控制台就显示结局与回退标记；Bun 上标记会出现在更少的轮次上。
  这是写明的，不是静默缺失：未来某个 Bun 版本暴露该事件（或切换到 Node transport）时，
  标记会**零代码改动**自动点亮。

## 影响

- "用户中途停了"与"上游出了第一个字节后就死了"是两种不同的、被存下的事实，而非沉默。
- 中断后的重试不再看起来像分叉，回退不再看起来像新分支——控制台的分支/中断/撤退标记
  各自只表达一件事。
- 迁移与恢复绝不把半截回答交给另一个客户端。
- Bun 的限制是一处已知、有界的**细微差别**（已完成但未送达）缺口，而不是"绝不重放残片"
  规则上的漏洞。

## 备选方案

- **像捕获归档那样截断并标记。** 否决：丢了步骤的转录是**错误**的对话（ADR-0038 §4）；
  记录结局是诚实的，截断记录不是。
- **为 Bun 发明一个 socket 存活探测。** 实测后否决：没有任何暴露属性或事件能区分两种状态，
  因此任何启发式都会误标正常轮次（已验证：对 `req.raw.destroyed` 轮询会把**每一个**
  轮次标成中断）。
- **彻底丢弃中断轮次。** 否决（运营者明确选择）：中断是对话历史的一部分，必须可见。
- **把撤退当作分叉。** 否决：会误标回退，并在普通的"退回去重说"流程上虚增分叉数。
