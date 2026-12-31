# ADR-0064 — 能力感知路由、会话能力锁与优雅媒体兜底

- 状态：已接受（已实现）
- 日期：2026-12-25
- 相关：ADR-0001（路由流水线）、ADR-0002（会话与钉扎驱逐）、ADR-0003（模型寻址与梯队成员）、ADR-0011（经验表与 `@ocr-*` 指令）、ADR-0014（入口模式自治）、ADR-0035（单一目录定义契约）、ADR-0054（不可表示形状作为已测试决策）、ADR-0063（模型门控多模态协议）

## 背景

在 ADR-0063 将 `Wire × Model` 双轴门禁引入 `executeCandidatePool` 之后，梯队选模、出生钉扎、会话钉扎驱逐、思考档位选模、轮询游标以及虚拟模型能力包络依然对模型能力盲视。在混池场景（纯文本模型与视觉/音频/PDF/工具模型共池）下仍存在两类生产缺陷：

1. **首轮错钉**：带媒体请求可能被路由并出生钉扎在纯文本模型上，且插件 wire 会绕过 `dial-wire.ts` 协议扫描；
2. **中途不兼容**：纯文本会话后续轮次插入图片/音频/视频/PDF 时，由于 `Session-Pin Eviction` 只检查 `config` 和 `health`，会继续钉在旧纯文本模型上。

## 决策

### 1. 池前模型能力门禁与单候选线型门禁分离

由单一纯函数模块 `backend/src/router/capability-match.ts` 统一提取请求能力需求（`extractRequestCapabilities`）与评估模型（`evaluateModelCapability`、`filterCapableModels`），覆盖 8 个能力原子：

- 输入模态：`input:image`、`input:audio`、`input:video`、`input:pdf`
- 输出模态：`output:image`、`output:audio`
- 结构化轴：`tool_call`、`structured_output`

该门禁**与 wire 无关**，在选池、思考档位匹配、出生钉扎、会话驱逐、级联探测、组合与执行池内统一生效，核心 wire 与插件 wire 一视同仁。协议特有约束（来源形式、缓存断点、签名、Gemini 3+ `functionResponse.parts`）继续由 `Wire × Model` 门禁（`ir/capabilities.ts`、`providers/dial-wire.ts`）负责。

### 2. 三态语义与 ADR-0054 §4 兼容

遵循 ADR-0035，所有能力判定均为三态：

- `supported`：明确声明支持（优先进入 `primaryPool`）
- `unknown`：未声明（仅在无 `supported` 候选时兜底；绝不误驱逐既有会话钉扎）
- `unsupported`：明确不支持（硬排除并记录于 `structuralSkips`，不计入失败或熔断）

`tool_result` 内的非文本块不作为硬排除条件（遵循 ADR-0054 §4：纯文本工具槽位会就地降级为 `[<kind> omitted]`），仅在 `toolResultModalities` 中作为软排序偏好。

### 3. 会话能力锁与压缩重置

`ConversationSession.requiredCapabilities?: CapabilityAtom[]` 与 `maxTier` 对称：

- 仅在请求被实际服务后写入，且只锁定**真实被满足**的能力（被 `400` 拒绝的请求或经占位符降级的媒体能力绝不污染会话状态；轮后回写会自动剔除已降级的媒体原子）；
- 选池、Leader 选择、SWRR 游标指纹、`findCapableModelsAcrossTiers` 与会话钉扎驱逐使用 `effectiveCaps`（`turnCaps ∪ priorEpochCaps`，仅作用于有状态的非 combo、非 explicitModel 池请求）；`executeCandidatePool` 执行准入仅校验 `turnCaps`（当前轮次自身需求），避免历史纪元能力锁在无媒体纯文本续轮或视觉模型离线时造成 400 死锁；
- 在同一内容纪元内经历健康/配置驱逐或升档时继续保留，防止多模态会话误回落至纯文本模型；
- **客户端压缩 / 新内容纪元（`isCapabilityEpochReset === true`）时重置**，在 `smart`、全局 `cost`/`quality` 与 `forceTier` 有状态池会话上对称生效，让压缩后已无媒体的对话自然回到低价纯文本模型。
- 重置仅在轮次成功后提交其能力锁、纪元前缀及延迟的棘轮重置状态；失败的压缩请求在重试时仍具备重置资格。已完成的重置会推进会话 revision，防止旧纪元的并发在途轮次在结束后把过期的能力需求写回。

### 4. 中途能力不兼容确认（`@ocr-switch`）

由 `routing.capabilityPinSwitch`（`'confirm' | 'auto'`，默认 `'confirm'`，schema v23）控制：

- **`confirm`（默认）**：当前绑定模型不支持新增能力且允许池内存在匹配模型时，返回 HTTP `400`（`capability_switch_required`），列出可用候选并提示携带 `<prefix>switch`（默认 `@ocr-switch`）重发以迁移会话绑定并保护提示缓存；重发后指令被抹除，执行 `repin: 'capability'` 并锁定 `requiredCapabilities`。对 `smart`（`ratchet`）、全局 `cost`/`quality`（`modePinnedTurn`）以及同层 `forceTier` 有状态会话绑定均对称生效（`forceTier` 下仅放行 `@ocr-switch`，不放行 tier/effort 覆写指令）。
- **`auto`**：直接自动迁移并记录 `repin: 'capability'`。
- 无人值守的 Agent 续轮（`isPrimary === false`）在 `confirm` 下也自动迁移，避免工具循环卡死。
- 当允许池内完全无可用匹配模型时，不返回 `capability_switch_required`，改由媒体兜底策略处理。

### 5. 跨梯队升档边界

对允许跨层的 `auto` 路由（`tierCrossPolicy === 'allow_escalate'`），`findCapableModelsAcrossTiers` **严格向上搜索**（`lite → plus → pro → ultra`），受 `cost` 上限（`COST_MODE_TIER_CEILING`，`costEscalation: 'never'` 禁止跨层）、`routing.auto.allowedTiers` 与密钥 `modelAccess` 约束。显式 `forceTier`、`combo`、`explicitModel`、`same_tier_only` 永不越界。

### 6. 高可用媒体占位符兜底

由 `routing.capabilityMediaFallback`（`'placeholder' | 'history_only' | 'refuse'`，默认 `'placeholder'`，schema v23）控制，仅当允许池内完全无可用模型且全部跳过均为纯媒体不匹配时触发：

- **`placeholder`（默认）**：仅在上行副本将不支持的媒体替换为诚实占位符（如 `[image omitted: ...; do not fabricate its contents]`），保留 `cache` 断点与 `file.source.kind === 'content'` 内的文本/上下文，剥离不支持的输出模态，不改写原始 IR 与快照。
- **`history_only`**：仅降级历史轮次旧媒体以救活会话，当前轮次主媒体返回 `400`。
- **`refuse`**：始终返回 `400`。

所有降级均计入 `trace.request.degradedMediaParts` / `degradedMediaKinds`、会话聚合、`TraceRow` 徽章与 `X-OCR-Degraded-Media` 响应头，且在**缓冲 HTTP 响应头**（`buildChatOcrHeaders`）与**流式 SSE 路由响应头**（`StreamRoutingFacts` → `buildChatOcrRoutingHeaders`，尾部 `ocr-summary` 自动去重）中保持一致。非媒体硬能力（`tool_call`、`structured_output`）与非媒体线型拒绝永不降级。5A 轻模型探测强制设置 `disableMediaFallback: true`，确保 5B 升档有机会命中真正支持多模态的模型；可降级候选按单候选独立收集（`mediaSkipCandidates`），单个成员的非媒体拒绝不会连坐阻塞其他可降级成员；Pass 1 末位强制放行判断基于 `passList.length - 1`（而非未过滤的 `candidateList.length - 1`）；降级服务成功后会将自身从 `structuralSkips` 中移除。

确认切换前需验证目标协议能承载完整请求。若当前梯队因协议限制无法接收请求，在媒体降级前继续搜索获准的更高梯队，遵守成本上限、梯队和模型访问限制。占位符不得移除文档引用配置或改变嵌套文档的缓存边界。

### 7. SWRR 游标隔离

`WeightedRoundRobin` 游标键在按能力筛选时追加 `:cap=<fingerprint>`（`providers/registry.ts`），纯文本流量与多模态流量交替时互不重置轮转计数。

### 8. `virtual-meta.ts` 按权限收敛的并集包络

池前能力路由就绪后，`virtual-meta.ts` 对 `inputModalities`、`outputModalities`、`imageInput`、`toolCall`、`structuredOutput` 改为发布可访问成员的**并集**（在 `/v1/models` 与 `/v1/catalog.json` 中按 `modelAccess` 过滤成员，且 `auto` 行额外受 `routing.auto.allowedTiers ∪ {'plus'}` 收敛）。`temperature` 保持交集保守策略（要求每个成员都显式声明支持），`contextWindow` 按 ADR-0041 保持声明值/最小值，`maxTokens` 保持安全最小值；价格与展示名跟随首个成员的身份。每个成员的事实通过共享解析器按注册项优先、目录回退解析（客户端元数据、`/v1/models`、`/v1/catalog.json` 与网关能力共用）：显式的正注册限额、模态、工具/结构化输出/温度标志与价格优先于目录值，显式注册输入会压制目录 `attachment`。这些包络与网关投影用直播 combo 解析（有 `resolveCombo` 时）取代固定配置成员列表；已死/禁用/空的 combo 被省略并拒绝，空 tier 别名只保留声明的档位窗口而不声称推理，非空别名或 combo 保留宽松的全级别阶梯（网关逐请求钳制），推理事实使用共享解析器且 catalog `reasoning:false` 具有权威性、始终思考的注册项会从目录选项中剔除 `none`/toggle，展示名/价格跟随首个直播成员。

### 8b. 判官全媒体标记、本地投影仪视觉能力与控制台开关

- `router/judge-input.ts` 输出 `[image attached]`、`[audio attached]`、`[video attached]`、`[file attached]` 标记（含嵌套 `file.source.kind === 'content'`），并将当前轮媒体标记纳入 `cacheIdentity`。
- `local/local-provider.ts` 在已安装本地模型自带 `projector` 伴随文件时声明 `modalities: { input: ['text', 'image'], output: ['text'] }`，其余本地模型保持 `unknown`。
- 控制台 `SettingsPage.tsx` 与 8 国语言包同步暴露 `capabilityPinSwitch`、`capabilityMediaFallback` 与 `@ocr-switch` 速查条目。

### 9. 配置 Schema v22 → v23

`backend/src/config/migrations/v22-to-v23.ts` 为恒等迁移，在 `SECTION_MOVES_V23` 中新增 `routing.capabilityPinSwitch` 与 `routing.capabilityMediaFallback`。

## 验证

- `backend/tests/router/capability-match.test.ts`
- `backend/tests/pipeline/capability-routing.test.ts`
- `frontend/src/lib/reason.test.ts`
