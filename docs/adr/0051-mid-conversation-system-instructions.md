# ADR-0051 — Mid-Conversation System Instructions Keep Their Position

- Status: Accepted (implemented)
- Date: 2026-12-12
- Related: ADR-0033 (vendor-neutral canonical IR), ADR-0008 (protocol surfaces and capture), ADR-0004 (resilience, capability vocabulary), ADR-0011 (directives never write back), ADR-0024 (schema versions), ADR-0050 (Responses compaction fidelity)

## §0 Scope

An instruction that the client sends **after** the conversation has started is a different
object from the prompt-level instruction, and this gateway used to erase that difference.
This record decides three things: where such an instruction is placed on each outbound wire,
how its expiry (`clear_at`) is honored, and which operator knob exists for a host that
cannot carry a mid-conversation instruction. It does NOT decide prompt-caching policy
(ADR-0033 §cache), tool-definition fidelity, or the surface admission gates.

## §1 The defect, from production

Session `06999470-fa86-4383-bf26-545cead9210b` (Claude Code 2.1.325 →
`deepseek/deepseek-v4-pro`, 194 upstream requests, capture 174 MB):

- **152 of 194 requests** carried an instruction at a position the client never sent it.
  Claude Code injects a 27-character current-date line and, after auto-compaction, a
  **43,999-character** summary as mid-conversation `role:"system"` items. Every one of them
  was moved to the front of the prompt.
- The outbound system text therefore grew from **7,546 → 51,580 characters** and stopped
  being a prompt: it became a transcript of every rule that was ever meant to be temporary.
- Fixed request overhead measured **~195 KB ≈ 45 K tokens**; the largest prompt reached
  **92,157 tokens**. Prompt cache held at **92.9 %** (8,511,227 prompt / 7,910,016 cached
  tokens), so the cost was context-window exhaustion and rule permanence, not a cache miss.

Relocation happened in **three** places upstream of the encoders, not in the encoders:
`pipeline/prompt-optimizer.ts` front-loaded every `system`/`developer` item before the
snapshot was taken, and `compression/index.ts` re-front-loaded them twice more when it
restored a headroom-projected body (`[...origSystemItems, ...restoredBody.input]`). An
adapter cannot restore a position that the pipeline already erased.

## §2 Position is part of the prompt

**Decision.** The canonical request keeps an instruction where the client put it. The cut is
structural, not textual: the FIRST user turn (a `user` message or a `tool_result`) ends the
prompt-level prefix. Items before it are prompt-level; items after it are turn-scoped. This
is the same boundary ADR-0024 uses for a turn, and it is computed once, at
`ir/system-placement.ts:planSystemPlacement`, which returns `{ leading, midConversation,
expired }`. No other module re-derives it.

Why this outranks the compatibility worry: promoting a turn-scoped rule to the head changes
model behavior and is **irreversible for the rest of the session** — the model cannot tell
"this applied to one turn" from "this is your permanent role". Dropping the rule is equally
wrong (the client asked the model to see it). Relocating it was the only option the old code
had because the position had already been destroyed; once position survives, sending it where
the client sent it is the faithful choice.

**Decision sites, all of them** (a fix at one layer is inert if another layer hoists first):

| Site | File | Rule |
| :--- | :--- | :--- |
| Pre-snapshot normalization | `pipeline/prompt-optimizer.ts:normalizeMessages` | front-load only items before the first user turn; everything else keeps its index |
| Headroom projection/write-back | `compression/index.ts:buildHeadroomProjection` + `applyCompression` | system/developer items (leading, mid-conversation, expired) are non-writable projection-only context; only marked plain-text items are replaced by index, message count/roles must match, and any mismatch fails open to the original input |
| OpenAI Chat | `ir/adapters/openai-chat.ts` | a real `system` message in place; `developer` maps to `system` because `supportsDeveloperRole` is documented INERT (`config/types.ts`) and the long tail of chat-compat hosts 400 on `developer` |
| Anthropic Messages | `ir/adapters/anthropic-messages.ts` | a standalone mid-conversation `{role:'system', content:[…]}` turn; the prompt-level fold is unchanged |
| Google Gemini | `ir/adapters/google-gemini.ts` | ONE `systemInstruction` slot → documented fold |
| OpenAI Responses | `ir/adapters/openai-responses.ts` | an `input` message item whose `role` is `system`/`developer`, at the client's own index (§7) |

`ir/capabilities.ts:midConversationSystem: boolean` records which of the two regimes a
protocol is in — the IR-level fact (per-request) stays `planSystemPlacement`; this is the
per-protocol capability, named after the vendor feature rather than invented.

## §3 `clear_at` is honored at plan time, once

Claude Code's beta pair is `mid-conversation-system-2026-04-07` (the feature) and
`mid-conversation-system-clear-at-2026-08-21` (the expiry axis), and the client sticky-rejects
the whole beta on refusal — so a naive 400 does not degrade one feature, it disables
`mid-conversation-tool-changes-2026-07-01`, `inline-tools`, and `tool_reference` with it.
That is why an instruction that cannot be placed is **folded, not refused**.

- The decoder reads `clear_at` into `MessageItem.clearAt` (only `'next_user_message'` is
  known; an unrecognized value is treated as absent, never as permanent). Both spellings the
  vendor accepts are read: the client writes the field on the MESSAGE —
  `{role:"system",content:[…],clear_at:"next_user_message"}`, seen verbatim in its bundle —
  while its own 400 grammar reports the path as
  `/^messages\.\d+(?:\.content\.\d+)?\.clear_at:/`, so a declaration on a content block scopes
  the same message. Encoding always emits the message-level spelling.
- `planSystemPlacement` marks an item **expired** when its scope has already passed — a
  `user` message OR a `tool_result` after it ends a scope, which matches the vendor's
  "next user or tool message". Expired items are withheld on EVERY wire, including the two
  folding wires, because folding an expired instruction is exactly the permanence the client
  asked to remove.
- The decision is made once at plan time and consumed by readers (the ADR-0024 write-time
  discipline). Nothing re-derives a scope boundary from prompt text or message counts.
- The Anthropic encoder relays `clear_at` **only** when the inbound item carried it, and the
  two beta tokens are derived from the ENCODED payload (`requiredBetaTokens`), never from a
  config table: a request that carries neither a mid-conversation instruction nor an expiry
  declares neither token.
- `clear_at_least` is a different vendor axis (tool-result clearing,
  `context-management-2025-06-27`) and is NOT implemented here; nothing in this record should
  be read as covering it.

## §4 The operator knob, and why it is default-off

`compatibility.foldMidConversationSystem?: boolean` on `ProviderConfig` **and**
`ModelRegistration` (model overrides provider, `providers/executors/openai-chat.ts`; accepted
by `providers/boot-direct.ts:normalizeCompatibility`, which drops unknown keys so a stale def
cannot smuggle a field onto the wire). `ir/system-placement.ts:systemPlacementFor(protocol,
compatibility)` is the single reader: the capability decides, the knob overrides. No adapter
branches on its own protocol id.

Default is **preserve**. The knob exists because a chat-compat host may 400 on a `system`
message at index > 0, and §6 shows a host that accepts the message and still does not act on
it there. Either way the operator — not the gateway — is the one who knows their host.
It is named with the vendor's own word (`mid-conversation-system`) rather than a coined one
(`hoist`, `fold`, `sticky`), because it configures a vendor capability.

The knob reaches a PLUGIN wire too: every plugin wire is `PLUGIN_CHAT = OPENAI_CHAT`, so it
inherits the preserve default, and `providers/executors/plugin-adapter.ts` forwards
`compatibility` the way every core executor does (it did not until the closing audit — the
model's knob was silently dropped on plugin routes, which is exactly the wire where a vendor
host is most likely to ignore the role). No plugin manifest key was added for this: a vendor
fact belongs to the operator's model config, and a second spelling of one decision is a
drift twin.

## §5 Cache economics, stated honestly

Preserving position does not repair the cache: hoisting the same text also left the prefix
byte-stable. What position does buy is **stability that hoisting cannot have** — the hoisted
head grows as the session compacts, while a turn-scoped instruction at its own index leaves
the prompt-level prefix (`instructions`, tools, leading system) untouched, so a client that
breakpointed the prompt keeps hitting it. The fold path is byte-for-byte the old behavior,
which is why the opt-out is safe for a host that needs it, and why every folding assertion in
`tests/ir/cache-integrity.test.ts` still passes unchanged.

## §6 Evidence and its limits

- **Admissible in CI (deterministic):** `tests/ir/system-placement.test.ts` (planner buckets,
  `tool_result` ends a scope, unknown `clearAt` ignored, leading never expires; per-wire
  placement; beta-token matrix; fold opt-out), the two rewritten prefix-normalization tests in
  `tests/ir/cache-integrity.test.ts` (the old `['system','developer','user']`-from-`[user,
  system, developer]` assertion pinned the defect itself), `tests/providers/openai-chat.test.ts`
  (three arms: default, `supportsDeveloperRole`, fold opt-out), `tests/providers/provider-tools.test.ts`.
- **Admissible as a decision, not as proof:** k=5 per arm at `temperature: 0` with a control
  arm (instruction absent), against two hosts that accept `system` at index 2 (script
  `D:/tmp/probe-k5.ts`, output `D:/tmp/probe-k5.out`).
  - `xiaomi/mimo-v2.6-flash` — control **0/5** obeyed (the task IS sensitive to the
    instruction), folded **5/5**, mid-list **4/5**, every request HTTP 200. On this host
    preserving position costs nothing measurable.
  - `nvidia/minimaxai/minimax-m3.1-flash` — control **0/5**, folded **2/5**, mid-list
    **0/5** with an EMPTY completion. This host accepts the message at index 2 but does not
    act on it there. That is precisely the case
    `compatibility.foldMidConversationSystem` exists for, and it is a per-host call the
    operator makes, not the gateway.
  - Limits: k=5 cannot resolve an effect of this size (a confirmation run against the
    second host was abandoned when an unrelated model on the same credential stalled past
    its 60 s deadline), neither host is the production target, and the behavioral claim is
    NOT what carries this decision. What carries it is structural: a folded turn-scoped
    rule is permanent for the rest of the session, which is the failure §1 measured.
- **Deterministic acceptance (the contract, not a behavior claim):**
  `backend/tests/ir/prod-replay-system-placement.test.ts` replays the production session of §1
  as a mock — a sanitized fixture (`backend/tests/fixtures/ir/prod-mid-system-replay.json`, 9
  captured requests drawn from the 307 that carried a mid-conversation instruction) plus the
  `before` digest of the body the gateway actually sent at the time, which is the defect record
  under test. It asserts decode → plan → encode on all four wires, with **no provider, no fetch,
  and no HTTP client constructed**, so it cannot reach an upstream host. It also pins the two
  shapes the capture cannot supply: `clear_at` expiry (the session carries none) is synthetic,
  and the fold on the single-slot wires is measured with the carrier extensions stripped,
  because a vendor cache breakpoint is REFUSED on `openai-responses` rather than forwarded.
  Nothing here asserts that a model obeys an instruction — that question stays with the
  controlled probe above and its stated limits.
- **Known gap:** `api.deepseek.com` (the production target) was never probed — the key answers
  `402 Insufficient Balance`. The correctness claim for that host rests on the wire contract,
  not on observation. `verify:frozen-keys` protects the vendor literals. Before this record can
  be called behaviorally proven, run k=5 at `temperature: 0` with a folded control arm against
  a working key.
- Do NOT gate placement in `ir/validate.ts`: placement loses no content, and a gate there would
  reject traffic that today succeeds. Operator visibility needs no new UI — the transcript node
  list already showed the hoisted input faithfully; what was missing was a way to tell which
  regime a route ran under without diffing payloads, hence `midConversationSystemCount` + `midConversationSystemPlacement`
  (`'mid-conversation' | 'fold' | 'clear-at-expired'`) on the request trace record.

## §7 The Responses wire can carry the slot, and the capability table says it cannot

`OPENAI_RESPONSES.midConversationSystem` is `false` (`ir/capabilities.ts:143`, "ONE
prompt-level `instructions` field: no slot for a later instruction"). **That value is wrong
about the protocol, and our own encoder contradicts it** — which is why the gap is recorded
here instead of hiding in a table:

- `backend/src/ir/adapters/openai-responses.ts:740` (HEAD) — the inbound decoder accepts
  `input[]` items whose `role` is `system` or `developer` at any index. A same-wire round
  trip therefore DECODES a mid-list instruction and then hoists it on the way out.
- `backend/src/ir/adapters/openai-responses.ts:422` (HEAD; ADR-0050 moves this block to
  `:486`) — the outbound encoder emits the shape the capability denies whenever the item
  carries a cache breakpoint: `if (!hasCache) return null;` folds the plain text into
  `instructions`, while a marked item goes out as `{ type: 'message', role: 'system' }` at
  its own index. One wire, two paths, opposite answers — and which one a request takes
  depends on whether the client declared a marker.
- `systemPlacementFor('openai-responses')` is never consulted there, so
  `compatibility.foldMidConversationSystem` (§4) is unreachable on that wire: the knob can
  only push an already-default-off behavior further off.

The consequence is the §1 defect on another carrier. On an Anthropic-inbound →
Responses-outbound route the hand-over note lands at the head with system authority, and
because it is regenerated at every compaction the prompt-level prefix is invalidated from
its first byte — an item-level `prompt_cache_breakpoint` (ADR-0052) cannot recover bytes
before the breakpoint it rides.

**Landed** (2026-12-13, inside the ADR-0050 working window). The fix landed in the one shape
this section names: the capability flips to `true`, `openai-responses.ts` routes through
`systemPlacementFor` the way `openai-chat.ts:415` and `anthropic-messages.ts:450` do, and the
fold block becomes the opt-out arm instead of the only arm — with
`compatibility.foldMidConversationSystem` as the explicit escape hatch for a compatible server
that accepts the role and ignores it (§6's second host). No new knob key: §4's contract is "the
capability decides, the knob overrides", and a second spelling of one decision is a drift twin.
The default stays **preserve**, for the same reason it is the default on the other three wires:
a hoist is a silent position change, and no operator asked for one.

Two implementation facts are load-bearing. `itemToWire(item, keepSystem)` gained the
`keepSystem` arm and the input walk passes `midSystem.has(item)`. And the prompt-level fold now
iterates `foldTargets` — `[...leading, ...midConversation]` in fold mode, `leading` alone
otherwise — because folding only the leading run in fold mode would make the opt-out **drop**
the instruction instead of moving it, which is the one failure this record exists to prevent.
The `hasCache` guard stays inside the fold: an item kept for its breakpoint renders whole, and
folding its text as well would duplicate it.

**Sequencing, as it actually went.** This section predicted a hard textual dependency on
ADR-0050's rewrite of `:479-497` and `:528-531`, and said to land this after. ADR-0050 has not
committed, so the change shipped on a scratch branch off the same base
(`feat/adr0053-absorb`), and the two hunks DO collide: ADR-0050's `@@ -418,15 +479,17 @@`
lands on the `tool_result_error` branch that ADR-0054 §1 replaced. It was reconciled by hand
during the rebase (ADR-0050's `compaction` branch and this wire's `hasMessageMetadata` guard both
survive; `hasMessageMetadata` had to be re-added to the fold's skip condition, where the
optimistic resolution would have dropped it). Recorded so the next reader does not assume the
ordering held.

**Acceptance, without a credentialed host.** No Responses-compatible upstream in this
environment has a credential (the catalog scan found `concentrate / infer / meta / neosmith /
openai / perplexity-agent / vivgrid` all with `key: no`), so the bar is structural, and both
assertions landed: `tests/ir/system-placement.test.ts` pins the emitted shape
(`{type:'message', role:'system'}` at its own index, `instructions` free of the mid text,
exactly one carrier for the live text, the expired one absent) plus the opt-out arm, and
`tests/ir/prod-replay-system-placement.test.ts` replays the production bodies through the
Responses encoder. Nothing here claims a host obeys the instruction.

**Revisit triggers** — this value flips back to `fold` only if one of these fires, and never
on a vote count:

1. A **third** host is observed in the "accepts the role and ignores it" class on the
   Responses wire (§6 recorded one on chat). One host is the operator knob's job; a class is
   a default-direction question.
2. ADR-0052 grows a per-marker `prompt_cache_breakpoint` slot on `instructions`, at which
   point the marker carve-out at `:479-497` stops being load-bearing and the block can be
   re-argued on different terms.
3. Any new case of the encoder emitting a shape this table denies — that is a defect in the
   table, not in the host.
