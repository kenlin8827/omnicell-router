# ADR-0063 — 模型门控多模态协议与无损附件对齐

- 状态：已接受（已实现）
- 日期：2026-12-25
- 关联：ADR-0033（厂商中立规范 IR）、ADR-0035（统一目录定义契约）、ADR-0052（Responses 声明式缓存断点）、ADR-0054（无法表达的形状是被测试的决定）、ADR-0055（宿主内存安全）、ADR-0062（协议原生上游消息链快照）

## §0 范围

将五个核心协议（`openai-chat`、`openai-responses`、`anthropic-messages`、`google-gemini`、`systemone`）上多模态附件、工具结果与生成媒体的**协议线型表达能力**与**模型/部署能力**拆分为两个正交维度。

## §1 缺陷：混淆协议上限与模型上限

此前，目录定义中的 `modalities.input` / `modalities.output`（`models.dev` 格式）从未投影到 `ModelRegistration`，也未被路由或校验读取。为了避免旧模型或兼容上游返回 `400`，协议适配器只能全局硬编码保守上限：

- `openai-chat` 即使拨号 `gpt-4o` / `gpt-audio` 也会拒绝 `file` 与 `input_audio`，并静默忽略 `message.audio` / `delta.audio` 输出。
- `openai-responses` 拒绝 `input_audio`，且对非 Responses 客户端把 `image_generation_call` 保持为不透明扩展项。
- `google-gemini` 入站丢弃 `functionResponse.parts`，往返时剥离 `fileData.mimeType`，即使在 Gemini 3+ 上也把出站 `tool_result` 媒体一律降级为 `[<kind> omitted]`，并在 `validateOutputPart` 拒绝 Gemini→Gemini 的 `inlineData` 图片/音频输出。
- `anthropic-messages` 丢弃 `document.context` / `document.citations`，对文本文档输出非法的 `base64` + `text/plain`，并让 `source.type: "content"` 在跨协议路径上保持不透明。
- 同一模型同时声明无损原生线型（`openai-responses`）与纯文本工具线型（`openai-chat`）时，在携带 `tool_result` 媒体的轮次仍会选中 `openai-chat`，不必要地把截图/PDF 替换为 `[image omitted]`。

## §2 决策：两条正交轴

有效能力由**唯一**纯函数解析器计算：

```
effectiveCapabilities = resolveEffectiveCapabilities(protocol, model?)
```

1. **无模型基线（`model` 缺失或未声明）**：保持保守的 `capabilitiesFor(protocol)`，确保既有协议级契约与 ADR-0054 穷举表不变。
2. **模型声明解锁**：仅在目标模型显式声明时开启协议线型已支持的能力：
   - `openai-chat`：`modalities.input` 含 `'pdf'`（或 `compatibility.chatFileInput: true`）开启 `type: "file"`；含 `'audio'`（或 `compatibility.chatAudioInput: true`）开启 `type: "input_audio"`；`compatibility.chatAudioOutput: true` 或 `modalities.output` 含 `'audio'` 保持音频输出控制开启；`compatibility.chatAudioOutput: false` 即使在未声明 `modalities.output` 时也强制关闭音频输出。
   - `openai-responses`：`modalities.input` 含 `'audio'` 开启 `input_audio`。
   - `google-gemini`：`compatibility.multimodalToolResult: true`（`boot-direct.ts` 对 `gemini-3*` 默认自动推断为 `true`，除非显式设 `false`）将 `toolResultContent` 升级为 `'native'`，输出 `functionResponse.parts` 而非 `[<kind> omitted]`。
3. **模型声明限制**：当 `modalities.input` / `modalities.output` 显式排除请求的模态（`image`、`pdf`、`audio`、`video`）时，通过 `structuralSkips[]` 跳过候选，不消耗容错重试配额。
4. **工具结果媒体无损优先选线**：当单一模型同时声明 `toolResultContent: 'native'` 与 `'text-only'` 线型时，`pickDialWireDecision` 在实际携带非文本 `tool_result` 的轮次优先选择首个准入的原生线型；其余轮次严格保持声明顺序以维护前缀缓存稳定性。

## §3 规范 IR 与容错归一化

- **`VideoPart`**：独立承载 `video/*` 附件与 Gemini `videoMetadata`（`startOffset`、`endOffset`、`fps`），不混入 `FilePart`。
- **`FilePart.source`**：支持 `{ kind: 'content'; parts: ContentPart[] }` 以无损承载 Anthropic 自定义内容文档（Anthropic 原生往返；在 Responses、Gemini 与便携 Chat 上确定性展开并保留 `context`）。
- **`AudioPart`**：支持 `source: { kind: 'id'; id }` 与 `expiresAt`（OpenAI Chat 多轮音频引用），以及跨 Chat 与 Gemini 编码器的 `response.audio.delta` 流式对齐（Gemini 不会提前输出空的 `base64` 占位壳；`ChatEventEncoder` 在未收到 `response.audio.delta` 时于 `content_part.done` 单次补发音频；`assertCanonicalStreamEventSupported` 在不支持音频输出的线型上拒绝 `response.audio.delta`）。
- **跨厂商 `file_id` 签发方守卫**：`fileIssuerOf(protocol)` 将 `openai-chat` + `openai-responses` 映射为 `'openai'`、`anthropic-messages` 映射为 `'anthropic'`、`google-gemini` 映射为 `'google'`。跨厂商 `file_id` 引用以 `foreign_file_id` 拒绝，让路由跳过到兼容候选而非在上游遭遇 `404`。
- **文档引用配置**仅在 Anthropic 线上保留；带该配置的文档在其他线上以 `document_citations` 拒绝，包括工具结果和嵌套内容文档，避免静默关闭引用。
- **Gemini 工具结果顺序**：其原生响应对象位于纯媒体 parts 之前，媒体之后带文本的结果以 `tool_result_order` 拒绝，避免重排；嵌套内容文档遵循同一规则。
- **输出模态请求控制**：`CanonicalRequest.outputModalities` 与 `audioOutput` 桥接 OpenAI Chat 的 `modalities`/`audio` 与 Gemini 的 `generationConfig.responseModalities`/`speechConfig`。
- **跨协议图片输出**：Gemini `inlineData` 图片输出与 Responses `image_generation_call`（包含 SSE 开帧 `status: 'in_progress'`、`result: null` 的过渡帧）在缓冲与流式两条路径上双向桥接。
- **原生链多模态投影**：`native-chain/visible.ts` 中的 `PROJECTION_MODEL` 声明完整的线型可表达模态与兼容解锁，确保跨协议可见投影不会在已解锁的多模态轮次误触发 fail-closed 重基线。
- **可恢复线型畸形归一化而非直接 `400`**：多行 RFC 2045 data URL、带参数 MIME（对严格上游剥离为裸 IANA token）、裸 base64 `file_data`、裸字符串 `image_url`、UTF-8 文本类文档映射为 Anthropic `source.type: "text"`、Responses `detail: "original"` 在便携 Chat 上降级为 `"high"`、以及 Gemini camelCase/snake_case 字段。
- **流式内存安全（ADR-0055）**：`createEventAccumulator` 将 base64 媒体负载、转写文本与文档上下文统一计入 `ACCUMULATE_MAX_CHARS`。
- **System One 边界**：原生 `systemone` 直通保持原样；转换为 chat 的 `state` 保持无损 JSON 序列化，不做猜测性媒体嗅探。

## §4 虚拟模型包络

`providers/virtual-meta.ts` 在全部五种输入模态（`text`、`image`、`audio`、`video`、`pdf`）与全部三种输出模态（`text`、`image`、`audio`）上计算完整交集。
