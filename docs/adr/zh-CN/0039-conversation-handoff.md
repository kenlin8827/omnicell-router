# ADR-0039: 对话交接——消息树、列表/树双视图、pi/omp/opencode 迁移

## 状态

已实现——2026-12-02。

管辖：`backend/src/snapshot/tree.ts`（消息树派生）、
`backend/src/snapshot/handoff/{transcript,compress,summarize,jsonl-writer,opencode-writer,index}.ts`（新增）、
`backend/src/server.ts`（`/snapshot/tree`、`/handoff/preview`、`/handoff/export`、`/handoff`）、
`frontend/src/components/SessionMessageView.tsx` + `pages/SessionsPage.tsx`（消息级列表/树读取与迁移卡片）、
以及 `SessionManager.serializeMessage` 转为 public（共享同一套规范化）。

依赖 ADR-0038（快照平面）与 ADR-0024（轮次词汇）。

## 背景

ADR-0038 给了网关可重放的转录。两个问题仍未解决：

1. **消息链完整吗？是树吗？** 快照按**请求**存一条记录，每条带着该请求携带的完整历史。
   内容上完整（system 提示、工具定义、推理签名、工具调用/结果、多媒体），但它是
   一串「已完成的prefix」——没有 `parentId`，`turnIndex` 是线性序号。用户分叉出分支时
   （三个客户端都支持），这段对话会被压平进同一个文件，也就是**错误**的转录。
2. **能否把对话搬进用户真正在用的客户端？** 在控制台里读转录，与在 pi / omp / opencode
   里继续它，是两件事。三个客户端的存储互不相同，其中一个根本没有可写的会话文件。

实测事实（2026-12-02，Windows）：

| 客户端 | 存储 | 读回 |
|---|---|---|
| pi | `~/.pi/agent/sessions/<slug>/<ISO>_<uuid>.jsonl`——由 `id`/`parentId` 连成的 JSONL 树 | `pi --export <file> <out.html>` |
| omp | `~/.omp/agent/sessions/<slug>/<ISO>_<uuid>.jsonl`——同构，多一个 `title` 首行、单串 `model_change` | `omp --export <file>` |
| opencode | 常驻 daemon 持有的 sqlite（`session_v2` / `session_message` / `session_part`）——**没有可写文件** | `opencode session export <id>` / `opencode session import <file.json>` |

## 决策

### 1. 消息树是**派生**的；分叉是分支，不是拼接

`buildMessageTree` 按写序把每条记录当作一个**提交**：

- 一个节点 = 一个规范条目；其 id 是 `SessionManager.serializeMessage(item)` 的 `sha16`
  ——**与会话锚点哈希同一套规范形式**（工具调用参数 JSON 归一化、缓存断点与易变包装丢弃）。
  因此共享祖先的两条分支会落在相同的节点 id 上，而不是把共享前缀重复一遍。
- 提交的 INPUT 是该请求携带的历史，OUTPUT 是它产出的内容；输出节点挂到最后一个输入节点上。
- **`extendsPrevious`**：只有当前一提交的完整节点序列是自己序列的**严格前缀**时，
  才叫「延伸」。否则该记录来自另一条分支（重新生成、分叉、客户端压缩）——标
  `extendsPrevious: false` 并给 `branchDepth`，树长出第二个根/子节点，而不是被拼成一行。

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

中立转录（`buildHandoffTranscript`）只构建**一次**，以免三个目标各自漂移。它采用
pi/omp 的 `content[]` 词汇（`text` / `thinking` / `toolCall` / `image`），因为那是三者中
最丰富的；opencode 更扁平的结构是它的投影。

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

`GET /api/admin/sessions/:id/handoff/export?target=pi|omp&workingDir=…&mode=…&model=…`
渲染出与迁移到该客户端**完全相同**的会话 JSONL，以附件
（`application/x-ndjson`）返回，不向任何客户端目录写文件。两条路径共用一个生成器
（`renderJsonlSession`），下载文件与迁移文件因此永不漂移；每次渲染都新铸 uuid，
重复下载不会撞名。快照前置门槛**以及模式准备**都是迁移自己的（§8——compact 导出
发起同一次摘要调用），截断的对话不能被导出成一份运营者以为完整的文件。
`workingDir` 只搭乘会话头的 `cwd`（文件落在运营者保存处），缺省为网关自己的 cwd。
opencode 没有 JSONL 会话格式，直接拒绝（`session import` 的 JSON 是它的导出形状，
经迁移可达）；目标选 OpenCode 时控制台导出 pi 风味（正典风味）。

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

网关永远看不到客户端 cwd——没有任何请求字段携带它——而 pi/omp 按该目录归档会话、
opencode 把它记进会话行。目录错了会把对话归到错误的项目下，所以控制台显式询问
（预填网关自己的 cwd 作为绝对路径起点），而不是猜。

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
（`HandoffBar`）。会话消息对话框把它放在页脚；会话操作栏（表格行与卡片头部共用
同一个 `SessionActions` 组件）新增一个迁移按钮，打开一个独立迁移对话框，承载
完全相同的迁移条（2026-12-30 修订）。两个入口共用同一道门槛：没有快照转录（404）
或转录不完整时无可交接，迁移条整个省略。

调用走网关自己的 chat 面，沿用翻译平面的回环模式：本地端口
`POST /v1/chat/completions`，携带一个已启用 API key，`temperature: 0`，并使用保留的
`ocr-internal:handoff-compact` 会话 id——花费与 trace 在控制台可见，内部行默认
不出现在会话列表（ADR-0015）。失败（无可用 key → 503；上游错误、空摘要、
`finish_reason: length` 截断 → 502）都是带摘要器自己消息的拒绝——绝不是静默降级的
半份摘要。

## 影响

- 对话在控制台可按消息级 list **或** tree 阅读，分支被标记而非压平。
- 同一段对话可在 pi、omp、opencode 中作为**新**会话继续；三者均已在 Windows 上
  端到端验证——经真实写出器写入、再用客户端自己的 export 读回核对。
- pi/omp 迁移在 fork 与 trim 模式下是纯文件写入（快、离线、不耗模型 token）；
  compact 模式先经网关发起**一次** chat 调用，计费记在
  `ocr-internal:handoff-compact` 下。opencode 迁移会调用
  `opencode session import`，因此需要 PATH 上有该 CLI，且（默认后台服务）daemon 可达。
- 消息树需要快照平面开启；没有时该区块不渲染（平面是选装，缺席是常态）。
- 迁移是单向的。重跑会再建一个**新**会话；绝不更新此前迁移过的会话。
- 树是纯观测——绝不是路由、预算或额度输入（ADR-0024 词汇）。

## 备选方案

- **给每个快照轮次存 `parentId`。** 否决：网关看到的是 HTTP 请求，不是客户端的节点图；
  线上没有 parent id 可记。从提交链派生是唯一忠实的做法。
- **用 CLI 重放驱动 pi/omp。** 否决：不存在导入动词，且 TUI 重放耗真实 token、伪造工具结果。
- **直接写 opencode 的 sqlite。** 否决：活动 daemon + WAL + 内部 schema 耦合；
  `session import` 才是被认可的接缝。
- **从请求数据推断工作目录。** 否决：它不在线上；猜会把会话静默归错项目。
- **把压缩交接做成纯机械裁剪。** 否决（2026-12-02）：agent 客户端用**模型摘要**压缩——
  确定性截断会丢掉续接所依赖的语义状态（意图、决策、试过什么、失败在哪）。机械裁剪
  作为 `trim` 模式与 compact 的输入限界保留，但绝不是压缩本身。
