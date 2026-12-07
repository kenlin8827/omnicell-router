# ADR-0048 — Basalt 作为本地引擎：包、目录与启动

- 状态：已接受
- 日期：2026-12-07

## 背景

Basalt（`jesdga95/basalt`）是 Blackwell 原生的推理引擎，从 Strata 分叉而来。它通过一个 HTTP 前端（`serve/server.py`）提供 OpenAI Chat、OpenAI Responses 与 Anthropic Messages 三种协议，读取的是单文件 `.basalt` 包（64 KiB 头、`BASALTMF` 魔数），而不是 GGUF。这些包由厂商的转换器生成，并在 HuggingFace 上以 Hub LFS 文件发布。

三个事实让 Basalt 无法走通用的 GGUF 市场路径：

- **它读不了 GGUF。** `.basalt` 是引擎自己的格式，HF 的 GGUF 搜索和打包器对它没有意义。
- **它只支持 Blackwell**（sm_120、sm_121，GB10 / Windows-on-Arm RTX Spark），需要 CUDA 13 与 NVIDIA 驱动 R580+。没有这套硬件的机器永远拉不起来，所以拒绝必须发生在几百 GB 下载之前。
- **发布归档不是完整安装。** 归档带 `serve/` 与 `requirements.txt`，但不带 Python 解释器和 site-packages。引擎以 `python -m serve.server` 启动，因此 venv 是真正的安装产物，不是可选附件。

ADR-0045 是治理契约：引擎是一个注册的 `EngineDef` 加 `EngineRuntime`；任何模块都不得按 `engine === '<id>'` 分支，控制台从声明渲染能力。Basalt 因此必须经 `registerEngine()` 与现有的目录 / 资产面进入。

## 决定

Basalt 是核心注册的引擎（`ENGINE_REGISTRY = [STRATA, BASALT, LLAMACPP]`）。它声明自己的目标表、发布匹配、运行时、profile、目录与安装资产；核心模块不需要知道 "basalt" 这个词。

### 安装

- 一个构建目标 `cuda13`，覆盖 `win32/x64`、`linux/x64` 与 `linux/arm64`。每个目标都要求 `nvidia-driver`、`nvidia-blackwell` 与 `nvidia-cuda13`；安装路由在下载前拒绝不满足的目标。只有机器报告 Blackwell 与 CUDA 13 时 `recommendTarget` 才回答 `cuda13`，否则回答 `null`（引擎卡片仍然列出，只是不给默认建议）。
- 发布匹配从最新 GitHub release 选择 `basalt-v<version>-<platform>-<arch>.<ext>`。v0.7.1 的大小与 sha256 被固定在控制台；更新版本的摘要来自 GitHub API 的 `digest` 字段。
- 厂商仓库只声明一次，即 `BASALT_REPO`（`jesdga95/basalt`），发布查询拨打的正是拼装归档 URL 所用的同一个字符串。声明两份——引擎定义写 `jesdga95/…` 而 `resolveRelease` 手写 `jesdga/…`——就是一对漂移孪生，症状只有一个 404：安装死在查询阶段，一个字节都没动，控制台只能说「发布查询失败」。今后账号迁移或仓库改名是一个常量，而不是满仓库找提到厂商的 URL。
- 抛出的发布查询错误（连接重置、TLS 失败）会以线性退避（600ms、1.2s、1.8s）最多重试四次，且等待可被取消立即打断；HTTP 应答（404、403、限流）第一次就是终局。重试服务器已经给出的判定什么也改变不了。次数来自实测而非口味：在运维机器上背靠背读取 `api.github.com` 会连续重置三次然后成功，而间隔约一秒的同样读取从未失败——两次的预算仍会让那次点击失败。重试耗尽时报 `release-lookup-failed` 并带上最后一次抛出的消息，绝不编造状态码。
- Python 前端是一个 `front-end` 类型的 `EngineAsset`（`id: python`，名称 `.venv`）。只有引擎本身装好后才会提供它，位置是 `<ocrHome>/basalt/runtime/.venv`，安装方式是 `python -m venv` 加 `pip install -r <installDir>/requirements.txt`。网关优先使用 `OCR_BASALT_PYTHON` / `BASALT_PYTHON`，然后 `py -3.12`、`python3.12`、`python3`、`python`；没有 3.12+ 时以 `python-missing` 拒绝。pip 运行继承模型市场的外出环境，因此能经网关代理访问 HuggingFace 的机器也能访问 PyPI。
- 缺 venv 是 `front-end-required` 判定并点名资产行，而不是「这个模型不能跑」：权重仍然可以安装，修复只是引擎页上的一次点击。
- CUDA 13 运行库是显式的机器前提，在任何 spawn 之前检查。发布归档不带 CUDA 库（厂商平台文档：「在库路径上（Windows 上是 PATH）」），缺它们的机器会启动前端、加载包，然后在引擎第一次 CUDA 调用时以裸的 DLL-not-found 死掉——直接实测过：在 PATH 前面加上 CUDA 13 工具包的 bin 目录之前，`basalt.exe` 回答 `0xC0000135`。`basaltCudaRuntimeDir()` 按以下顺序寻找：运维者的固定值（`OCR_BASALT_CUDA` / `BASALT_CUDA`）、每个 PATH 条目、工具包的默认安装根（Windows 上是 `...\CUDA\v13\bin`，其他平台是 `/usr/local/cuda/lib64`），探测 `cudart64_13.dll` / `libcudart.so.13`。在 PATH 之外找到的目录会被前缀到 spawn 环境的 PATH 上，因此运维者从未加入 PATH 的工具包也能启动。找不到时，`serves()` 在前端被询问之前就给出 `cuda-runtime-required` 判定——family 为真，包仍然可以安装——因为启动一个引擎无法加载的前端是崩溃重启循环，不是启动。

### 目录

市场锚定在厂商的 Hub **所有者**上，而不是一张提交的清单（ADR-0045 2026-12-07 修订）。`BASALT_OWNER` 是 `jesdga`；该所有者发布的每个带 `.basalt` 文件的仓库都是一个家族，每个这样的文件都是一个尺寸。于是本构建发布之后才上传的包，在下一次访问市场时就能拿到——这是唯一能在厂商活跃时存活的行为。

`runtime.catalogLive()` 读取 `GET /api/models?author=jesdga`，然后对每个仓库读一次 `/api/models/<repo>?blobs=true`（并发 4、每个 15 秒、整个扇出 20 秒预算、按出口缓存十分钟）。每个行携带：

- 仓库当前的 40 字符 `sha` 作为 revision；
- 一个 `ready-pack` 文件，`role: 'pack'`，精确字节数与 LFS sha256；
- `anchor` 等于该文件；
- `requires: ['nvidia', 'nvidia-blackwell']`。

所有者清单**不带** `filter=gguf`：`.basalt` 包不是 GGUF，共享搜索的默认值会恰好藏掉这次读取存在的意义所在的行。

`BASALT_CATALOG`（`backend/src/local/basalt/catalog.ts`）没有被替换，而是换了职责：

- **文案补充。** Hub 知道大小与摘要，但不知道一个家族是聊天/代码/推理，也不知道一行该怎么写。按仓库索引的甄选文案提供标题、`by`、简介与标签，许可证只在卡片没有声明时使用——重新授权不该被一张陈旧的表掩盖。自定义许可证读 `cardData.license_name`（`qwen-community-1.0`），而不是 HF 与之配对的 `license: other` slug。
- **离线回退。** 代理失效或 Hub 答不出可用内容时，仍然渲染固定的表而不是空标签页。目录的 `version` 说明是哪一张：`jesdga/<日期>` 是实时读取，`basalt-hf-2026-12-07` 是回退。
- **同步的 `catalog()`。** `layoutComponentFor` 在每次模型扫描时索引 `runtime.catalog()`，所以提交表保持同步答案，实时读取是独立的 `catalogLive()` 接缝。

一个仓库读取失败会被跳过而不是致命。甄选家族只有在所有者对其仓库的卡片答出没有任何 `.basalt` 文件时才被丢弃——那是厂商删除了包；读取失败、预算耗尽、或清单从未提到的仓库（提交表里的 ERNIE 包发布在另一个账号下）都保留其提交行。没有 LFS 摘要或尺寸为零的包不会被提供——无法校验的下载不是一行。

甄选家族包括 Qwen3.8-Flash-Next（11 个尺寸）、DeepSeek-V4.1-Flash（3 个）、Qwen3.8-27B、Qwen4-35B-A3B、Qwen3.6-35B-A3B、Hy4-flash、Inkling-2-Mini、ERNIE-5.5-Flash 与 Gemma-4（3 个），它们保持提交的顺序；所有者之后发布的新家族排在后面，最新的上传优先。

两张表里都没有的 `.basalt` 文件仍可被引擎服务（魔数检查）；目录只控制市场提供什么、控制台能描述什么。

### 机器门

检测现在把 `nvidia-smi --query-gpu=compute_cap` 作为独立调用解析。显存查询保持分离是刻意的：`compute_cap` 是较新的字段，把它折进显存查询会让旧版 nvidia-smi 拒绝整个调用，连显存一起丢失。存在 NVIDIA 栈时额外产出两行检查，`nvidia-blackwell`（计算能力 12.x）与 `nvidia-cuda13`（驱动报告的 CUDA 主版本 >= 13）；没有 NVIDIA 的机器两行都不出现，因为缺失的行在每台 AMD/Mac 上都会被读成失败。

`EngineDetectSummary` 带 `blackwell?: boolean`（缺失即 false），测试与旧调用方继续编译。`catalogModelGate` 认识 `nvidia-blackwell` 记号：没有 NVIDIA 回答 `needs-nvidia`，旧 GPU 回答 `needs-blackwell`。`gateBlocksDownload` 包含 `needs-blackwell`，因为硬件事实无法靠安装某个部件解决。

CUDA 那行读的是驱动 banner，而 banner 的字段名变过：600 系驱动打印 `NVIDIA-SMI 621.14` / `KMD Version: 621.14` / `CUDA UMD Version: 13.5`，而不是旧的 `Driver Version:` / `CUDA Version:`（在驱动 621.14 + RTX 3060 上实测）。只认旧拼写时，明明满足 CUDA 13 的机器会报告 "CUDA version not reported"，于是拒绝它自己要求的 `cuda13` 目标。`parseNvidiaBanner` 同时接受两种拼写，设备行靠 bus id 锚定，进程行永远不会被读成 GPU 名字。

### 启动

`placement` 是 `engine`：包本身已经带有专家与草稿层，网关从不规划 `-ngl` 层数。`resolveCtx` 把请求的上下文夹到引擎的 262144 上限，默认 32768。

启动计划在 `<ocrHome>/basalt/configs/<model>-ctx<ctx>.json` 写 v2 `basalt_config.json`：

```jsonc
{
  "version": 2,
  "models": [{
    "model": "<absolute .basalt path>",
    "alias": "<registered model name>",
    "max-context": 32768,
    "kv": "int8",
    "vision": "off"
  }],
  "engine": { "resident-experts": true },
  "server": { "host": "127.0.0.1", "port": <run port> }
}
```

`gpu`、`gpu-mode`、`max-running` 与非 off 的 `vision` 只在运维设置过时写入。拉起的进程是 venv 解释器运行 `serve/server.py --config <file> --engine-bin <basalt binary>`，cwd 为引擎安装目录（这样 `serve/` 与二进制都能解析），并设置 `VIRTUAL_ENV`。`extraArgs` 原样追加。预览路径报告同样的文件与内容，但不落盘。

一次运行一个模型。Basalt 的多模型交换路由被推迟：网关已经拥有模型选择，让两个路由器交换进程会让 run 行、端口与停止契约变得含糊。

### 就绪

Basalt 的页面在 HTTP 服务一启动就返回 `/health` 200，并在加载包时报告 `loading: true`。`EngineRuntime.ready?(health)` 是新增的钩子（ADR-0045 修订）：runner 解析 body，只要 `loading` 不是 true 才把 run 从 `starting` 转成 `ready`。无法解析的 body 仍算 READY，这样不认识的载荷永远不会挂住一次启动。

### 模型库

`.basalt` 是 `.gguf` 旁边的可扫描权重文件：`metaScannable` 接受它，`nameBaseFor` 去掉扩展名，导入把它当单文件接受（没有分片语法），`servedNameFor` 回落到同样的 stem 规则。`META_SCAN_VERSION` 从 13 升到 14，让 Basalt 判定出现之前缓存的行走重新扫描。

## 拒绝词汇

| 代码 | 含义 | 解除方式 |
|---|---|---|
| `needs-nvidia` | 没有 NVIDIA 驱动 | 硬件 |
| `needs-blackwell` | NVIDIA GPU 低于 sm_120 | 硬件 |
| `cuda-runtime-required` | 库路径上没有 CUDA 13 运行库 | 安装 CUDA 13，或固定 `OCR_BASALT_CUDA` |
| `front-end-required` | venv 资产未安装 | 安装 `python` 资产 |
| `python-missing` | PATH 上没有 Python 3.12+ | 安装 Python，或固定 `OCR_BASALT_PYTHON` |
| `engine-not-installed` | 引擎记录缺失 | 安装 `cuda13` |

控制台的 `catalogGateNeedsBlackwell` 文案与通用的前端句子是唯一新增的 UI 字符串；所有结构性表面（标签页、行、资产、profile 字段）都由上面的声明渲染。

## 后果

- Blackwell 机器通过与其他引擎相同的页面获得安装 + 市场 + 运行；旧机器能看到引擎与目录，但每次下载都在字节移动前以 `needs-blackwell` 拒绝。
- Python 是显式的运维前置条件。这是诚实的：厂商归档不带解释器，而静默使用系统 Python 加错误的包正是这里要避免的失败模式。
- 目录跟随厂商，而不是跟随一次发布。新的上传在下一次访问市场时出现；Hub 不可达时回退到提交表，其 `version` 会说明这一点。陈旧的尺寸不可能出现（行是从 Hub 读的），而甄选行的身份保持稳定，因为 `catalog()` 始终由提交表作答。
- CI 没有 Blackwell 机器。回归面固定配置形状、目录完整性、实时表的形状与回退、机器门、profile 归一化、启动 argv、就绪与 `.basalt` 导入；真实加载是运维机器上的测试。

## 回归面

- `backend/tests/local/basalt-runtime.test.ts` — 配置形状、包魔数、venv 缺失/存在判定、启动 argv 与派生配置、预览、就绪、`.basalt` 导入。
- `backend/tests/local/basalt-index.test.ts` — 提交表的 revision/大小/sha256、布局与 anchor 一致性、目标/推荐矩阵、发布匹配、`needs-blackwell` 门与下载拦截。
- `backend/tests/local/basalt-catalog-live.test.ts` — 所有者清单成为市场表、甄选文案与顺序、无摘要文件被丢弃、一个坏仓库被跳过、Hub 不可达时回退到提交表。
- `backend/tests/local/engine-registry.test.ts` 与 `backend/tests/local/` 其余套件 — 注册表顺序、门顺序与现有引擎。
