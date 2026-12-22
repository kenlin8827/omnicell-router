# ADR-0061 — KV State Store Layers (L1 whole-file document store)

- Status: Accepted (implemented)
- Date: 2026-12-21
- Extends: ADR-0009 (`renameWithRetry` as the single atomic-replace primitive)

## Context

The process keeps a family of small durable ledgers, each written by exactly one
owner and read at boot: operator takedowns, breaker state, credential suspicion,
quota snapshots, route entries, routing decisions, the Responses node log and
session snapshots. Five of them (`providers/provider-takedown.ts`,
`resilience/breaker-state.ts`, `resilience/credential-state.ts`,
`quota/store.ts`, `router/route-entries.ts`) had independently accumulated the
**same** persistence recipe: whole-file JSON, `tmp` + `renameWithRetry` replace,
a debounce timer, `0o600` best-effort, a corrupt file moved aside on the first
write, and a load-once `Map` in memory. Copies had already diverged on the
things that bite: indentation and trailing newline, `tmp` naming, `copyFile`
vs `rename` for the quarantine, whether the quarantine flag clears before or
after the rename, swallow-vs-rethrow on a failed write, and the debounce value
(300 ms vs 1000 ms).

The question was whether to adopt a general KV framework (Keyv + `@keyv/sqlite`)
instead. Rejected: `@keyv/sqlite@6.2.0` pulls `better-sqlite3@^13.2.0` (a native
addon, against the single-file sidecar build), the project's existing SQLite use
is all `bun:sqlite` behind a dynamic import with an in-memory fallback, a
per-`set` write model conflicts with the debounce contract, and Keyv provides
none of the atomic-replace / quarantine / migration / `0o600` behaviour the
ledgers depend on.

## Decision

Split state storage into three layers and implement only the middle one now.

- **L0 — one primitive.** `utils/atomic-write.ts` `renameWithRetry` remains the
  only legal `tmp` → final write in the project; `writeFileAtomic(file, text, { mode? })`
  is its whole-file wrapper (mkdir, `tmp` in the same directory, `renameWithRetry`,
  `tmp` cleanup on failure) for the writers whose document is not a JSON state
  ledger.
- **L1 — `backend/src/kv/json-store.ts` (`JsonStore` / `openJsonStore`).** One
  whole-file JSON document per store. It owns exactly five things: synchronous
  load, debounced or immediate write, atomic replace through `renameWithRetry`,
  corrupt-file quarantine (`<file>.corrupt.<ts>`), and the failure-reporting
  contract. It owns **no** domain semantics — no TTL, no LRU, no eviction, no
  merge, no schema interpretation.
- **L2 — in-memory KV.** `router/decision-cache.ts` stays a plain
  `Map`-backed cache with no disk. TTL belongs here, not in L1.

### Interface contract

`openJsonStore({ filePath, debounceMs?, mode?, now?, logTag?, onPersistError?, throwOnPersistError? })`
with the surface `load(validate)`, `write(payload)`, `requestSave(build)`,
`flush()`, `cancelPending()`, and the `filePath` getter.

- `load<T>(validate: (parsed: unknown) => T | null): JsonStoreLoad<T>` returns
  `{ status: 'ok' | 'absent' | 'corrupt' }`. It **never throws**: an absent file
  is `absent`; an unreadable (`EACCES`, a transient AV/indexer lock),
  unparseable, or shape-rejected file is `corrupt`, which arms the quarantine.
- `write(payload)` serialises `${JSON.stringify(payload, null, 2)}\n`, writes
  `mode` (default `0o600`) to `${file}.tmp.<pid>.<ts>`, then `renameWithRetry`.
  **No TTL parameter exists in the contract** — see "Why no TTL".
- A persist failure never reaches the caller: it goes to `onPersistError` (or a
  `console.warn` line), the `tmp` file is unlinked, and a pending debounced
  snapshot is re-armed so the next `flush()` retries it. A store whose caller
  must observe the failure passes `throwOnPersistError: true` (the takedown
  ledger: an operator who cannot see the write land is worse off than an error).
- The quarantine flag (`preserveCorrupt`) is **set by `load()` and cleared only
  after the quarantine rename actually landed** — the breaker-state ordering, not
  the copy-then-clear one, is the shared rule.
- `filePath` may be a thunk and is resolved (memoised) at first touch, so
  `OCR_HOME` is not read at module import.

### Why no TTL in L1

Every existing ledger's notion of time lives in its payload, not in the store:
`provider-takedown` carries `disabledAt`, `credential-state` `markedAt` and
never expires, `quota` distinguishes a *stale* snapshot from *no* snapshot (a
store-level delete would turn `stale` into "never probed"), `route-entries` does
its own LRU by `updatedAt`, and `breaker-state` has no time expiry at all.
Expiry is a payload-domain fact; the store that understands the payload is the
only one that can decide it. TTL is therefore a property of L2 (the in-memory
KV) and of the append-log stores, never of L1.

### Red lines kept

- **Durability contracts differ per store, deliberately.** `breaker-state` and
  `route-entries` pass `debounceMs` (their crash-loss window is the documented,
  honest upper bound); `quota` 300 ms; `provider-takedown` passes none and stays
  synchronous because a second instance must read it immediately after the call.
- **Persistence problems never break routing.** A failed write warns and keeps
  serving (`session/session-manager.ts`).
- **Single writer, no locks.** Every ledger assumes one owning process.

## Consequences

- Five copies of the persistence recipe collapse to one module; the divergences
  listed in Context are now single behaviours, not per-store accidents.
- **All six ledgers are migrated.** `providers/provider-takedown.ts`,
  `quota/store.ts`, `resilience/breaker-state.ts`,
  `resilience/credential-state.ts`, `router/route-entries.ts` and
  `harness/host/ledger.ts` (`AppliesFileStore`) now persist through L1 and keep
  only their domain logic (`disable`/`enable`, snapshot selection and
  precedence, breaker transitions, SUSPECT/DISABLED separation, `updatedAt` LRU and the human-row exemption, the 500-row cap
  and upsert-by-id of the apply ledger). Each migration was gated on that
  store's own test file passing plus `bun run typecheck`.
- `applies.json`'s payload is a bare array, which L1 accepts: the document is
  whatever the store hands `write`, and `load`'s validator decides the shape.
- **The state documents that still hand-rolled the recipe moved too.**
  `plugins/config.ts` (`<pluginsRoot>/config/<id>.json`),
  `plugins/environment-ack.ts` (the acknowledgement book),
  `plugins/market.ts` (`marketSettingsPath()`) and `local/settings.ts`
  (`local-settings.json`) now read and write through L1 while keeping their own
  shape normalisation, the "empty book means no file" delete rule, and the
  throwing write for operator-visible failures. Both paths are resolved per
  operation (a handle built inside the function) because `pluginsRoot()` and
  `getOcrHomeDir()` follow environment overrides. The two plain-file writes
  that had duplicated the `tmp` + rename steps — the registry pull in
  `plugins/market.ts` and the recommendation snapshot in
  `local/hf-recommended.ts` — call `writeFileAtomic` instead.
  That store also resolves its path per operation (a `JsonStore` handle built
  inside each method) rather than once, because `getOcrHomeDir()` reads
  `OCR_HOME` on every touch while the `EventRing` holding the store is a
  module-level singleton — memoising the path would freeze the first test's
  environment for the rest of the process. A handle still spans the read and
  the write that follows it, so the quarantine arm is not lost.
- The divergences named in Context are now single behaviours: indentation and
  trailing newline, `tmp` naming (`<file>.tmp.<pid>.<ts>`), rename-based
  quarantine that clears its flag only after the rename landed, the 0600
  best-effort mode, and one warn format. Two behaviour changes came with the
  convergence and are deliberate: `route-entries` moved from a bare
  `fs.writeFileSync` to an atomic temp+rename (a torn table on crash was a real
  defect, not a style difference), and `quota`'s file gained a trailing newline.
- Swallow-vs-rethrow stayed per-store, as a parameter rather than an accident:
  `provider-takedown` and `credential-state` pass `throwOnPersistError: true`
  (their callers report the failure to the operator), the other three keep the
  warn-and-keep-serving default.
- The `*Store` classes keep their domain logic (`disable`/`enable`, transitions,
  snapshot selection, LRU) — only persistence is shared, so a KV abstraction
  never leaks into domain code.
- **On-disk formats unchanged.** Every ledger's payload shape and filename are
  exactly what they were before this ADR, so there is no migration branch
  anywhere.
- `session/resp-store.ts` (an append log + in-memory index, a tree of
  `RespNode`s with `buildInput` back-walk and `MAX_NODES`/`MAX_AGE_MS` GC) is
  explicitly **out** of L1 and is not a KV candidate; if multi-instance sharing
  is ever needed it migrates to SQLite behind its own repository interface.

### Deliberately not migrated

Two whole-file JSON stores stay as they are; both are read-modify-write
*documents*, not cached ledgers, and L1's contract would make them less safe:

- `projects/store.ts` — its read path carries an invariant L1 contradicts: "a
  transient lock (AV/indexer) must fail the read, never become an empty
  registry: every mutation writes this file back whole, so an empty baseline
  would erase it." Every read and write throws to its caller, and it already
  sets a bad file aside under its own `.corrupt-<ts>` name. Routing it through
  L1's `load` (never throws, `corrupt` → empty) would turn an `EACCES` into an
  empty baseline, and the next mutation would erase the registry.
- `opencode/catalog/overrides-store.ts` — reads are preceded by an on-disk
  schema migration (`migrateOverridesFile` → `rewriteFile`), which L1
  deliberately does not perform (it interprets no schema), and its writes
  report `{ success: false, error }` instead of a shared warning. There is no
  in-memory projection to keep, so at most the atomic-replace half would apply,
  and `renameWithRetry` already covers that.
