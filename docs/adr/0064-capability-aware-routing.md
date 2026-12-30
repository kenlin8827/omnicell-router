# ADR-0064 — Capability-Aware Routing, Session Capability Latch & Graceful Media Fallback

- Status: Accepted (implemented)
- Date: 2026-12-25
- Related: ADR-0001 (routing pipeline), ADR-0002 (sessions & pin eviction), ADR-0003 (model addressing & tier membership), ADR-0011 (route entries & `@ocr-*` directives), ADR-0014 (entry-mode autonomy), ADR-0035 (one catalog-def contract), ADR-0054 (unrepresentable shapes), ADR-0063 (model-gated multimodal protocols)

## Context

Even after ADR-0063 introduced dual-axis `Wire × Model` gating inside `executeCandidatePool`, pool selection, birth pinning, session-pin eviction, effort picking, rotation cursors, and virtual capability envelopes remained blind to model capabilities. In mixed pools (text-only alongside vision/audio/PDF/tool-capable models), two production defects remained:

1. **First-turn mis-pinning**: a request carrying media could be routed and birth-pinned onto a text-only model at the head of a tier, cost bucket, or rotation cycle — and plugin wires bypassed `dial-wire.ts` capability checks altogether.
2. **Mid-conversation incompatibility**: a session born on text-only history stayed pinned to that model when a later turn introduced an image/audio/video/PDF attachment, because `Session-Pin Eviction` checked only `config` and `health` eviction.

## Decision

### 1. Pre-pool Model Capability Gate vs Per-candidate Wire Gate

One pure module (`backend/src/router/capability-match.ts`) computes normalized requirements (`extractRequestCapabilities`) and evaluates models (`evaluateModelCapability`, `filterCapableModels`) across eight capability atoms:

- Input modalities: `input:image`, `input:audio`, `input:video`, `input:pdf`
- Output modalities: `output:image`, `output:audio`
- Structural axes: `tool_call`, `structured_output`

This **wire-agnostic** gate runs ahead of pool selection, effort picking, birth pinning, session-pin eviction, cascade leads, combos, and inside `executeCandidatePool` — covering core wires and plugin wires uniformly. Protocol-specific rules (source kinds, cache breakpoints, signatures, Gemini 3+ `functionResponse.parts`) remain owned by the per-candidate `Wire × Model` gate (`ir/capabilities.ts`, `providers/dial-wire.ts`).

### 2. Tri-state Semantics & ADR-0054 §4 Preservation

Following ADR-0035, every capability check is tri-state:

- `supported` — explicitly declared capable (ranked first in `primaryPool`)
- `unknown` — undeclared (fallback only when no `supported` model matches; never falsely evicted from an existing session pin)
- `unsupported` — explicitly incapable (hard-excluded and recorded in `structuralSkips`, never counted as a model failure or breaker trip)

Non-text parts inside `tool_result` are NOT hard requirements because text-only tool slots degrade them in band to `[<kind> omitted]` (ADR-0054 §4). They are tracked separately on `toolResultModalities` as a soft ordering preference only.

### 3. Session Capability Latch & Compaction Reset

`ConversationSession.requiredCapabilities?: CapabilityAtom[]` acts as a second latch symmetric with `maxTier`:

- Latched only when a turn is actually served AND only for capabilities that were genuinely satisfied (a rejected `400` or placeholder-degraded media capability never pollutes session state; post-turn reconciliation drops any degraded media atom from the latch).
- Pool selection, leader picks, SWRR cursor fingerprinting, `findCapableModelsAcrossTiers`, and session-pin eviction use `effectiveCaps` (`turnCaps ∪ priorEpochCaps`, scoped to stateful non-combo, non-explicitModel pool turns); `executeCandidatePool` enforces `turnCaps` (the current request's own hard requirements) so a prior-epoch media latch never deadlocks a pure-text follow-up turn when media is absent or vision models go away.
- Preserved across same-epoch health/config evictions and tier upgrades so a multimodal session never regresses onto a text-only model while media remains in history.
- **Reset on client compaction / new content epoch (`isCapabilityEpochReset === true`)** symmetrically across `smart`, global `cost`/`quality`, and `forceTier` stateful pool sessions, allowing a post-compaction text-only conversation to drop back onto cheaper text-only models.
- A reset commits its capability latch and epoch prefix only after the turn succeeds; a failed compaction remains eligible for reset on retry. A completed reset advances a session revision so a concurrently running turn from the previous epoch cannot restore stale capability requirements after it finishes.

### 4. Mid-Conversation Compatibility (`@ocr-switch`)

Controlled by `routing.capabilityPinSwitch` (`'confirm' | 'auto'`, default `'confirm'`, schema v23):

- **`confirm` (default)**: when a pinned model lacks a newly introduced capability and capable models exist in the allowed pools, the gateway protects prompt cache by refusing with HTTP `400` (`capability_switch_required`), naming available capable models and instructing the user to resend with `<prefix>switch` (default `@ocr-switch`). Resending with `@ocr-switch` scrubs the directive, migrates the session pin (`repin: 'capability'`), and latches `requiredCapabilities`. Applies symmetrically to `smart` (`ratchet`), global `cost`/`quality` (`modePinnedTurn`), and same-tier `forceTier` stateful pinned sessions (`@ocr-switch` is accepted in `forceTier` without enabling tier/effort overrides).
- **`auto`**: migrates the pin immediately with `repin: 'capability'`.
- Unattended agent continuations (`isPrimary === false`) auto-migrate even under `confirm` so tool loops never deadlock.
- When NO capable model exists anywhere in the allowed pools, `capability_switch_required` is NOT raised (never ask the user to switch when no target exists); media fallback decides instead.

### 5. Cross-Tier Escalation Bounds

For `auto` routing when allowed (`tierCrossPolicy === 'allow_escalate'`), `findCapableModelsAcrossTiers` walks strictly upward (`lite → plus → pro → ultra`), bounded by `COST_MODE_TIER_CEILING` in cost mode (`costEscalation: 'never'` disables cross-tier walks), `routing.auto.allowedTiers`, and per-key `modelAccess`. Explicit `forceTier`, `combo`, `explicitModel`, and `same_tier_only` never cross bounds.

### 6. High-Availability Media Fallback

Controlled by `routing.capabilityMediaFallback` (`'placeholder' | 'history_only' | 'refuse'`, default `'placeholder'`, schema v23):

When NO capable model exists anywhere in allowed pools and every skip is a pure media mismatch:

- **`placeholder` (default)**: replaces unsupported media parts on the outbound candidate clone only (never mutating canonical IR or session snapshots) with self-describing `[<kind> omitted: ...; do not fabricate its contents]` text parts, preserving `cache` breakpoints and recursively preserving text/`context` inside `file.source.kind === 'content'`, and stripping unsupported output modalities.
- **`history_only`**: degrades unsupported media in prior turns to rescue the session while refusing current-turn unsupported media with `400`.
- **`refuse`**: always returns `400`.

Every degraded turn is counted and exposed via `trace.request.degradedMediaParts` / `degradedMediaKinds`, session aggregates, the `TraceRow` badge, and the `X-OCR-Degraded-Media` header in **both** buffered HTTP headers (`buildChatOcrHeaders`) and streaming SSE routing headers (`StreamRoutingFacts` → `buildChatOcrRoutingHeaders`, automatically deduplicated from the trailing `ocr-summary` comment frame). Non-media hard capabilities (`tool_call`, `structured_output`) and non-media wire refusals (`extension_part`, `cache_ttl`, `tool_strict`, `compaction_origin`) are never degraded. The 5A lite-first cascade probe sets `disableMediaFallback: true` so 5B escalation can reach a genuinely capable model before any placeholder fallback is considered. Media-only eligibility is tracked per candidate (`mediaSkipCandidates`) so a non-media refusal on one pool member never poisons another salvageable member; Pass 1 last-candidate forced-pass checks compare against `passList.length - 1` (not the unfiltered `candidateList.length - 1`); when a degraded candidate succeeds, it is removed from `structuralSkips` so traces never list the served model as skipped.

Switch suggestions require wire admission of the full request. After structural refusal, search higher eligible tiers before media fallback, respecting cost ceilings, tier policy and model access. Placeholder substitution must preserve document citation controls and nested cache boundaries or refuse the projection.

### 7. SWRR Cursor Isolation

`WeightedRoundRobin` rotation keys append `:cap=<fingerprint>` for capability-filtered pool draws (`providers/registry.ts`), so alternating multimodal and text-only requests never reset each other's rotation credit vectors.

### 8. Scoped Union Envelopes in `virtual-meta.ts`

Because pre-pool capability routing now protects mixed pools, `virtual-meta.ts` publishes the **union** of `inputModalities`, `outputModalities`, `imageInput`, `toolCall`, and `structuredOutput` across accessible members (scoped by `modelAccess` when serving `/v1/models` and `/v1/catalog.json`, and filtered by `routing.auto.allowedTiers ∪ {'plus'}` for the `auto` row). `temperature` stays conservative (intersection, requiring every member to declare it explicitly), `contextWindow` stays declared/min per ADR-0041, and `maxTokens` stays safe `min`; leader pricing and display name follow the first member's identity. Each member's facts resolve registration-first with catalog fallback through the shared resolver (client metadata, `/v1/models`, `/v1/catalog.json` and gateway capabilities): explicit positive registration limits, modalities, tool/structured/temperature flags and pricing win over catalog values, and an explicit registration input suppresses catalog `attachment`. Live combo resolution (`resolveCombo` when available) replaces fixed config member lists for these envelopes and gateway projections; dead/disabled/empty combos are omitted and denied, an empty tier alias keeps its declared rung window without claiming reasoning while a non-empty alias or combo keeps the permissive full effort ladder (the gateway clamps per request), reasoning facts use the shared resolver where catalog `reasoning:false` is authoritative and an always-think registration strips `none`/toggle from catalog options, and display names/pricing follow the first live member.

### 8b. Judge Media Markers, Local Projector Vision & Console Controls

- `router/judge-input.ts` emits `[image attached]`, `[audio attached]`, `[video attached]`, and `[file attached]` markers (including nested `file.source.kind === 'content'` parts) and carries current-turn media markers in `cacheIdentity`.
- `local/local-provider.ts` declares `modalities: { input: ['text', 'image'], output: ['text'] }` when an installed local model ships a `projector` companion, leaving other local models `unknown`.
- Console `SettingsPage.tsx` exposes `capabilityPinSwitch`, `capabilityMediaFallback`, and the `@ocr-switch` cheatsheet entry in all 8 locales.

### 9. Config Schema v22 → v23

`backend/src/config/migrations/v22-to-v23.ts` adds `routing.capabilityPinSwitch` and `routing.capabilityMediaFallback` to `SECTION_MOVES_V23` as an identity migration.

## Verification

- `backend/tests/router/capability-match.test.ts`
- `backend/tests/pipeline/capability-routing.test.ts`
- `frontend/src/lib/reason.test.ts`
