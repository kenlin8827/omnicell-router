# 编写插件并把自有插件仓库注册到 OCR 插件市场

这份指南写给**插件作者**：如何构建 OmniCellRouter（OCR）插件包，以及如何让它出现在控制台的插件市场中。

它是**任务指南**，不是规范。它引用的契约各自由其文档拥有——这里只说明该看哪一份，以及市场会怎样对待你的仓库：

| 问题 | 归属文档 |
|---|---|
| 插件是什么、宿主 SDK 暴露什么 | [ADR-0017](../adr/zh-CN/0017-client-gateway-plugins.md)、`backend/src/plugins/types.ts` |
| 一个包，多条扩展轴 | [ADR-0028](../adr/0028-multi-part-plugins.md) |
| 打包是自包含的、`apiVersion` 门禁 | [ADR-0017 §6](../adr/0017-client-gateway-plugins.md)、[ADR-0036](../adr/zh-CN/0036-plugin-engine-versioning.md) |
| 模型服务的 catalog 定义 | [ADR-0035](../adr/0035-one-catalog-def-contract.md) |
| 市场如何读取与安装 | [ADR-0037](../adr/zh-CN/0037-plugin-market.md) |
| 观测词汇（`request`、`turn` 等） | [术语表](./glossary.md) |

---

## 1. 你要构建的是什么

插件是一个**自包含的包**：一个打包好的 ESM 入口，加上该包携带的资源，压成一个 zip。安装时它不是源码树——宿主只 import 一个文件。

共有三条扩展轴（ADR-0028）。选一条，或在同一个清单里选几条：

| 轴 | 你提供的能力 | 声明方式 |
|---|---|---|
| `model-service` | **出站** wire：OCR 可把模型路由到你的厂商 | `wires: ['your-wire']` |
| `client-gateway` | **入站**声明：你的产品流量经 ingress 代理进入 OCR | `hosts: ['api.vendor.example']` |
| `client-adapter` | Client Hub 钩子：某个 AI 客户端的安装/卸载/状态 | `createPlugin` 返回结果中的 `clientAdapter` |

多数作者从 `model-service` 开始。

### 命名：id 是一个路径片段

`plugin.json` 的 `id` 会成为目录名（`<pluginsRoot>/<id>.zip`、`unpacked/<id>/`），所以它是一个 slug：

- 小写 `a-z`、数字、`-`；必须以字母数字开头；
- **仓库目录名必须等于 id**——`plugins:build` 会拒绝不一致（`scripts/build-plugins.ts`）；
- 以 `ocr-` 开头的 id 保留给应用自有包：运维方安装这样一个包会被拒绝。

如果产品有两个半边，用**方向**命名，而不是厂商——插件 id 说的是**哪半边**，因为二者是平级的：

```
vendor-gateway     入站半边（ingress 代理声明）
vendor-models      出站半边（model-service wire）
```

裸 `vendor` 说不清是哪半边，不要用。

---

## 2. 最小的可用 `plugin.json`

`plugin.json` 是**唯一**的清单真相：打包器在构建时校验它，加载器在加载时校验它，市场在为它生成卡片时也校验它。同一个校验器，所以你测到的就是会发布的。

```json
{
  "id": "acme-models",
  "name": "Acme Models",
  "version": "0.1.0",
  "apiVersion": 3,
  "type": "model-service",
  "wires": ["acme"],
  "description": {
    "en-US": "Acme's models, routed through this gateway.",
    "zh-CN": "通过本网关路由的 Acme 模型。"
  },
  "logo": "logo.svg"
}
```

新手最容易搞错的两个字段：

- **`apiVersion` 是插件契约版本，不是你的语义版本。** 它是一个整数，目前是 `3`（ADR-0036；引擎 3 即 ADR-0048 新增 `local-engine` 轴的那一代）。网关**仍然实现契约 `2`**，所以已有的 `apiVersion: 2` 包照常加载、一个字节都不用改——不要为了把这个字段抬到 3 而重新发布旧插件。声明你开发时针对的契约；声明了已退役（`1`）或未知（`4` 及以上）契约的包会被停放为一行禁用的 `incompatible`。
- **`version` 是你自己的版本**，且必须是网关能比较的版本（`0.1.0`、`1.4.2-rc.1`）。市场的更新检查把它与已安装版本比较，所以解析不了的版本字符串会**静默让升级失效**。

常见可选字段（各自在 `backend/src/plugins/types.ts` 有完整说明）：

| 字段 | 作者为什么需要它 |
|---|---|
| `logo` | 卡片的品牌图标；仓库相对路径，由控制台提供 |
| `description` | 字符串或语言映射——卡片文案 |
| `changelog` | 最新在前的发布说明，渲染方式与已安装插件相同 |
| `presets` | 本包可预置的 provider 定义 |
| `configSchema` | 运维方可调设置，由控制台通用渲染 |
| `state` | **你**写入 `<ocrHome>` 的文件——卸载时必须删除的内容 |

`state` 值得特别提醒：把你写的一切都列进去（令牌、会话映射、sidecar）。卸载会精确删除这些；你漏掉的会永远留在运维方的磁盘上。

---

## 3. 编写入口

包导出 `createPlugin(host)`，返回每条已声明轴对应的对象。model-service 返回 provider 工厂：

```ts
import type { ModelServicePlugin, ModelServicePluginHost } from '../../backend/src/plugins/types.js';

export function createPlugin(host: ModelServicePluginHost): ModelServicePlugin {
  return {
    createProvider: (config) => new AcmeProvider(config),
    // 声明所有拨号都经 host.fetch，核心的代理分流才会生效，
    // 追踪也才能如实标注出口（ADR-0022）。
    dialsViaHostFetch: true,
  };
}
```

宿主 SDK 有四条规则，忽视时会静默出错：

1. **经 `host.fetch` 拨号，绝不用全局 `fetch`。** 全局的那个完全无视运维方的出口代理——无论他们怎么配置你都直连，追踪也无法报告字节去了哪里。
2. **抛出宿主注入的类。** `host.UpstreamError` 与 `host.IrUnsupportedError` 在编排器里按 `instanceof` 匹配；外形相同的普通对象不会被分类、重试或正确呈现。
3. **无法忠实承载的就拒绝。** 目标表示法承载不了的参数是 `400 unsupported_parameter`（经 `IrUnsupportedError`），绝不静默丢弃。丢掉 `response_format` 或一个工具定义会击垮 agent loop，而且没人看得出原因。
4. **随包资源从 `host.pluginDir()` 解析。** 包是一份被摊平的 `index.js`；由内层源模块 `import.meta.url` 推出的路径在打包后不存在。prompt、proto 与数据文件必须从这个唯一资源根读取。

任何必须**活过一次升级**的东西（设备身份、会话表）放在 `host.ocrHome()` 下，绝不放 package 旁边。

---

## 4. 本地构建与测试

你的仓库按它放进检出时的样子布局：

```
your-repo/
  plugin.json
  index.ts
  logo.svg
  package.json          type: "module"，加上你自己的运行时依赖
  tests/
```

按发布时的方式构建：

```bash
bun install
bun run plugins:build        # 在 OCR 检出里，把你的仓库放在 plugins/<id>/
```

打包器（`backend/src/plugins/pack.ts`）会做四件事，你应该预期到：

- **把第三方导入内联进一个 ESM 入口**——编译后的宿主无法从磁盘解析包，所以纯源码包会被拒绝；
- **拒绝残留的外部说明符**——如果报 `still references external packages (…)`，请改为静态导入；
- **拒绝 `import.meta.require`**——该 API 只存在于 Bun；包必须也能在 Node 入口运行；
- **是确定性的**——相同源码产出相同字节，所以 `--check` 可用于 CI。

在开发网关里加载：

```bash
bun run dev                  # 加载检出中的 plugins/
# 然后在控制台：插件管理 → 重新加载
```

发布前还值得跑两项检查：

```bash
bun run plugins:check        # 打包器 --check + 插件源码 typecheck
bun run plugins:typecheck    # 对照线上宿主类型检查契约漂移
```

typecheck 比看上去更重要：Bun 只转译。宿主方法多一个参数——例如执行器新增 `sessionId`——没有它就会静默发布。

---

## 5. 发布，让市场可以安装你

市场**不会**构建你的仓库。它读取你的清单，然后按注册表条目声明的方式，用以下两种方法之一取得包。

### 5a. `method: 'release'`（推荐）

把打包好的 zip 附加到 GitHub release。市场按顺序查找：

1. 名为 **`<id>.zip`** 的 release 资源（如 `acme-models.zip`），或
2. 最新 release 上**唯一**的 `.zip` 资源。

市场强制的条件：

- 该资源必须是 `plugin.json` 声明**与卡片相同 id** 的包——被替换的资源会在安装前被拒绝；
- release tag 建议是版本号（`v0.4.0` → `0.4.0`），这样更新检查才是同类比较。非版本形状的 tag 会回落到读取该 ref 的 `plugin.json`。

为什么这是默认：运维方机器上不构建任何东西，安装不会因缺工具链而失败，而且**你测过的产物就是他们拿到的产物**。

### 5b. `method: 'code'`

市场克隆你的仓库、运行你自己的 `bun install`、并用同一个打包器打包。在无法发布 release 资源时使用它，并清楚代价：

- 运维方机器上需要 **`git` 与 `bun`**——缺失时卡片显示 `缺少 git/bun` 并禁用安装；
- **你的依赖安装会在他们的机器上执行**。安装你本身已经是在给予这份信任，但正因如此 `code` 必须按条目启用、绝不作为默认；
- 构建布局是 `<workspace>/plugins/<id>/`，且 `<workspace>/backend` 指向**网关的** backend，因为参考插件在运行时会导入内核助手（`../../backend/src/plugins/catalog-def.js`）；`<workspace>/node_modules` 指向**网关的**依赖树，因为参考插件也会按裸说明符导入网关自己的依赖（`protobufjs`）。即便如此仍无法满足的树，会以一条点名无法解析说明符的句子拒绝；
- **私有**仓库无需额外处理：发现它的那个**源**上的令牌同时认证 `git clone`（市场绝不把它放到命令行上），而 `egress: 'proxy'` 会让克隆与依赖安装走与读取卡片相同的那条出站线路。GitHub **拒绝**的令牌会匿名重试一次，因此过期令牌不会弄坏公开仓库的安装——它只会让真正私有的仓库失败。

`code` 的版本语义：**最新 = 默认分支**；旧版本只能靠 **tag** 到达（卡片会列出你的版本型 tag）。升级走默认分支，而不是注册表的 pin。

### 5c. 私有仓库

私有插件仓库可以安装，但它对匿名读取返回 **404**——GitHub 不区分「私有且你看不到」与「不存在」。没有凭据时，市场卡片看上去就是「插件不存在」。

**令牌属于安装方，而不属于你。** 客户对你们组织的仓库没有权限，所以客户自己的 GitHub PAT 在这里毫无用处：真正可用的是**你签发给他们的**令牌——**fine-grained**、只读、Repository access 里只列插件仓库、并设置过期时间。把它当作**授权凭证**，而不是身份。

安装侧会这样使用它（市场页的 **插件源** 抽屉）：

| | |
|---|---|
| 存放位置 | **源**上的 `token` 字段，位于 `<ocrHome>/plugins/market.json`。没有市场级令牌：受版本管理注册表命名的仓库用 `GITHUB_TOKEN` 读取 |
| 优先级 | 对该源仓库的**每一次**读取都只用该源自己的令牌——列举、清单、logo、tag、安装包下载，以及 `code` 构建的 `git clone`（令牌经子进程环境传入，绝不走 argv）。注册表仓库没有源，因此使用 `GITHUB_TOKEN` |
| 验证 | **同步**会为每个源询问 GitHub 一次，并记下失败**原因**（`401` 过期、`404` 看不到）——直接标在该行上 |
| 控制台可见性 | 仅 `authenticated`，以及 `github_pat_…abcd` 提示 |

源的令牌不会以值的形式到达控制台，所以编辑表单只能表达**保持**、**替换**或**清除**。

两点需要提前规划：

- **通常失败的是「范围」而不是「有效性」。** 没有列出你仓库的 fine-grained 令牌是有效的但无用；市场会报告 `missing-or-private` 并给出修法，而不是说「找不到」。
- **令牌会随环境导出一起流出去。** `ocr-env` 归档按设计包含 secrets，所以导出环境等于把令牌交给接收方。

### 5d. 不必逐个点名仓库：插件**源**

运维方不必把仓库逐个写进注册表。市场页的 **插件源管理** 抽屉接受一个目标——`owner`、`owner/repo` 或 `owner/pattern*`——外加一个**可选**令牌，然后 **同步**：

```
omnicell-router-plugins                    该组织的全部仓库
omnicell-router-plugins/qoder-*            匹配的那些
omnicell-router-plugins/qoder-cli-models   恰好一个
```

没有令牌的源只扫描**公开**仓库；只有当它指向私有仓库时才需要 fine-grained PAT。

扫描写出一份索引到 `<ocrHome>/plugins/source-index.json`——绝不写进受版本管理的 `plugins/registry.json`。市场把两者一起显示：来自受版本管理注册表的卡片标记为 **官方**，扫描来的卡片则标注**发现它的那个源**。

使用前需要知道的：

- **每个候选仓库消耗一次 API 调用。** 列举接口只返回元数据，所以确认「它是插件」必须读它的 `plugin.json`。
- **同步会替换上一份索引。** 它是当前源的快照。
- **同时出现在两处的仓库只保留一张卡片，并读作「官方」**——你刻意写的条目胜出，扫描不会给它重新贴标签。
- **添加源、或改动其范围/令牌后会自动扫描一次。** 添加与编辑写入列表，而「改变扫描所读字段」的保存会随后在后台发出标题栏的**同步**动词，于是新范围下的仓库无需第二次点击就会出现；仅改标签的保存不扫描任何东西。替换令牌会丢掉该行旧的扫描判定，于是它显示「尚未扫描」，而不是汇报上一把凭据的结果。
- **范围可以编辑。** 在同一个「编辑」对话框里改即可；标签、令牌与添加时间都会保留，保存后会对新范围扫描一次。新范围必须是合法的 `owner` / `owner/repo` / `owner/pattern*`，且不能与另一个源冲突。

---

## 6. 把仓库列入注册表

注册表是 OCR 检出里一个受版本管理的文件：

```
plugins/registry.json
```

它是**数据**，用 JSON5 解析（注释、单引号、尾逗号都可以），绝不 import——这也是它用 `.json` 的原因，尽管数组仍可写成 `export const plugins = […]`（该形式依然被读取，旧文件继续可用）。裸 `owner/repo` 字符串是 `{ repo, method: 'release' }` 的简写：

```json5
{
  // `//` 注释头没问题：这是 JSON5，不是 JSON。
  plugins: [
    // 简写：安装你的 release 发布的 zip
    'acme/acme-models',

    // 写法相同，但完整列出
    {
      repo: 'acme/acme-models',
      method: 'release',
    },
  ],
}
```

**打包安装没有检出**，所以读不到 `plugins/registry.json`。那里的列表来自 `<ocrHome>/plugins/registry.json`——那是网关通过拉取本仓库自己的 `plugins/registry.json` 保持最新的**快照**，控制台的插件市场页会显示这个 URL 以及一个 **自动同步** 开关。URL 是常量而不是设置：拉回的文档会被直接写进注册表层，因此一个可编辑的字段就等于「把任意插件列表塞给网关」的通道。运维方能做的是关掉拉取，此时磁盘上已有的 `registry.json`（手写的或此前拉取来的）继续生效。因此精选列表无需随包发布——它就是本仓库自己的注册表。

完整的条目形状：

```json5
{
  repo: 'owner/repo',        // 必填
  method: 'release',         // 'release'（默认）| 'code'
  ref: 'v1.2.0',             // 钉住 tag/分支/commit；缺省 = 默认分支
  subdir: 'plugins/acme',    // 一个仓库发布多个插件时使用
}
```

能省去一轮往返的几点：

- **`ref` 钉住的是「卡片描述的内容」。** 对 `release`，当 tag 不是版本号时，它选择要读取的树；对 `code`，卡片展示被钉住的版本，而升级走默认分支。
- **`subdir`** 用于 monorepo：存放 `plugin.json` 的目录。
- 未知 `method` 会被**拒绝**而非默认化——一个笔误不得悄悄换成另一条获取路径。

### 如何提交你的仓库

1. **把仓库设为公开**，确认根目录（或你提议的 `subdir`）下有 `plugin.json`。
2. **发布包**（名为 `<id>.zip` 的 release 资源，或告诉我们你要用 `method: 'code'`）。
3. **在请求任何人之前，先确认市场会看到什么**：

   ```
   GET https://api.github.com/repos/<owner>/<repo>/contents/plugin.json
   ```

   应当返回 base64 的 `content` 字段。若这里 404，市场只会显示「no plugin.json」，其余都不必再谈。

4. **向本仓库的 `plugins/registry.json` 提交 pull request** 添加你的条目，包含：
   - 仓库 URL；
   - 选定的 `method`（以及 `ref`/`subdir`，若有）；
   - 一行说明插件做什么、占据哪条轴。

   注册表条目是一份**列表**，不是对你代码的背书：运维方仍然显式安装，卸载也只会移除包自己声明过的内容。

### 市场会怎样对待你的条目

一旦列出，控制台会读取你的仓库，并用**你自己的清单**生成卡片——用**加载器**的校验器验证，所以卡片绝不会推荐本宿主会拒绝的包：

- `name`、`version`、`description`、`wires`/`hosts`、`changelog` 来自 `plugin.json`；
- 图标只取一次，缓存在 `<ocrHome>/plugins/market-cache/` 下；
- 当你的 `apiVersion` 落在本宿主支持窗口之外时（当前为 `2–3`），会在**点击安装之前**显示 `compatible: false`；
- 你仓库的当前版本会喂给插件更新监测，所以推送与发布都会体现为「有可用升级」。

缓存按仓库三十分钟（`MARKET_CACHE_TTL_MS`）。因此新版本对运维方在此窗口内可见（或手动刷新立即可见）——你不需要请求重新上架。

---

## 7. 发布前检查清单

- [ ] `plugin.json` 的 id 等于仓库目录名，且是小写 slug
- [ ] `apiVersion` 是你开发时针对的契约（当前为 `3`；`2` 仍可加载）
- [ ] `version` 可被解析为版本——更新监测要比较它
- [ ] 所有拨号都经 `host.fetch`
- [ ] 拒绝时使用 `host.UpstreamError` / `host.IrUnsupportedError`
- [ ] 随包资源从 `host.pluginDir()` 读取
- [ ] 可变状态在 `host.ocrHome()` 下，并列入 `state`
- [ ] `bun run plugins:check` 通过
- [ ] release 资源名为 `<id>.zip`，且能在全新网关上干净安装
- [ ] 安装 → 升级 → 卸载后不留任何残留

---

## 8. 寻求帮助

- 行为问题请提本仓库的 issue。
- 市场**读取**失败在卡片上自有一套词汇：`no plugin.json`、`invalid plugin.json: …`、`no installable package: …`、`git/bun missing`、`compatible: false`。请原样引用那句话——它点明了拒绝你的那道闸，而每一种都是不同的修法。
- 如果你的插件能加载但行为异常，应从控制台的捕获、失败与请求追踪入手；那些是观测面（见[术语表](./glossary.md)），不属于你的包。
