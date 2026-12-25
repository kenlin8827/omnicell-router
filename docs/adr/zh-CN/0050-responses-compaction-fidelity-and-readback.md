# ADR-0050 — Responses 压缩：不透明载荷保真、能力三元组、回读验证

- Status: 提议中（目标态 —— §3 持久化已于 2026-12-12 实现；§5 的 catalog 旋钮已于 2026-12-13 对
  `codex-cli 0.166.0` **实测**，其取值也在同一次里**决定**（写 `effective_context_window_percent: 80`；
  `auto_compact_token_limit` 故意不写；`minimal_client_version` 不在该 schema 里、写进去会被静默丢弃）。
  仍把状态留在「提议中」的是 §8 的未实测项，不是 §5）
- Date: 2026-12-12
- Related: ADR-0033（厂商中立规范 IR）、ADR-0008（协议面与抓取）、ADR-0024（schema 版本与一次性迁移链）、ADR-0035（单一 catalog-def 契约）、ADR-0017（客户端网关插件）、ADR-0047（客户端版本事实）

## 实现更新（2026-12-14）

网关接受 `/v1/responses` 的 `context_management`，通过无状态调用交给 Responses 上游。网关继续管理
`previous_response_id`，并以普通上游响应中的压缩项为边界重建历史。末尾的 `compaction_trigger`
按 Codex v2 契约校验，只有上游返回唯一的加密压缩项才算成功。

`POST /v1/responses/compact` 使用网关推理路由的模型访问控制、路由、限流和用量统计。响应保留上游
返回的完整 JSON 窗口，包括加密摘要之前的保留项。客户端可把完整窗口作为无状态 Responses 输入。
带加密状态的后续请求应继续使用兼容的同一上游。跨协议续跑需要客户端提供可读历史。Codex 默认仍在本地压缩。

### 非 Responses 上游的网关压缩

Chat、Anthropic 和 Responses 入口使用核心上游时，网关根据客户端阈值和模型窗口估算输入预算。
经协议转换的 SystemOne 请求也使用同一检查。模型未声明窗口且客户端未给阈值时，默认按 16,384
个输入 token 估算。Responses 原生压缩绕过本地预算检查。输入估算按规范提示词 JSON 的 UTF-8 字节数除以 `PROMPT_BYTES_PER_TOKEN`（3.6）再向上取整，并加上有上限的媒体预留；3.6 与控制台前缀提示使用同一实测比值（`docs/design/prefix-overhead.md`）。先前除以 2 会把同一段提示词算成上游账单的近两倍，1M 窗口因此拒绝了模型刚刚服务过的会话。输出预留保持不变：输入预算取声明窗口的 80% 与「窗口减去夹取后的 `maxOutputTokens`」中的较小值，因为窗口同时计入输入和输出。该估算仍不代替上游 tokenizer。超预算时，网关先对较早的工具输出运行已配置的 RTK，
仍超预算时再调用已配置的 Headroom 处理较早的文本。系统及开发者指令、最近两个用户轮次、
工具调用 ID 和原始回放历史均保留。

可通过 `compression.rtk` 和 `compression.headroom` 启用压缩。压缩后仍超预算时尝试其他允许的候选，
或返回 `context_length_exceeded`。加密压缩项和原生强制压缩指令仍需要 Responses。预算是估算值，
不代替上游 tokenizer。网关在有容量上限的会话内存缓存中复用相同文本的压缩结果。重启后摘要可能
重新计算，上游缓存前缀也可能变化。

网关记录加密压缩项对应的 Responses 模型、上游端点和凭证，续跑不能改拨。独立压缩只存加密项的
哈希用于识别回放窗口，不存窗口内容。Responses 恢复始终开启（ADR-0008 §8），重启后可找回已登记的来源。
从其他网关或客户端导入的加密项可能没有可验证来源。

在已配置真实供应商测试变量的环境中，设置 `OCR_LIVE_COMPACTION=1`，
可用合成历史检查 Responses 原生压缩和续跑。再设置 `OCR_LIVE_HEADROOM_URL`，
可测各选中协议压缩前后的同一段历史。测试检查答复是否保留事故码，并分别报告输入与缓存 token。
这些检查会产生上游用量，本地样本无法确定生产缓存命中率。

重启检查使用预发布网关，以及支持显式压缩的 Responses 模型。
设置 `OCR_LIVE_TEST=1`、`OCR_LIVE_GATEWAY_BASE_URL`、`OCR_LIVE_GATEWAY_API_KEY`
和 `OCR_LIVE_GATEWAY_MODEL`，运行 `bun --no-env-file scripts/test-live-gateway-restart.ts prepare`。
保留同一环境数据目录、上游部署和凭证，按原流程重启网关，再将输出的 checkpoint 设为
`OCR_LIVE_GATEWAY_CHECKPOINT`，以 `resume` 参数运行同一脚本。脚本通过网关响应 ID 检查
重启后的记忆召回，并报告用量。脚本不会自行重启网关，也不会输出加密压缩内容。

以下各节保留原始设计及早期实测记录。

## §0 范围

Responses 线把压缩放在三处：

1. 请求侧 —— `context_management: [{ type: "compaction", compact_threshold: N }]`；
2. 响应侧 —— 一个带不透明 `encrypted_content` 的 `compaction` item。它必须原样回传，语义是「此点之前的历史已被替换」；
3. 独立端点 —— `POST /v1/responses/compact`。

今天只有 (2) 会穿过本网关。Codex 在本地压缩，然后每轮发送**全量** input：`compaction` item 作为 `input[]` 元素到达，`responsesInputToIR` 没有对应分支，于是落进匿名的兜底 `{ type: 'extension', protocol, payload }`（`ir/adapters/openai-responses.ts` 约 `:611`），出站时同一份 payload 原样回写（`:357`）。所以字节保真**已经是活的**，不是 TODO；缺的是一个可被 key 的 `type`——而没有 type，就没有屏障不变量。

**本篇定死的是 emulated 路径**：客户端压缩、网关内联历史、blob 穿过网关。它也定死 native 路径的**语义**，但不含其实现，实现属于另一篇。选「不做 native」**不会**砍掉本篇一半内容——本篇要保的 blob，恰恰产自今天唯一在跑的 emulated 路径。而且实测发现两条路径共享的东西比预想多：开关打开时，客户端下一轮会把 `compaction` item 带在 `input` 里回传，所以下面的屏障与 `v3` 工作**两条路径都需要**。

**为什么 defer native —— 而且今天没有任何东西是坏的。** 本机两个在役二进制上都实测过（§2.4）：默认是**本地**压缩。`capabilities.remote_compaction` 缺省时的行为与 `unsupported` 逐字一致——客户端本地压、打印 `context compacted`、再把膨胀后的历史重发一遍。只有显式写 `v2` 才把这件事交给服务端，而本仓库从不写它（`HTTPS_PROVIDER_ARGS` 只有四条，没有 `capabilities`；catalog 生成器也不写任何相关字段）。所以没有在役会话正在被毁：`compaction_trigger` 会撞上的那个跨协议 400 是**潜伏的**，闸门是「有人把这个枚举打开」。

**打开它的代价 —— 实测而非估算。** 写了 `v2` 之后，客户端在 `input` 尾部追加 `compaction_trigger`，并把回答当作硬契约：响应里必须**恰好有一个** `compaction` item，否则整轮以 `remote compaction v2 expected exactly one compaction output item, got 0 from 1 output items` 死掉。一个十五行的假上游，回一个带 `encrypted_content` 的 `compaction` item，就能让 0.166 与 0.172 两条都跑通。所以「实现」那一支其实是**单个无状态轮次**——`store` 仍是 `false`、`previous_response_id` 仍是 `null`、没有链、不需要 RespStore——它的全部契约就是那一句话。

**重开条件（精神未变，但现在便宜）**：这个开关现在**有**行为探针（尾部出现 `compaction_trigger` ⇒ ON，`context compacted` ⇒ OFF），所以早先「无可回读 = 墓碑」的论证不再适用。defer native 的理由是「默认态已经安全」+「实现那一支是独立的产品决定」，不再是「不可观测」。

不在本篇范围内：native 实现；`/v1/responses/compact` 直通面；`shell_type` 作为改动项（§2 只把它当作三元组证据引用一行）。`codex.ts:412` 的 `shell_command` 是**已知观察、行为未明、不进本篇**——把它改成 `unified_exec` 是行为变更（换成另一套执行实现），永远不是修拼写。

## §1 术语

| 术语 | 含义 |
| :--- | :--- |
| compaction（线上） | 上述 Responses 特性：`context_management`、`compaction` item、`/responses/compact` |
| `log_compaction` | RespStore 会话树轮转（`MAX_NODES`、`COMPACT_EVERY_APPENDS`）——与线上压缩无关 |
| `compression` | headroom sidecar 的 IR → chat → IR 回填（`compression/index.ts`）——无关 |
| native | 上游持有链（`previous_response_id`，由上游产出 compaction item）；blob 不经过网关 |
| emulated | 客户端压缩、网关内联历史、blob 经过网关 |
| barrier | 语义为「此点之前已被替换」的 item。读者在它处截断，绝不越过它 |
| directive | 请求动作的 item（`compaction_trigger`）。重放会导致每轮重复压缩，因此重放时丢弃 |

## §2 保真契约 —— 三层

**第一层 —— 不透明载荷：等式，硬失败。** `encrypted_content` 与 `internal_chat_message_metadata_passthrough` 入站与出站必须逐字节相同。二者均已确认存在于 `ResponseItem`（0.172，后者 30 处命中）。该字段集已知会增长（`id` 只在一个版本出现），所以 §3 让未知字段继续随行。

**第二层 —— 已知 schema 字段：软保真。** declared ⊆ effective；未知字段继续留在 `payload` 里随行；值被上游改写属于**预期**，记为 `info`。Codex 自己就不保证其 schema 值往返不变。

**第三层 —— 我们自身的错误：warn。** 判据不是「这个值在不在我们维护的枚举表里」，而是**「我们有无资格判断它错」**，答案是没有：合法性是版本相对的——`ConfigShellToolType` 在 0.166 是五个变体（含 `default`）、在 0.172 是四个（无 `default`），而 `shell_command` 两版都合法却照样被改写。任何写在我们这边的静态校验，按构造就必然在某个版本上判错。**网关不携带任何 codex schema 表。** warn 的触发器是三元组自身的 `resolvedBy`。

### §2.1 能力三元组

`{ declared, effective, resolvedBy }`。

- `resolvedBy` 是**开放字符串** + 已知值常量 + `other` 兜底。上报本身绝不因为遇到未见过的值而 fail；唯一允许 fail 的是不透明载荷的等式。
- 已知值：`verbatim`（declared == effective）、`defaulted`（declared 缺失、effective 有）、`dropped-unknown`（declared 有、effective 缺失 → **warn**）、`rewritten`（两者均有且不等 → **info**）、`unknown`（无回读通道）、`other`。
- 判定是三元的属性，由回读算出。网关里不存在 `isLegal(value, enumTable)` 这种东西。

### §2.2 两类可观测性 —— 它决定什么才可断言

| 类别 | 例子 | `declared` | schema 接受性 | 是否生效 | `resolvedBy` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| catalog | `auto_compact_token_limit`、`effective_context_window_percent`、`minimal_client_version`、`shell_type` | 我们写进去的 | `codex debug models` 回读 | 由 codex 消费 | 四个值全部可判，外加 `unknown` |
| provider 条目 | `capabilities.remote_compaction`、`capabilities.external_web_access`，及既有四条**顶层** `-c` 参数 | 插件自己的台账（它写的它知道） | **可探，可进 CI**（§6.4） | **仅 `remote_compaction` 可看行为**：`v2` ⇒ 尾部出现 `compaction_trigger`；缺省/`unsupported` ⇒ 本地压缩。这一类里的其他字段都没有 | 台账判定，外加存在探针时的一条行为判定 |

provider 这一类要拆成三个问题，而只有两个答得出来：

1. **路径存在吗、类型/枚举域是什么？** 答得出来 —— 用类型混淆探针（§6.4）。不是靠回读：`codex debug` 只有三个子命令（`models`、`app-server send-message-v2`、`prompt-input`），没有 config 或 schema dump。
2. **它接受了什么值？** 没有任何东西回显，所以只有台账是证人 —— 唯一例外是那个有行为探针的枚举。
3. **它生效了吗？** 对 `remote_compaction` 答得出来：客户端自己的请求就是证据——尾部有 `compaction_trigger` 即 ON，日志里 `context compacted` 即 OFF。其他 provider 字段仍无通道，所以 `unknown` 对它们仍是合法状态，但对这个开关已不是墓碑。

让第 (1) 条成立的那个不对称本身是版本相对的，绝不能写进表里：**catalog 层是哑巴**（它不认识的字段被静默忽略 —— `capabilities.bogus_sub=42` 退出码 0），而 **provider 配置层是大嗓门**（类型错或未知变体是硬错误，且报错文案自己带点号路径）。`-c` 的值按 TOML 解析、失败则当字面量，所以拼错的键或错一层的前缀都被静默接受 —— 嗓门是逐子树、逐二进制而言的，只有探针能告诉你哪个子树在哪个二进制上嗓门大。

### §2.3 被动字段 vs 主动开关

- **被动**（catalog 值）：`unknown` 是合法终态——我们写、codex 消费，写错顶多不生效。
- **主动**（`stateful`、`capabilities.remote_compaction`）：它的全部意义就是改变行为。`unknown` 等于「我们不知道自己在跑哪种压缩」，正是本篇要根除的故障。**主动开关处于 `unknown` 即视为 OFF。**
- 对 `capabilities.remote_compaction` 来说这条规则现在很便宜，因为开关本身有行为探针：一个声明了却从不产生 `compaction_trigger` 的开关，事实上就是 OFF，无论它怎么写。实测默认就是 OFF（§2.4）。

### §2.4 这个开关到底做了什么 —— 两个在役二进制的实测

要定死两个问题：哪些版本带这个结构，以及客户端实际跑的是哪个默认。一套 harness 同时回答（取自生成的 17 模型文件的真实 catalog 条目、`config.toml`、假 SSE 上游、两轮、`codex exec resume --last`，只改 `capabilities` 块）：

| `capabilities` | 0.166.0 | 0.172.0 | 客户端行为 |
| :--- | :--- | :--- | :--- |
| 缺省 | 本地 | 本地 | `context compacted`，重发 112 KiB，无 `compaction_trigger` |
| `remote_compaction = "unsupported"` | 本地 | 本地 | 与缺省逐字一致 |
| `= "v2"`，上游只回 message | `compaction_trigger` + **fatal** | 同 | `remote compaction v2 expected exactly one compaction output item, got 0 from 1 output items` |
| `= "v2"`，上游回恰好一个 `compaction` item | **rc 0** | **rc 0** | 远程压缩跑通 |
| usage 量级 1.1k vs 1.2M tokens | 无差异 | 无差异 | 只由枚举决定 |

1. **默认是本地。** 缺省 ≡ `unsupported`，两版皆然；`v2` 是严格 opt-in，本仓库没有任何地方会写它。
2. **成员集是唯一的版本差异，而且它是静默的**：`external_web_access` + `remote_compaction` 两版都有，`cyber_access_programs` 只有 0.172 有。同一个键、不同结构 —— 这就是为什么静态表必错、探针才对（§6.4）。
3. **生效现在可由行为判定**，这也正是这个主动开关从「静默失效温床」降级为「已验证 OFF」的原因。
4. **服务端契约只有一句话**：对一个 `compaction_trigger` 回恰好一个 `compaction` item。零个是客户端侧的致命错误；文案里的「exactly one」意味着多于一个同样不行。

### §2.5 `usage` 是压缩的输入 —— 而我们把它的缺失压成 `0`

每一次压缩决策读的都是客户端在上一个响应里收到的 `usage`。网关不做 token 估算：它把上游 `usage` 逐字段转发，缺失的一律压成 `0`（`openai-responses.ts:764-766`、`openai-chat.ts:593-595`，两处都是 `?? 0`），responses surface 再把这个值原样上报（`openai-responses-output.ts:67`）。

实测（0.172、`capabilities` 缺省、窗口 1200、第二轮带 112 KiB ≈ 28k tokens）：

| 上报的 `input_tokens` | 本地压缩 | 客户端行为 |
| :--- | :--- | :--- |
| 1,100 或 15,000 | 有 | `context compacted`，随后是约 22 KiB 的压缩后历史 |
| **0** | **从不** | 把 112,225 B 全量重发，并打印 `tokens used 5` |

也就是说，一个不上报 `usage` 的上游（忽略 `stream_options.include_usage` 的代理、什么都不报的后端）会让客户端永远以为上下文是空的：压缩从不触发，输入单调增长，第一个故障是上游的上下文超限。这与本篇立项时的故障**方向相反**（不是「压缩静默开着」，而是「压缩永远不发生」），而它完全由我们自己的 coercion 决定，与 vendor 二进制无关。它也顺手定死了 `usage` 是哪一档旋钮：不是远程压缩的闸门（§2.4），而是本地阈值的输入。把「未知」而不是 `0` 传下去是另一个决定 —— Responses schema 没有可空的 `usage`，所以在下游看来，缺失与零不可区分。

**决策（已实现）。** 「未知」唯一诚实的表示就是缺失：`CanonicalResponse.usage?: Usage` 设为可选，所有北向渲染器在上游未上报 `usage` 时省略该字段；网关内部记账（指标、finops、快照视图）保留 `?? 0`，因为这些读取是内部行为、不面向客户端。南向解析器对 null/非对象的线上 `usage` 返回 `undefined`，对象存在时保留逐字段 `?? 0`；流式累加器只在解码器真的产出 usage 时才发 `response.usage` 事件。`StreamEvent['response.usage']` 保持非可选 —— 该事件只在 usage 已知时才会发出。客户端现在看到的是「没有 `usage`」而不是 `0`，本地压缩账本因此保持完好。

**Anthropic 例外（2026-12 修订）。** Anthropic surface 是唯一一条 schema 把 `Message.usage` / `MessageDeltaUsage` 类型定为**必填**的线路，所以在这里「省略键」不是诚实的表示——严格客户端会把它读成损坏的流。因此在 `anthropic-messages` 上，当 IR 不携带 usage 时，北向线路保留该键并写入**开场占位值**（`input_tokens: 0, output_tokens: 0`，无 cached-token 字段）：占位值不是度量——不为任何 token 类别声称零，cached-token 计数器恰恰因为什么都没被度量而保持缺席。`message_start`、`message_delta` 与缓冲 `Message` 都携带它；chat 与 Responses 保持各自 schema 允许的缺失写法。

## §3 持久化 —— `RespNode` v3 + 读时 normalizer

`compaction` 从匿名 extension 提升为**一等 IR item type**，镜像 `reasoning`（`encrypted` ↔ `encrypted_content`）：

`
{ type: 'compaction', id?, encrypted_content, internal_chat_message_metadata_passthrough?, ... }
`

四个已知字段建模，其余字段继续留在 `payload` 里原样随行。`compaction_trigger` 是 directive，永不作屏障，重放时丢弃。

**线上实测（开关打开，即 §2.4 那轮的第三轮）**：`input` = `message ×4, compaction(id, encrypted_content), message, message, compaction_trigger`，共 112 KiB。客户端保留了压缩前的消息、保留了屏障 item、并在尾部追加 directive。一个请求定死三件事：屏障确实在数组中间、压缩前的历史确实仍被膨胀发送（所以 `buildInput` 的截断不是可选项）、directive 确实是尾部元素——重放它等于每轮重新触发压缩。

**v3 是强制项，不是装饰。** `session/resp-store.ts:66` 把 v2 节点读成 `Array.isArray(n.output) ? n as RespNode : null`——没有 item 级校验。所有在本次升级之前写入的链，其屏障都躺在 `extension` payload 里；只提升类型而不加 normalizer，等于在所有这些旧链上**静默关掉屏障**。因此：`v: 3`，并配一个**读时 normalizer**（`extension && payload.type === 'compaction'` → 一等 item），在加载 v1/v2 节点时执行，且**常驻**——它不是可以删掉的迁移步骤。

两个不同的操作共用同一个屏障：

- `buildInput`（`:127-131`，今天是纯 concat）**截断**到最近一个屏障之前。这就是 token 反而膨胀的 bug：客户端压一次、网关把压缩前的历史重新膨胀回去，且 blob 沿链堆积 N 份。
- pairing（`repairToolCallPairing`，在 orchestrator `:1036` 整体替换 `input`）与 `compression`（`applyCompression` 在 `:1053`）**跳过**不透明 item、不 mutate，且绝不越过屏障。今天的顺序是 `serializeInput` `:1025` → pairing `:1029` → snapshot 冻结 `:1043` → compression `:1053`，两个变换器都在屏障下游，因此都必须屏障感知。

## §4 回放历史不完整

回放沿父响应向前查找，直到遇到完整的起点或压缩边界。若此前缺少任一祖先，网关会明确拒绝续跑。
如果引用的上一条响应仍存在，新请求中的压缩项可替代之前的历史，此时无需读取缺失的祖先。

## §5 catalog 旋钮 —— 归**核心**所有，在 client adapter 里（`backend/src/cli/clients/codex.ts`）

**引用已更正（2026-12-13）。** 本节原来说旋钮归插件所有、指向
`plugins/codex-cli-models/codex.ts:424-428`。那个文件不存在：该插件里是 `catalog.ts`（把厂商
`model/list` 的行映射成 OCR 的模型 def，每行一次 `toOcrDef`）、`cli-path.ts` 和一份 README。二进制
真正读的 catalog **文件**由核心写，位置是 codex client adapter —— `syntheticCatalogEntry()`
（`:582`）构造每个 OCR 条目，`writeCatalog()`（`:470`）写出 `omnicell-router-models.json`
（`CATALOG_FILE`，`:203`）。该文件是选择器唯一读的目录：先写所选 OCR id，再写实时网关可路由的
官方库存行（Codex 选择器只有一个提供商、一个目录，行不带提供商，所以官方模型只能经网关路由才能
共存；不可路由的库存 slug 不列出，避免静默落到 auto）。所以下面三个旋钮属于核心，而「归插件所有」
这条记录把下一个读者指向了一条从来不存在的路径。

**状态：提议中（2026-12-12）。§3 已于 2026-12-12 落地；§5 已对 `codex-cli 0.166.0` 实测，取值也于 2026-12-13 决定（写 `effective_context_window_percent: 80`，故意不写 `auto_compact_token_limit`）。让本记录留在「提议中」的只有 §8 的未实测项，别无其他。** 早先那句「卡在有 codex 凭据的主机上」前提就是错的，已
退役：§6 的探针需要的是**二进制**，不是一个账号。`codex debug models` 与 app-server 的 `model/list`
都只读本地 catalog，不需要任何凭据。实测对象是本机上的 `codex-cli 0.166.0`（`/d/dev/bun/bin/codex`），
用一次性 `CODEX_HOME`，从不碰操作者自己的 `~/.codex`；探针留在 `D:/tmp/codex-catalog-knobs.mjs` 与
`D:/tmp/codex-catalog-knobs2.mjs`，两者都以一条**真实的 stock 行**为基底，这样结论说的是字段本身，
而不是我手搓的形状。

1. **`effective_context_window_percent` —— 真字段，类型 `i64`。** 注入
   `"effective_context_window_percent": "eighty"` 得到
   `failed to parse model_catalog_json … invalid type: string "eighty", expected i64`；正常值能经
   `codex debug models` 回读（`40` 仍是 `40`）。**省略 ⇒ 95** —— 12 条 stock 行全部声明的就是这个
   值，所以写 `95` 等于什么都没声明，写 `80` 才是真的行为改变（更早触发压缩）。默认值不需要写。
2. **`auto_compact_token_limit` —— 真字段，类型 `i64`**（`"lots"` 报同样的类型错），可回读
   （原本没有该字段的行写成 `160000` 后仍是 `160000`），且 12 条 stock 行全缺。缺失 ⇒ 没有 token
   触发点，只由百分比说了算。
3. **`minimal_client_version` —— 不在本 schema 里，而且是**静默**失败。** 它不做类型校验
   （`"0.166.0"` 和 `166` 都接受），而且会被**丢掉**：`codex debug models` 回吐解析后的结构时该字段
   不见了，与故意塞的 `no_such_field_xyz` 无法区分。所以在 0.166 上写它是个静默空操作，只会记录一条
   没有任何二进制约束的版本下界 —— 正是本节原先担心的失效模式，现在是实测而非假设。不要写它；将来若
   某个二进制带上它，`codex debug models` 会把它回吐出来，那就是检查方式。

**新实测到的风险，它给今后每一个 catalog 字段划了界：这个文件是全有或全无。** 一个类型错的字段会作废
**整份** catalog —— 二进制只打一行 `Invalid configuration; using defaults.`，然后 `model/list` 全部
由其内建 stock catalog 回答，于是所有 OCR 模型消失，而 `config.toml` 仍指着我们的文件。手搓的
`catalog.json` 缺 `supported_reasoning_levels` 时正是这个结果，一错型的
`effective_context_window_percent` 也是。这就是我们每加一个字段的爆炸半径，也是为什么 (1)(2) 这两个
**做类型校验**的字段可以写、而一个不受校验的名字 (3) 不能写。
`backend/tests/opencode/cli.test.ts` 钉住我们的写入路径，使**我们真发出**的字段永远不会是错的类型。

**已决定（2026-12-13）：要百分比，取 80 —— 只要百分比。** `syntheticCatalogEntry()` 现在写
`effective_context_window_percent: 80`，永不写 `auto_compact_token_limit`：两者是同一个边界声明两遍，
而百分比是随「catalog 可能报错的窗口」一起缩放的那一半。取 80 而不是库存行声明的 95，是因为合成行的
`context_window` 是**我们**报的（`m.contextWindow`，否则 262,144）——溢出会在会话中途变成硬 400，
而提前压缩只多花一次摘要。这条写入被钉成**取值**而不只是一个整数
（`backend/tests/opencode/cli.test.ts`），因为 95 正是二进制自己的默认值：写它等于什么都没声明，
读起来却像一条决定。两个旋钮都不承保保真性，这正是它们从未阻塞本篇其它部分的原因。

**随之而来的约束（§3）——已解除（2026-12-12）。** 原约束是：节点写入以 `DEFAULT_MAX_NODE_BYTES`（256 KiB）封顶，超限节点被**跳过持久化**，因此旋钮 (2) 不能建立在「256 KiB 够用」的假设上。修复 #5 之后该上限降为 **warn-only 阈值**（默认 1 MiB）：超限节点照常写入恢复日志、启动重放时照常加载（计入 `stats.oversized` 但绝不作过滤）、日志 compaction 也不丢弃它——丢弃一个节点就是静默断开它的 `previous_response_id` 链。唯一仍生效的磁盘预算是最新优先的 `maxTotalMB` 总量裁剪；单节点大于整个预算时，链完整性优先于裁剪，日志不会为空。旋钮 (2) 不再需要 blob 尺寸前置实测。

## §6 三个命名原语 —— 可拎出本篇复用

1. **三层保真** —— 载荷硬、schema 软、自身错误 warn。
2. **三元组上报** —— `{ declared, effective, resolvedBy }`，开放取值，判定由回读给出。
3. **回读验证而非写入验证** —— 二进制才是「它接受了什么」的权威。
4. **类型混淆探针 —— 对不吐 schema 的二进制做存在性与枚举域 oracle。** 在一个点号路径上注入**类型错**的值：`rc=1` 且 `invalid type: integer 42, expected struct ModelProviderCapabilities in model_providers.ocr.capabilities` 就证明该路径存在、证明其形状，并在报错里点名。`rc=0` 证明该子树不存在（错一层前缀会被静默接受）。再注入**错的枚举成员**：`unknown variant nonsense, expected unsupported or v2` 逐字枚举出合法集。不需要版本号、不需要回读、不需要我们维护任何表 —— 每个答案按构造都是版本相对的，且可作为「rc + stderr 子串」进 CI。这就是「provider 配置无法验证」这句话被撤掉的方式。

这三样是「网关耦合了一个 schema 会静默漂移、值会被静默归一的移动靶二进制」这一类问题的类级答案。下次 catalog 再 parse 失败、字段集再增长、枚举再变动时，直接复用，不要再走一遍推导。

## §7 后果

- `compaction` 一等化会把四个 adapter 的 switch 变成编译期强制项；每一处都必须显式拒绝（`unsupported('input_item')`），而不是落进兜底。
- **不透明性不可移植。** responses → chat 与 responses → anthropic 只能降级为「摘要文本 + 丢弃前缀」；`ir/validate.js:201` 仅放行同协议 extension，两个 adapter 都答 `unsupported('input_item')` → 400。保留这个 400 是对的；有损 opt-in 是另一个决定。**它的暴露面现在已知**：我们自己的客户端只在 `v2` 打开时才发这些 item，而我们从不写它，所以在实际部署形态下这个 400 不可达 —— 该提 issue，不该当线上事故。
- `stateful: true` 代码不变。其目标语义记在此处：`native | emulated`，其中 `native` 写成四条件清单——surface 保留 `store`/`previous_response_id`、IR 保留两者、adapter 照写、`/v1/responses/compact` 可达——缺一条即静默失效。另记：`ir/validate.ts:221-226` 把 `truncation: 'auto'` 挂在同一个开关上，所以开启 `native` 会一并改变该行为。
- **`?? 0` 曾是承重的 —— 现在只限于内部读取。** 任何不上报 `usage` 的上游过去都会静默关掉客户端压缩（§2.5）；自上述决策起，`usage` 端到端可选，线上永不携带伪造的零。不论其他怎么改，上游有数字时 responses surface 必须原样转发；合成或归零都是带会话寿命后果的行为变更。
- **评审收尾（2026-12-12）：#5、#6 已修，#7–#8 记录为已知限制。** #5（节点超限跳过持久化 → 重启断链）已修：上限降为 warn-only，超限节点照常持久化（§5）。#6（`internal_chat_message_metadata_passthrough` 在普通 message item 上被双向剥离）已修：该字段改乘 message 的 vendor bag（`vendor['openai-responses']`——ir/types.ts 设计规则：中立 item 顶层绝不携带厂商字段），在请求面、缓冲输出与流式输出三处逐字节回写；其他 carrier 忽略外来 bag，不透明性仍不可移植。携带该字段的 system/developer message 保留为 item、不再折入 `instructions`，折叠判定同步更新，文本不会重复。message item 的 §2 第一层保真由此恢复。#7：headroom 压缩对携带 compaction 的请求 fail-open 不压缩（blob 无损、原消息原样放行）——按设计，是特性质量缺口而非正确性缺陷。#8：网关只在客户端未提供 id 时才为 compaction 输出 item 铸 id（`openai-responses-output.ts`）——良性，保持观察。
- **测试。** catalog `rc ≠ 0` → 所有字段级断言 **skip**（不是 fail）。`rc = 0` → 仅对不透明载荷做等式断言，对 schema 字段只断言存在性，`rewritten` 永远 `info`、绝不红，`dropped-unknown` warn。
- **provider 条目的启动期金丝雀 —— red-is-informative, green-is-inert。**（它取代「断言 `-c` 字符串存在」——那只证明我们打对了字。）spawn app-server 之前，对**真正要被 spawn 的那个二进制**跑三条探针：`capabilities=42` 期望 `rc=1`（rc=0 ⇒ 该二进制没有 `capabilities`，开关会被静默丢掉）；`capabilities.remote_compaction=bogus` 期望 `rc=1` 且 stderr 同时含 `unsupported` 与 `v2`（rc=0 ⇒ 枚举被改名）；`capabilities.remote_compaction=v2` 期望 `rc=0`（rc=1 ⇒ 该版本拒绝此值）。**只有红的那一侧携带信息**：绿只说明「这个二进制的结构还没变」，这近乎恒真且不决定任何事 —— 任何人不得把绿当成开 native 的依据。缓存这三个结果时字段名不得声明能力（`accepts_capabilities_struct`、`enum_has_v2`、`accepts_v2`）：`supports_` 前缀读起来像一个承诺，而绿什么都不承诺。**层级必须写对**：`supports_websockets` 是 `capabilities` 的顶层兄弟而非成员（`caps.supports_websockets=42` 退出 0、`supports_websockets=42` 退出 1），所以第五个旋钮不能写在 `capabilities.` 前缀下。层级必须写对：`supports_websockets` 是 `capabilities` 的**顶层兄弟**而非成员（`caps.supports_websockets=42` 退出 0、`supports_websockets=42` 退出 1），所以第五个旋钮不能写在 `capabilities.` 前缀下。

## §8 未决项

- ~~TODO 锚：远程压缩的 `-c` 拼写~~ —— **已由实测关闭（2026-12-12）**，两个本机二进制、干净 `CODEX_HOME`、基座为插件现有 `-c` 参数：

  | 注入 | 0.166.0 | 0.172.0 | stderr（0.172） |
  | :--- | :--- | :--- | :--- |
  | `capabilities=42` | rc 1 | rc 1 | `invalid type: integer 42, expected struct ModelProviderCapabilities in model_providers.ocr.capabilities` |
  | `.remote_compaction=42` | — | rc 1 | `invalid type: unit variant, expected string only` |
  | `.remote_compaction=nonsense_variant` | rc 1 | rc 1 | `unknown variant nonsense_variant, expected unsupported or v2` |
  | `.remote_compaction=v2` | rc 0 | rc 0 | — |
  | `.bogus_sub=42` | — | rc 0 | —（错子键，静默） |
  | `supports_websockets=42`（顶层） | rc 1 | rc 1 | `expected a boolean in model_providers.ocr.supports_websockets` |

  键路径逐字坐实：`model_providers.<id>.capabilities.remote_compaction`，枚举域 `unsupported | v2`，`v2` 在**两个版本上都**被接受。
- ~~`v2` 是否改变行为~~ —— **已由实测关闭**（§2.4）：只有 `v2` 会把客户端切到远程压缩，两版默认都是本地，usage 量级无关，服务端契约为「每个 `compaction_trigger` 恰好一个 `compaction` item」。
- 未决：那个 item 的容忍度。我们的假上游回 `{id, type, encrypted_content}` 被原样接受并回传，所以最小形状已知；但第二个 item 是被显式拒绝还是另一种报错，未测。
- 未决：`compaction_trigger` 该带什么字段。我们发的是 `{"type": "compaction_trigger"}` 且被接受，所以网关必须把裸 directive 当作合法输入，而不是校验一套预期字段集。
- blob 尺寸与 warn 阈值（默认 1 MiB）的关系：未实测——但不再承重，超限节点照常持久化（§5）。
- 上游是否保留首个 compaction item 之前的条目：未证实（仅有二进制内嵌文档线索）。
