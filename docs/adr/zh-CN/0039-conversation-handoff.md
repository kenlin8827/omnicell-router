# ADR-0039: 对话交接——消息树、列表/树双视图、pi/omp/opencode/claude/codex/gemini-cli/qwen-code 迁移

## 状态

已实现——2026-12-02（2026-12-30 修订：新增 `claude`、`codex`、`gemini-cli` 与 `qwen-code` 目标，均已对真实安装验证；
交接目标名称现统一对应客户端元数据标签——`Pi`、`OMP`、`OpenCode`、`Claude Code`、`Codex`、`Gemini CLI`、`Qwen Code`）。

管辖：`backend/src/snapshot/tree.ts`（消息树派生）、
`backend/src/snapshot/handoff/{transcript,compress,summarize,jsonl-writer,claude-writer,codex-writer,gemini-writer,qwen-writer,opencode-writer,index}.ts`（新增）、
`backend/src/server.ts`（`/snapshot/tree`、`/handoff/preview`、`/handoff/export`、`/handoff`）、
`frontend/src/components/SessionMessageView.tsx` + `pages/SessionsPage.tsx`（消息级列表/树读取与迁移卡片）、
以及 `SessionManager.serializeMessage` 转为 public（共享同一套规范化）。

依赖 ADR-0038（快照平面）与 ADR-0024（轮次词汇）。

## 背景

ADR-0038 给了网关可重放的转录。两个问题仍未解决：

1. **消息链完整吗？是树吗？** 快照按**请求**存一条记录，每条带着该请求携带的完整历史。
   内容上完整（system 提示、工具定义、推理签名、工具调用/结果、多媒体），但它是
   一串「已完成的prefix」——没有 `parentId`，`turnIndex` 是线性序号。用户分叉出分支时
   （各支持的客户端都支持），这段对话会被压平进同一个文件，也就是**错误**的转录。
2. **能否把对话搬进用户真正在用的客户端？** 在控制台里读转录，与在某个支持的客户端
   里继续它，是两件事。各客户端的存储互不相同，其中一个根本没有可写的会话文件。

实测事实（2026-12-02，Windows；`claude`、`codex`、`gemini-cli` 与 `qwen-code` 为 2026-12-30 新增）：

| 客户端 | 存储 | 读回 |
|---|---|---|
| pi | `~/.pi/agent/sessions/<slug>/<ISO>_<uuid>.jsonl`——由 `id`/`parentId` 连成的 JSONL 树 | `pi --export <file> <out.html>` |
| omp | `~/.omp/agent/sessions/<slug>/<ISO>_<uuid>.jsonl`——同构，多一个 `title` 首行、单串 `model_change` | `omp --export <file>` |
| opencode | 常驻 daemon 持有的 sqlite（`session_v2` / `session_message` / `session_part`）——**没有可写文件** | `opencode session export <id>` / `opencode session import <file.json>` |
| Claude Code | `~/.claude/projects/<slug>/<sessionId>.jsonl`——`parentUuid`→`uuid` 链；slug = 工作目录每个非字母数字字符变一个 `-` | `claude --resume <sessionId>`（2.1.358 实测） |
| Codex CLI | `~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<本地时间戳>-<uuid>.jsonl`——rollout JSONL，仅凭文件即可发现 | `codex exec resume <id>` / `resume --last`（0.166.0 实测） |
| Gemini CLI | `~/.gemini/tmp/<project-slug>/chats/session-<UTC 时间戳>-<shortId>.jsonl`——JSONL 加 `projects.json` / `.project_root` 项目登记 | `gemini --resume <sessionId>`（0.74.1 实测） |
| Qwen Code | `~/.qwen/projects/<slug>/<sessionId>.jsonl`——JSONL，含按 cwd 推导的项目 slug 与 Anthropic 风格内容块 | `qwen --list-sessions` / `qwen --resume <sessionId>`（1.0.0-preview.1 实测） |

## 决策

### 1. 消息树是**派生**的；分叉是分支，不是拼接

`buildMessageTree` 按写序把每条记录当作一个**提交**：

- 一个节点 = 一个规范条目；其 id 是 `parentId \0 SessionManager.serializeMessage(item)`
  的 Merkle `sha16`——**与会话锚点哈希同一套规范形式**（工具调用参数 JSON 归一化、
  缓存断点与易变包装丢弃）。纳入 `parentId` 使重复出现的提示或回答在不同位置保持为
  独立节点，同时切回旧分支仍能重算出相同节点 id 并复用。
- 提交的 INPUT 是该请求携带的历史，OUTPUT 是它产出的内容；输出节点挂到最后一个输入节点上。
- **`extendsPrevious`**：派生把每次提交的输入与最后一条已完成提交的**根到叶拓扑链**做对齐，
  而非严格前缀比对（父节点永远排在子节点之前，不会被客户端重排反转）：客户端合法丢弃
  非重放项（`reasoning`、空 assistant 消息）或在窗口内把推理重排到回答之前（按轮次局部
  记录、不原地修改基准，并通过 `canMatchAhead` 向后校验后续输入确实覆盖被跳过的可重放项，
  避免把已丢弃的可重放项误挂成幽灵祖先；命中节点后也会推进过已消费的非重放后代，再决定
  分叉或撤退点；从旧分支切回续写时，若末端是唯一死端非重放叶链，也经
  `nonReplayableLeafTail` 挂在其后而非制造死端分叉）都不算分叉；丢弃可重放基准项或撤退则标 `extendsPrevious: false` 并记
  `branchDepth`，树长出第二个根/子节点，而不是被拼成一行。

不从提示文本、消息条数或时间戳推断：那是猜测，猜错就渲染出错误的对话
（与 ADR-0024「永不重推轮次边界」同一纪律）。

`SessionManager.serializeMessage` 为此转为 public——用第二套并行规范化会令树与锚点漂移。

### 2. 同一段转录的两种读法——消息级 LIST 与 TREE

`SessionMessageView` 用**同一份 `nodes`** 渲染两种形态：

- **list**——按写序合并的消息流（模型实际看到的顺序）；
- **tree**——按 `parentId` 嵌套，并在某条记录没有延伸上一提交处打分支标记。

两者读同一份载荷，切换不重新拉取，也不可能自相矛盾。它与同页既有的请求级
`flat`/`tree` 切换是**不同轴**——后者按 `turnIndex` 分组 HTTP **交换**，回答
「每个请求花了多少」。两个切换并存，因为它们回答不同问题。

### 3. 交接 = 在目标里新建会话，绝不改我们自己的状态

`migrateSession` 是一条单向管线：快照轮次 → 中立转录 → 各客户端写出器。只写入目标
客户端自己的存储；网关状态与源会话不受影响。

中立转录（`buildHandoffTranscript`）只构建**一次**，以免各目标各自漂移。它采用
pi/omp 的 `content[]` 词汇（`text` / `thinking` / `toolCall` / `image`），因为那是
文件型客户端中最丰富的；opencode 更扁平的结构是它的投影。

### 4. pi / omp：直接写会话文件

二者都没有「导入此转录」的动词（`pi`/`omp` 只有 `--from-claude` / `--from-codex`），
而驱动 TUI 重放对话会消耗真实 token 且无法复现历史工具结果。文件**就是**会话，
写文件正是客户端自己在做的事。两者共用一个写出器主体，按客户端 `profile` 分出：

- omp 在 `session` 之前写一行 `title`；pi 不写；
- pi 的 `model_change` 是 `{provider, modelId}`；omp 是 `{model: "provider/model"}`。

会话落在 `<agentDir>/sessions/<slug>/`，slug 是客户端**自己**的编码——在真实目录树上实测：
`:` 与每个分隔符各变**一个** `-`，外层包 `--`
（`D:\OpenHub\omnicell-router` → `--D--OpenHub-omnicell-router--`）。
编码错了，会话就会落到客户端永远不会去查的目录。

### 4b. JSONL 导出——同一个文件，下载而非归档

`GET /api/admin/sessions/:id/handoff/export?target=pi|omp|claude|codex|gemini-cli|qwen-code&workingDir=…&mode=…&model=…`
渲染出与迁移到该客户端**完全相同**的会话 JSONL，以附件
（`application/x-ndjson`）返回，不向任何客户端目录写文件。每个目标一个渲染器
（`renderJsonlSession`、`renderClaudeSession`、`renderCodexSession`、`renderGeminiSession`、
`renderQwenSession`），两条路径共用，下载文件与迁移文件因此永不漂移；每次渲染都新铸 uuid，
重复下载不会撞名。快照前置门槛**以及模式准备**都是迁移自己的（§8——compact 导出
发起同一次摘要调用），截断的对话不能被导出成一份运营者以为完整的文件。
`workingDir` 只搭乘会话头/记录（pi/omp/claude/codex/qwen-code 为 `cwd`，gemini-cli 为
`projectHash`；文件落在运营者保存处），缺省为网关自己的 cwd。
opencode 没有 JSONL 会话格式，直接拒绝（`session import` 的 JSON 是它的导出形状，
经迁移可达）；目标选 OpenCode 时控制台导出 pi 风味（正典风味）。

### 4c. Claude Code：直接写链式 JSONL（`claude`）

实测于 Claude Code 2.1.358（2026-12-30，Windows）。Claude Code 把会话存为
`~/.claude/projects/<slug>/<sessionId>.jsonl`——每条消息一行 `user` / `assistant`，
由 `parentUuid` → `uuid` 串成链；文件基名**就是**会话 id（`claude --resume
<sessionId>` 据此读取）。`projects` slug 是解析后的工作目录、每个非字母数字字符
替换为一个 `-`（`D:\OpenHub\omnicell-router` → `D--OpenHub-omnicell-router`，
外层**不**包 `--`），已在真实目录上实测。

- 纯文本 user 轮的 `message.content` 是普通字符串；带图片或 `tool_result` 的行是
  Anthropic 块数组（`image` = `{type:'image', source:{type:'base64', media_type,
  data}}`，`tool_result` = `{type:'tool_result', tool_use_id, content, is_error}`）；
- assistant 行携带 Anthropic Message 对象（`text` / `tool_use` / 带签名的
  `thinking` 块、`stop_reason`、全零 `usage`、model = 首个实际服务的模型 ref）；
  `tool_use` 的 input 是解析后的参数对象；
- system 消息在文件里没有逐消息位置（客户端自带自己的 system 提示），所以像
  opencode 写出器一样丢弃；assistant 图片在 Anthropic assistant content 中无位置，
  丢弃；无签名 thinking 不写入（Claude Code 读取时本身也会剥离）；
- 这样写出的文件经恢复后，把 user 文本、图片、tool_use 与 tool_result 全部重放进了
  发往上游的请求（用本地捕获端点实测）。

### 4d. Codex CLI：直接写 rollout JSONL（`codex`）

实测于 codex-cli 0.166.0（2026-12-30，Windows）。Codex 把会话存为
`~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<本地 YYYY-MM-DDTHH-MM-SS>-<uuid>.jsonl`
（目录与时间戳均为**本地时间**，`:` → `-`），`codex exec resume <id>` /
`resume --last` **仅凭 rollout 文件**即可发现——无需 `state_*.sqlite` 的
`threads` 行，也无需 `session_index.jsonl` 条目（已实测）。每行是
`{timestamp, type, payload}`：

- `session_meta` 携带 `{id, timestamp, cwd, originator:'codex-tui', cli_version,
  source:'cli', thread_source:'user', model_provider}`——缺省这些元数据字段会导致
  恢复失败/挂起，且 `model_provider` 决定恢复时选用哪个 provider，因此它从用户
  `<codexHome>/config.toml` 顶层 `model_provider` 读取（默认 `openai`），
  `cli_version` 取自 `codex --version`（取不到时回退到实测常量）。不写
  `base_instructions`——Codex 自带默认提示词；
- `response_item` 行携带模型可见的历史：user 消息（`input_text` / `input_image`
  data URL）、assistant 消息（`output_text`，`phase` 在随后有工具调用时为
  `commentary`，否则 `final_answer`）、`function_call`（`call_id` = 中立调用的 id，
  `arguments` 为 JSON 字符串）、`function_call_output`（`call_id`，`output` 为
  字符串或 `input_text` / `input_image` 块数组），以及作为 `role:'developer'` 消息
  写入的 system 提示；
- `event_msg` 行（`user_message`、`agent_message`）只为 TUI 转录镜像轮次，不影响
  重放；
- thinking 不写入（Codex `reasoning` 需要 provider 自己的加密内容）；assistant 图片
  无表示形式，丢弃；工具结果的错误标记在 Codex 中没有字段，丢弃；
- 这样写出的 rollout 经恢复后，重放了 user 文本、图片、assistant 文本、
  function_call 参数、function_call_output（含图片）以及对话中的 developer 消息
  （用本地捕获端点实测）。

### 4e. Gemini CLI：直接写会话 JSONL 并登记项目（`gemini-cli`）

实测于 @google/gemini-cli 0.74.1（2026-12-30，Windows）。Gemini CLI 把会话存为
`~/.gemini/tmp/<project-slug>/chats/session-<UTC YYYY-MM-DDTHH-MM>-<shortId>.jsonl`
（分钟取 UTC，`:` → `-`；同分钟撞名在 short id 前依次加 `-1`、`-2`…），
`gemini --resume <sessionId>`（也接受 `latest` 或从 1 起的序号）仅凭 chats 目录即可
发现。文件首行是元数据 `{sessionId, projectHash, startTime, lastUpdated, kind:'main'}`，
其后每行一条消息 JSON：

- 项目 slug **不是** cwd 哈希：`<GEMINI_DIR>/projects.json` 把小写化后的解析 cwd 映射到
  slug（小写 basename 中非字母数字的连续字符折叠为一个 `-`，并去掉首尾 `-`），
  `<GEMINI_DIR>/tmp/<slug>/.project_root` 与
  `<GEMINI_DIR>/history/<slug>/.project_root` 携带 Gemini 复用该 slug 前校验的归属标记。
  写出器先复用校验通过的映射/标记，否则声明新 slug（撞名加 `-1`、`-2`）并原子写入两处
  标记与 `projects.json`。对 `projects.json` 是合并而非整体替换：无关的顶层键与未知
  项目条目都会保留；无法解析的注册表会被拒绝（写入显式失败），而不是被覆盖；
- `projectHash` 是保留大小写的解析 cwd 的 sha256；
- user 行是 `{id, timestamp, type:'user', content:[…]}`，分片为 `{text}` 与
  `{inlineData: {mimeType, data}}`；工具结果是 `user` 行，`content` 以
  `{functionResponse: {id, name, response}}` 开头——成功时 `response` 为 `{output}`、
  失败时为 `{error}`，工具结果里的图片作为同级 `inlineData` 分片；
- assistant 行是 `{id, timestamp, type:'gemini', content, thoughts: [], model, toolCalls?}`；
  工具调用是 `{id, name, args, status, timestamp, result:[{functionResponse}],
  resultDisplay?}`，`args` 始终是对象（非对象参数包成 `{value}`）。相邻的 assistant 记录
  合并进同一条 `gemini` 行，因为 CLI 每个模型轮次只存一行；
- thinking 不写入（文件里的 `thoughts` 字段是 Gemini 自己的思考记录，别家推理没有可签名
  重放的形式）；assistant 图片丢弃；system 提示在文件里没有逐消息位置（客户端自带自己的
  system 提示），丢弃；
- 这样写出的文件经恢复后，把用户文本、assistant 回复、`toolCall` + `functionResponse`
  对（Gemini CLI 会为历史 `functionCall` 分片自动注入
  `skip_thought_signature_validator`）以及追加的新提示全部重放进发往上游的请求
  （用本地捕获端点实测；CLI 会在第一条用户消息前插入自己的 `<session_context>` 块）。

### 4f. Qwen Code：按 cwd slug 直接写会话 JSONL（`qwen-code`）

实测于 Qwen Code 1.0.0-preview.1（2026-12-30，Windows）。Qwen Code 把会话存为
`~/.qwen/projects/<project-slug>/<sessionId>.jsonl`（不写旧版 0.9 的 `chats/` 布局），
仅凭该文件即可被 `qwen --list-sessions` 发现、由 `qwen --resume <sessionId>` 恢复
——不需要每会话目录或状态文件。`--config-dir` 可覆盖 `~/.qwen`。

- 项目 slug 是解析后的工作目录，每个非字母数字字符替换为一个 `-`
  （`D:\OpenHub\omnicell-router` → `D--OpenHub-omnicell-router`）；超过 200 字符时取前
  200 字符再加 `-` 与 `Math.abs(djb2(resolved))` 的 36 进制（djb2：`h = h*33 ^
  charCode`，初值 5381）。大小写保留；
- 文件开头是 `workspace-directories`（`directories: [cwd]`）、`runtime-config`
  （`model`、`reasoningEffort: null`、`contextWindow: null`、`generation: null`）与
  `worktree-state`（`worktreeSession: null`）元数据记录；
- 每条消息记录由 `parentUuid` → `uuid` 串链，并在其后追加一条 `active-leaf` 记录
  （`leafUuid`、`explicit: false`）。人类轮次是 `type:'user'` 记录
  （`uuid: "user:<id>"`、`origin`、`humanInput`、`promptId`、`requestSetId`、
  `businessModelKey`），纯文本时 `message.content` 是普通字符串，带媒体时是 Anthropic
  内容块（`text` / `image`）；
- assistant 记录携带 Anthropic 形状的消息（`id`、`model`、`stop_reason` 在随后有工具
  调用时为 `tool_use` 否则 `end_turn`，内容块为 `text` / `thinking` / `tool_use`）；
  工具结果是 `type:'user'` 记录，含一个 `tool_result` 块（`tool_use_id`、字符串或块内容、
  `is_error`）以及指向发起对应 `tool_use` 的 assistant 记录的 `sourceToolAssistantUUID`；
- 末尾的 `last-prompt` 与 `ai-title` 记录为会话列表提供标题；system 提示在文件里没有
  逐消息位置（客户端自带自己的 system 提示），丢弃；assistant 图片丢弃；
- 这样写出的文件经恢复后，把每段用户文本、用户图片（对具备视觉能力的模型转为兼容
  OpenAI 的 `image_url` data URL）、assistant 文本、`tool_use`（转为 `tool_calls`
  条目）、`tool_result`（转为 `role:'tool'` 消息）以及追加的新提示全部重放进发往上游的
  请求（用本地捕获端点实测；CLI 会在前面插入自己的 `<system-reminder>` 上下文块与 system
  提示）。写入的 `thinking` 块会被 Qwen Code 读回并在纯 OpenAI 兼容 provider 下并入
  assistant 文本；其签名留空，因为快照中没有可重放的 Qwen 原生 `reasoning_item`。

### 5. opencode：合成 export 形状，走它自己的 `session import`

在活动 daemon 下直接写 sqlite（或复刻其内部 schema）会与运行中的进程抢锁，并绑死
不稳定的格式。opencode **确实**提供 `session import <file.json>`，其入参恰是
`session export` 产出的形状，因此写出器构建该形状并交给 CLI。两条**实测**约束：

- `session_message.id` 是**全局主键**：复用原 id 重导入会 `UNIQUE constraint failed:
  session_message.id`，所以每个消息 id（及会话 id）全部重新生成。
- 导入器**强制要求** `info.projectID` 与 `info.location`——缺任一即裸 `Bad Request`。
  `projectID` 的值**不**校验目录哈希（任意稳定 id 均可，已验证），故由工作目录确定性
  推导：同一项目的多次迁移收敛到同一 project 行，而不是每次会话都喷一个新项目。

历史工具结果按 opencode 自己的表示法：tool part 的 `state` 同时携带输入与已记录输出，
`executed: false` 标记其为重放而非实时。

### 6. 工作目录是**运营者**的选择

网关永远看不到客户端 cwd——没有任何请求字段携带它——而 pi/omp/claude 按该目录归档
会话、gemini-cli 把它登记为项目 slug（`projects.json` + `.project_root` 标记）、
codex 写入 `session_meta.cwd`、qwen-code 据此推导 `projects/` slug、opencode 把它记进
会话行。目录错了会把对话归到
错误的项目下，所以控制台显式询问（预填网关自己的 cwd 作为绝对路径起点），而不是猜。

### 7. 可见失败，绝不半成品

交接要么创建一个完整会话，要么抛出目标自己的错误消息。不完整（触顶停机）的转录在
任何「有无轮次」判断**之前**就以 409 拒绝，因为溢出的那一轮从未落盘——被截断的对话
不能被报成「只是缺失」。存储已无法解析的媒体会被上报（`skippedMedia`），而不是写成
悬空引用。

### 8. 三种模式——fork、compact、trim（什么**离开**网关）

中立转录可以三种形状离开，按每次迁移选择 `mode`；JSONL 导出应用**同一套**准备，
因此下载文件永远与迁移会写的文件一致。

- **fork**（默认）——每个已存片段原样保留。对话的真实分支；目标自己重读图片与
  完整工具结果。
- **compact**——agent 客户端语义：由**模型**阅读对话并写出一份结构化交接摘要；
  摘要**替换**转录，成为目标会话里**一条** user 消息（框架行 + 摘要），标题仍取自
  原始第一条用户文本。这正是 agent 客户端（Claude Code、Codex）压缩会话的方式——
  摘要由模型写，不是由截断规则写。
- **trim**——机械裁剪：丢弃思考块与图片（留占位）、工具结果截断并带尺寸标记；
  正文文本原样保留。零模型调用，因此确定性（同输入 → 同文件），无 key、无模型、
  无网络也能用。

机械裁剪因此作为**两件事**存在，而非一件：`trim` 模式本身，以及摘要器的输入限界
（丢弃思考、图片占位、工具结果上限比 trim 文件更高——模型还能从目标客户端只会
重读的长结果里挖信息）。compact 里真正起作用的压缩是**模型的摘要**。

模式就选在动作上：迁移按钮是一个通用描述触发器（`迁移…`），点击弹出三种模式及
各自说明的菜单；每个菜单项就是执行选择——选中哪种模式即按该模式执行迁移，单击
触发器本身不会写入任何东西。头部导出跟随最后一次选择的模式（未选之前为原样），
因此下载的文件永远与迁移会写的文件一致（2026-12-30 修订：原分裂控件的主半部单击
即按默认原样迁移执行；其后曾改为按钮文字随当前模式变化的单按钮）。

摘要器是**运营者显式挑选**的，在**动作发生时**询问：compact 不在页脚常驻选择器——
点击迁移按钮（或头部导出）会在该控件旁弹出模型菜单，选中模型即用该模型立即执行
该动作，因此压缩迁移永远不会在没有确认其成本的选择之前发生。所选模型按请求携带
（`model`），服务端校验（compact 缺 `model` 即 400）。

迁移条——目标客户端、工作目录、迁移模式菜单按钮及其下拉菜单——是**一个**共享组件
（`HandoffBar`）。目标名称来自一张表（`HANDOFF_TARGET_LABELS`），镜像
`RuntimeMetadata.label`（`Pi`、`OMP`、`OpenCode`、`Claude Code`、`Codex`、`Gemini CLI`、`Qwen Code`），使
选择器、提示与客户端名册用同一个名字称呼每个客户端（2026-12-30 修订：`Oh My Pi`
改为元数据标签 `OMP`）。会话消息对话框把它放在页脚；会话操作栏（表格行与卡片头部共用
同一个 `SessionActions` 组件）新增一个迁移按钮，打开一个独立迁移对话框，承载
完全相同的迁移条（2026-12-30 修订）。两个入口共用同一道门槛：没有快照转录（404）
或转录不完整时无可交接，迁移条整个省略。独立对话框不展示转录阅读器，因此其正文
就是交接前的确认信息：会话的首条用户提问，加上由同一棵门槛树派生的事实（当前
模型、轮次、消息数、工具调用、引用的媒体、最近活跃），让运营者在打开转录阅读器
之前就知道交出去的是什么。

调用走网关自己的 chat 面，沿用翻译平面的回环模式：本地端口
`POST /v1/chat/completions`，携带一个已启用 API key，`temperature: 0`，并使用保留的
`ocr-internal:handoff-compact` 会话 id——花费与 trace 在控制台可见，内部行默认
不出现在会话列表（ADR-0015）。失败（无可用 key → 503；上游错误、空摘要、
`finish_reason: length` 截断 → 502）都是带摘要器自己消息的拒绝——绝不是静默降级的
半份摘要。

## 修订（2027-01-02）—— 检出与重排保持所指的那条分支

检出一条已放弃的分支时，即使客户端把思考重发在回答之前，也复用该分支的节点。重排只能跳过已经匹配上的、连续的非重放节点，不能越过尚未消费的项。最后一次提交的输入为空，表示重置，回放不得退回更早提交里的提示。

每次提交还保持祖先闭合：已有节点只能作为当前链尾的子/后代复用，或作为该链上尚未匹配的祖先（链尾绝不回退）。因此输入或输出节点的每个可重放祖先都必须是本次提交自己的输入项，且每个输入节点都是本次输出节点的祖先——这正是 500 组随机会话属性测试双向锁定的不变量。

## 影响

- 对话在控制台可按消息级 list **或** tree 阅读，分支被标记而非压平。
- 同一段对话可在 pi、omp、opencode、Claude Code、Codex、Gemini CLI 或 Qwen Code 中作为
  **新**会话继续；每个目标均在 Windows 上验证——经真实写出器写入、再用客户端自己的
  动词恢复/读回（pi/omp export、opencode `session import`、`claude --resume`、
  `codex exec resume`、`gemini --resume`、`qwen --resume` / `--list-sessions`）。
- 同一份转录可在不触碰任何客户端目录的前提下**下载**为
  pi/omp/Claude Code/Codex/Gemini CLI/Qwen Code 会话 JSONL（可直接拖入：正文与文件名
  约定同迁移写出的文件）。
- pi/omp/claude/codex/gemini-cli/qwen-code 迁移在 fork 与 trim 模式下是纯文件写入
  （快、离线、不耗模型 token）；compact 模式先经网关发起**一次** chat 调用，计费记在
  `ocr-internal:handoff-compact` 下。Gemini CLI 迁移还会登记项目 slug
  （`<GEMINI_DIR>/projects.json` 与 `.project_root` 标记；会话文件旁的元数据写入，
  不碰 sqlite、不依赖 daemon）。Qwen Code 迁移只写
  `<QWEN_DIR>/projects/<slug>/` 下的单个会话 JSONL；不存在项目注册表或状态文件。
  opencode 迁移会调用 `opencode session import`，因此需要 PATH 上有该 CLI，且
  （默认后台服务）daemon 可达。Codex 迁移另需读取用户 `config.toml` 的
  `model_provider` 并探测 `codex --version`（缺失时均有安全回退）。
- 消息树需要快照平面开启；没有时该区块不渲染（平面是选装，缺席是常态）。
- 迁移是单向的。重跑会再建一个**新**会话；绝不更新此前迁移过的会话。
- 树是纯观测——绝不是路由、预算或额度输入（ADR-0024 词汇）。

## 备选方案

- **给每个快照轮次存 `parentId`。** 否决：网关看到的是 HTTP 请求，不是客户端的节点图；
  线上没有 parent id 可记。从提交链派生是唯一忠实的做法。
- **用 CLI 重放驱动 pi/omp。** 否决：不存在导入动词，且 TUI 重放耗真实 token、伪造工具结果。
- **直接写 opencode 的 sqlite。** 否决：活动 daemon + WAL + 内部 schema 耦合；
  `session import` 才是被认可的接缝。
- **在 rollout 之外再写 Codex 的 `state_*.sqlite` `threads` 行。** 否决：已实测仅凭
  rollout 文件即可通过 `codex exec resume <id>` 与 `resume --last` 恢复；碰活动
  sqlite 毫无收益且有损坏风险。
- **写 Cursor / Antigravity / Grok Build / Kimi Code 的会话存储。** 否决：
  Cursor 的 `~/.cursor/chats/<hash>/<uuid>/store.db` 是按内容寻址的 blob，根 blob 是
  类 protobuf 结构；Antigravity 与 Grok 的会话状态在 sqlite（Grok 的转录还在 daemon
  持有的库里）；Kimi 的 `wire.jsonl` 是事件日志，重放依赖 reducer 状态；且都没有导入
  动词——写它们会把网关绑到未公开、被活动进程修改的格式上。故选 Gemini CLI 与 Qwen
  Code：它们的会话都是纯 JSONL 文件且自带恢复动词（Qwen Code 除 cwd slug 外无需项目
  登记）。
- **写 Qoder CLI 的会话 JSONL。** 否决（2026-12-31）：Qoder CLI 1.2.1 确实把会话存为
  `~/.qoder/projects/<slug>/<sessionId>.jsonl` 并可恢复，但格式无法在不触发真实云端
  推理的前提下验证：headless/stream-json 宿主根本不初始化自定义 provider；配置了
  自定义 provider 后 ACP（`qoder --acp`）直接拒绝创建会话（`Custom Provider access
  is not allowed for the current account.`，ACP 配置路径把 `customProviderAccessMode`
  设为 `disabled`）。没有本地 mock 模型，原生恢复往返会走真实账号流量，也无法证明
  历史/工具/图片/思考映射，故不实现写出器。
- **从请求数据推断工作目录。** 否决：它不在线上；猜会把会话静默归错项目。
- **把压缩交接做成纯机械裁剪。** 否决（2026-12-02）：agent 客户端用**模型摘要**压缩——
  确定性截断会丢掉续接所依赖的语义状态（意图、决策、试过什么、失败在哪）。机械裁剪
  作为 `trim` 模式与 compact 的输入限界保留，但绝不是压缩本身。
