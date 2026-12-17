# ADR-0042：插件环境前置探查——包负责判定，引擎只负责执行

## 状态

已实现 — 2026-12-03。扩展 ADR-0036（其自身的轴保持不变）。

管辖：`backend/src/plugins/types.ts`（`PluginEntryResult.environment?()`、
`PluginEnvironmentReport`、`PluginEnvironmentState`、
`PluginEnvironmentAdvisory`、`PluginView.environment`）、
`backend/src/plugins/host.ts`（探针暂存与 `refreshPluginEnvironment`、
`listInstalledPluginsWithEnvironment`、`acknowledgePluginEnvironment`）、
`backend/src/plugins/environment-ack.ts`、
`backend/src/config/defaults.ts`（`PLUGIN_ENVIRONMENT_PROBE_TIMEOUT_MS`、
`PLUGIN_ENVIRONMENT_TTL_MS`）、`backend/src/routes/console.ts`
（`GET /api/admin/plugins/environment`、`POST /api/admin/plugins/environment/ack`）、
`frontend/src/pages/PluginsManagePage.tsx`，以及首个使用者
`plugins/cursor-gateway/adapter.ts`。

## 背景

一个包可以完成安装、加载、注册并应答流量，却在这台机器上**毫无用处**，因为
它需要的东西不是代码而是一个邻居：一个已安装且版本达标的客户端、一个在已知
路径上的厂商 CLI、一个 IDE 的 `keytool`。这种失败以最糟糕的方式沉默——
`qoder-cli-models` 能加载、能列模型，直到第一次 spawn 才抛出
`qoderclicn was not found…`，那时运营者早已把 agent 指向了它。
`cursor-gateway` 是更尖锐的例子：`0.3.0` 退役了 3.29 之前的 `ChatService`
wire，于是一个 3.28 的客户端得到能用的启动器和能用的代理，然后 Composer 流量
被原样转发给 Cursor——厂商计费、没有 OCR——而所有徽标都是绿的。

在采用本方案前有两个候选设计被否决：

1. **manifest 里的静态 `requires` 列表。** 它表达不了真正决定判定的那些事实：
   `qoder-cli-models` 需要 `qodercli` *或* `qoderclicn`，取决于运营者注册的是
   哪个 region 的 provider（在本 ADR 编写时的机器上两者都已注册）；一个二进制
   可以存在但未登录；一个版本可以是**太旧**而非缺失。每一条都会变成误判——
   一个运营者做对了事也清不掉的红徽标。
2. **引擎侧检测**（core 自己去探二进制 / 读路径表）。这是把厂商知识放进引擎：
   Cursor 的安装位置、Qoder 的两个 home 与 env 覆盖、JetBrains 的 JBR 布局。
   每次厂商变化都需要发一版引擎，而且这张表会和真正解析路径的包逐渐漂移。

决定性的约束是结构性的：`environment()` 钩子挂在 `PluginEntryResult` 上，
因此要拿到它必须有一次成功的 `createPlugin(host)` 调用——检查只能在包加载
**之后**运行。所以它永远不能充当加载门，把它伪装成加载门等于造出第二条兼容性
轴去冒充 ADR-0036。

## 决定

### 1. 包负责判定；引擎只负责执行

`PluginEntryResult.environment?(): Promise<PluginEnvironmentReport[]>`，可选、
**包级**（不是每 part 一个——"这台机器能不能跑这个包"是一个问题，多 part 的包
共享同一个答案）。

```ts
interface PluginEnvironmentReport {
  code: string;                    // 该包 warningLabels 的键
  status?: 'present' | 'missing' | 'unsupported' | 'unknown';
  params?: Record<string, string>; // 文案里的 {name} 槽位
}
```

一切带判断力的东西都归包：**哪个**二进制、它**在哪**、一个版本是否旧到需要
在意、两个 region 中任一是否满足要求。`cursor-gateway` 自己声明
`minVersion = '3.29'`，因为 `InferenceService` 那条 wire 是**它**的；引擎从没
听过 3.29，也不该听。

文案沿用已有通道：`code` 就是 `warningLabels` 的键，所以 zh/en 文本由 manifest
携带、控制台负责插值 `params`。不新增 manifest 键、不新增 i18n 命名空间，引擎
也永远不用字符串引用某个厂商的二进制名。

### 2. `unknown` 是一等状态，而且是**默认值**

没有给 `status` 的报告、抛错的探针、永不返回的探针、畸形返回值，全部渲染为
**未检测**——绝不渲染为缺失。相反的默认会把一台慢机器或一个包的 bug 变成
"你的安装坏了"，这是引擎支撑不起的指控。同样的理由，超时产生的是一条合成的
`{ code: 'probe_failed', status: 'unknown' }`，而不是一个可被调用方读成
"没什么要报告的"空列表。

### 3. 与 `incompatible` 是两条不同的轴——而且这条是**软**的

`incompatible`（ADR-0036）是关于**代码**的事实——在 import 之前就由 manifest
判定，行是 disabled，补救方式是升级某一侧。这一条是关于**这台机器**的事实——
包保持 loaded，对不需要那个缺失件的功能依然可用，补救是运营者的一个动作。
控制台渲染成两个徽标，绝不合并。

**软意味着四件事，第四件不是可选项：**

1. 它绝不阻塞加载、路由或 wire。
2. 徽标只陈述**未关闭提示的条数**，绝不用引擎自己的话下一个判定。"太旧"和
   "没装"的补救方向相反，只有包能区分，所以引擎去概括它们等于做出第二个、
   更差的判断。
3. `outdated` 是独立状态，绝不并入 `missing`——叫一个明明装了客户端的人去
   安装，和保持沉默是同一类错误。
4. **有确认（acknowledgement）机制。** 包的探针可能判错（客户端装在非常规
   位置、版本横幅解析不了、它没考虑到的 region）。没有忽略机制，一个错误判定
   就是运营者做对了事也清不掉的徽标——正是本 ADR 要避免的误判失败。
   `POST /api/admin/plugins/environment/ack` 把
   `(pluginId, packageVersion, codes)` 记录到
   `<pluginsRoot>/environment-ack.json`；被确认的 code 不再计入徽标，但报告
   **仍然下发**（标记 `acknowledged`），面板因此能列出被忽略的内容。

确认**按包版本**记账：这是刻意的——"我不同意这个判定"绝不能变成"以后再也别
告诉我"。新构建可能改了依赖或修了探针，所以升级会让每一条提示重新生效，而重装
同一版本会恢复运营者此前的决定。关键在于它**不改变任何生命周期状态**——用
禁用开关去消音一个徽标会让包停止运行，那比忽略一条提示大得多。

### 4. 引擎只贡献四件事

1. **执行**——调用 `environment()` 并规范化答案。
2. **一个上界**——`PLUGIN_ENVIRONMENT_PROBE_TIMEOUT_MS`（5 秒），在
   `config/defaults.ts` 声明一次，与一次 `--version` spawn 已有的墙钟同值。
3. **缓存**——`PLUGIN_ENVIRONMENT_TTL_MS`（10 分钟），single-flight、
   stale-while-revalidate，与 `probeClientVersion` 的缓存同构。控制台在页面挂载
   时、以及包集合变化时（安装 / 卸载 / 重载 / 启停）**自己**跑这一遍；这些自动
   的遍走缓存，所以只有尚无答案的包才会真正 spawn 东西。`fresh` 是展开面板里
   **唯一**一个重新检查按钮，就放在"检查于"时间戳旁边：这就是"我刚装好了那个
   CLI"无需重启就能生效的方式。表格行里没有逐行检查按钮——那会把一行操作变成
   一堵控件墙，还逼运营者自己记住问过哪些行。
4. **渲染输入**——答案随插件视图下发，控制台通过 `warningLabels` 解析它。

这四件里没有一件包含厂商知识，而正是这个性质让厂商路径变化成为一次包发布，
而不是一次引擎发布。

缓存按插件 ID 记账，而 ID 比它所描述的构建活得久。所以提交点还会丢弃**包版本
已变**的答案：新构建可能新增依赖或修好探针，若把旧判定再服务到 TTL 过期，就会
把一个已升级的包显示成旧的诊断。升级落地时仍在飞行中的探针**不提交**任何东西
——它看到的是已不再安装的代码。重装同一版本则保留答案，这也让（同样按版本记账
的）确认记录与它保持一致。

### 5. 探针绝不在加载时跑——但控制台会自己跑

`loadInstalledPlugins()` 绝不能 spawn 子进程：它每次启动、每次开发改动都会跑，
在那里放探针会给一次没人要求观察的加载额外加上几秒。探针集合与注册表一起
**暂存**（重建进 staging map，在同一点原子换入，离开的包对应条目丢弃），但只由
`refreshPluginEnvironment()` 调用，而它只从一个路由到达：

```
GET /api/admin/plugins/environment[?id=…][&fresh=1]
```

刻意不折进 `GET /api/admin/plugins`：那个列表被控制台轮询，把探针放进去等于
每次轮询、每个包都 spawn 一次。列表路由只附带**缓存**答案
（`listInstalledPluginsWithEnvironment`），而朴素版 `listInstalledPlugins()`
保持无探针，供 dispatch、卸载与 API-key 路由使用。

"绝不在加载时跑"说的是**引擎**的加载，不是控制台的。控制台不能是那种"只有你
主动问才存在诊断"的地方：本 ADR 针对的整个失败是沉默的（一行绿徽标把流量原样
转发给厂商），而一个不知道按钮存在的运营者永远不会按下它。所以页面在挂载时、
以及包集合变化时自己跑这一遍，并走缓存读取——缓存答案只花一次 HTTP 往返、不
spawn 子进程；TTL 过期后的首次打开会立刻拿到旧答案并在后台刷新
（stale-while-revalidate）。那**唯一**一个重新检查放在展开面板里、"检查于"时间戳
旁边，作用于整页；表格行里没有逐行按钮，因为逐行控件会把一行操作变成一堵按钮
墙，还逼运营者自己记住问过哪些行。

### 6. 探针是本机、只读的

看一个文件、读一段 `--version` 输出就是全部允许的表面。会拨号、拉起 daemon
或改动状态的探针是 bug：`qoder-cli-models` 的 daemon 启动要花几秒，一个要付
这份代价的环境检查会让插件页显得是坏的。

## 后果

- 缺失的前置条件在插件页上以包自己的文案显示，同时包照常加载、照常可配置。
- 引擎永远不会成为厂商事实变陈旧的地方：新 region、新安装布局、新最低版本
  全是包侧改动。
- 引擎无法防御一个说谎的包——它只能拒绝放大谎言，这正是 `unknown` 作为默认
  值所做的事。
- 一个路由、一个 TTL 是共享的；第二个"只检查某一项"的路由是评审时需要否决的
  漂移孪生。

## 验证

- `backend/tests/plugins/plugin-environment.test.ts`——加载从不探查；
  抛错/超时/null/空的答案都是 `unknown`；包的 code 与 params 原样透传；没有
  `environment()` 的包不贡献任何东西；环境判定永远不设置 `incompatible`；
  缓存一直作答直到 `fresh`，升级会丢弃上一构建的答案，重装同版本则保留。
- `backend/tests/plugins/plugin-environment-ack.test.ts`——忽略一个 code 后，
  行仍是 loaded、enabled 且非 `incompatible`；被确认的报告仍然下发（带标记）；
  升级会让它重新生效，而重装同版本会恢复忽略状态；清空会让全部重新生效；未知插件
  不写记录。
- `plugins/cursor-gateway/tests/environment.test.ts`——四分支判定矩阵
  （missing / 版本读不出 / outdated / ok），包含只装在 PATH 上的情形与最低版本
  本身，并断言 `outdated` 与 `missing` 是不同状态。
