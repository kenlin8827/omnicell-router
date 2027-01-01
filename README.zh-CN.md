# OmniCellRouter (OCR)

<div align="center">

**本地优先的 AI 网关：级联路由器、协议翻译器、韧性与 FinOps 层、本地推理运行时，以及面向 AI 编程代理与 LLM 客户端的代理控制台。**

[![npm](https://img.shields.io/npm/v/omnicell-router.svg?color=blue)](https://www.npmjs.com/package/omnicell-router)
[![Desktop Release](https://img.shields.io/github/v/release/kenlin8827/omnicell-router?color=purple)](https://github.com/kenlin8827/omnicell-router/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Runtime](https://img.shields.io/badge/Runtime-Bun%20%7C%20Node.js-blue.svg)](https://bun.sh)
[![OpenAI Compatible](https://img.shields.io/badge/API-OpenAI%20%7C%20Anthropic%20%7C%20Responses-green.svg)](https://platform.openai.com/docs/api-reference)

**[快速开始](#快速开始)** · **[功能地图](#功能地图)** · **[命令行接口 CLI](#命令行接口-cli)** · **[客户端接入](#客户端接入)** · **[开发文档](DEVELOPMENT.zh-CN.md)** · **[发布指南](RELEASING.zh-CN.md)** · **[English](README.md)**

</div>

![OmniCellRouter Web 控制台 —— 概览看板](https://raw.githubusercontent.com/kenlin8827/omnicell-router/main/docs/assets/console-overview.png)

---

## OmniCellRouter (OCR) 是什么？

**OmniCellRouter（OCR）** 是一个本地优先的 LLM 网关，位于你的 AI 客户端与所有上游模型之间——云端供应商、插件提供的厂商桥接，以及运行在本机上的本地模型。

它在同一个进程内完成六件事，并通过统一的 Web 控制台与桌面应用对外呈现：

1. **智能路由** —— 级联分层管线（`auto` / `lite` / `plus` / `pro` / `ultra` / 组合 / 直连模型），包含路由经验表、可选路由裁判、单调会话棘轮，以及显式 `@ocr-*` 指令。
2. **忠实协议翻译** —— OpenAI Chat Completions、Anthropic Messages、OpenAI Responses（含 `/compact`）与出站 Google Gemini，全部经由一个厂商无关的规范 IR，并带严格的提示词与缓存完整性闸门。
3. **故障韧性** —— 七类错误分类、作用域化的熔断器与可编辑规则、保护 KV 缓存的原地重试、同层故障转移、失败台账、入站/出站限流，以及声明式配额探测。
4. **本地模型运行** —— 以控制台管理为核心的本地运行时：模型市场（Hugging Face + 各引擎官方目录）、校验完整性的下载、GGUF 元数据检查、放置规划、受监管的启动与实时运行监视器；引擎以插件方式注册。
5. **代理与客户端管理** —— 带单一有序规则表的入站转发/MITM 代理、出站代理（手动 URL 或托管的代理内核），以及 14+ 编程客户端的一键挂接，外加由插件提供的 Cursor、Qoder、JetBrains 挂接与 OpenCode、Antigravity 代理模式挂接。
6. **全链路观测与运维** —— 链路追踪、会话、对话快照、带重放能力的请求抓取、聊天 Playground、Harness 制品管理（跨 16 个宿主的技能 / MCP 服务器 / 插件）、环境、插件与版本化 YAML 配置。

插件是**可选的，且从不随应用分发**（ADR-0032）：全新安装没有任何集成，直到你从控制台的**插件市场**按需安装。

---

## 功能地图

### 1. 路由与 FinOps

- **虚拟分层与寻址** —— `auto`、强制层 `lite` / `plus` / `pro` / `ultra`、自定义**组合（Combos）**（`priority`、`weighted_round_robin`、`round_robin`）、直连物理模型与变体兄弟 id（ADR-0003）。虚拟层声明固定上下文窗口（128K / 200K / 400K / 1M；`auto` 取四者最小值）。
- **级联决策管线**（ADR-0001）—— 显式选择 → 持久化**路由经验表**（ADR-0011）→ 可选**路由裁判**，产出 `{ tier, effort }`（ADR-0012）→ 默认 **plus** 层 → 单调**会话棘轮**（ADR-0002）。学习型分层服务为可选（`canary` / `on`）。
- **入口模式自主性**（ADR-0014）—— 只有 `auto` 家族可以被自动调整；强制层、组合与显式模型按原样服务，仅允许层内故障转移。
- **显式升级指令** —— `@ocr-tier-up/-down`、`@ocr-effort-up/-down`、层级与推理强度钉选、`@ocr-continue`；前缀可配置；在每条线路的全部消息中被清除，仅作用于最后一条用户消息、按轮生效、永不写回经验表（见 [docs/design/directives.md](docs/design/directives.md)）。
- **执行经济学**（ADR-0005）—— 两阶段抖动原地重试以保住上游 KV 缓存、同层故障转移、受控向上升级、SSE 重分块，以及“实测而非编造”的节省量。
- **会话管理**（ADR-0002）—— 网关自行签发会话 id、以结构化方式解析零头部的客户端会话、钉选到具体物理模型实例，且仅在配置/健康变化时才驱逐钉选。

### 2. 协议面与规范 IR

- **入站协议面** —— `POST /v1/chat/completions`、`POST /v1/messages`（Anthropic）、`POST /v1/responses`、`POST /v1/responses/compact` 与 `POST /v1/systemone`（类型化问题的 “System One” 决策线路）。
- **出站线路** —— 三种聊天形态协议外加 Google Gemini `generateContent`；每一跳都是 `客户端协议 → 规范 IR → 供应商协议`，流式与缓冲一致处理（ADR-0033；见 [docs/design/protocol-matrix.zh-CN.md](docs/design/protocol-matrix.zh-CN.md)）。
- **提示词完整性** —— system/developer 块合并（永不覆盖）、工具定义 / tool choice / 历史完整转换、对话中段的指令保持原位置（ADR-0051）、无法表达的参数以 `400 unsupported_parameter` 拒绝而非静默丢弃。
- **缓存完整性** —— 各载体的缓存 token 映射、客户端缓存断点按原位置翻译或拒绝或显式丢弃并记账（ADR-0052 / ADR-0053），对通用 OpenAI 兼容上游剥离外来标记。
- **保真与恢复** —— 按方向的流式/缓冲姿态、带残留泄漏头的作用域化工具调用标记恢复（ADR-0034）、Responses 压缩透传与回读（ADR-0050），以及客户端中断向上游传播并取消拨号且不污染记账（ADR-0057）。
- **模型目录协议面** —— `GET /v1/models`、`GET /v1/models/:model`、`GET /v1/catalog.json`（models.dev 形状，包含虚拟模型）。

### 3. 韧性、限流与配额

- **熔断器**（ADR-0004）—— 七类错误（`quota`、`auth`、`rate_limit`、`server_error`、`timeout`、`network`、`bad_request`）在 `model` / `provider_credential` / `model_credential` / `provider` 作用域触发；熔断层状态词为 `CLOSED` / `HALF_OPEN` / `OPEN`，模型健康聚合层为 `available` / `recovering` / `unavailable`。
- **熔断规则页（Breaker Rules）**—— 编辑触发策略（连续失败、失败率窗口、配额/认证/限流触发行为、冷却与作用域），实时对比默认值；控制台页亦可手动触发或重置熔断器。
- **失败事件台账**（ADR-0013）—— 每次失败的上游模型调用按模型×凭据记录，10 秒风暴合并，内存有界环形缓冲加 `traces.db` 持久镜像，可在失败页查看与清理。
- **限流** —— 滑动窗口规则（时间窗口内的 `requests` / `tokens` / `costUsd`），可挂在每个 API Key（入站，429 + `Retry-After`，对亚秒级突发提供有界宽限等待）与每个上游凭据（出站治理）上；活动窗口与触发事件均在限流页可见。
- **声明式配额探测**（ADR-0009）—— 内置覆盖声明、代码适配器与运维自定义的小型 DSL 探测计划；快照与 `quota_events` 台账呈现在配额页。配额知识**仅用于展示/观测**，永不门控路由。

### 4. Token Saver

三个相互独立、fail-open 的引擎，在转发前作用于规范请求（在 Token Saver 页面配置）：

| 引擎 | 作用 |
| :--- | :--- |
| **rtk** | 确定性工具输出压缩（git/grep/ls/tree/构建日志），保留稳定前缀。 |
| **headroom** | 通过可选本地 sidecar（`POST /v1/compress`）做整上下文压缩，具备会话前缀稳定性、仅回环地址自动拉起与严格指令位置校验。 |
| **caveman** | 精简系统提示注入（`lite` / `full` / `ultra` 与 `wenyan` 变体）以缩短生成。 |

### 5. 本地模型运行时

- **引擎运行时注册表**（ADR-0045 / ADR-0049）—— llama.cpp 内置于核心；其余引擎以 `local-engine` 插件安装（本仓库内有 **Strata**、**PolyStrata**、**Seppia**、**llm.asm**）。引擎自行声明其服务范围、放置策略、上下文解析、启动计划与调优支持——核心从不按引擎名分支。
- **模型市场** —— 三个路由级视图：推荐精选、各引擎官方钉选目录（stale-while-revalidate 快照，ADR-0056）与 Hugging Face 搜索。下载校验 `size` + `sha256`，支持 HF token 链访问受限仓库、镜像端点与可断点续传的并行分段传输（ADR-0059）；按速度/占用估算排序候选。
- **本地模型（Installed Models）** —— GGUF 头部检查（`runnable` / MoE / 家族判定），来源可为下载、Hugging Face 缓存、LM Studio、Ollama 或任意本地路径；库同步；重命名/禁用/删除；按引擎配置 profile；构建任务（如草稿层）与调优任务。
- **运行模型（Run Models）** —— 放置规划器计算 `-ngl`、自动上下文、VRAM/RAM 划分、草稿与视觉 sidecar、确切的启动命令，以及主机 RAM 启动守卫（ADR-0055）。运行记录持久化在 `runs.json`，受监管启动并在有界次数内崩溃重启，网关重启后可接管。
- **本地供应商**（ADR-0044）—— 每个已安装模型自动注册为 `local/<name>`，挂在唯一的无密钥、零成本核心供应商下；停止的运行回答 `local_run_inactive`（503）且保持注册。
- **运行监视器（Run Monitor）**（ADR-0046）—— 按运行在请求路径上统计在途量、请求/错误计数、token 总量、TTFT 与解码 TPS，并另设主机 RAM/CPU/VRAM 采样节拍。
- **本地设置** —— 引擎安装、Hugging Face 镜像/令牌、草稿设置，以及本地模型出站（直连或出站代理）。

### 6. 代理管理

- **入站代理**（`/proxy/ingress`）—— 可对选定主机进行 MITM 的 HTTP/HTTPS 转发代理。单一有序首匹配规则表，每行皆为 `{ match, ingress, egress }`：`ingress` 为 `intercept`（解密）、`passthrough`（盲隧道）或 `reject`（403）；`egress` 为 `direct` 或 `proxy`（ADR-0018）。拦截按主机决定：显式 `intercept` 行、活跃 `client-gateway` 插件声明，或审计姿态 `intercept: all`。
  - CA 生命周期：生成/导出 MITM CA、检查并安装信任到操作系统/浏览器/IDE 信任库，附配置向导。
  - 传输保真：h1/h2 再发起、升级/WebSocket 帧计数、不解密观察隧道（SNI/ALPN、字节总量）、TLS 信任可观测性（ADR-0019 / ADR-0020）。
  - **入站代理**下的标签页族：**代理设置**（`/proxy/ingress`，默认标签页——规则表、CA 生命周期、传输保真、向导）、**入站日志**（`/proxy/ingress/log`）与**入站主机**（`/proxy/ingress/hosts`）。旧的扁平地址 `/proxy/ingress-log` 与 `/proxy/ingress-hosts` 会重定向到对应标签页。
  - **入站日志**标签页 —— 带可选正文抓取的逐连接访问日志，可搜索的流量检视、插件流量解码视图、有界内存环与持久化分段。
  - **入站主机**标签页 —— 按目标主机汇总经过入站代理的全部流量（访问日志 + 被拦截的插件流量）：分类型请求数、错误数、字节量、首次/最后活跃时间，支持主机名搜索（子串/glob）、范围/类型过滤与可排序列。
  - **全局代理**（`/proxy/global`）——「代理」分组第一项：以「系统代理 / TUN 模式」选择开场。两种模式都进入入站代理规则表；系统代理接管遵循 OS 代理的应用，TUN 经出站核心捕获整机 TCP 流量（带封口回环直连旁路，需管理员 / root 权限），机器无法运行时会给出具体原因，同时提供 PAC 端点。
- **出站代理**（`/proxy/egress`）—— 总开关，再选 `url` 模式（代理 URL / 命名端点）或 `mihomo` 模式；在 mihomo 模式下网关托管内置 **代理内核**（mihomo）sidecar：订阅、手动节点（SS/VMess/VLESS/Trojan/Hysteria2/HTTP/SOCKS5）、策略组、规则模式、自定义规则、延迟测试、实时日志与连通性诊断。选择 `mihomo` 后下方即显示「代理内核面板」（章节地址为 `/proxy/egress/mihomo/<section>`；旧地址 `/proxy/egress/clash/*` 与 `/proxy/clash` 重定向至此）。
- **模型分流**（`/proxy/model-egress-rules`）—— 「模型 → 出站」分流规则表（直连/走代理规则，可指定命名代理目标），决定哪些上游调用走网络出站代理。
- **GitHub 镜像**（ADR-0048）—— 有序 `github.mirrors` 列表，用于匿名 GitHub 读取/克隆，在设置页配置并带探测操作。

### 7. 客户端中心与 CLI 挂接

- **核心客户端挂接** —— Claude Code、Codex、OpenCode、Pi、OMP、DeepSeek Harness、Hermes Agent、Grok Build、Kimi Code、ZCode、OpenClaw、WorkBuddy、Cline、Visual Studio Code、BrowserKitten、Kilo Code、Mimocode、Crush、Goose、Free Code、Zed Editor、Factory AI Droid、Qwen Code、Gemini CLI、Antigravity、MiniMax Code。
- **插件客户端挂接** —— `cursor-proxy`、`qoder-proxy`、`jetbrains-proxy`、`antigravity-proxy` 以及 OpenCode 代理模式（`opencode-gateway`）随各自网关插件提供；从插件市场安装后即出现在列表中。
- **客户端中心页**（`/clients`）—— 一键 setup / teardown、按槽位分配 `agentModels` 与**智能分配（Smart Assign）**、跟随目录同步、实时挂接状态、版本事实与按需更新检查（ADR-0047）、环境提示，以及手动客户端配置片段。
- **启动器** —— 挂接包可发布 `ocr <verb>` 启动命令（如 `ocr cursor`、`ocr cursor-agent`、`ocr qoder`、`ocr qoder-cli`、`ocr antigravity`）；CLI 帮助由已安装挂接动态生成。

### 8. Harness 管理

跨 16 个宿主（OpenCode、Claude Code、Codex、Pi、DeepSeek Harness、OMP、Cursor、Gemini CLI、Antigravity、Factory AI Droid、Kimi Code、Cline、Zed Editor、Grok Build、Openclaw，以及 Universal）管理 AI 运行时实际加载的能力制品（`/harness/*`）：

- **技能（Skills）**（ADR-0015）—— 跨运行时清点、从 git/运维源与市场（ClawHub、skills.sh）安装、共享 `.agents/skills` 树、按环境的清单与全机声明、归属/外来项识别、漂移与移除。
- **MCP 管理** —— 按运行时的 MCP 服务器清单、市场搜索、经 plan → confirm → apply 闸门的安装/移除、JSONC 安全编辑与运行时/CLI 探测。
- **MCP Debug** —— 交互式 MCP 浏览器：检视服务器、列出并调用工具、读取资源、获取提示词、探测 DSN/数据库目标。
- **插件管理** —— 发现/安装/移除运行时插件（pi.dev、dsh-plugin.net、npm/GitHub、运维市场），带安装日志与最近应用台账。
- **翻译** —— 市场描述缓存的机器翻译（走网关自身的模型配置）。

### 9. 插件平台

- **四条扩展轴**（ADR-0028 / ADR-0049）：`model-service`（出站供应商线路）、`client-gateway`（MITM 传输后的入站主机声明）、`client-adapter`（客户端中心挂接）、`local-engine`（本地推理引擎）。单个包可通过 `parts` 组合多个部分。
- **可选且不分发**（ADR-0032）—— 插件在控制台的**插件**家族页面安装与管理：*已安装*、*市场*、*更新*、*活动*。
- **插件市场**（ADR-0037）—— 读取仓库注册表（`plugins/registry.json`，带 SWR 官方快照同步），经 GitHub 读取各仓库的 `plugin.json` 与图标，用加载器自身的校验器验证，并安装已发布 zip（`release`）或从源码构建（`code`）。市场安装与手动上传走完全相同的管线。
- **生命周期** —— 版本感知的安装/升级（拒绝降级）、不兼容包停靠为禁用行（ADR-0036；当前契约 `apiVersion: 3`，下限 `2`）、启用/禁用/卸载、通用渲染配置 schema、插件状态清理、任务活动 JSONL 日志。
- **环境预检**（ADR-0042）—— 包可上报机器级提示（客户端缺失、版本不受支持），状态为 `present / missing / unsupported / unknown`；可按包版本确认提示而不改变生命周期状态。

**编写插件：** [编写插件并发布到插件市场](docs/design/zh-CN/plugin-authoring.md)（[English](docs/design/plugin-authoring.md)）。

### 10. 可观测性、会话与对话工具

- **链路与会话** —— 每个请求获得网关自有的 `requestId`、会话与轮次索引；会话页展示实时与重启后的对话行，含客户端、API Key、层级、棘轮状态、token/缓存用量、前缀字节建议、子代理树与请求时间线（`/api/admin/sessions`、`/api/admin/traces`，ADR-0021 / ADR-0024）。
- **对话快照与迁移**（ADR-0038 / ADR-0039 / ADR-0040）—— 每次完成的模型请求生成一条快照；派生消息树含分支/回退标记与中断轮次结果；可移植 `ocr-session` 包导出/导入；单向 handoff 可将转录迁移为新的 Pi、OMP、OpenCode、Claude Code、Codex、Gemini CLI 或 Qwen Code 会话。
- **请求抓取**（ADR-0008）—— 可选的全量请求/响应审计归档，位于环境目录下，可按天/会话浏览事件时间线、请求体、媒体、重放与删除；凭据值始终脱敏。
- **Playground** —— 真实走协议线路的客户端 Playground：一个聊天视图覆盖 Chat Completions / Anthropic / Responses，另有一个决策页签用于 `/v1/systemone`。多会话本地持久化、提示预设、流式/工具/视觉控制、观测标签与已存会话重放。
- **用量、失败、配额、限流、日志** —— 独立页面以及 `/api/admin/usage`、`/api/admin/metrics`、`/api/admin/failure-events`、`/api/admin/quota`、`/api/admin/ratelimit`、`/api/admin/logs`。

### 11. 控制台、环境与运维

- **Web 控制台**（`/admin/`）—— 分组导航：概览、路由（分层策略、路由经验、自动路由、模型组合）、接入（API Key、Playground、客户端中心）、上游（模型供应商、模型、目录来源、Token Saver）、本地模型（运行模型、本地模型、模型市场、推理引擎、本地设置、运行监视器）、代理（全局代理、入站代理、出站代理、模型分流、代理内核面板）、安全（熔断器、熔断规则）、观测（会话、用量、配额、限流、失败、请求抓取、网关日志）、Harness（插件、技能、MCP、MCP Debug）、系统（环境、配置、插件、原始 YAML）。可选控制台登录（`webAuth`，非回环绑定强制）与多语言界面。
- **API Key** —— 面向客户端的密钥，含启用/过期、模型访问策略、按密钥限流，以及查看/复制管理。
- **供应商与模型** —— `<ocrHome>/providers.json` 是唯一的供应商定义真相（ADR-0010），含多凭据管理（轮转顺序、权重、禁用、限额）、OpenCode 凭据/目录同步、`.jsonc` 导入、实时供应商测试、模型注册/变体/组合，以及**目录来源**（内置 OpenCode models.dev 形状目录、OpenRouter、models.dev、自定义源、锁定模型与覆盖项）。
- **环境**（ADR-0007）—— `~/.omnicell-router/envs/` 下的书集（默认环境与沙箱测试环境）、指针式选择、受控重启切换、带守卫的导出/导入归档（`.orc_env.zip`，默认脱敏）、基于回收站的删除。
- **配置** —— 带冻结迁移的版本化 `config.yaml` schema 与原始 YAML 编辑器；每个页面只合并自己的键。
- **桌面应用** —— 系统托盘中的原生 Tauri 外壳，带**开机自启**、**关闭到托盘**、控制台窗口、内置网关与可选 `ocr` CLI shims（见快速开始）。

---

## 架构一览

```
       AI 客户端 (Claude Code · Codex · OpenCode · Cursor · Qoder · IDE · SDK)
             │ 原生协议                               │ HTTP(S)_PROXY
             ▼                                        ▼
  ┌──────────────────────────────┐      ┌─────────────────────────────────────┐
  │ 推理协议面                    │      │ 入站代理（规则表 + MITM CA）          │
  │  /v1/chat/completions        │      │  intercept → client-gateway 插件     │
  │  /v1/messages                │      │  passthrough（盲隧道）               │
  │  /v1/responses [/compact]    │      │  reject（403）                       │
  │  /v1/systemone               │      └──────────────────┬──────────────────┘
  └──────────────┬───────────────┘                         │
                 ▼                                         ▼
        ┌────────────────────── 规范 IR + 准入闸门 ───────────────────────────────┐
        │  协议适配器 · 校验 · 提示位置规划 · 压缩                                 │
        │  会话身份 / 轮次 / 棘轮 / 路由经验 / 裁判 / 默认层                        │
        └────────────────────────────────────┬─────────────────────────────────────┘
                                             ▼
        ┌──────────────────── 执行与韧性 ─────────────────────────────────────────┐
        │ 候选池 · Token Saver · 原地重试 · 故障转移 · 熔断器                      │
        │ 限流 · 配额展示 · 失败台账 · trace / capture / snapshot                  │
        └────────────────────────────────────┬─────────────────────────────────────┘
                                             ▼
   供应商：Chat / Anthropic / Responses / Gemini · 插件 model-service ·
          本地引擎运行 (`local/<name>`) —— 经直连或出站代理（URL / 代理内核）
```

决策记录位于 [docs/adr/README.md](docs/adr/README.md)；开发者内部细节见 [DEVELOPMENT.zh-CN.md](DEVELOPMENT.zh-CN.md)。

---

## 快速开始

### 1. 通过 npm 安装（推荐）

```bash
# 全局安装
npm install -g omnicell-router

# 启动后台网关并打开 Web 控制台
ocr web

# 或者不安装直接运行
npx omnicell-router web
```

### 2. Windows / macOS / Linux 一行安装脚本

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/kenlin8827/omnicell-router/main/install.ps1 | iex
```

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/kenlin8827/omnicell-router/main/install.sh | bash
```

### 3. 独立桌面应用（GUI）

从 [GitHub Releases](https://github.com/kenlin8827/omnicell-router/releases/latest) 下载原生安装包：
* **Windows**: `OmniCellRouter_<version>_x64-setup.exe`（NSIS）
* **macOS (Apple Silicon)**: `OmniCellRouter_<version>_aarch64.dmg`
* **macOS (Intel)**: `OmniCellRouter_<version>_x64.dmg`

桌面外壳驻留在系统托盘中。右键托盘图标可操作 **关闭到托盘** 与 **开机自启** —— 登录时静默启动网关并驻留托盘，控制台窗口不会自行弹出；需要时从 **打开控制台** 打开。

**Windows 安装器中的启动选项**：NSIS 向导页提供两个复选框，默认均已勾选 —— *登录时启动 OmniCellRouter* 与 *将 `ocr` 命令加入 PATH*。取消勾选同样会被尊重：答案通过 `%LOCALAPPDATA%\omnicell-router\installer-choice.ini` 交接，应用在首次启动时（通过其自带的自动启动插件与内置网关）应用并删除该文件。安装器本身从不写 Run 注册表键或 LaunchAgent。没有向导的路径（macOS dmg、Linux AppImage/deb、静默 `/S`、被动 `/P` 与升级）会在首次可见启动时以原生对话框询问同样两个问题；任一答案都会被记住，不再打扰。

该向导页位于 `desktop/src-tauri/nsis/installer.nsi`，是 tauri NSIS 模板的 vendored 副本（tauri 的安装钩子运行在 Section 内，无法声明页面），其文件头记录了每次升级 `@tauri-apps/cli` 时的重新同步步骤。

首次可见启动时，桌面应用会询问是否注册 `ocr` / `omnicell-router` 命令（Windows 安装器已回答过则不再询问）。内置网关响应 `--cli`，因此只有 GUI 的机器也拥有完整 CLI，无需 bun、node 或仓库检出。拒绝会被记住。托盘项是一个开关，动词取决于磁盘上实际存在的 shim：**安装 OCR 命令** 注册它们（幂等，可修复损坏的 shim），**移除 OCR 命令** 需确认后删除。`ocr shims-status` 以 JSON 输出同一状态。已安装的 shim 会钉选应用自身的数据根（`OCR_HOME`），因此 `ocr status` / `ocr stop` 面向桌面外壳正在运行的网关，而非独立的 CLI 默认实例。

### 4. 从源码构建

**环境要求**：Bun `>= 1.0`（推荐）或 Node.js `>= 18`。

```bash
git clone https://github.com/kenlin8827/omnicell-router.git
cd omnicell-router
bun install && bun run build

bun run ocr start        # 后台守护进程
# 或前台运行：
bun run start:bun
```

网关默认监听 `http://127.0.0.1:4000`；控制台位于 `http://127.0.0.1:4000/admin`，API 基址为 `http://127.0.0.1:4000/v1`。不再需要 OpenCode —— 供应商凭据与目录可在控制台内完整配置（OpenCode 同步仍作为可选集成保留）。

---

## 命令行接口 (CLI)

```bash
# 生命周期
ocr start                 # 启动 OCR 后台守护进程（端口取自 config.yaml，默认 4000）
ocr stop                  # 停止运行中的网关
ocr restart               # 重启网关
ocr status                # PID、健康、端口、熔断器、环境与客户端挂接状态
ocr web                   # 在默认浏览器打开 Web 控制台
ocr desktop               # 打开原生桌面窗口（不可用时回退到 web）

# 客户端挂接（核心）—— setup 写入客户端配置，使其流量经过 OCR
ocr setup claude          # Claude Code
ocr setup codex           # Codex / ChatGPT
ocr setup opencode        # OpenCode（供应商模式）
ocr setup pi              # Pi
ocr setup omp             # Oh My Pi
ocr setup dsh             # DeepSeek Harness
ocr setup hermes          # Hermes Agent
ocr setup grok            # Grok Build CLI
ocr setup kimi            # Kimi Code
ocr setup openclaw        # OpenClaw
ocr setup workbuddy       # WorkBuddy
ocr setup cline           # Cline
ocr setup vscode          # Visual Studio Code
ocr setup browserkitten   # BrowserKitten

# 插件提供的代理挂接（需先安装对应插件）
ocr setup cursor-proxy    # Grok Build (Cursor)，经入站代理 + cursor-gateway
ocr setup qoder-proxy     # Qoder，经入站代理 + qoder-gateway
ocr setup jetbrains-proxy # JetBrains IDE，经入站代理 + jetbrains-gateway
ocr setup antigravity-proxy
ocr setup opencode-gateway # OpenCode 代理模式

# 已安装挂接包发布的启动器（示例）
ocr cursor / ocr cursor-agent
ocr qoder / ocr qoder-cli
# setup/teardown 可选参数：--port <n>、--product <id>（家族挂接）、--force（对运行中的客户端操作）

# teardown 恢复直连
ocr teardown <client>

# 环境（~/.omnicell-router/envs/ 下的书集）
ocr env list
ocr env use <name>
ocr env create <name> [--sandbox]
ocr env reset <name>

# Shims 与其它
ocr install-shims / ocr uninstall-shims / ocr shims-status
ocr --version
ocr --help                 # 客户端与启动动词章节由已安装挂接动态生成
```

插件是**可选的，且从不随应用分发**（ADR-0032）。入站代理客户端挂接、模型服务与本地引擎均从控制台的**插件**页面安装（市场安装，或上传 `bun run plugins:build` 产出的 `.plugin-dist/` zip）。全新安装没有任何插件。

---

## 客户端接入

OCR 在同一个基址上暴露 OpenAI 兼容、Anthropic 兼容与 OpenAI Responses 兼容端点。任何能指向自定义 OpenAI/Anthropic 基址的客户端都可用。

| 项目 | 值 |
| :--- | :--- |
| OpenAI 兼容基址 | `http://127.0.0.1:4000/v1` |
| Anthropic 基址 | `http://127.0.0.1:4000`（`/v1/messages`） |
| API Key | 在控制台 **API Key** 页面创建的密钥（`sk-ocr-…`）；未配置任何 API Key / adminKey 时网关以无密钥方式运行并接受任意占位符 |
| 模型 | `auto`、层别名（`lite` / `plus` / `pro` / `ultra`）、组合 id、已注册模型 id 或变体 id |

也可以让 OCR 代劳：`ocr setup <client>`（CLI）或客户端中心页面会自动接好 Claude Code、Codex、OpenCode、Cursor、Qoder、JetBrains 等，并显示实时挂接状态。**Playground** 页面同样通过公开协议线路与网关交互。

### Python SDK

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:4000/v1", api_key="sk-ocr")

response = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Explain optimistic vs pessimistic locking with code."}],
)
print(response.choices[0].message.content)
```

### Node.js / TypeScript SDK

```typescript
import OpenAI from 'openai';

const openai = new OpenAI({ baseURL: 'http://127.0.0.1:4000/v1', apiKey: 'sk-ocr' });

const stream = await openai.chat.completions.create({
  model: 'auto',
  messages: [{ role: 'user', content: 'Generate a Fastify route plugin with schema validation.' }],
  stream: true,
});
for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content || '');
}
```

---

## 模型寻址与虚拟分层

客户端通过四类寻址（ADR-0003；控制台目录为每个模型标注其 `kind`）：

| 模型引用 | 类型 | 路由行为 |
| :--- | :--- | :--- |
| **`auto`** | 自动别名 | 完整级联管线：显式选择 → 路由经验 → 路由裁判（提示）→ 默认 **plus** → 会话棘轮。每个梯队的出厂成员模式都是自动：注册到合格的云端聊天模型后，无需访问 /tiers 即可填充 plus 池。手动梯队仍需策展成员列表；各梯队可以混用自动与手动。 |
| **`lite` / `plus` / `pro` / `ultra`** | 强制虚拟层 | 仅从该层成员池服务，不动态迁移层级（契约）。声明上下文窗口：128K / 200K / 400K / 1M。 |
| **自定义组合 id** | 组合 | 虚拟成员集合，按 `priority` / `weighted_round_robin` / `round_robin` 选择；严格在成员内故障转移。 |
| **已注册模型 id** | 已注册模型 | 直连该物理模型；层内故障转移并回写钉选。 |
| **变体兄弟 id** | 变体 | 已注册模型的变体（如固定推理强度）。 |

历史连贯性由**单调会话棘轮**保证：`auto` 会话永不自动降层，并钉选到确切的物理模型实例以保持上游 KV 前缀热度。

---

## 协议面与端点

| 端点 | 方法 | 说明 |
| :--- | :--- | :--- |
| `/v1/chat/completions` | POST | OpenAI Chat Completions |
| `/v1/messages` | POST | Anthropic Messages |
| `/v1/responses` | POST | OpenAI Responses（有状态 items、缓存断点、压缩 items） |
| `/v1/responses/compact` | POST | Responses 压缩面 |
| `/v1/systemone` | POST | System One 决策线路（类型化问题 → 值 + 概率） |
| `/v1/models`、`/v1/models/:model` | GET | 模型列表/详情（允许无密钥浏览；若携带密钥则必须有效） |
| `/v1/catalog.json` | GET | models.dev 形状目录，包含虚拟模型 |
| `/health` | GET | 存活、版本、模型数与熔断摘要 |

---

## 观测头与管理 API

每个经代理的响应都携带诊断头，包括：

`X-OCR-Request-ID`（网关自有 id）、`X-OCR-Tier`、`X-OCR-Routing-Source`、`X-OCR-Model`、`X-OCR-Protocol`、`X-OCR-Variant`、`X-OCR-Thinking-Requested` / `-Actual` / `-Effort` / `-Source` / `-Degraded`、`X-OCR-Failover` / `-Attempts` / `-Path`、`X-OCR-In-Place-Retries`、`X-OCR-Breaker-State`、`X-OCR-Session-ID` / `-Lookup` / `-Ratchet`、`X-OCR-Latency-MS`、`X-OCR-TTFT-MS`、`X-OCR-Gen-MS`、`X-OCR-Upstream-Stream`、`X-OCR-Recovered-Tool-Calls`、`X-OCR-Tool-Markup-Leak`、`X-OCR-Stripped-Signatures`、`X-OCR-Systemone-Upstream`。

管理平面位于 `/api/admin/*`（启用 `webAuth` 时受控制台登录门控）；`/v1` 命名空间保持纯客户端协议：

| 端点 | 方法 | 用途 |
| :--- | :--- | :--- |
| `/health` | GET | 网关健康、版本与熔断摘要。 |
| `/api/admin/status` | GET | 综合状态：熔断器、活跃模型、指标、环境与代理状态。 |
| `/api/admin/metrics` | GET | FinOps 指标：层级分布、token/成本记账。 |
| `/api/admin/usage` | GET | 聚合 token 用量与按 API Key 的细分。 |
| `/api/admin/sessions` | GET | 会话行（过滤：查询、API Key、客户端家族、层级、子代理、内部/一次性）。 |
| `/api/admin/sessions/:id/traces` | GET | 单个会话的链路。 |
| `/api/admin/sessions/:id/snapshot`、`/snapshot/tree`、`/resume` | GET | 对话快照、派生消息树与恢复视图。 |
| `/api/admin/sessions/:id/handoff`、`/handoff/preview`、`/handoff/export` | POST/GET | 将已完成的转录迁移到 Pi / OMP / OpenCode / Claude Code / Codex / Gemini CLI / Qwen Code。 |
| `/api/admin/sessions/:id/snapshot/export`、`/api/admin/sessions/import` | GET/POST | 可移植 `ocr-session` 包导出/导入。 |
| `/api/admin/traces`、`/api/admin/traces/:id` | GET | 分页请求链路与单条详情。 |
| `/api/admin/route-entries` | GET | 持久化路由经验表。 |
| `/api/admin/route-entries/:hash` | PATCH/DELETE | 覆盖或移除一条提示条目。 |
| `/api/admin/quota`、`/api/admin/quota/refresh` | GET/POST | 配额计划、快照、台账；强制重新探测。 |
| `/api/admin/failure-events` | GET/DELETE | 失败台账查询/清理（支持单条删除）。 |
| `/api/admin/health/circuit-breakers` | GET | 熔断摘要；`/reset` 与 `/trip` 手动控制。 |
| `/api/admin/ratelimit` | GET | 实时窗口与限流事件日志。 |
| `/api/admin/config`、`/api/admin/config/raw`、`/api/admin/config/comments` | GET/POST | 结构化配置、原始 YAML 与本地化注释。 |
| `/api/admin/environments` | GET/POST | 环境书集、切换、导出/导入。 |
| `/api/admin/local-models/*` | GET/POST | 本地引擎、模型、下载、规划、运行、监视、设置、构建与调优。 |
| `/api/admin/plugins/*` | GET/POST | 已安装插件、市场、更新、活动与环境预检。 |
| `/api/admin/harness/*` | GET/POST | 技能 / MCP / 运行时插件清单、市场、plan/apply 与 MCP 检视器。 |
| `/api/admin/proxy/*` | GET/POST | 入站/出站代理规则、CA 信任、访问日志、代理内核与全局代理。 |
| `/api/admin/capture/*` | GET/POST/DELETE | 抓取归档浏览、请求详情、媒体与重放。 |

---

## 插件：安装与发布

OCR 不自带任何插件（ADR-0032）—— 集成由运维者自行添加。控制台的**插件市场**读取 GitHub 仓库注册表（`plugins/registry.json`，带官方快照同步），为每个插件显示一张卡片，并安装该仓库发布的包（`method: 'release'`，打包 zip）或从源码构建（`method: 'code'`，git clone + `bun install` + 共享打包器）。已安装插件会与仓库对比以升级，可携带可选环境提示，并与上传的 zip 走同一安装管线。

支持四条扩展轴（`model-service`、`client-gateway`、`client-adapter`、`local-engine`），单个包可通过 `parts` 组合多个。

**→ [编写插件并发布到插件市场](docs/design/zh-CN/plugin-authoring.md)**（[English](docs/design/plugin-authoring.md)）

---

## 常见问题

### Q1：需要在多个配置文件间重复填写 API Key 吗？
**不需要。** `<ocrHome>/providers.json` 与凭据库是唯一真相（ADR-0006 / ADR-0010）；OpenCode 同步作为可选的双向客户端保留。下游客户端使用你在 API Key 页面定义的密钥鉴权，未配置鉴权时任意占位符即可。

### Q2：为什么长对话不会悄悄降智？
朴素路由器会把简短追问（“yes”、“fix line 12”）送给便宜模型，毁掉 100K token 的上下文。OCR 强制执行**单调会话棘轮**：`auto` 对话一旦达到更高层级，后续轮次永不自动降层，且会话钉选到单个物理模型实例。

### Q3：如何保护上游提示词缓存？
会话中途换模型会令上游前缀缓存失效。OCR 将会话钉选到确切物理实例，并采用**原地抖动重试**：瞬时 5xx/超时优先重试同一上游，保住已预热的 prefix 缓存后才进行同层故障转移。提示位置、缓存断点翻译与系统块排序均受缓存完整性规则约束。

### Q4：上游模型失败或额度耗尽时会发生什么？
错误被归为七类：`quota`（按配置冷却硬触发）、`auth`、`rate_limit`（整形退避 / 原地等待）、`server_error`、`timeout`（原地重试再转移）、`network` 与 `bad_request`（不重试）。熔断器对模型、凭据、模型×凭据与供应商作用域独立工作；每次失败的上游调用都记入失败事件台账并显示在失败页。熔断规则可在熔断规则页编辑。

### Q5：可以在本机跑模型并通过同一个网关使用吗？
**可以。** 安装本地引擎（llama.cpp 内置；Strata/PolyStrata/Seppia/llm.asm 为插件），从模型市场或本地模型页下载/导入 GGUF，在运行模型页启动。模型会自动注册为 `local/<name>`，可直接调用并走同一条路由管线，零成本且全程可追踪。自动成员模式不收供应商 `local`；手动梯队可以用显式成员规则认领。运行监视器展示实时吞吐。

### Q6：`/v1` 端点与入站代理有什么区别？
`/v1/*` 是网关自身的推理 API：把客户端基址指向它即可。**入站代理**是 HTTP(S)_PROXY 转发代理，服务于只能通过代理设置改道的客户端（Cursor、Qoder、JetBrains、Antigravity、OpenCode 代理模式）：按主机的规则表决定哪些主机解密后交由 `client-gateway` 插件处理、哪些盲隧道放行、哪些拒绝或经出站代理转发。

### Q7：日志与数据存放在哪里？
每个环境位于 `~/.omnicell-router/envs/<name>/`（默认环境加任意沙箱环境）：配置、供应商/凭据、链路、抓取、快照、模型与插件状态。可用 `OCR_HOME` 或桌面应用的内置数据根迁移，并在环境页切换、导出或导入书集。

---

## 文档

- [DEVELOPMENT.zh-CN.md](DEVELOPMENT.zh-CN.md) — 架构与开发指南
- [docs/adr/README.md](docs/adr/README.md) — 完整架构决策记录（ADR）索引
- [docs/design/protocol-matrix.zh-CN.md](docs/design/protocol-matrix.zh-CN.md) — 协议覆盖与保真矩阵
- [docs/design/directives.md](docs/design/directives.md) — `@ocr-*` 指令参考（英文）
- [docs/design/zh-CN/glossary.md](docs/design/zh-CN/glossary.md) — 观测作用域词汇表
- [docs/design/zh-CN/plugin-authoring.md](docs/design/zh-CN/plugin-authoring.md) — 插件编写与发布
- [RELEASING.zh-CN.md](RELEASING.zh-CN.md) — 发布工程

---

## 许可证

基于 [MIT License](LICENSE) 发布。
