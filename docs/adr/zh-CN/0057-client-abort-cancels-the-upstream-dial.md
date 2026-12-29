# ADR-0057: 客户端中断取消上游拨号——一份信号,零记账

## 状态

已实现 —— 2026-12-16。

管辖:`backend/src/surfaces/types.ts`(`TransportContext.clientAbortSignal?`)、`backend/src/surfaces/transport-fastify.ts` / `transport-node-http.ts` / `gateway-chat.ts`(传输层自持的 `AbortController`)、`backend/src/surfaces/chat-pipeline.ts` + `decision-pipeline.ts`(信号交接进流水线)、`backend/src/pipeline/orchestrator.ts`(`ProcessContext.signal`、池结果的 `clientAborted` 事实、三个池消费点短路、`isClientAborted`、ADR-0040 的中止接缝)、`backend/src/providers/registry.ts`(`execute` 的尾参 `signal`、drain 循环)、`backend/src/providers/executors/*`(信号并入各执行器的 fetch controller)、`backend/src/providers/base.ts`(`SignalParam`)、`backend/src/plugins/types.ts`(`ChatPluginProvider.createStream` / `createCompletion` 的可选尾参 `signal`)、`backend/src/providers/executors/plugin-adapter.ts`(两个插件方法都转发)、`backend/src/protocols/systemone/{decide,native}.ts`(NATIVE / CONVERTED 两种中止行为)、`backend/src/resilience/error-classifier.ts`(`ClientAbortedError` 携带 `breakerExempt`)。

依赖 ADR-0040(中止接缝——被终止的轮次**记录在哪里**)与 ADR-0005(`executeCandidatePool` 唯一漏斗),并与它们互补:ADR-0040 决定了死客户端的轮次**在记录里留下什么**;本 ADR 决定网关**在挂断那一刻做什么**——拆掉上游拨号,并让这次挂断对每一条容错与记账机制都不可见。

## 背景

客户端断开即终止上游推理是最高优先级的成本需求:一次被停止却仍在生成的轮次是纯粹的浪费,而对长推理模型,那是几分钟的计费 token,换来一个没人会读的答案。在本决策之前,中断只是**传输层**的事实:

1. **拨号比客户端活得更久。** 传输层观察到 `close` 并设置了 `didClientLeave`,但编排器继续走候选池,provider 继续把 HTTP 请求跑完。轮次(按 ADR-0040)会被记成 `aborted`——但那是**付完全款之后**。
2. **中断在编排器之下不可见。** `registry.execute` 不收信号;没有任何执行器能取消自己的 fetch;插件契约根本无法表达取消。任何中止语义都得逐层发明,或者不存在。
3. **误杀的风险是不对称的。** 漏杀损失钱;**误杀**杀死一次活轮次——更糟的是,若误杀被记成模型失败,它会冷却一个健康模型,甚至触发熔断。因此每一个声称"客户端走了"的触发源,都必须先经过对抗性审查,信号才被允许取消任何东西。
4. **记账绝不能把中断看成模型事件。** 有五个机制会对一次失败的调用做出反应:断路器、失败事件账本、限流惩罚、用量账本、经验表。客户端中断时 provider 并没有失败——在任何一处记录它都是把客户端状态错归因为模型健康(与 ADR-0038 操作者状态错误同一原则)。

## 决策

### 1. 控制器归传输层;上下文只暴露一个访问器

`AbortController` 只由拥有客户端 socket 的传输层创建并中止——`transport-fastify.ts`(请求 `close`,带 `writableEnded` 守卫)、`transport-node-http.ts`(body 窗口用 `req 'aborted'`,SSE 窗口用带同样 `writableEnded` 守卫的 `res 'close'` 监听——body 在任何 SSE 字节之前就被读完了,所以那里 `req 'aborted'` 不可能触发)与 `gateway-chat.ts`(MITM chat seam)。`TransportContext.clientAbortSignal?(): AbortSignal | undefined` 是唯一暴露点;流水线读它一次、把信号向下传,绝不允许下层为了自己的目的去中止。

### 2. 信号以可选尾参的形式穿过每一条执行接缝

一处拼写走天下——尾参 `signal?: AbortSignal`:

- `ProcessContext.signal` → `executeCandidatePool(opts.signal)` → `registry.execute(req, model, ctx, ?, ?, ?, source, signal)`(第 8 参);`executeCandidatePool` 内的原地重试退避睡眠同样监听 `opts.signal`,客户端断开时立即唤醒(2026-12-29);
- 每个核心执行器(anthropic-messages、openai-chat、openai-responses、google-gemini、http-json、http-stream)通过一次性的 `abort` 监听把它并入自己内部的超时 controller——每次拨号一个 controller,客户端中断与 provider 超时**组合**而非竞争;
- 插件契约(`providers/base.ts` 的 `SignalParam`)在 `createStream` 与 `createCompletion` **两个**方法上都加同样的可选尾参——"双向可选":没有信号的宿主传 `undefined`,无法遵守的 provider 忽略它;
- `plugin-adapter.ts` 在两个方法上都转发(含缓冲路径——被取消的轮次必须停止生成,而不是为没人读的输出买单);
- systemone 决策面把 `t.clientAbortSignal()` 传进 `runSystemoneDecision`:NATIVE 路径把它转发进厂商 fetch(真实的连接拆除),CONVERTED 路径把它穿进 `registry.execute` **并且**用它抑制中止后的修复重试——为一个已经离开的客户端再发一次完整 chat 调用是纯粹的浪费(`decide.ts` 在每次修复前检查 `signal?.aborted`)。

### 3. registry 的 drain 循环是与传输无关的取消

对忽略信号的 provider(未更新的插件),取消依然存在:registry 的事件 drain 循环在信号于流中途触发时抛 `ClientAbortedError`——中止后的**第一个**事件浮出时,以与消费者弃用完全相同的方式拆掉迭代器,且该抛出刻意先于记账路径(零记账,§5)。迭代器**正常**结束的流已经在上游跑完并结算用量——**没有**循环结束后的中止复查,因为一条跑完的流所累积的用量帧是已经挣得的事实,完成之后的信号不许把它追认清零。信号让取消**立即**;drain 循环让取消**普遍**。

### 4. 客户端中断永远不是模型证据——类型化错误携带 `breakerExempt`

`ClientAbortedError`(`error-classifier.ts`)携带 `readonly breakerExempt = true`。每一条可能看见它的容错路径——断路器豁免检查、失败事件发射器、限流惩罚——都把它当客户端状态,而不是模型健康。当**池**把中断作为结果事实上报(`execResult.clientAborted`,与 success/exhaustion 相互独立)时,过程层**必须**把它翻译成类型化错误,而不是套上"路线耗尽"的框架:

- 直连路径的失败分支(`orchestrator.ts` ~2328)重新抛出 `ClientAbortedError` 而不是 `routeExhaustedError`——耗尽的框架会错归因这次轮次,且升档级联会把死客户端的轮次当成 lead 失败;
- 级联 lite 的失败分支(~2118)重新抛出而不是追加进 `assertionError`——对一个已中断的 lite lead 继续升档,会为一个已经没人服务的人再走一遍池,并污染 `fallbackReason`;
- 升档池的失败分支获得同样的短路。

`isClientAborted()`(中止接缝的分类器,ADR-0040 §2)在 `didClientLeave` 与 socket 探测之外读取 `context?.signal?.aborted`——信号是第三位、也是**最早**的见证者:传输层中止的那一刻它就触发,早于任何需要用流事件证明 socket 已死。

### 5. 每一次被中断的调用都零记账

不变量:**一次被中断的上游请求不产生任何用量、任何成本、任何断路器动作、任何账本事件、任何限流惩罚、任何经验表写入。** 结构上已验证:

- 编排器的用量块(7b)只活在成功路径上——中断在其之前就抛出,tracker 与经验表写入结构上不可达;
- catch 块的 `breakerExempt` 计算折入 `isClientAborted(context)`,而 `penalize` + `recordFailureEvent` 位于 `if (!clientAborted)` 之内;
- 中止接缝把被终止的轮次记成用量 `{0,0}`——这是**故意的**:快照平面(ADR-0040)记录的是对话事实,不是计费事实;
- 决策面的限流用量块读 `decision.response.usage`——被中断的决策在它之前就抛出。

两条固有的**少记**事实被接受并如实写明,而不是藏起来:取消落地之前上游已生成的 token 厂商永远不会上报(被拆除的流没有用量事件),且中断前已提交给客户端的输出被记为 `output: []`——快照诚实地记录了中断,但不发明用量数字。

一项豁免是故意的:**采集**(capture,请求/响应录制,选入式)平面在中断时照常发射——传输层终态发送路径结算出的合成 499(`nginx` 惯例)是运营者主动选入的对话事实,不是计费或健康事实,所以零记账不变量不延伸到它。

### 6. 误杀预防逐个触发源裁决,服务端时钟实测

误杀比漏杀更糟(它杀死活轮次),所以每个触发源都经过对抗性审查:

- **服务端级时钟不会杀在途的 SSE。** 实测而非假定:`requestTimeout: 2s` 对 10 秒的 SSE 流,Node 24.16.0 与 Bun 1.3.14 都完整送达 10/10 帧(无超时对照组同样 10/10——首轮探测的"0/8"是**测试架**的 bug,`Uint8Array.toString()` 不解码内容,这也是为什么本 ADR 里每个"杀掉了"的判定都带对照组)。`requestTimeout`/`headersTimeout` 只覆盖请求接收阶段;`keepAliveTimeout` 只覆盖请求**之间**的间隙。服务器从不与中止信号竞争。
- **客户端 watchdog 从第一个上游字节开始计时**(`beginSse` 随首个 chunk 触发 flush),所以慢的 TTFT 不可能被读成客户端沉默。
- **`writableEnded` 守卫 fastify 的 `close`**——响应完整写完**之后**的 socket 关闭(keep-alive 回收)不是中断。
- 流 watchdog(`transport-backpressure.ts`)只在超过**客户端侧**空闲预算(`DEFAULT_STREAM_IDLE_TIMEOUT_MS`,300 秒硬编码默认——**不是**逐 provider 的 `streamIdleTimeoutMs`,拧那个旋钮不改变中止姿态;变更前行为完全相同)的**完全**静默时触发,而 Bun 不可靠的 `close` 发射使系统偏向**漏杀**——成本方向——绝不会偏向误杀。

### 7. dev-tree 插件有意不采纳信号

四个参考模型服务插件(codex-cli-models、qoder-cli-models、qoder-models、workbuddy-models)保持五参的 `createCompletion`:契约变更结构上向后兼容(五参函数满足带可选尾参的六参签名),它们的内部 generator 本来就有"迭代器被弃用 → finally 关闭交换"的路径,而 drain 循环(§3)就是它们的取消手段。今天强行把参数塞进独立版本化的包里毫无收益;`typecheck-plugins` 证实契约编辑前后的诊断逐字节相同。

### 8. Bun 的可观测性缺口是继承的,不再重新决定

ADR-0040 §6 已实测:Bun 1.3.14 从应用层无法观测流中途中断。本 ADR 不改变这一点:传输层无法触发 `close` 的地方,没有 controller 会中止,信号保持未中止,轮次行为与 ADR-0040 的规定完全一致(在废弃 socket 上游跑完、由下一次请求的真实重建)。在 Node 上,传输层的 `close` 监听中止 controller,本 ADR 的整条链条随之启动。未来暴露该事件的 Bun 会在**零代码变更**下点亮整条链——与 ADR-0040 相同的前向兼容姿态。

## 后果

- 客户端断开在**一个事件循环轮**内取消所有内建 provider 的上游拨号——Node 上含 SSE 窗口(`res 'close'` 监听);Bun 上流中途窗口要等一次写失败或 watchdog(§8)——长推理生成在用户停止的那一刻停止计费。
- 任何容错面都不可能把死客户端当成死模型:类型化错误带豁免、池结果是独立事实、过程层在耗尽框架与升档看到中断之前就短路。
- 零记账是结构性的,不靠评审维持:用量块在中断时不可达,断路器/账本/惩罚路径由中止接缝读到的同一个 `clientAborted` 事实守卫。
- 决策面(chat 与 systemone)共享同一契约,被取消的 `/v1/systemone` 调用既不会补发修复调用,也不计费派发。
- 不变量的已知代价:取消之前上游已生成的 token 对所有账本不可见(厂商不上报被拆的流),已提交但未上报的部分输出存为 `output: []`。两者都是少记(对运营者有利),绝不多记。
- 误杀面经实测为空:服务端时钟不与信号竞争(两个运行时都带对照验证)、watchdog 从第一个上游字节开始、`writableEnded` 区分 keep-alive 关闭与真实中断。

## 曾考虑的替代方案

- **让每个执行器自建并监听自己的 socket 探测。** 拒绝:七层各自推导"客户端走了吗"是七次不一致的机会;传输层已经拥有 socket,所以它拥有 controller。
- **只在池这一层取消(不给执行器信号)。** 拒绝:两次池尝试之间,当前拨号仍会跑完——重点恰恰是停止**计费中的生成**,而不只是停止重试阶梯。
- **把中断记成软失败事件(严重级 `info`)。** 拒绝:失败账本的契约是 MODEL 调用失败(ADR-0013);把客户端挂断记进去会让每个消费者重新学到错误的归因,而且 10 秒风暴合并会把窗口花在客户端重试而不是模型事故上。
- **对部分 token 用估算计费。** 拒绝:用量账本里一个编造的数字比一个有据可查的零更糟——快照记录中断(ADR-0040),计费什么都不记,缺口在此如实写明而不是用猜测粉饰。
- **契约一变就把信号设为必填。** 拒绝:它会在加载时打断每个未更新的插件,而 drain 循环已经提供了那个取消;可选尾参是兼容的拼写,漂移检查器(`scripts/typecheck-plugins.ts`)无论如何都钉住契约。
