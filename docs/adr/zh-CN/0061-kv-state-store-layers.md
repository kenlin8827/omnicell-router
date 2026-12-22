# ADR-0061 — KV 状态存储分层（L1 整文件文档存储）

- 状态: 已接受（已实现）
- 日期: 2026-12-21
- 扩展: ADR-0009（`renameWithRetry` 作为唯一的原子替换原语）

## 背景

进程持有一族小块持久账本，每份只有一个写者、启动时读取：运营商下架、断路器状态、凭证可疑标记、配额快照、路由条目、路由决策、Responses 节点日志与会话快照。其中五个（`providers/provider-takedown.ts`、`resilience/breaker-state.ts`、`resilience/credential-state.ts`、`quota/store.ts`、`router/route-entries.ts`）各自独立长出了**同一套**持久化配方：整文件 JSON、`tmp` + `renameWithRetry` 替换、debounce 计时器、`0o600` 尽力而为、首次写入前把损坏文件移到一旁、内存里 load-once 的 `Map`。副本之间已经在真正会出问题的地方分叉：缩进与尾随换行、`tmp` 命名、隔离用 `copyFile` 还是 `rename`、隔离标志在重命名之前还是之后清除、写失败是吞掉还是抛出、以及 debounce 值（300 ms 与 1000 ms）。

当时的问题是是否改用通用 KV 框架（Keyv + `@keyv/sqlite`）。已否决：`@keyv/sqlite@6.2.0` 会拉入 `better-sqlite3@^13.2.0`（原生模块，与单文件 sidecar 构建冲突）、项目现有 SQLite 全部是 `bun:sqlite` 动态 import 加内存降级、Keyv 每次 `set` 一写与 debounce 契约冲突，且它不提供账本所依赖的原子替换 / 隔离 / 迁移 / `0o600` 行为。

## 决定

把状态存储分成三层，目前只实现中间一层。

- **L0 —— 一个原语。** `utils/atomic-write.ts` 的 `renameWithRetry` 仍是全项目唯一合法的 `tmp` → final 落盘；`writeFileAtomic(file, text, { mode? })` 是它的整文件包装（建目录、同目录 `tmp`、`renameWithRetry`、失败时清 `tmp`），用于文档不是 JSON 状态账本的写入方。
- **L1 —— `backend/src/kv/json-store.ts`（`JsonStore` / `openJsonStore`）。** 每个 store 一个整文件 JSON 文档，只负责五件事：同步加载、debounced 或立即写盘、经 `renameWithRetry` 的原子替换、损坏文件隔离（`<file>.corrupt.<ts>`）、失败上报契约。它**不含**任何领域语义——没有 TTL、没有 LRU、没有淘汰、没有合并、不解释 schema。
- **L2 —— 内存 KV。** `router/decision-cache.ts` 保持纯 `Map` 内存缓存、不落盘。TTL 属于这一层，不属于 L1。

### 接口契约

`openJsonStore({ filePath, debounceMs?, mode?, now?, logTag?, onPersistError?, throwOnPersistError? })`，方法为 `load(validate)`、`write(payload)`、`requestSave(build)`、`flush()`、`cancelPending()` 与 `filePath` getter。

- `load<T>(validate: (parsed: unknown) => T | null): JsonStoreLoad<T>` 返回 `{ status: 'ok' | 'absent' | 'corrupt' }`，**永不抛出**：文件不存在是 `absent`；不可读（`EACCES`，杀软/索引器短暂持锁）、不可解析或形状被拒是 `corrupt`，并据此武装隔离。
- `write(payload)` 序列化为 `${JSON.stringify(payload, null, 2)}\n`，以 `mode`（默认 `0o600`）写到 `${file}.tmp.<pid>.<ts>`，再 `renameWithRetry`。**契约里没有 TTL 参数**—— 见「为什么 L1 不做 TTL」。
- 写失败绝不回抛给调用方：交给 `onPersistError`（或一行 `console.warn`），`tmp` 文件被删除，待写的 debounced 快照被重新挂起，使下一次 `flush()` 重试。调用方必须看到失败的 store 传 `throwOnPersistError: true`（下架账本：运营商看不到写入失败，比报错更糟）。
- 隔离标志（`preserveCorrupt`）**由 `load()` 置位，且只在隔离重命名真正落地之后才清除**——采用断路器版的顺序，而非「先复制再清标志」那一版。
- `filePath` 可以是 thunk，首次触碰时解析（并记忆），因此 `OCR_HOME` 不会在模块 import 时被读。

### 为什么 L1 不做 TTL

现有每个账本的时间语义都在自己的 payload 里，而不在存储层：`provider-takedown` 带 `disabledAt`，`credential-state` 带 `markedAt` 且永不过期，`quota` 区分的是快照 *stale* 与 *没有快照*（存储层删 key 会把 `stale` 变成「从未探测」），`route-entries` 按 `updatedAt` 在 store 内自己做 LRU，`breaker-state` 根本没有时间过期。过期是 payload 域的事实，只有理解该 payload 的 store 才能判断。因此 TTL 只属于 L2（内存 KV）与 append-log 类 store，永不属于 L1。

### 保留的红线

- **每个 store 的持久性契约不同，这是刻意的。** `breaker-state` 与 `route-entries` 传 `debounceMs`（崩溃丢失窗口是写明的诚实上界）；`quota` 300 ms；`provider-takedown` 不传，保持同步——因为第二个实例必须在调用返回后立刻能读到。
- **持久化问题永不破坏路由。** 写失败只告警，继续服务（`session/session-manager.ts`）。
- **单写者、无锁。** 每个账本假设只有一个属主进程。

## 影响

- 五份持久化配方塌缩成一个模块；「背景」里列出的分叉变成单一行为，而不再是各 store 各自的意外。
- **六个账本均已迁移。** `providers/provider-takedown.ts`、`quota/store.ts`、`resilience/breaker-state.ts`、`resilience/credential-state.ts`、`router/route-entries.ts` 与 `harness/host/ledger.ts`（`AppliesFileStore`）现在都经 L1 落盘，只保留各自的领域逻辑（`disable`/`enable`、快照选择与优先级、断路器状态转换、SUSPECT/DISABLED 分离、`updatedAt` LRU 与 human 行豁免、应用账本的 500 行上限与按 id upsert）。每次迁移都以该 store 自己的测试文件通过加 `bun run typecheck` 为验收线。
- `applies.json` 的 payload 是**裸数组**，L1 也接受：文档就是 store 交给 `write` 的东西，形状由 `load` 的 validator 判定。该 store 还**每次操作解析一次路径**（在每个方法里新建 `JsonStore` handle）而不是一次固定：`getOcrHomeDir()` 每次触碰都读 `OCR_HOME`，而持有它的 `EventRing` 是模块级单例——memoize 路径会把第一个测试的环境冻给整个进程；同一个 handle 仍跨「读 + 随后的写」，所以隔离标志不会丢。
- **其余仍在自建写入配方的状态文档也收敛了。** `plugins/config.ts`（`<pluginsRoot>/config/<id>.json`）、`plugins/environment-ack.ts`（确认簿）、`plugins/market.ts`（`marketSettingsPath()`）与 `local/settings.ts`（`local-settings.json`）现在都经 L1 读写，各自保留形状归一化、「空簿即删除文件」规则，以及运营商可见失败时的抛出写入。这些路径都是**每次操作解析一次**（函数内新建 handle），因为 `pluginsRoot()` 与 `getOcrHomeDir()` 会跟随环境变量覆盖。两处复刻了 `tmp` + rename 步骤的普通文件写入——`plugins/market.ts` 的 registry 拉取与 `local/hf-recommended.ts` 的推荐快照——改为调用 `writeFileAtomic`。
- 「背景」里列出的分叉现在都是单一行为：缩进与尾随换行、`tmp` 命名（`<file>.tmp.<pid>.<ts>`）、只在重命名落地后才清标志的 rename 式隔离、0600 尽力而为模式，以及同一种告警格式。收敛带来两处刻意的行为变化：`route-entries` 从裸 `fs.writeFileSync` 改为原子 temp+rename（崩溃时撕碎路由表是真实缺陷，不是风格差异），`quota` 文件多了尾随换行。
- 吞掉还是抛出仍按 store 不同，但现在是参数而非意外：`provider-takedown` 与 `credential-state` 传 `throwOnPersistError: true`（其调用方需把失败报给运营商），其余三个保持告警并继续服务的默认。
- `*Store` 类保留各自领域逻辑（`disable`/`enable`、状态转换、快照选择、LRU）——只有持久化被共享，因此 KV 抽象不会渗进领域代码。
- **磁盘格式未变。** 每个账本的 payload 形状与文件名与本 ADR 之前完全一致，因此任何地方都不需要迁移分支。
- `session/resp-store.ts`（append log + 内存索引，`RespNode` 树带 `buildInput` 回溯与 `MAX_NODES`/`MAX_AGE_MS` GC）明确**不在** L1 范围内，也不是 KV 候选；若将来需要多实例共享，它迁往 SQLite 并由自己的 repository 接口封装。

### 刻意不迁移

两个整文件 JSON store 保持原样：它们是读-改-写**文档**，而非缓存账本，套上 L1 契约只会更不安全：

- `projects/store.ts` —— 它的读路径带着一条 L1 与之矛盾的关键不变式：「瞬态持锁（杀毒/索引器）必须让读失败，绝不可变成空注册表：每次变更都整份写回，空基线会把它抹掉。」读写都把错误抛给调用方，它也已经自带 `.corrupt-<ts>` 隔离。走 L1 的 `load`（永不抛、corrupt 当空）会把一次 `EACCES` 变成空基线，而下一次变更就把注册表抹了。
- `opencode/catalog/overrides-store.ts` —— 读之前必须在磁盘上跑一次 schema 迁移（`migrateOverridesFile` → `rewriteFile`），L1 刻意不做这种事（它不解释 schema）；它写失败报的是 `{ success: false, error }` 而非共享告警。它没有内存投影可留，最多只有原子替换那半边适用，而那半边 `renameWithRetry` 已经盖住了。
