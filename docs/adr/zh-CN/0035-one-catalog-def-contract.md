# ADR-0035 — 所有模型服务插件共用一份 catalog-def 契约

- 状态：已接受（已实现）
- 日期：2026-11-21

## 背景

模型服务插件（`-models` 半边，见 ADR-0017）替网关回答一个问题：*这个厂商模型是什么？* 答案是一份 models.dev 形状的模型 def，写进 `<ocrHome>/providers.json`，网关再拿它做路由、能力徽章、effort 档位和console 目录。过去每个插件各自手写这份 def，各自一个 `xxxCatalogToDef`。

两个插件，两份答案，其中一份是错的：

- `workbuddy-models` 把厂商自己的 effort 表如实映射成 `reasoningOptions`，并且**写下了文档解释为什么无档位的 `toggle` 不安全**。
- `qoder-models` 却给**每一个**思考模型都写 `reasoningOptions: [{type:'toggle'}]`，注释里的理由是「目录不发布档位表，网关绝不能声称一个没有证据的档位梯度」。

那条注释是错的。qoder 的目录行一直带着这张表：

```json
"thinking_config": {
  "disabled": {},
  "enabled": { "efforts": { "high": {"is_default": true}, "low": {}, "max": {} },
               "is_default": true }
}
```

插件把这个字段丢掉了，改写成 toggle，而 toggle **比什么都不写更糟**。`effortLadderFor`（`backend/src/providers/boot-direct.ts`）把无档位的 toggle 解析成 `[]`，`matchEffortToSupport`（`backend/src/types/router.ts`）返回 `candidates[0] ?? 'none'` —— 于是**每一个**请求档位都被压成 `none`。客户端向 GLM-5.4 要 `high`，静默拿到的是最浅的那一档。

而在厂商禁止关闭思考的模型上（`thinking_config` 有 `enabled` 块、没有 `disabled` 块），`none` 不只是「最便宜」，而是**被拒绝**：HTTP 400，上游错误码 `1210`（`该模型始终思考，不支持关闭思考；请使用 low、high 或 max`）。

这个故障在设计上就是静默的：容忍 `none` 的模型不报任何错，只是深度错了、账单错了；只有拒绝 `none` 的模型才吐 400。网关自身无法察觉，因为它是被告知「这个模型没有显式档位控制」的，而它针对这个说法的一切行为都是正确的。

还有一个次要缺陷同源：控制台的「测试」按钮曾硬编码 `isReasoning: false` 构造请求体，完全无视模型定义 —— 所以探测路径与推理路径发送了不同的请求，探测报 400 而上游推理其实是通的。

## 决定

**1. 只有一个映射器，任何插件都不得手写 def。** `backend/src/plugins/catalog-def.ts` 的 `toOcrDef` 把规范化的 `VendorCapabilities` 转成拉取引擎写入的 def。插件只负责把厂商词汇翻译成 `VendorCapabilities`，仅此而已。某个插件想另搞一套，就必须改这份契约 —— 而所有其他插件和共享测试套件都在那里看着。

**2. 只有档位表才算「声明了档位」。** `{type:'effort',values}` 只能来自厂商声明的表（或单个钉死的档位，写成单值表）。裸 `{type:'toggle'}` **只**在厂商明确声明「只有开/关、没有档位」时才发出 —— 那是它唯一为真的场景。厂商禁止关闭思考的模型标记为 `disableable: false`，映射器会从它的档位表中剔除 `none`，路由器因此永远不可能请求它。这个剔除是绝对的：即使厂商给出自相矛盾的表（唯一档位就是 `none`），也只写布尔值（不写档位表），绝不回退到把被剔除的 `none` 重新发布出去 —— 那样的回退会重新打开本规则要防的那个拒答。这个事实还会以 `reasoningDisableable: false` 随 def 传递：启动梯度（`effortLadderFor`）与每一处路由解析（`modelSupportsEfforts`、编排器钳制、System One 决策钉档）都会从解析出的档位集中剔除 `none` —— 裸 reasoning 布尔值会展开成包含 `none` 的完整梯度，若不携带该事实，无表的始终思考模型仍会被提供「关闭思考」并重演拒答。当这类模型必须服务一个已钉死的选定、而请求档位低于其声明下限时，服务档位落在它声明的最低档（`matchEffortToSupport` 第三个参数），绝不是厂商拒收的 `none` —— 只有这个事实才允许向下应答。路由除外：在路由里够不到的请求是跳过该候选，因为选模型不等于承诺服务某个模型。厂商说「它会思考」但没发布表时，只写布尔值：不编造梯度，也不写一个会抹掉客户端档位的 toggle。

**3. 绝不发明。** `tool_call`、`temperature`、`structured_output`、`limit.input`、`cost` 除非厂商声明过，否则一律省略。写错的 `true` 会让网关发送上游拒收的参数；写错的 `false` 会隐藏模型真实拥有的能力。`undefined` 表示「未声明」，那就保持未声明。

**3a. 声明了但为空的 `reasoning_options` 不等于「什么都没声明」。** `reasoning: true` 时 models.dev 强制要求 `reasoning_options`，而**空数组**是一个真实声明：「始终思考、调用方没有任何档位控制」（现网 971 行，MiniMax M2 在列）。把 `[]` 折成 `undefined` 与 qoder 的 toggle 错误同类：旧的布尔展开会随后公告完整七档，每个请求都被「降级」到模型从未声明的档位，且向拒绝 `none` 的模型发送 `none`。因此 `effortLadderFor` 把声明为 `[]` 的行解析成 `[]`（无档位控制），而真正缺字段的行仍走文档化的布尔展开。这个区分住在 normalizer 里：`Array.isArray(reasoning_options)` 原样保留，`[]` 也保留。

**3b. 在没有插件声明时，开/关事实由目录声明推导。** models.dev 在两种形状下声明「可关」：**单独的** `toggle` 行（旁边没有档位表），或含 `none` 的档位表。始终思考只有**一种**形状：档位表不含 `none`、且无 `toggle`（表旁的 `budget` 不能推翻它——2,873 行：OpenAI `gpt-5` / `gpt-6-astra`、Gemini 3.x）。`catalogDisableable` 读取该事实，`buildDirectPool` 像处理插件声明的 `reasoningDisableable: false` 一样把它挂到注册项上，于是每一处解析都执行剔除。档位表旁的 `toggle` 是目录表达「关闭是独立控制」的方式：解析器据此补回 `none` 档，让客户端的显式关闭真正到达线上（580 行，含 `claude-opus-5`）。

`budget_tokens` 的 `min` **只在没有档位表可判时**才决定开/关：那里 `min` 是窗口下界，`min > 0` 表示零预算越界、模型**始终思考**（Anthropic claude 的原生形状、Gemini 2.5 Pro `min: 128`）；`min` 缺省或 ≤ 0 表示零合法、可关（Gemini 2.5 Flash `min: 0`、阿里 `toggle + budget`）。但 `min` **与档位表并存**时是某个中继的「思考开启下限」，不是开/关事实——把它读成「始终思考」，会在 `effort:[low..max] + budget_min:1024` 的 162 行（claude-opus 中继）上把真实的关闭请求抬到 `low`，一次静默的**能力丢失**。所以那由表的形状决定，忽略 `min`。

**3c. `budget_tokens` 行是一种控制，映射到梯度上。** models.dev 发布了一批**以 token 窗口为原生推理控制**、没有档位表的模型——Gemini 2.5（Pro `{min:128,max:32768}`；Flash `[{toggle},{budget,min:0,max:24576}]`）、Anthropic `claude-haiku`（`budget`）、许多阿里行。用户在那里确实能控制深度，所以窗口映射到梯度，且梯度在**硬边界**内侧：
- `max` 对**所有形状**都是硬约束——预算估计超过上限的档位会被上游拒绝（`{max:63999}` 中继上的 `max` 65536），所以即使表与 budget 并存也会被裁掉；
- 对**只有 budget** 的行，`min > 0` 也是硬约束——零越界，所以禁止 `none`，且每个档位的预算必须 ≥ `min`（否则 `none` 请求会钳到 `minimal`=512，在 `min:1024` 下被拒；实测 135 行）；
- 对**表 + budget** 的行，**表**才是 `none`（把关闭写成一个档位）与可提供档位的权威，所以 `min` **不会**裁掉表声明的 `none`；低于 `min` 的档位仍是合法请求（适配器把预算抬到下限；估计值只是抽象，不是字段值）。

`none` 只在有 `toggle` 或表声明时才不受正 `min` 限制，因为「关闭」是一个 DISABLED 块、不是一个小预算。档位请求于是变成原生预算线上的具体 `thinkingBudget` / `thinking.budget_tokens`。存活的每个档位都是模型接受的预算，绝不发明。（前三版都是错的，抓出它们的现网审计正是这条规则存在的原因：一版把 budget 行解析成 `[]` 丢掉了真实控制；下一版漏了 `min` 下限，在 135 行上会让 `none` 请求发出低于下限的预算；再下一版在表+budget 行上过度裁剪了表自己声明的 `none`。）

**3c-bis. 低于厂商下限的 `max_thinking_tokens` 被抬高，而不是原样转发。** 同一条「低于下限的预算 = HTTP 400」也约束客户端自带的预算通道，而不只是梯度：无论来源，Anthropic 一律拒绝 `thinking.budget_tokens < 1024`。因此 `canonicalToAnthropicPayload` 对**显式预算**同样施加 `Math.max(1024, budget)`——客户端传 `max_thinking_tokens: 500` 会被服务成 `1024`，而不是换来一个 400。（该通道早于 models.dev 这项工作存在；记在这里是因为它属于同一类失败、同一个修法：绝不下发厂商会拒绝的预算。）

**3d. 一个模型只有一个 `type`——就是 models.dev 的那个枚举，字段名也叫 `type`。** embedding 或 ASR 行会声明 `output: ['text']`，所以只按模态过滤会把它们放进文本线。目录因此保留 models.dev 自己的字段 `type`（枚举 `CatalogModelType`，逐字复刻 `ModelTypeV2Values`：`chat, image, video, embedding, reranking, decision, transcription, speech, realtime, extraction, audio`），`buildDirectPool` 通过 `isTextModelType()` 读取。只有 `chat`、或该字段**文档化的默认值**（缺省）才进入文本路由池。**未知 type 同样被排除**（`unknown_model_type`）：源漂移或 models.dev 未来新增的 type 绝不能静默进入文本池。

**刻意的单一词汇**：上游拼写、落盘字段、控制台都叫 `type`（`modelsDevBlock` 目前**不**发布该字段——它只发布推理/模态/价格那组能力位；需要 type 的消费方读目录记录）。真正双用途的模型（如既能输出文本的 Gemini `*-image`）通过**覆盖**（`OverrideEntry.type = 'chat'`）显式 opt-in——这是准入唯一的编辑面——绝不由推断准入。

控制台的模型列表会显示这一点：`type` 筛选器只列出**实际存在的**类型（绝不出现枚举里没有的死选项），非 chat 的行带一个 `type` 徽章，解释它为什么不进路由池。`/api/admin/opencode/models` 服务的是目录聚合（`type` 就住在这里），并支持 `?type=`。

models.dev 从不把「一个模型」建模成多类型，所以 `type` 保持**单值**。v2 schema 中 `ModelV2.type` 是**必填的单值** `ModelTypeV2`（`packages/core/src/schema-v2.ts`），而该文件里唯一的 `types: z.array(ModelTypeV2)` 属于 `ProviderIndexEntryV2`——那是 **provider 级别**「本站有哪些种类」的覆盖摘要（与 `model_count`、`types` 并列），不是模型级能力集合。多能力由每个模型的 `modalities` 与 `capabilities` 表达；因此准入只按单一 type 判定，该字段**不改成数组**（否则会把 provider 覆盖与模型身份混为一谈；而且多值集合无法在不需要脆弱顺序约定的前提下回答「**主用途**是不是 chat」）。这个区分很实际：当前 9,793 个模型的快照里，219 个非 `chat` 行声明了 `output: ['text']`，但其中 146 个是 embedding/transcription/realtime/reranking——按模态准入会把聊天流量路由到编码器与 ASR 模型。

**3e. 模型没声明的档位绝不能到达它的线上。** 官方 API 会拒绝模型自身表里缺失的档位：OpenAI 对 `gpt-5` / `gpt-6-astra`（表止于 `minimal`）设置 `reasoning_effort: 'none'` 会返回 HTTP 400；Gemini 3.x+ 禁止关闭思考（`thinkingBudget: 0` → 400）。因此对一个声明表不含 `none` 的模型发 `none` 请求，被解析为「什么都不发」—— 请求不带 effort 字段、由厂商默认值接管，按「服务了空档、已降级」上报（2,873 行）。这与解析器另外严格区分的三种邻近情形不同：

| 声明的支持集 | `none` 请求解析为 | 原因 |
| --- | --- | --- |
| 含 `none` | `none` | 关闭是真实档位 |
| 不含 `none` 且非始终思考 | 省略该字段 | `none` 会 400（OpenAI/Gemini） |
| 不含 `none` 且 `reasoningDisableable: false` | 其最低声明档 | ADR-0035：必须钳到档位，绝不省略 —— 模型必须思考 |
| `[]`（无档位控制） | 省略该字段 | 该档位从来不是它能兑现的控制 |

未声明（`undefined`，旧的「内部自行处理 effort」情形）仍保留文档化的钳到 `none` 行为。

**3g. 不读 `reasoning_effort` 的上游，靠**声明**变成可控，而不是靠猜。** 通用 `openai-chat` 是一份契约，但兼容长尾各用各的拼写：DeepSeek 用 `thinking.type` / `enable_thinking`，Qwen 用 `enable_thinking`，还有若干用裸布尔。把 OpenAI 的 `reasoning_effort` 发过去，要么被忽略（客户端以为设了档其实没有），要么 400。因此 def 携带两个**按模型**的逃生口，启动时读取、在出站 body 上生效：

| def 字段 | 作用 |
| --- | --- |
| `compatibility.reasoningField` | 宿主**真正读取**的请求字段。chat 执行器把 `reasoning_effort` 翻译过去——布尔族（`enable_thinking`、`thinking.enabled`）把 `none` 映射为 `false`、其余真实档位映射为 `true`；开关状态枚举 `thinking.type`（DeepSeek、Kimi）把 `none` 映射为 `'disabled'`、其余真实档位映射为 `'enabled'`（它不接受档位原值）；其他路径（`reasoning.effort` 等）得到档位原值，带点号时写成嵌套对象。此时**不再**发送 `reasoning_effort`。 |
| `compatibility.suppressReasoningEffort` | 对拒绝该字段的宿主直接去掉它（请求照常，由宿主默认值接管）。 |
| `body` | 额外请求体字段，**最后**合并，操作者可覆盖 wire 产出的任何字段。 |

这些挂在 **`ModelRegistration`**（而非 `ProviderConfig`）上，因为控制台把它们写在**模型** def 上（`bodyToModelDef`）；从 provider 节点读就是本规则修复的「只写不读」死字段 bug。没有声明时 wire 与既有行为逐字节相同，因此现有定义不受影响。

**3f. 两种发布表示，其中一种刻意更宽。** 网关把 effort 事实发布两次，二者**刻意不逐字节相同**：

| 表示 | 形状 | 谁读它 |
| --- | --- | --- |
| models.dev 块（`/v1/catalog.json`、`/v1/models` 的 `metadata`） | 源里的 `reasoning_options`，原样 | 通用 models.dev / OpenAI 兼容消费方 |
| 内部梯度（`supportedEfforts`、路由） | 网关的七级 `EFFORT_LADDER` | 路由器、`X-OCR-Thinking-*`、网关插件 `catalog()` |

内部梯度在**恰好两类**形状上严格更宽，因为 models.dev 没有字段能表达：

- **裸 `toggle`**——块说「可关」（toggle），但梯度是 `[]`（无档位）。两者都同意"可关"，`none` 仍会被服务；
- **`min` 缺省或为 0 的 budget**——块读作一个没有 `none` 的预算窗口，但路由读 `min`、会服务 `none`（零合法）。

其余所有形状在「是否提供关闭」上一致（对 7,797 条现网行验证过）。这个分歧被 `backend/tests/opencode/catalog-block-parity.test.ts` 钉住，因此它无法悄悄扩大：将来若出现第三类分歧，或两种表示本该一致却不一致，该测试即失败。

**4. `attachment` 与 `modalities.input` 是同一事实，模态词汇表就是 models.dev 的全集。** 输入为 `text | image | audio | video | pdf`，输出为 `text | image | audio`。`attachment` 专门是**视觉**布尔值，所以一个只支持 pdf 的行会声明 `modalities` 但不带 `attachment`。纯文本行两个块都不声明 —— 复述「文本可用」不是能力声明。

**5. OCR 尚无法表达的厂商词汇，原样保留在 `vendor` 下。** 路由永不读取它；它的存在是为了将来提升某个字段时不必重新拉取全部模型。

**6. 声明的表由网关自己的梯度重新排序，绝不沿用厂商的键顺序。** 厂商把 `efforts` 发布成**无序对象**（`{"high":…,"low":…,"max":…}`），键顺序没有含义。映射器在发出前按 `EFFORT_LADDER` 排序，因为控制台会逐字渲染这个列表，而从一个任意顺序的列表里读出的 `defaultEffort` 会显得坐在梯度的错误一端。`normalizeEfforts` 同时会丢掉网关梯度叫不出名字的档位，而不是把无法路由的字符串漏进 `supportedReasoningEfforts`。

## 谁在读这份 def

契约只有让字段真正到达消费方才算数。映射器发出的字段，目前的消费方：

| Def 字段 | 消费方 |
| --- | --- |
| `reasoningOptions` | `effortLadderFor`（`providers/boot-direct.ts`）→ `matchEffortToSupport`（`types/router.ts`）→ 线上 effort 参数 |
| `defaultEffort` | 分层/入口的 effort 默认值、控制台预选档位 |
| `attachment` | 控制台能力徽章（`routes/console.ts`）、`providers/virtual-meta.ts` |
| `modalities.input` | 客户端 agent 分配（`cli/clients/model-meta.ts`） |
| `limit` / `cost` | 上下文余量与控制台能力视图（`providers/virtual-meta.ts`）；`cost` 还派生 `pricing` 与缓存支持提示（`providers/boot-direct.ts`）。价格绝不决定梯队归属 |
| `disabled` | 路由池剔除 |

模态词汇表**刻意宽于它现有的消费方**：`audio`、`video`、`pdf` **目前没有消费方**（`model-meta.ts` 只检查 `image`）。契约允许承载它们，是为了将来某个插件声明时这个事实能被记录下来而不是丢掉；但声明它们**并不**换来准入控制。不要把词汇表的存在读成「该能力已被处理」的承诺。

## 后果

- 规则钉在 `backend/tests/plugins/catalog-def-contract.test.ts`，每条规则一个 `describe`，针对共享映射器跑一次，而不是每个插件各实现一遍。
- `qoder-models` 不再向拒绝 `none` 的模型发送 `reasoning_effort: 'none'`，400/1210 从源头消失。它的 `1210` 回放（`provider.ts` 里的 `effortClampTarget` / `clampThinkingOn`）降级为安全网：用于未映射的模型，或上游开始拒绝我们以为它接受的档位；它不再是主防线。两个调用方共用同一份实现：流式循环与控制台探测。探测从模型的**真实** def 构造请求体（由 provider def 推导 `capabilities.reasoning`，而非硬编码 `isReasoning: false`），所以「测试」跑的就是路由器跑的那条线 —— 探测绿说明推理路径是绿的，探测红是真实拒绝而不是探测专属的假象。
- 请求的档位重新真正到达线上：客户端要 `high` 就得到 `high`，控制台显示厂商的真实表。
- 将来的插件无法再悄悄重新引入这个缺陷：它没有 def 可写。
- `qoder-models` 的 `auto` / `fast` 行发布 `is_reasoning: true` 但 `thinking_config: null` —— 它们是不声明任何档位的路由别名。它们携带布尔值、不写 `reasoningOptions`，这是诚实的答案，也是文档化的布尔展开，而不是 toggle。
- models.dev 来源受**同一份**契约约束（`3a`–`3e`）：始终思考行不公告任何档位；不含 `none` 的表绝不接收 `none` 请求；表旁的 `toggle` 补回 `none` 档；budget 行把窗口映射到梯度（既不发明档位，也不丢弃真实控制）；非 `chat` 的 `type` 绝不进入文本池。

## 修订 —— models.dev 来源同样是一份声明（2026-12-01）

原契约守住了**插件**路径（`toOcrDef`），但启动梯度（`effortLadderFor`）把 models.dev 行的声明当作建议。对照现网 `api.json`（7,797 条 reasoning 行）实测，这些声明曾被误读，另有一个字段被丢弃：

| models.dev 声明 | 行数 | 旧解析 | 现状 |
| --- | --- | --- | --- |
| `reasoning_options: []`（始终思考） | 971 | 完整七档梯度 | `[]`（无控制） |
| 不含 `none` 的档位表（模型拒绝 `none`） | 2873 | `none` 原样下发 | `none` 请求 ⇒ 省略字段 |
| 表旁带 `toggle`（关闭是独立开关） | 580 | `none` 丢失 | `none` 补回 |
| 档位表 + budget `min: 1024`（中继，其实**可关**） | 162 | `min>0` 被读成始终思考，关闭被抬到 `low` | 忽略 `min`；关闭被尊重 |
| 只有 `budget_tokens` / `toggle+budget`（原生推理窗口） | 336 | 编造七档梯度 | 窗口映射到梯度（`max` 封顶、`min` 决定是否可关） |
| `text` 输出行上的 `type: embedding \| speech \| …` | 415 | 进入文本池 | 排除 |

`catalogDisableable` 是推导出的开/关事实的唯一读取点（取自**表形状**；仅当没有表时才读 `budget.min`）；`effortLadderFor` 与 `buildDirectPool` 都从它取值，使启动梯度与注册项不会互相矛盾；前端镜像（`frontend/src/lib/effort.ts`）重复同一套规则，使编辑对话框只提供路由真会服务的档位。

## 被否决的方案

- **各插件各写映射器，配一份共享文档。** 那正是此前的状况；文档没能阻止漂移，因为这种漂移在账单或某个 400 暴露之前是不可见的。
- **让插件在运行时从 backend 导入映射器，只导入类型。** 插件是自包含打包的（`pack.ts` 会内联相对导入），所以相对路径的运行时导入是可行的 —— 但插件不能随便伸手进 backend 的任意模块。`catalog-def.ts` 刻意做到除了它必须与之保持一致的 `EFFORT_LADDER` 常量之外，没有任何依赖。
- **靠探测厂商来推断档位梯度。** 现网实测否决了它：`reasoning_content` 的长度**不是**档位信号 —— GLM-5.4 在 low/high/max 三个档位下给出的推理内容长度完全相同（1147 字符）。厂商声明的表才是真相，猜测不是。