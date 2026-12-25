# ADR-0050 — Responses Compaction: Opaque Payload Fidelity, Capability Triples, Readback Verification

- Status: Proposed (target state — §3 persistence implemented 2026-12-12; §5's catalog knobs were
  MEASURED 2026-12-13 against `codex-cli 0.166.0` and its value DECIDED in the same pass
  (`effective_context_window_percent: 80`, written; `auto_compact_token_limit` deliberately
  unwritten; `minimal_client_version` is not in that schema and a write to it is silently dropped).
  What still holds the status at Proposed is §8's unmeasured items, not §5)
- Date: 2026-12-12
- Related: ADR-0033 (vendor-neutral canonical IR), ADR-0008 (protocol surfaces and capture), ADR-0024 (schema versions and the one-shot migrate chain), ADR-0035 (one catalog-def contract), ADR-0017 (client-gateway plugins), ADR-0047 (client version facts)

## Implementation update (2026-12-14)

The gateway accepts `context_management` on `/v1/responses` and forwards it to
a Responses upstream. The upstream call is stateless; the gateway still owns
`previous_response_id` and rebases its history at upstream compaction items.
A final `compaction_trigger` is checked against the Codex v2 output contract
before the client receives the result.

`POST /v1/responses/compact` shares inference access checks, routing, metering
and usage accounting. It returns the upstream JSON compacted window, including
retained items before the opaque summary. Clients can submit that full window as
stateless Responses input. Keep the same compatible upstream for encrypted
state. For cross-protocol continuation, replay client-owned readable history
without the encrypted item. Codex's default remains local compaction.

### Gateway compaction for other upstream wires

On Chat, Anthropic, and Responses ingress, the gateway checks the selected
core upstream's context window and any client compaction threshold. The
converted System One path uses the same check. If the catalog omits a window,
the default estimated input budget is 16,384 tokens unless the client
specified a threshold. Native Responses compaction bypasses this local check. It estimates input size and reserves output space.

**Amendment (2026-12-24) — the estimate uses 3.6 UTF-8 bytes per token.** The
input estimate is `ceil(utf8Bytes / PROMPT_BYTES_PER_TOKEN)` of the canonical
prompt JSON, plus the bounded media reserve. `PROMPT_BYTES_PER_TOKEN` is 3.6,
the same measured ratio the console prefix advisory uses
(`docs/design/prefix-overhead.md`). The previous divisor of 2 counted a prompt
at nearly twice the tokens the upstream billed, so a 1M-token window refused a
conversation the model had just served. Output reservation stays: the input
budget is the smaller of 80% of the declared window and the window minus the
clamped `maxOutputTokens`, because the window counts input and output together.
The estimate still does not replace a provider tokenizer.

Below budget it sends the unchanged readable history. Above budget, it applies
configured RTK tool-output compression and then configured Headroom as needed
to older text. The gateway retains the last two user turns, system and developer
instructions, tool call identifiers, and the original replay history.

Enable one or both compressors in `compression.rtk` and `compression.headroom`.
When they cannot bring the request within the estimated budget, the gateway can
try another permitted candidate or return `context_length_exceeded`. Encrypted
items and explicit native compaction triggers still require Responses. The
estimate does not replace a provider tokenizer. A bounded per-session
in-memory memo reuses shortened text for identical inputs. A restart can
recompute these summaries and change the upstream prefix.

Stored encrypted items bind continuations to their original Responses model,
provider endpoint and credential. The gateway indexes a hash of the encrypted
item to recognize standalone compact windows without storing their contents.
Known provenance survives a restart because Responses recovery is always on
(ADR-0008 §8).
An encrypted item produced outside this gateway may have no known provenance.

Set `OCR_LIVE_COMPACTION=1` alongside the existing live provider variables
to test native Responses compaction and replay with synthetic history. Set
`OCR_LIVE_HEADROOM_URL` to also compare compressed and original replay on
the selected carriers. It checks that the answer retains a synthetic incident
code and reports input and cached token counts separately. These checks can
incur upstream usage. Local fixtures do not establish production cache rates.

For a restart canary, use a staging gateway and a known Responses model that
supports explicit compaction. Set `OCR_LIVE_TEST=1` and
`OCR_LIVE_GATEWAY_BASE_URL`, `OCR_LIVE_GATEWAY_API_KEY`, and `OCR_LIVE_GATEWAY_MODEL`.
Run `bun --no-env-file scripts/test-live-gateway-restart.ts prepare`. Restart the
gateway using the same environment data directory, deploy target, and credential.
Supply the printed checkpoint as `OCR_LIVE_GATEWAY_CHECKPOINT` and rerun with
`resume`. The script verifies recall using the gateway's response ID and reports
usage fields without printing the encrypted context. It does not restart the gateway.

The following sections describe the original design and the earlier experiments.

## §0 Scope

The Responses wire carries compaction in three places:

1. request side — `context_management: [{ type: "compaction", compact_threshold: N }]`;
2. response side — a `compaction` item carrying opaque `encrypted_content`. It must be echoed back verbatim, and its meaning is "the history before this point has been replaced";
3. a standalone endpoint — `POST /v1/responses/compact`.

Only (2) crosses this gateway today. Codex compacts locally and then sends the FULL input each turn: a `compaction` item arrives as an `input[]` element, `responsesInputToIR` has no branch for it, so it falls into the anonymous catch-all `{ type: 'extension', protocol, payload }` (`ir/adapters/openai-responses.ts` ~`:611`), and on the way out the same payload is written back verbatim (`:357`). Byte fidelity is therefore LIVE, not a TODO. What does not exist is a keyable `type` — and without a type there is no barrier invariant.

**This record fixes the EMULATED path**: the client compacts, the gateway inlines history, the blob crosses the seam. It also fixes the SEMANTICS of the native path but not its implementation; that is a separate record. Choosing "no native" does **not** delete half of this ADR — the blobs this ADR protects are produced by the emulated path, which is the only path running today. And the two paths turn out to share more than expected: measured with the switch ON, the client carries the `compaction` item back inside `input` on the next turn, so the barrier/`v3` work below is needed on BOTH paths.

**Why native is deferred — and why nothing is broken today.** Measured on both deployed binaries (§2.4): the default is LOCAL compaction. `capabilities.remote_compaction` absent behaves exactly like `unsupported` — the client compresses locally, prints `context compacted`, and re-sends an inflated history. Only an explicit `v2` moves the work to the server. Our plugin never sets it (`HTTPS_PROVIDER_ARGS` is four args, none of them `capabilities`; the catalog generator writes nothing related). So no shipped session is being lost: the cross-protocol 400 that a `compaction_trigger` would hit is LATENT, gated on somebody setting that enum.

**What turning it on costs — measured, not estimated.** With `v2` set, the client appends `compaction_trigger` to the tail of `input` and holds the answer to a hard contract: the response must contain EXACTLY ONE `compaction` item, or the turn dies with `remote compaction v2 expected exactly one compaction output item, got 0 from 1 output items`. A fifteen-line fake upstream returning exactly one `compaction` item completes the turn on both 0.166 and 0.172. So the implement branch is ONE stateless turn — `store` stays `false`, `previous_response_id` stays `null`, no chain, no RespStore — and its whole contract is that one sentence.

**Reopening condition (unchanged in spirit, now cheap)**: the switch now HAS a behaviour probe (`compaction_trigger` present ⇒ ON, `context compacted` ⇒ OFF), so the earlier "no readback = tombstone" argument no longer applies. Native is deferred because the default is already-safe and the implement branch is a separate product decision — not because it is unobservable.

Out of scope: native implementation; a `/v1/responses/compact` passthrough surface; `shell_type` as a change item (§2 quotes it only as triple evidence, one line). `shell_command` on `codex.ts:412` is a **known observation, behaviour unknown, not in this record** — renaming it to `unified_exec` is a behaviour change (a different execution implementation), never a spelling fix.

## §1 Vocabulary

| term | meaning |
| :--- | :--- |
| compaction (wire) | the Responses feature above: `context_management`, the `compaction` item, `/responses/compact` |
| `log_compaction` | RespStore session-tree rotation (`MAX_NODES`, `COMPACT_EVERY_APPENDS`) — unrelated to wire compaction |
| `compression` | the headroom sidecar's IR → chat → IR refill (`compression/index.ts`) — unrelated |
| native | the upstream owns the chain (`previous_response_id`, upstream emits compaction items); the blob never crosses the gateway |
| emulated | the client compacts, the gateway inlines history, the blob crosses the gateway |
| barrier | an item meaning "everything before me is replaced". Readers truncate AT it and never cross it |
| directive | an item requesting an action (`compaction_trigger`). Replaying it re-triggers compaction every turn, so it is dropped on replay |

## §2 The fidelity contract — three layers

**Layer 1 — opaque payload: equality, hard fail.** `encrypted_content` and `internal_chat_message_metadata_passthrough` must be byte-identical inbound and outbound. Both are verified present on `ResponseItem` (0.172, 30 hits for the metadata field). The set is known to grow (`id` exists in one version only), which is why §3 keeps unknown fields riding along.

**Layer 2 — known schema fields: soft.** Declared ⊆ effective; unknown fields keep riding in `payload`; a value rewritten by the upstream is EXPECTED and logged as `info`. Codex does not guarantee that its own schema values round-trip.

**Layer 3 — our own error: warn.** The criterion is not "is the value in an enum table we maintain". It is **"do we have standing to call it wrong"**, and the answer is no: legality is version-relative — `ConfigShellToolType` is five variants on 0.166 (including `default`) and four on 0.172 (no `default`), while `shell_command` is legal on both and still gets rewritten. Any static check on our side is therefore wrong on some version by construction. **The gateway carries zero codex schema tables.** The warn trigger is the triple's own `resolvedBy`.

### §2.1 The capability triple

`{ declared, effective, resolvedBy }`.

- `resolvedBy` is an **open string** with known constants and an `other` fallback. Reporting must never fail because a value was not in a list; the only thing allowed to fail is opaque-payload equality.
- Known values: `verbatim` (declared == effective), `defaulted` (declared absent, effective present), `dropped-unknown` (declared present, effective absent → **warn**), `rewritten` (both present, unequal → **info**), `unknown` (no readback channel), `other`.
- The verdict is a property of the triple, computed by readback. There is no `isLegal(value, enumTable)` anywhere in the gateway.

### §2.2 Two observability classes — this decides what can be asserted at all

| class | examples | `declared` | schema acceptance | in effect | `resolvedBy` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| catalog | `auto_compact_token_limit`, `effective_context_window_percent`, `minimal_client_version`, `shell_type` | we wrote it | `codex debug models` readback | consumed by codex | all four values decidable, plus `unknown` |
| provider entry | `capabilities.remote_compaction`, `capabilities.external_web_access`, and the four existing top-level `-c` args | the plugin's own ledger (it wrote it) | **probed, CI-able** (§6.4) | **behaviour, for `remote_compaction` only**: `v2` ⇒ `compaction_trigger` in the tail; absent/`unsupported` ⇒ local compaction. No other field in this class has one | ledger verdict, plus one behaviour verdict where a probe exists |

The provider class splits into three questions, and only two are answerable at all:

1. **Does the path exist, and what is its type / enum domain?** Yes — by a type-confusion probe (§6.4). Not by readback: `codex debug` exposes exactly three subcommands (`models`, `app-server send-message-v2`, `prompt-input`) and no config or schema dump.
2. **What value did it accept?** Nothing echoes it back, so the ledger is the only witness — except for the one enum that has a behaviour probe.
3. **Is it in EFFECT?** For `remote_compaction`, yes: the client's own request is the evidence — `compaction_trigger` in the tail means ON, `context compacted` in the transcript means OFF. For every other provider field there is still no channel, so `unknown` stays a legal state for them — but it is no longer a tombstone for this switch.

The asymmetry that makes (1) work is itself version-relative and must not be baked into a table: the CATALOG layer is mute (a field it does not know is silently ignored — `capabilities.bogus_sub=42` exits 0), while the PROVIDER config layer is loud (a wrong type or an unknown variant is a hard error whose message names the dotted path). `-c` parses the value as TOML and falls back to the raw literal, so a misspelled key or a wrong prefix is accepted silently — loudness is per-subtree, per-binary, and only a probe can tell you which subtree is loud on which binary.

### §2.3 Passive fields vs active switches

- **Passive** (catalog values): `unknown` is a legal terminal state — the gateway writes it, codex consumes it, a wrong value merely fails to take effect.
- **Active** (`stateful`, `capabilities.remote_compaction`): its entire purpose is to change behaviour. `unknown` means "we do not know which compaction we are running", which is precisely the failure mode this record exists to kill. **An active switch at `unknown` is treated as OFF.**
- For `capabilities.remote_compaction` that rule is now cheap to enforce, because the switch has a behaviour probe: a declaration that never produces `compaction_trigger` is OFF in fact, whatever it claims. Measured default is OFF (§2.4).

### §2.4 What the switch actually does — measured on both deployed binaries

Two questions had to be settled: which versions carry the struct, and which default the client actually runs. One harness answers both (real catalog entry taken from the generated 17-model file, `config.toml`, fake SSE upstream, two turns, `codex exec resume --last`, only the `capabilities` block varied):

| `capabilities` | 0.166.0 | 0.172.0 | what the client did |
| :--- | :--- | :--- | :--- |
| absent | local | local | `context compacted`, then re-sent 112 KiB, no `compaction_trigger` |
| `remote_compaction = "unsupported"` | local | local | identical to absent |
| `= "v2"`, upstream answers with a message | `compaction_trigger` + **fatal** | same | `remote compaction v2 expected exactly one compaction output item, got 0 from 1 output items` |
| `= "v2"`, upstream answers with exactly one `compaction` item | **rc 0** | **rc 0** | remote compaction completes |
| usage magnitude 1.1k vs 1.2M tokens | no effect | no effect | the enum alone decides |

1. **The default is LOCAL.** Absent ≡ `unsupported` on both binaries; `v2` is strictly opt-in and nothing in this repo sets it.
2. **The member set is the only version difference, and it is silent**: `external_web_access` + `remote_compaction` on both, `cyber_access_programs` only on 0.172. Same key, different struct — the reason a static table is wrong and a probe is right (§6.4).
3. **The effect is decidable by behaviour**, which is what demotes this active switch from "silent-failure seed" to "verified OFF".
4. **The server contract is one sentence**: answer a `compaction_trigger` with exactly one `compaction` item. Zero is a fatal client-side error; the wording ("exactly one") implies more than one is too.

### §2.5 `usage` is the input to compaction — and we coerce its absence to `0`

Every compaction decision reads the `usage` the client received with the previous response. The gateway does not estimate tokens: it forwards upstream `usage` field by field and coerces whatever is missing to `0` (`openai-responses.ts:764-766`, `openai-chat.ts:593-595`, both `?? 0`), and the responses surface reports that value verbatim (`openai-responses-output.ts:67`).

Measured (0.172, `capabilities` absent, window 1200, second turn carries 112 KiB ≈ 28k tokens):

| reported `input_tokens` | local compaction | what the client did |
| :--- | :--- | :--- |
| 1,100 or 15,000 | yes | `context compacted`, then a ~22 KiB compacted history |
| **0** | **never** | re-sent all 112,225 B, printed `tokens used 5` |

So an upstream that omits `usage` — a proxy that ignores `stream_options.include_usage`, a backend that reports nothing — makes the client believe the context is empty forever: compaction never fires, the input grows monotonically, and the first failure is the upstream's context-length error. This is the INVERSE of the failure this record was opened for (not "compaction silently on", but "compaction never happens"), and it is decided entirely inside our own coercion, not by the vendor binary. It also settles which knob `usage` is: not a gate on remote compaction (§2.4), but the input to the local threshold. Propagating "unknown" rather than `0` is a separate decision — the Responses schema has no nullable `usage`, so absence and zero are indistinguishable downstream.

**Decision (implemented).** The only honest representation of "unknown" is absence: `CanonicalResponse.usage?: Usage` is optional, every northbound renderer omits `usage` when the upstream reported none, and gateway-internal accounting (metrics, finops, snapshot views) keeps `?? 0` because those reads are internal, not client-facing. Southbound parsers return `undefined` for a null/non-object wire `usage`, keep field-level `?? 0` when the object exists, and the streaming accumulators emit a `response.usage` event only when a decoder actually produced usage. `StreamEvent['response.usage']` stays non-optional — the event is only ever emitted when usage is known. A client now sees no `usage` rather than `0`, so its local-compaction ledger stays intact.

**Anthropic carve-out (2026-12 amendment).** The Anthropic surface is the one wire whose schema types `Message.usage` / `MessageDeltaUsage` as REQUIRED, so "omit the key" is not an honest representation there — it is a schema violation that a strict client reads as a broken stream. On `anthropic-messages` the northbound wire therefore keeps the key with an OPENING PLACEHOLDER (`input_tokens: 0, output_tokens: 0`, no cached-token fields) whenever the IR carries no usage: a placeholder is not a measurement — no zero is claimed for any token class, and the cached-token counters stay absent exactly because nothing was measured. `message_start`, `message_delta` and the buffered `Message` all carry it; chat and Responses keep the absence spelling their schemas allow.

## §3 Persistence — `RespNode` v3 plus a read-time normalizer

`compaction` is promoted from anonymous extension to a **first-class IR item type**, mirroring `reasoning` (`encrypted` ↔ `encrypted_content`):

`
{ type: 'compaction', id?, encrypted_content, internal_chat_message_metadata_passthrough?, ... }
`

The four known fields are typed; every other field stays in `payload` and is passed through untouched. `compaction_trigger` is a directive, never a barrier, and is dropped on replay.

**Measured on the wire with the switch ON** (third turn of the §2.4 run): `input` = `message ×4, compaction(id, encrypted_content), message, message, compaction_trigger` — 112 KiB. The client keeps the pre-compaction messages, keeps the barrier item, and appends the directive. One request, three settled facts: the barrier really sits mid-array, the pre-compaction history really is still inflated (so `buildInput` truncation is not optional), and the directive really is a tail element whose replay would re-trigger compaction every turn.

**v3 is mandatory, not cosmetic.** `session/resp-store.ts:66` reads a v2 node as `Array.isArray(n.output) ? n as RespNode : null` — no item-level validation. Every chain written before the bump holds its barrier inside an `extension` payload, so promoting the type without a normalizer silently disables the barrier on all of them. Therefore: `v: 3`, plus a **read-time normalizer** (`extension && payload.type === 'compaction'` → first-class item) that runs on load for v1/v2 nodes and is **permanent** — it is not a migration step to delete later.

Two different operations share one barrier:

- `buildInput` (`:127-131`, a pure concat today) **truncates** everything before the most recent barrier. This is the token-inflation bug: the client compacts once, the gateway re-inflates the pre-compaction history, and N blobs pile up along the chain.
- pairing (`repairToolCallPairing`, a full replacement of `input` at orchestrator `:1036`) and `compression` (`applyCompression` at `:1053`) **skip** opaque items without mutating them and never cross a barrier. Today's order is `serializeInput` `:1025` → pairing `:1029` → snapshot freeze `:1043` → compression `:1053`, so both transformers sit downstream of the barrier and both must be barrier-aware.

## §4 Incomplete response history

Replay walks backward until it finds a complete root or a compaction barrier.
An unavailable ancestor before either boundary causes an explicit error. A fresh
compaction item in the new input replaces earlier history for a recognized
previous response, even when that response has a missing ancestor.

## §5 Catalog knobs — CORE, in the client adapter (`backend/src/cli/clients/codex.ts`)

**Citation corrected (2026-12-13).** This section used to say the knobs were plugin-owned at
`plugins/codex-cli-models/codex.ts:424-428`. No such file exists: that plugin holds `catalog.ts`
(which maps the vendor's `model/list` rows into OCR model defs, one `toOcrDef` per row), `cli-path.ts`
and a README. The catalog FILE the binary reads is written by core, in the codex client adapter —
`syntheticCatalogEntry()` (`:582`) builds each OCR entry, `writeCatalog()` (`:470`) writes
`omnicell-router-models.json` (`CATALOG_FILE`, `:203`). That file is the ONE picker catalog:
selected OCR ids first, then stock official rows the live gateway can route (Codex's picker has one
provider and one catalog — a row carries no provider — so official models coexist only by routing
through the gateway; an unroutable stock slug is withheld rather than silently falling through to
auto). The three knobs below therefore belong to core, and a "plugin-owned" record pointed the next
reader at a path that never existed.

**Status: Proposed (2026-12-12). §3 landed 2026-12-12; §5 was MEASURED against `codex-cli 0.166.0` and its VALUE DECIDED on 2026-12-13 (`effective_context_window_percent: 80`, `auto_compact_token_limit` deliberately unwritten). What holds this record at Proposed is §8's unmeasured items, and nothing else.** The earlier wording — "blocked on a
credentialed Codex host" — was wrong on its premise and is retired: the probes in §6 need the BINARY,
not an account. `codex debug models` and app-server's `model/list` both answer from the local catalog
with no credentials. Measured against `codex-cli 0.166.0` (the binary on this machine,
`/d/dev/bun/bin/codex`) under a throwaway `CODEX_HOME`, never the operator's own `~/.codex`; probes
kept at `D:/tmp/codex-catalog-knobs.mjs` and `D:/tmp/codex-catalog-knobs2.mjs`, both driven by a real
stock row as the base so the result is about the field and not about a hand-built shape.

1. **`effective_context_window_percent` — REAL, typed `i64`.** Injecting
   `"effective_context_window_percent": "eighty"` gives
   `failed to parse model_catalog_json … invalid type: string "eighty", expected i64`; a sane value
   round-trips through `codex debug models` (`40` stays `40`). **Omitted ⇒ 95** — the same value all
   12 stock rows declare, so writing `95` declares nothing and writing `80` is a real behaviour
   change (compaction fires earlier). No write is needed for the default.
2. **`auto_compact_token_limit` — REAL, typed `i64`** (the same wrong-type error on `"lots"`),
   round-trips (`160000` stays `160000` on a row that had no such field), and absent from all 12
   stock rows. Absent ⇒ no token trigger, so the percentage governs alone.
3. **`minimal_client_version` — NOT in this schema, and it fails SILENTLY.** It is not type-checked
   (accepted as `"0.166.0"` *and* as `166`) and it is dropped: `codex debug models` re-emits the
   parsed struct with the field gone, indistinguishable from a deliberately bogus
   `no_such_field_xyz`. So on 0.166 a write is a silent no-op that would document a version floor no
   binary enforces — the exact failure this section feared, now measured rather than assumed. Do not
   write it; if a later binary carries it, `codex debug models` will echo it back and that is the
   check.

**New risk measured, and it bounds every future catalog field: the file is all-or-nothing.** One
wrong-typed field voids the WHOLE catalog — the binary logs a single
`Invalid configuration; using defaults.` line and answers `model/list` from its built-in stock
catalog, so every OCR model disappears while `config.toml` still points at our file. A malformed
`catalog.json` built by hand produced exactly that (`missing field 'supported_reasoning_levels'`), and
so did one bad `effective_context_window_percent`. That is the blast radius of any field we add, and
the reason fields (1) and (2), which are type-checked, are safe to write while an unchecked name (3)
is not. `backend/tests/opencode/cli.test.ts` pins our write path so a field we DO emit can never be of
the wrong type.

**Decided (2026-12-13): the percentage, at 80 — and only the percentage.**
`syntheticCatalogEntry()` now writes `effective_context_window_percent: 80` and never
`auto_compact_token_limit`, because the two declare the same boundary twice and the percentage is
the half that scales with a window the catalog may have gotten wrong. 80 rather than the stock 95:
a synthetic row's `context_window` is one WE reported (`m.contextWindow`, else 262,144), so an
overflow arrives as a hard 400 in the middle of a session while an early compaction costs one extra
summary. The write is pinned as a VALUE and not merely as an integer (`backend/tests/opencode/cli.test.ts`),
because 95 is the binary's own default — writing it would declare nothing while reading as a
decision. Neither knob is load-bearing for fidelity, which is why they never blocked anything else
in this record.

**Carried constraint (§3) — resolved (2026-12-12).** The constraint was: node writes were capped at `DEFAULT_MAX_NODE_BYTES` (256 KiB) and an oversized node was SKIPPED from persistence, so knob (2) could not be turned on the assumption that 256 KiB is fine. Since fix #5 the cap is a **warn-only threshold** (default 1 MiB): an oversized node is written to the recovery log, replayed on boot (counted in `stats.oversized`, never filtered), and kept by log compaction — dropping one node would silently break its `previous_response_id` chain. The only remaining disk bound is the newest-first `maxTotalMB` total-budget trim; when a single node exceeds the whole budget, chain integrity wins over the trim and the log is never emptied. Knob (2) no longer needs a blob-size measurement as a precondition.

## §6 Three named primitives — reusable beyond this record

1. **Three-layer fidelity** — payload hard, schema soft, own-error warn.
2. **Capability triple reporting** — `{ declared, effective, resolvedBy }`, open-valued, verdict by readback.
3. **Readback verification, not write verification** — the binary is the authority on what it accepted.
4. **The type-confusion probe — an existence and enum-domain oracle for binaries that dump no schema.** Inject a value of the WRONG TYPE at a dotted path. `rc=1` with `invalid type: integer 42, expected struct ModelProviderCapabilities in model_providers.ocr.capabilities` proves the path exists, proves its shape, and names it in the error. `rc=0` proves the subtree does not exist (a wrong prefix is silently accepted). Then inject a WRONG ENUM MEMBER: `unknown variant nonsense, expected unsupported or v2` enumerates the legal set verbatim. No version number, no readback, no table of ours — every answer is version-relative by construction and CI-able as `rc` plus a stderr substring. This is how "we cannot verify provider config" was retired.

These are the class-level answer to "the gateway is coupled to a moving-target binary whose schema drifts silently and whose values are silently normalized". Reuse them — do not re-derive — the next time a catalog parse fails, a field set grows, or an enum changes.

## §7 Consequences

- `compaction` becoming first-class turns four adapter switches into compile-time obligations; each must reject explicitly (`unsupported('input_item')`) instead of landing in the catch-all.
- **Opaqueness is not portable.** responses → chat and responses → anthropic can only degrade to "summary text plus dropped prefix"; `ir/validate.js:201` permits same-protocol extensions only and both adapters answer `unsupported('input_item')` → 400. Keeping that 400 is correct; a lossy opt-in is a separate decision. **Its latency is now known**: our own client only emits these items when `v2` is on and we never set it, so the 400 is unreachable in the shipped configuration — an issue to file, not an outage to page on.
- `stateful: true` is unchanged in code. Its target semantics are recorded here: `native | emulated`, with `native` spelled as a four-condition checklist — surface keeps `store`/`previous_response_id`, IR keeps both, the adapter writes both, `/v1/responses/compact` is reachable — any missing condition is silent failure. Also noted: `ir/validate.ts:221-226` gates `truncation: 'auto'` on the same flag, so enabling `native` changes that behaviour too.
- **`?? 0` on usage was load-bearing — and is now restricted to internal reads.** Any upstream that omits `usage` used to silently disable client compaction (§2.5); since the decision above, `usage` is optional end to end and the wire never carries a fabricated zero. Whatever else changes, the responses surface must keep forwarding the upstream's numbers unchanged when they exist; synthesising or zeroing them is a behaviour change with session-lifetime consequences.
- **Review wrap-up (2026-12-12): #5 and #6 fixed; #7–#8 recorded as known limitations.** #5 (oversized nodes skipped persistence → restart breaks chains) is fixed: the cap became warn-only and oversized nodes are persisted (§5). #6 (`internal_chat_message_metadata_passthrough` stripped on regular message items on both planes) is fixed: the field now rides in the message's vendor bag (`vendor['openai-responses']` — the ir/types.ts design rule: no carrier field top-level on a neutral item) and is re-emitted byte-identical on the request plane, the buffered output and the streaming output; foreign carriers ignore the bag, so opaqueness stays non-portable. A system/developer message carrying the field is kept as an item instead of folding into `instructions`, and the folding check stays in sync so its text never duplicates. This restores §2 layer-1 compliance for message items. #7: headroom compression fails open on compaction-carrying requests (blob intact, original messages flow unchanged) — by design; a feature-quality gap, not a correctness defect. #8: the gateway mints an id for a compaction output item only when the client supplied none (`openai-responses-output.ts`) — benign, watched.
- **Tests.** Catalog `rc ≠ 0` → every field-level assertion **skips** (not fails). `rc = 0` → assert equality only for opaque payloads, existence only for schema fields, `rewritten` always `info` and never red, `dropped-unknown` warns.
- **Startup CANARY for the provider entry — red is informative, green is inert.** (It replaces "assert the `-c` string is present", which only proves we typed it.) Before spawning app-server, run three probes against the binary actually being spawned — `capabilities=42` expects `rc=1` (rc=0 ⇒ this binary has no `capabilities`, so the switch would be silently dropped); `capabilities.remote_compaction=bogus` expects `rc=1` with both `unsupported` and `v2` in stderr (rc=0 ⇒ the enum was renamed); `capabilities.remote_compaction=v2` expects `rc=0` (rc=1 ⇒ this version rejects the value). **Only the red side carries information**: green means no more than "this binary has not yet changed its structure", which is nearly always true and decides nothing — nobody may read a green canary as licence to enable native. Cache the three results under names that do not claim a capability (`accepts_capabilities_struct`, `enum_has_v2`, `accepts_v2`); a `supports_` prefix reads as a promise, and green promises nothing. Layer matters: `supports_websockets` is a TOP-LEVEL sibling of `capabilities`, not a member (`caps.supports_websockets=42` exits 0, `supports_websockets=42` exits 1), so the fifth knob must not be written under the `capabilities.` prefix.

## §8 Open items

- ~~TODO anchor: `-c` spelling for remote compaction~~ — **CLOSED by measurement (2026-12-12)**, on both local binaries with a clean `CODEX_HOME`, base = the plugin's existing `-c` args:

  | injection | 0.166.0 | 0.172.0 | stderr (0.172) |
  | :--- | :--- | :--- | :--- |
  | `capabilities=42` | rc 1 | rc 1 | `invalid type: integer 42, expected struct ModelProviderCapabilities in model_providers.ocr.capabilities` |
  | `.remote_compaction=42` | — | rc 1 | `invalid type: unit variant, expected string only` |
  | `.remote_compaction=nonsense_variant` | rc 1 | rc 1 | `unknown variant nonsense_variant, expected unsupported or v2` |
  | `.remote_compaction=v2` | rc 0 | rc 0 | — |
  | `.bogus_sub=42` | — | rc 0 | — (wrong sub-key, silent) |
  | `supports_websockets=42` (top level) | rc 1 | rc 1 | `expected a boolean in model_providers.ocr.supports_websockets` |

  Key path confirmed verbatim: `model_providers.<id>.capabilities.remote_compaction`, domain `unsupported | v2`, `v2` accepted on **both** versions.
- ~~Whether `v2` changes behaviour~~ — **CLOSED by measurement** (§2.4): only `v2` switches the client to remote compaction, the default on both binaries is local, usage magnitude is irrelevant, and the server-side contract is exactly one `compaction` item per `compaction_trigger`.
- Open: how much the client tolerates in that item. Our fake returned `{id, type, encrypted_content}` and it was accepted and echoed back verbatim, so the minimum shape is known; whether a second item is rejected explicitly or by a different error is not.
- Open: what `compaction_trigger` should carry. Ours was `{"type": "compaction_trigger"}` and was accepted, so the gateway must treat a bare directive as legal input rather than validating an expected field set.
- Blob size versus the warn threshold (default 1 MiB): unmeasured — but no longer load-bearing, oversized nodes are persisted anyway (§5).
- Whether upstream retains items before the first compaction item: unverified (binary-embedded documentation only).
