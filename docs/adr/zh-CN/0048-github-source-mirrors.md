# ADR-0048 — 匿名 GitHub 读取走运营者镜像

- 状态: 已接受（已实现）
- 日期: 2026-12-11
- 修订: 2026-12-13——仓库源码归档也可走镜像
- 修订: 2026-12-16——控制台提供预设镜像建议（点击添加，默认不启用任何镜像）
- 修订: 2026-12-17——传输中途瞬时失败按已落盘前缀退避重试；配置镜像时仍启用并行分段（选定一个支持 206 的源，失效时把连续前缀压实并交给跨源顺序路径）；换源时若镜像对 tail Range 返回 200，不再在所有候选尝试前删除摘要固定的前缀
- 关联: ADR-0007（配置书本集）、ADR-0010（provider 定义真值）、ADR-0030（产物传输）、ADR-0043（校验下载）、ADR-0059（并行分段下载）

## 背景

GitHub 几乎是本网关所有产物的上游：网关自身、llama.cpp 构建与 Clash 内核的 release 查询；本地运行时、Mihomo 及其 geo 数据库的 release 资产；harness 市场与插件注册表的 raw 文件、API 读取；运营者添加的市场仓库的匿名 `git clone`。在中国大陆，这些主机经常不可达或被限速，于是网络策略本身正常，安装与市场读取仍然坏掉。

网关已有**出口**代理（Clash 或手动 URL），ADR-0030 也把 `downloadMirrors` 作为某个客户端 hook 的运营者配置。两者都回答不了这一类故障：全局 HTTP 代理不一定配置，而镜像列表是公开源的属性，不是某个包的属性。需要的是一套 GitHub 专用、所有消费者共享的策略，并满足三条硬约束：

1. **绝不把秘密发给镜像。** 带 PAT、Cookie 或凭证头的请求是针对 GitHub 的认证请求，不是公开读取。
2. **绝不安装未校验的字节。** 镜像可以回一个看似正常的 200 HTML 拦截页；已发布的 `sha256` 才是权威。
3. **默认不内置任何镜像。** 镜像是区域网络的变通；把 `gh-proxy.com` 写进产品等于把所有运营者的流量送给第三方主机。

## 决定

一个源选择模块 `backend/src/utils/github.ts` 拥有整套策略。任何消费者都不得自建回退列表。

### 1. 配置是有序的 HTTPS 前缀或模板列表

`github.mirrors: string[]`，默认为空，最多 `GITHUB_MIRRORS_MAX`（8）条。每条是：

- **前缀**——`https://gh-proxy.com/`——完整源 URL 会拼在后面（`https://gh-proxy.com/https://github.com/...`）；或
- 恰好带一个 `{url}` 占位符的**模板**——`https://mirror.example/{url}`。

`parseGitHubMirrors` / `expandGitHubMirror` 是唯一的读取者。它们只接受 HTTPS，拒绝凭证、查询串、片段与重复占位符，补齐末尾斜杠，去重，并返回被拒绝的条目，使保存返回 `400` 而不是静默丢弃。裸 `https://github.com/` 会被跳过：源站本来就是最终回退。该列表属于 schemaVersion 12（`migrations/v11-to-v12.ts`），保存处理器在写入前校验并在同一轮刷新运行时快照，因此控制台编辑器（**设置 → 镜像代理 → 镜像前缀**）无需重启即可生效。编辑器提供一份精选的主流镜像预设（点击切换添加）和自定义输入框；预设只是供运营者添加的建议，绝不预先启用。另有服务端测试动作（`POST /api/admin/integrations/github-mirror-probe`），通过模型市场出口对每个预设和已配置镜像并行探测每种传输形态的代表资源——raw 文件、`api.github.com` 查询、仓库源码归档与匿名 git smart HTTP 广告——全部通过才算成功；每路响应都校验内容（200 拦截页、HTML 404、非 gzip 归档均判失败），因此 raw 通但 API 不通的残缺镜像会被如实报为失败。该动作只做测量，不写配置、不改变健康状态。

### 2. 只有匿名公开资源形态可用镜像

`classifyGitHubUrl` 命名可由镜像服务的形态：

| 类型 | 主机 / 路径 |
|---|---|
| `api` | `api.github.com/*` |
| `raw` | `raw.githubusercontent.com/*`、`github.com/*/raw/*` |
| `asset` | `github.com/*/releases/download/*` |
| `archive` | `github.com/<owner>/<repo>/archive/*` |
| `page` | `github.com/<owner>/<repo>/releases[/latest\|/tag/<tag>]` |
| `git` | `github.com/<owner>/<repo>.git` |

此外还要求 `GET`/`HEAD`，且不存在 `Authorization`、`Cookie`、`Proxy-Authorization` 与 `GITHUB_TOKEN` 类请求头。重定向目标永远不会被改写：包装器在原始 fetch 内跟随重定向，因此镜像 302 到 `objects.githubusercontent.com`（或任何地址）时，后续请求直连那里，不再经过镜像。

### 3. 读取失败切换；下载并发竞速

`githubFetch(fetchImpl, egressKey)` 包装一条**已经绑定出口**的 transport（本地出口、代理 fetch、插件出口），绝不重新解析出口。对每个可用 URL 构造 `githubSourcesFor`：未采样的镜像按配置顺序，已采样的按上次成功首字节时间排序，源站永远最后。源站永远不会被跳过，且当所有镜像都失败时，源站的回答才是权威。传输失败、首字节期限、403/408/429 或 5xx 的镜像会被降级一个窗口（`10 分钟`，限流为 `1 分钟`）并跳过；其余 4xx 属于资源本身，只在本次调用中继续落到下一个源。

内容失败也算失败。API 读取返回 `2xx text/html` 时，那是拦截页或登录页而不是 JSON，该镜像按 `content` 降级并尝试下一个源。小读取经过 `transport.read` 时，如果调用方的解析器拒绝响应（例如 release 页面没有预期 tag），镜像同样按 `content` 降级并重试源站一次。镜像计时器只约束响应头；响应头期限内没有读完的大 body 不会因为该期限被中止。冷 clone 探测并行执行，N 个镜像只花一次八秒探测，而不是串行 N 次。

小读取按顺序切换，不做并行复制：API 元数据、raw 文件与更新查询很便宜，多一份拷贝会消耗 GitHub 的匿名配额。大 release 资产相反——字节数占主导——所以 `downloadAssetToFile` 让所有候选源竞速前 `GITHUB_RACE_BYTES`（256 KiB），第一个达到阈值（或最快完成更小文件）的源获胜，其余取消并由它继续；8 秒期限会提升已读字节最多的源并从零重试。一分钟内低于 32 KiB/s 的镜像会被切走，同时保留有效的 `.part` 前缀供下次续传。续传流在声明的 content-range/content-length 总量处停止，所以主机给出更宽的 range 也不会把多余字节追加到文件末尾。

跨源续传只在调用方提供了已发布 `sha256` 时允许；没有摘要时，只有写入 sidecar 的源可以继续该 part。失败尝试已经增长 part 时，下一个源的 `Range` 从**当前文件大小**开始，而不是尝试前记录的大小，最终摘要仍校验拼接后的字节。竞速或续传后的摘要失败无法定位是哪个源写坏了字节，因此本次调用中贡献过字节的所有镜像都按 `content` 降级，part 被丢弃，剩余源从零重来。源站不进健康度降级，但本次调用会被标记失败，从而保证循环终止。

### 4. Git clone 改写 URL，不代理进程

镜像可能实现、也可能不实现 smart HTTP clone 协议，而一个返回 HTML 的改写会让 `git` 在重试前就失败。`githubCloneSourcesFor` 探测 `<mirror>/<repo>.git/info/refs?service=git-upload-pack` 是否返回 `application/x-git-upload-pack-advertisement`，把结论缓存 10 分钟（30 分钟 stale 窗口内先服务旧结论，同时后台只跑一个刷新），并且只提供前缀——`{url}` 模板无法用 Git 的 `url.<prefix>.insteadOf` 表达。`gitEnvFor` 把改写与代理放进 `GIT_CONFIG_KEY_*`/`GIT_CONFIG_VALUE_*`（只被一个子进程继承，绝不出现在 argv），并设置 `GIT_TERMINAL_PROMPT=0`、单一 HTTP 版本、低速保护与空 credential helper。私有 clone 改用带 token 的 `http.extraheader`；token 与镜像在构造上互斥，所以镜像永远拿不到凭证。

### 5. 网关的每个 GitHub 请求与 clone 都经过该模块

- 网关自更新与客户端更新检测：版本 API 外挂 `githubFetch`；release 页面仍保留浏览器直连。
- 本地运行时与引擎安装：release 元数据用 `localGitHubTransport()`；资产下载用 `githubSourcesFor` + 竞速下载器。
- Clash 内核、geo 数据库：`githubSourcesFor` + 竞速下载器；Mihomo 的 release 页面回退属于 `page` 类型读取，同样会切换镜像。
- Harness 市场（浏览、星标、详情、运营者源的探测/重扫、GitHub skill 解析器）：市场 transport 统一包装一次；`probeMarketplace` 自行包装 transport，使 HTTP 路由、重扫调度器与原生市场导入共享同一套切换；skill 解析器的仓库 tarball 是 `api.github.com` 资源，因此与其他 `api` 读取一样切换镜像（非 API 的 `github.com/<owner>/<repo>/archive/...` URL 不属于任何类别，保持直连）。
- 插件市场 API 读取使用插件出口 transport 再包 `githubFetch`；插件源码 clone 使用上面的 clone 策略。
- Harness 市场的 staging clone（Kimi 的本地路径安装）走 clone 探测与改写路径。厂商原生命令（`droid plugin marketplace add <url>`、厂商 CLI 自己拉起的包管理器）属于厂商自己的网络；网关既不改写它的 argv，也不声称覆盖它。
- ADR-0030 的每个 hook 的 `downloadMirrors` 仍是独立机制：它是客户端包自身的事，不会被静默合并进这个列表。

## 后果

- 被封的 `api.github.com` 可以由任何实现该 API 形态的镜像服务；只转发 release 的镜像会自然落到下一个源。
- 启动后的第一次读取没有时序历史：所有未采样镜像都按配置顺序排在源站之前尝试。每次成功都会改进排序，失败则降级。没有启动时的探测风暴；冷 clone 探测按需触发且并行。
- 健康度按 `(出口, 类型, 源)` 隔离，所以一个“资产可用但 API 不可用”的镜像不会被全局判死。API 的 `2xx text/html` 回答和被解析器拒绝的小读取都会把该镜像按 `content` 降级；release 资产由摘要保护，摘要不匹配会降级每一个贡献过字节的镜像。
- 只检查状态的消费者仍无法在传输层识别 raw 读取返回的 `200 text/html`；带摘要的资产和结构化读取能抓住它，其他消费者会在自己的解析阶段失败。
- `gh-proxy.com` 只是合法前缀示例，不是默认值。控制台附带一份简短的主流镜像建议列表供一键添加，但默认配置列表仍为空：运营者不添加，就不会启用任何镜像。

## 备选方案

- **只靠全局出口代理。** 否决：它改变所有流量、不一定配置，且只封 GitHub 时帮不上忙。
- **写死 `gh-proxy.com` 回退。** 否决：所有运营者共用一个第三方主机，没有区域选择，还引入新的隐私/可用性依赖。
- **各消费者自建镜像列表。** 否决：漂移双胞胎。新的 GitHub 消费者必须 import 该模块，而不是重新实现选择。
- **让认证请求也走镜像。** 否决：镜像会拿到凭证与私有仓库内容。
- **所有 API 读取都并行竞速。** 否决：重复消耗匿名配额，为几 KB 增加负载；竞速只留给资产。
