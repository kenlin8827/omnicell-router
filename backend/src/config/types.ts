import { EffortFallback, EffortMap, ModelPricing, ReasoningEffort, TierLevel, type WorkProfile } from '../types/router.js';

import { CircuitBreakerConfig, RetryConfig } from '../resilience/types.js';

import type { WireKind } from '../providers/wire.js';

import type { QuotaProbeConfigEntry } from '../quota/types.js';

import type { ClientIdentityConfig } from '../utils/client-identity.js';

import type { ModalityInput, ModalityOutput } from '../plugins/catalog-def.js';

export interface ModelCompatibility {
  reasoningField?: string;
  suppressReasoningEffort?: boolean;
  foldMidConversationSystem?: boolean;
  /** Gemini 3+ native `functionResponse.parts` multimodal tool results. */
  multimodalToolResult?: boolean;
  /** Model-level opt-in/out for OpenAI Chat `type: "file"` input parts. */
  chatFileInput?: boolean;
  /** Model-level opt-in/out for OpenAI Chat `type: "input_audio"` input parts. */
  chatAudioInput?: boolean;
  /** Model-level opt-in/out for OpenAI Chat `modalities: ["audio"]` / `message.audio` output. */
  chatAudioOutput?: boolean;
}

export interface ModelModalities {
  input?: ModalityInput[];
  output?: ModalityOutput[];
}

/**
 * Chat/decision provider connection record — the INTERNAL construction shape
 * handed to the per-wire provider classes and DispatchingProvider. Never a
 * user config surface: user-visible chat providers materialize from the
 * provider-defs file + CredentialStore (ADR-0005/0006/0010).
 */
export interface ProviderConfig {
  name: string;
  /** Protocol id the executor is built for (`providers/protocol.ts`), or the
   *  `dispatch` sentinel for a per-model mixture. A protocol id is NOT a closed
   *  enum: core shapes are listed for readers, and any other id is a
   *  plugin-owned wire (`providers/plugin-wires.ts`) — a plugin protocol needs
   *  no core edit to be constructible. */
  type:
    | 'openai-chat'
    | 'openai-responses'
    | 'anthropic-messages'
    | 'google-gemini'
    | 'systemone'
    | 'unroutable'
    | 'dispatch'
    | (string & {});
  baseUrl: string;
  apiKey: string;
  organization?: string;
  headers?: Record<string, string>;
  /** Wall-clock cap for a BUFFERED provider call. Default 30 min. */
  timeoutMs?: number;
  /** Wall-clock cap for the STREAMED provider call. Default 60 min. */
  streamTimeoutMs?: number;
  /**
   * SSE idle watchdog for the streamed path: abort after this long with no
   * bytes at all. Default 5 min (`DEFAULT_STREAM_IDLE_TIMEOUT_MS`); keep-alive
   * comments / `ping` frames count as progress, so long thinking survives.
   * Ignored by buffered calls (they have no progress signal).
   */
  streamIdleTimeoutMs?: number;
  /**
   * Optional stream first-token (TTFT) watchdog (ms). When set (> 0), aborts
   * the stream if the upstream fails to emit a substantive output/tool event
   * within this budget — even if the server keeps sending SSE keep-alive
   * comments (such as `: PROCESSING`) that refresh `streamIdleTimeoutMs`.
   * Disabled when unset.
   */
  ttftTimeoutMs?: number;
  /**
   * Per-model extra request-body fields, merged LAST into the outbound JSON
   * (def `body` / `options.body`, operator-authored). This is the escape hatch
   * for an upstream quirk the generic wire cannot express — e.g. a host that
   * wants `enable_thinking: true` instead of OpenAI's `reasoning_effort`.
   * Present only when the provider's def declares `body` for the model.
   */
  body?: Record<string, unknown>;
  /**
   * Request-side compatibility quirks the generic wire cannot infer. Today one
   * fact: how this upstream expresses a thinking level. `reasoningField` names
   * the request field the upstream reads (`enable_thinking`, `thinking`,
   * `reasoning.effort`, …); when set, the chat adapter translates
   * `reasoning_effort` INTO that field, which is what makes a DeepSeek/Qwen/Kimi
   * upstream — that does NOT read `reasoning_effort` — actually controllable
   * instead of silently ignoring or 400-ing. `suppressReasoningEffort: true`
   * drops the field entirely for an upstream that rejects it.
   *  - `foldMidConversationSystem: true` — collapse instructions that arrive
   *    AFTER the first user turn into the head system message instead of
   *    relaying them at their position. The opt-out for a host that 400s (or
   *    silently misreads) a mid-list `system` message; default OFF, because
   *    relocating one promotes a per-turn rule to a permanent one.
   */
  compatibility?: ModelCompatibility;
}

export interface ModelRegistration {
  id: string; // e.g., 'gpt-4o-mini', 'claude-3-5-haiku-20241022', 'deepseek-chat'
  provider: string; // matches ProviderConfig.name
  upstreamModel: string; // actual model name sent to upstream
  /** Provider-declared total context window in tokens. */
  contextWindow?: number;
  /** Catalog-declared maximum output tokens (`limit.output`); a larger ask is clamped to this. */
  maxOutputTokens?: number;
  /** Catalog- or operator-declared input/output modalities used by dual-axis routing gates. */
  modalities?: ModelModalities;
  /** Tri-state tool-calling capability flag (true = supported, false = unsupported, undefined = unknown). */
  toolCall?: boolean;
  /** Tri-state structured-output (json_object/json_schema) capability flag. */
  structuredOutput?: boolean;
  /**
   * DERIVED home tier — the first claim in tier order lite→plus→pro→ultra
   * over `tiers[t].members` (recomputed on every commit; hand-configured
   * models keep their explicit registration tier). Single-tier consumers
   * read it (pinned force_tier, tier-keyed reporting, model-access tier
   * expansion); POOL MEMBERSHIP never does — pools are the per-tier
   * projection of the member lists, so a model may serve in several tiers
   * at once.
   *
   * `undefined` is the FOURTH state, not an error: no tier's member list
   * claims the model, so it joins NO candidate pool. It is a plain optional
   * value rather than a widened union so TIER_RANK / failover chains / the
   * session ratchet keep operating on the strict four-value TierLevel; every
   * reader must therefore state what "no home tier" means for it.
   */
  tier?: TierLevel;
  /**
   * USD per 1M tokens, when the model's price is actually KNOWN.
   *
   * Absent means "unknown", never "free": a vendor may publish no dollar
   * price at all (qoder publishes only a `price_factor` credit multiplier), in
   * which case every cost surface must say so instead of inventing one. Cost
   * consumers therefore treat a missing `pricing` as unpriceable. Nothing
   * infers TIER MEMBERSHIP from price any more — a model joins the pools its
   * `tiers[t].members` list claims, full stop.
   */
  pricing?: ModelPricing;
  /**
   * Ordered outbound protocol set (ADR-0033 prefer-native dial). Boot resolves
   * model override → catalog model → def → catalog provider into this list; the
   * per-attempt dialer (`providers/dial-wire.ts`) picks ONE id from it, and
   * `wire` below is the boot primary (first entry) it falls back to.
   * Core shapes plus PLUGIN-owned ids — the plugin half is open-ended, filled
   * from the loaded plugin manifests (`providers/plugin-wires.ts`). */
  protocols?: string[];
  /** Resolved boot-primary wire for direct execution (`protocols[0]`; model
   *  declaration beats provider declaration). */
  wire?: WireKind;
  priority?: number; // lower number = higher priority within the tier (e.g. 1 is primary, 2 is backup)
  isDefaultInTier?: boolean;
  /**
   * Subset of `ReasoningEffort` this model can natively serve. Empty / missing
   * means "model-default only". Used by the routing layer to filter + downgrade
   * the candidate pool when the client requests a specific effort level.
   * Default for thinking-capable models is the full EFFORT_LADDER.
   */
  supportedReasoningEfforts?: readonly ReasoningEffort[];
  /** Legacy boolean; if true and `supportedReasoningEfforts` is unset, the model
   *  is treated as supporting the FULL `EFFORT_LADDER` (all 7 levels, `none`
   *  included) — see `modelSupportsEfforts` in types/router.ts. */
  supportsReasoningEffort?: boolean;
  /** The vendor's on/off fact (ADR-0035): `false` = the model ALWAYS thinks;
   *  `none` is withheld from every resolved effort set at routing time. */
  reasoningDisableable?: boolean;
  supportsPromptCaching?: boolean;
  /**
   * Tri-state sampling-parameter capability flag (from the models.dev catalog).
   * false = the upstream explicitly rejects `temperature` (e.g. next-gen Claude
   * answers "`temperature` is deprecated for this model"), so the provider layer
   * strips it; true / undefined = pass through unchanged (undefined also covers
   * hand-registered models with no catalog data).
   */
  temperature?: boolean;
  /**
   * Per-model extra request-body fields (def `body`), merged LAST into the
   * outbound JSON for an openai-chat upstream. The escape hatch for a host
   * quirk the generic wire cannot express — e.g. `{ enable_thinking: true }`
   * or `{ thinking: { type: 'enabled' } }` instead of OpenAI's
   * `reasoning_effort`. Absent when the model def declares no `body`.
   */
  body?: Record<string, unknown>;
  /**
   * Per-model request-side compatibility quirks (def `compatibility`). The one
   * fact today: how this upstream expresses a thinking level.
   *  - `reasoningField` — the request field the host actually reads
   *    (`enable_thinking`, `thinking`, `reasoning.effort`, …). When set, the
   *    chat adapter TRANSLATES `reasoning_effort` into that field, which is what
   *    makes a DeepSeek/Qwen/Kimi host controllable instead of silently
   *    ignoring or 400-ing the OpenAI spelling.
   *  - `suppressReasoningEffort: true` — drop the field entirely for a host
   *    that rejects it. NOT editable in the console model form, so a console
   *    save preserves it from the existing def (only `reasoningField` is
   *    form-managed; a save must not erase the half it cannot edit).
   *  - `foldMidConversationSystem: true` — fold instructions sent after the
   *    first user turn into the head system message. The escape hatch for an
   *    upstream that cannot carry a mid-list system message; absent means the
   *    position is preserved (see `ir/system-placement.ts`).
   * A per-provider `ProviderConfig.compatibility` is the fallback when the model
   * carries none.
   */
  compatibility?: ModelCompatibility;
  /**
   * Developer-role capability flag, retained for config forward-compatibility.
   * The OpenAI `developer` role (o1 series) is accepted by OpenAI official
   * endpoints but rejected with a 400 by the long tail of OpenAI-compatible
   * servers (DeepSeek, Qwen, Kimi, vLLM, llama.cpp, Gemini-compat, ...).
   *
   * CURRENTLY INERT: the canonical IR -> Chat projection folds every
   * `instructions` + `system`/`developer` block into ONE `system` message so
   * cross-provider failover cannot duplicate the prompt, so all three
   * values (undefined / false / true) produce byte-identical payloads. Do not
   * rely on this flag to preserve the native role; that would require an
   * adapter-level opt-out from the folding contract instead.
   */
  supportsDeveloperRole?: boolean;
  /**
   * When false, OpenAIChatProvider omits `stream_options: { include_usage: true }`
   * on streaming requests for legacy OpenAI-compatible servers that 400 on it.
   */
  supportsStreamOptions?: boolean;
  /**
   * Override token cap field on OpenAI Chat outbound payloads (`max_completion_tokens`
   * vs `max_tokens`). Undefined auto-detects known o1/o3/o4/gpt-5 model ids.
   */
  usesMaxCompletionTokens?: boolean;
  /**
   * Model-default thinking level — pinned when the client OMITS
   * `reasoning_effort` entirely (explicit values, 'none' included, always
   * win). Sourced from overrides.json / def `settings.reasoningEffort`.
   */
  defaultEffort?: ReasoningEffort;
  /**
   * Named model variants, materialized by the boot-direct pool from
   * defs-file model defs (effort-bearing entries only — see
   * boot-direct.ts `routableVariants`). Each variant is routable as a
   * sibling id `<id>-<variant>` and via `<id>#<variant>` syntax; the
   * variant's reasoning effort is pinned onto the request.
   */
  variants?: ModelVariant[];
  /**
   * Provenance: this model's tier is DERIVED from `tiers[t].members`, so the
   * registry is allowed to re-project it at every commit. Hand-configured
   * models (an explicit `tier` in the defs file) omit the stamp and their
   * tier is permanent — member-list edits never move them (ADR-0003).
   *
   * Only the PRESENCE matters; there is no payload. It is the one switch the
   * registry branches on to tell "machine-assigned" from "operator-declared".
   */
  autoTier?: true;
  /** Explicit tier from the defs-file model definition (catalog overrides are read live) */
  configTier?: TierLevel;
  /**
   * The home tier's thinking-level translation (the first claiming member
   * rule's effortMap, re-applied on every commit). Pools carry their OWN
   * claiming rule's translation per entry; this stored value is the
   * fallback for paths without a pool context (e.g. the systemone
   * conversion path). Undefined = no translation (passthrough).
   */
  effortMap?: EffortMap;
}

/**
 * Effort-bearing variant of a model. Serving a variant == serving the base
 * model with its pinned reasoning effort injected, so only variants carrying
 * an effort are materialized; anything else has nothing routable to add.
 */
export interface ModelVariant {
  id: string;
  /** Always a valid EFFORT_LADDER level (validated at ingestion). */
  reasoningEffort: ReasoningEffort;
}

/**
 * Combo member entry — bare string (config order = failover chain order,
 * weight 1) or an object carrying an explicit rotation share for the
 * `weighted_round_robin` selection strategy (ignored by `round_robin`).
 */
export interface ComboModelRef {
  id: string;
  weight?: number; // >= 1, default 1
  /**
   * Per-model thinking-level translation (client-requested → upstream value),
   * e.g. `{ none: 'high', low: 'high' }`. Missing key = passthrough. Each
   * combo model carries ITS OWN table — one composition may mix models with
   * different ladders, so a single block-wide table would flatten them.
   * Resolution (ADR-0003): a `combo:<id>` ref rule's own `effortMap` wins
   * block-wide and this member table fills in when the rule declares none;
   * a directly-addressed combo uses this member table and falls back to the
   * serving model's home-tier translation. Never a key-wise merge, and it
   * never influences WHICH member serves.
   */
  effortMap?: EffortMap;
}

/**
 * Custom model combo (user-composed virtual model): the client sends the
 * combo id as `model` and the gateway executes against the member list.
 * Routing/breaker semantics stay per member; `selection` only decides who
 * leads the pool (priority = config order / weighted_round_robin = smooth
 * weighted round-robin / round_robin = equal sequential rotation ignoring
 * weights) —
 * failover always walks config order. No cross-tier escalation: the user's
 * composition is authoritative.
 */
export interface ComboConfig {
  id: string; // client-visible virtual model name, e.g. 'my-combo'
  /** Operator takedown: hidden from every catalog surface (not selectable) and
   *  requests naming it are rejected (not usable). Stays registered so the
   *  request path can tell "disabled" apart from "unknown name". */
  disabled?: boolean;
  /** Primary-pick strategy: `priority` / `weighted_round_robin` (smooth
   *  weighted rotation) / `round_robin` (equal rotation, weights ignored).
   *  Any other or absent value resolves to `priority`. */
  selection?: 'priority' | 'weighted_round_robin' | 'round_robin'; // default 'priority'
  models: (string | ComboModelRef)[]; // ordered: first = preferred leader; object form carries weight + per-model effortMap
  note?: string; // free-form remark, console-display only (never routed)
}

export interface FallbackConfig {
  enabled: boolean;
  maxRetries: number;
  escalateTier: 'plus' | 'pro' | 'ultra';
  injectErrorContext: boolean;
}

/**
 * Per-tier composition policy. Pool membership has exactly ONE basis: the
 * explicit `members` list below — a model no rule matches carries no home
 * tier and joins no pool. List order IS the chain/priority order;
 * selection strategy and per-rule weights shape HOW the pool is used,
 * never WHO is in it.
 */

/**
 * Tier member rule — the ONLY source of pool membership (routing).
 * `pattern` is a glob over the FULL model id (`provider/model`): `*`/`?`
 * wildcards, case-insensitive; NO wildcard = substring match (a full id
 * therefore pins a single model). The list order IS priority: within a tier
 * the first matching rule claims the model, and the first rule's models lead
 * the tier's failover chain. Membership is a PER-TIER projection — the same
 * model may be claimed by several tiers at once (legal, never warned), and
 * each tier's chain order / weight / effortMap follow THAT tier's own rule.
 */
export interface TierMemberRule {
  pattern: string;
  /** >= 1, default 1 — orders the failover chain (higher leads) and is the
   *  rotation share under `weighted_round_robin` selection (`round_robin`
   *  ignores it). */
  weight?: number;
  /**
   * Inline thinking-level translation (client-requested → upstream
   * value), e.g. `{ none: 'high', low: 'high' }`. Missing key = passthrough.
   * Applied per candidate at selection AND at execution; capability clamps
   * afterwards (`matchEffortToSupport`) keep the honesty contract.
   */
  effortMap?: EffortMap;
  /**
   * Runtime-projection-only flag (combo expansion and markExactFullIds set
   * it; config sanitize never reads it): match the pattern as an EXACT id
   * instead of a substring glob — expanded combo members and hand-written
   * registered full ids must not claim longer sibling ids (`p/v4` must not
   * pool `p/v4-pro`).
   */
  exact?: boolean;
}

export type TierMembershipMode = 'auto' | 'manual';

/**
 * One price-range label (ADR-0003 §2). Bounds are USD per 1M tokens,
 * inclusive; an absent bound does not constrain. A model matches when BOTH
 * its input and output rates fit. `name` is the operator's display name;
 * factory ids render a localized name when it is absent.
 */
export interface PriceLabel {
  id: string;
  name?: string;
  maxInput?: number;
  maxOutput?: number;
}

export interface TierPolicy {
  /**
   * This rung's membership MODE (ADR-0003). `manual` = `members` is the only
   * routing source. `auto` = the declared policy projects this rung and does
   * NOT rewrite `members`. Absent is resolved at load.
   */
  membershipMode?: TierMembershipMode;
  /** Manual-mode member list. Auto membership ignores this and does not rewrite it. */
  members?: TierMemberRule[];
  /**
   * Auto-mode price-label admission for THIS rung (ADR-0003 §2): ordered
   * label ids; a model joins only when its price label is listed, and the
   * list order is the rung's chain preference. Absent = the factory table
   * (`DEFAULT_TIER_PRICE_LABELS`). Ignored while the rung is manual.
   */
  autoPriceLabels?: string[];
  selection?: 'priority' | 'weighted_round_robin' | 'round_robin'; // primary-pick strategy (see ProviderRegistry.pickPrimary)
}

export interface TiersConfig {
  /**
   * Leftover global mode from the unreleased v22 draft. Load folds it onto
   * every rung that has no mode of its own, then drops the key.
   */
  membershipMode?: TierMembershipMode;
  /**
   * GLOBAL denylist (sibling of the tiers; edited on the raw-YAML page). A
   * model matching any pattern joins NO candidate pool — unconditionally, i.e.
   * even an explicit catalog/jsonc pin cannot rescue it. Invisible to tier
   * routing, primary pick and failover; direct calls by model id / combos
   * still work. The /tiers page round-trips this field untouched on save (the
   * backend merges `tiers` by whole-object replacement).
   */
  exclude?: string[];
  /**
   * Price-range labels the auto policy assigns (ADR-0003 §2), cheapest first;
   * both bounds `maxInput`/`maxOutput` must relax row by row (an omitted bound
   * counts as unbounded; a save that tightens a later row is rejected), the
   * first matching row wins and the LAST entry is the open top range. The
   * fixed `free` / `unknown` labels are implicit and never listed. Absent =
   * the factory table (`DEFAULT_PRICE_LABELS`).
   */
  priceLabels?: PriceLabel[];
  /**
   * Per-model manual assignment for AUTO rungs (exact model id → the rungs it
   * joins, case-insensitive id). An entry REPLACES the declared policy for
   * that one model: it joins exactly the listed rungs — no local / systemone /
   * tools / deprecated veto, no configTier pin, no capability floor, no price
   * label. `exclude` still wins. `[]` = in no auto rung; an absent id = back
   * to the policy. Manual rungs ignore this (their `members` list is the only
   * source).
   */
  overrides?: Record<string, TierLevel[]>;
  lite?: TierPolicy;
  plus?: TierPolicy;
  pro?: TierPolicy;
  ultra?: TierPolicy;
}

export type RoutingMode = 'smart' | 'cost' | 'quality';

/**
 * cost mode's escalation policy after a lite failure (ADR-0001 §1).
 * - 'to_fallback_tier' (default) — cost = cheapest tier that WORKS: a failing
 *   JSON contract / retry failover may escalate to the fallback tier, capped
 *   at `plus` (never pro/ultra). Never upgrades preemptively.
 * - 'never' — hard lite pin: a failing request stays at lite.
 * Client `router_options.forceTier` always wins over either value.
 */
export type CostEscalation = 'to_fallback_tier' | 'never';

/**
 * Zero-config routing policy for `auto` turns (ADR-0001 §1).
 *
 * Every auto turn without a judge adoption serves the default plus tier. It
 * never means "cheapest": a cold gateway keeps the historical plus quality
 * default, and tool/schema turns are never downgraded below plus.
 */
export interface RoutingAutoConfig {
  /**
   * Tiers a judge adoption may consider. Absent = all four. A tier excluded
   * here is never selected, even when its pool has healthy members (e.g. an
   * operator keeps ultra manual-only).
   */
  allowedTiers?: TierLevel[];
  /**
   * Which criteria variant the routing judge's tier question carries
   * (ADR-0001 §4a). `auto` (default) resolves per request from the client
   * family and the request shape; `coding` / `general` pin one ladder.
   *
   * Scope limit: it selects judge TEXT only, plus which learned route rows
   * count as a prior (a learned row is keyed on prompt × resolved variant —
   * ADR-0011 §1 — while a human row answers every variant). It never moves the
   * default plus tier, the adoption floor, `allowedTiers`, `forceTier`, the
   * `routing.mode` pin, a combo or the cost ceiling.
   */
  workProfile?: WorkProfile;
}

/**
 * Policy when a pinned session model lacks a newly introduced capability and
 * capable models exist in the pool:
 *   `confirm` — protect KV cache by refusing with 400 instructing the user to
 *               resend with `<prefix>switch` (default `@ocr-switch`);
 *   `auto`    — immediately repin the session onto a capable model.
 */
export type CapabilityPinSwitchPolicy = 'confirm' | 'auto';

/**
 * Policy when NO capable model exists anywhere in the allowed pools for a
 * media-bearing request (image / audio / video / pdf / output audio|image):
 *   `placeholder`  — degrade unsupported media parts on the outbound clone to
 *                    honest `[<kind> omitted: ...]` placeholders (default);
 *   `history_only` — degrade media in prior turns only, refusing current-turn
 *                    unsupported media with 400;
 *   `refuse`       — always refuse unsupported media with 400.
 * Non-media hard capabilities (`tool_call`, `structured_output`) are never
 * degraded to placeholders and always return 400.
 */
export type CapabilityMediaFallbackPolicy = 'placeholder' | 'history_only' | 'refuse';

export interface RoutingConfig {
  mode: RoutingMode; // smart = rules/judge cascade (default); cost = cheapest priced model in the lite tier (escalation capped at plus); quality = always pro
  costEscalation?: CostEscalation; // cost-mode failure escalation; missing = 'to_fallback_tier'
  /**
   * Capability matching when the serving model does not declare the requested
   * thinking level: `down` = highest level at/below the ask (default, the ask
   * is a ceiling), `up` = nearest level above (else highest below), `nearest`
   * = smallest absolute distance (tie goes down). An explicit `none` is never
   * raised. Missing = `down`.
   */
  effortFallback?: EffortFallback;
  /** Mid-conversation session pin switch policy when new capabilities appear. Missing = 'confirm'. */
  capabilityPinSwitch?: CapabilityPinSwitchPolicy;
  /** Media degradation fallback policy when no capable model exists. Missing = 'placeholder'. */
  capabilityMediaFallback?: CapabilityMediaFallbackPolicy;
  auto?: RoutingAutoConfig;
}

export interface OpenCodeConfig {
  url?: string;
  password?: string;
}

/**
 * How the outbound proxy endpoint is chosen (ADR-0022).
 *
 *   `url`     — `proxy.url` / the primary named endpoint (the default)
 *   `mihomo`  — the gateway-managed mihomo mixed-port on loopback
 *               (`http://127.0.0.1:<proxy.mihomo.mixedPort>`)
 *
 * `includes` / `excludes` and the loopback bypass apply in both modes.
 * An absent or unrecognized mode is `url`, so a pre-ADR-0022 file is unchanged.
 * The legacy spelling `manual` is read as `url` (ADR-0016: additive, no
 * schemaVersion bump — defaults filled in loadConfig).
 */
export type ProxyMode = 'url' | 'mihomo';

/** mihomo's own outbound mode — unrelated to `ProxyMode` (manual vs. core). */
export type MihomoRoutingMode = 'rule' | 'global' | 'direct';

/**
 * How the generated proxy group picks its member (ADR-0022): `select` is the
 * manual picker, `url-test` follows the lowest measured delay, `fallback`
 * keeps the first member that answers, and `load-balance` distributes across
 * healthy members.
 */
export type MihomoGroupType = 'select' | 'url-test' | 'fallback' | 'load-balance';

/** Strategy for `load-balance` proxy groups. */
export type MihomoLoadBalanceStrategy = 'consistent-hashing' | 'round-robin';

/** One operator-authored proxy group (ADR-0022 amendment 2026-12-25 / 2026-12-26). */
export interface MihomoProxyGroupConfig {
  /** Unique group name, 1-64 characters without commas or control characters; rules target it by this name. */
  name: string;
  type: MihomoGroupType;
  /** Load-balancing strategy (used only when `type === 'load-balance'`). */
  strategy?: MihomoLoadBalanceStrategy;
  /** Manual-node names, nested custom group names (DAG, cycle-checked), plus
   *  `DIRECT`, `REJECT`, and symbolic `PROXY` for `select` groups. Automatic
   *  groups may only nest other automatic groups and never built-ins. */
  proxies?: string[];
  /** Whole-subscription provider ids included in this group. */
  use?: string[];
  /** Optional Go/mihomo regex filter applied to whole-subscription `use`. */
  filter?: string;
  /** Optional Go/mihomo exclude-filter regex applied to whole-subscription `use`. */
  excludeFilter?: string;
  /** Individual subscription node names picked into this group, keyed by
   *  subscription id. Rendered as provider `use` + an exact-name `filter`;
   *  a disabled subscription keeps its picks in config but contributes no
   *  provider while disabled. */
  subscriptionNodes?: Record<string, string[]>;
}

/** One mihomo proxy-provider subscription. `id` is the provider name. */
export interface MihomoSubscription {
  /** Stable id, `[A-Za-z0-9_-]{1,64}` — also the mihomo provider name. */
  id: string;
  name: string;
  /** http(s) subscription URL. May embed a token — never log it. */
  url: string;
  /** Refresh interval in seconds (mihomo proxy-provider `interval`). */
  interval?: number;
  /** Fetch through this proxy or group name (mihomo proxy-provider `proxy`).
   *  Absent follows the rule set: the download is an INNER connection, so
   *  `MATCH` routes it into the generated group, which is DIRECT until a
   *  working node exists. A subscription host the local network blocks (TLS
   *  handshake timeout, SNI reset) needs a reachable node or group here. */
  proxy?: string;
  /** Absent or true = included in the generated config. */
  enabled?: boolean;
}

/** Protocols a hand-authored node can speak. Whitelisted because every field
 *  is rendered into the generated config; an unknown type is dropped on load. */
export type MihomoManualNodeType = 'ss' | 'vmess' | 'vless' | 'trojan' | 'hysteria2' | 'http' | 'socks5';

/**
 * One node the operator typed in the console — the manual counterpart of a
 * subscription provider (ADR-0022). Only the fields that belong to `type` are
 * kept by the sanitizer; the renderer maps them onto mihomo's proxy shape.
 */
export interface MihomoManualNode {
  /** Stable id, `[A-Za-z0-9_-]{1,64}`; never shown to the core. */
  id: string;
  /** Proxy name in the generated config (unique among manual nodes). */
  name: string;
  /** Protocol name. Typed rows are whitelisted by the sanitizer; a raw YAML
   *  row keeps whatever protocol the operator's mapping declares. */
  type: string;
  server: string;
  port: number;
  /** Shadowsocks cipher. */
  cipher?: string;
  /** ss / trojan / hysteria2 / http / socks5 secret. */
  password?: string;
  /** vmess / vless user id. */
  uuid?: string;
  /** vmess only; 0 for AEAD. */
  alterId?: number;
  /** vmess security (`auto` / `aes-128-gcm` / `chacha20-poly1305` / `none`). */
  vmessCipher?: string;
  /** Transport for vmess/vless/trojan. */
  network?: 'tcp' | 'ws' | 'grpc' | 'h2';
  /** vmess / vless / http / socks5 TLS. */
  tls?: boolean;
  /** vmess/vless `servername`, trojan/hysteria2 `sni`. */
  sni?: string;
  /** vless only: `xtls-rprx-vision`. */
  flow?: string;
  /** WebSocket path for `network: ws`. */
  wsPath?: string;
  /** WebSocket Host header for `network: ws`. */
  wsHost?: string;
  /** gRPC service name for `network: grpc`. */
  grpcServiceName?: string;
  /** HTTP/2 transport options (`h2-opts.host` / `.path`). */
  h2Host?: string;
  h2Path?: string;
  /** vless REALITY: `reality-opts.public-key` / `.short-id`. */
  realityPublicKey?: string;
  realityShortId?: string;
  /** TLS ALPN list, e.g. `h2`, `http/1.1`. */
  alpn?: string[];
  /** uTLS fingerprint (`client-fingerprint`). */
  clientFingerprint?: string;
  /** UDP relay toggle (`udp: true`). */
  udp?: boolean;
  /** Shadowsocks SIP003 plugin: `obfs` or `v2ray-plugin`. */
  plugin?: string;
  /** `plugin-opts.mode` (obfs: http/tls; v2ray-plugin: websocket). */
  pluginMode?: string;
  /** `plugin-opts.host`. */
  pluginHost?: string;
  /** `plugin-opts.path` (v2ray-plugin). */
  pluginPath?: string;
  /** hysteria2 obfuscation type (`salamander`). */
  obfs?: string;
  obfsPassword?: string;
  /** hysteria2 bandwidth hints, e.g. `100 Mbps`. */
  up?: string;
  down?: string;
  /** trojan / hysteria2 / http / socks5 certificate verification opt-out. */
  skipCertVerify?: boolean;
  /** `plugin-opts.tls` for v2ray-plugin. */
  pluginTls?: boolean;
  /** http / socks5 credentials. */
  username?: string;
  /** hysteria2 port hopping spec, e.g. `1000-2000`. */
  ports?: string;
  /** TCP Fast Open (`tfo: true`). */
  tfo?: boolean;
  /** Preferred IP family (`ip-version`). */
  ipVersion?: string;
  /**
   * Canonical Clash proxy mapping (YAML text) for a row authored by pasting a
   * proxy definition. When present the renderer emits this mapping verbatim
   * instead of the typed fields above, so options the console does not model
   * (`client-fingerprint`, `reality-opts`, plugin settings, …) survive.
   */
  yaml?: string;
}

/**
 * Gateway-managed mihomo proxy core. The sidecar listens on
 * `mixedPort` and exposes its external controller on loopback
 * `controllerPort`. The controller secret and subscription URLs are
 * operator secrets: redacted in env archives, never written to logs.
 */
/** Rule kinds the generated config can carry. Everything except `GEOIP` /
 *  `GEOSITE` / `RULE-SET` is data-free — one payload, no database. Geo types
 *  are evaluated from the core's downloaded geo files; `RULE-SET` references an
 *  offline-managed `ruleProviders` entry rendered as `type: file`. A config
 *  referencing missing geo or rule-set files is refused before the core parses it. */
export type MihomoRuleType =
  | 'DOMAIN'
  | 'DOMAIN-SUFFIX'
  | 'DOMAIN-KEYWORD'
  | 'IP-CIDR'
  | 'IP-CIDR6'
  | 'GEOIP'
  | 'GEOSITE'
  | 'RULE-SET'
  | 'DST-PORT'
  | 'SRC-PORT'
  | 'PROCESS-NAME'
  | 'PROCESS-PATH';

export type MihomoDnsSplitMode = 'off' | 'rules' | 'geo-fallback';
export type MihomoRuleProviderBehavior = 'domain' | 'ipcidr' | 'classical';
export type MihomoRuleProviderFormat = 'mrs' | 'yaml' | 'text';

/** One offline-managed rule-set provider (ADR-0022). Always downloaded by OCR
 *  as an explicit action and rendered to mihomo as `type: file`. */
export interface MihomoRuleProvider {
  id: string;
  name: string;
  behavior: MihomoRuleProviderBehavior;
  format: MihomoRuleProviderFormat;
  url: string;
  enabled?: boolean;
}

/**
 * Where a custom rule sends the match. `PROXY` is a symbolic alias for the
 * main group (`selectedGroup`) and is resolved at render time, so renaming the
 * main group cannot orphan the rules. `DIRECT` / `REJECT` are mihomo built-ins,
 * and any other value names a configured custom proxy group or manual node
 * (ADR-0022).
 */
export type MihomoRuleTarget = string;

export interface MihomoCustomRule {
  type: MihomoRuleType;
  payload: string;
  target: MihomoRuleTarget;
  /**
   * Provenance label ONLY ("manual", a subscription name, "paste"). Never
   * written into the generated config — it exists so the console can group and
   * batch-clean rules that arrived from the same place.
   */
  source?: string;
}

export interface MihomoConfig {
  /**
   * Mirrors `proxy.mode === 'mihomo'` after sanitizing. A file that sets
   * this true and omits `mode` is read as mihomo mode; an explicit
   * `mode: manual` wins (backward compatible).
   */
  enabled?: boolean;
  /**
   * Whether the sidecar should be RUNNING — deliberately orthogonal to
   * `proxy.mode`, which only says whether outbound traffic goes through it.
   * A core can be kept warm (subscriptions refreshing, nodes probed, PAC
   * served) while outbound uses a manual URL, and the manual URL stays
   * configured while the core is stopped.
   *
   * Tri-state on purpose:
   * - `true`  → run it, regardless of mode
   * - `false` → leave it stopped even in mihomo mode (the operator stopped it
   *             by hand; outbound then fails loudly instead of silently
   *             restarting the process behind their back)
   * - absent  → fall back to `proxy.mode === 'mihomo'`, which is exactly the
   *             pre-split behaviour, so existing configs need no migration
   */
  autoStart?: boolean;
  /** Optional absolute path to a mihomo binary. Empty = `<ocrHome>/bin/mihomo`, then PATH. */
  binaryPath?: string;
  /** HTTP+SOCKS mixed port bound to 127.0.0.1. Default 7890. */
  mixedPort?: number;
  /**
   * mihomo's own outbound mode (distinct from `proxy.mode`, which picks
   * manual URL vs. core). `rule` (default) applies the generated rules — today
   * a single `MATCH,<group>`, so it equals `global` — `direct` bypasses the
   * tunnel entirely, which is the deliberate kill switch.
   */
  routingMode?: MihomoRoutingMode;
  /** External-controller port bound to 127.0.0.1. Default 9090. */
  controllerPort?: number;
  /**
   * Bearer secret for the external controller. Empty until the first
   * start, which generates one and persists it. Never logged.
   */
  controllerSecret?: string;
  subscriptions?: MihomoSubscription[];
  /**
   * Hand-authored nodes, rendered into the generated `proxies:` block and added
   * to the group alongside provider members. A manual node needs no
   * subscription and no network fetch.
   */
  manualNodes?: MihomoManualNode[];
  /** Selector group name in the generated config. Default `PROXY`. */
  selectedGroup?: string;
  /**
   * How the main group picks a node. Default `select` (the console's node picker).
   * Automatic modes (`url-test`/`fallback`/`load-balance`) hand the choice to
   * mihomo, so the console's picker is disabled — and the generated group
   * carries no `DIRECT` member or `select` sub-group, because a 0 ms direct
   * route would win every test and silently bypass the tunnel.
   */
  groupType?: MihomoGroupType;
  /** Load-balance strategy for the main group when `groupType === 'load-balance'`. */
  groupStrategy?: MihomoLoadBalanceStrategy;
  /** Custom proxy group names included inside the main group (DAG, cycle-checked). */
  mainGroupGroups?: string[];
  /**
   * Operator-authored proxy groups beyond the main group (`selectedGroup`).
   * Each group draws members from whole subscriptions (`use` with optional
   * regex `filter`/`excludeFilter`), individual subscription nodes
   * (`subscriptionNodes`), manual nodes, and other custom groups (`proxies`,
   * acyclic DAG). A `select` group may include `PROXY`, `DIRECT`, and
   * `REJECT`; automatic groups may only nest other automatic groups and never
   * built-ins. Rules and `matchTarget` may target custom groups or manual
   * nodes by name.
   */
  groups?: MihomoProxyGroupConfig[];
  /** Delay-test cadence in seconds for automatic groups (30..86400). Absent =
   *  the shipped 60 s; the interval is the failure-detection window. */
  groupInterval?: number;
  /** `url-test` tolerance in ms: how much faster a candidate must be to switch. */
  groupTolerance?: number;
  /**
   * URL used for health checks and delay tests (http/https). Default
   * `https://www.gstatic.com/generate_204`; configurable because the endpoint
   * must be reachable both from this machine and through the selected nodes.
   */
  testUrl?: string;
  /**
   * Operator-authored rules, matched in order BEFORE the final `MATCH,<target>`.
   * They are the only rule source the console accepts: a subscription's own
   * `rules:`/`proxy-groups:` stay out (ADR-0022), because importing them means
   * importing a second, conflicting set of groups. Absent = the shipped LAN
   * direct baseline is seeded; an explicit list (even empty) is authoritative.
   */
  rules?: MihomoCustomRule[];
  /** Target for the final `MATCH` fallback rule (default `'PROXY'`, resolved
   *  to `selectedGroup`). May be `'PROXY'`, `'DIRECT'`, `'REJECT'`, a
   *  configured custom proxy group name, or a configured manual node name. */
  matchTarget?: MihomoRuleTarget;
  /** Offline-managed rule-set providers referenced by `RULE-SET` rows. */
  ruleProviders?: MihomoRuleProvider[];
  /** group name → node name. Restored via the controller after start. */
  selectedNodes?: Record<string, string>;
  /** Upstream DNS + leak policy written into the generated config. */
  dns?: MihomoDnsConfig;
}

/**
 * DNS behavior of the generated proxy core config. The defaults are leak-safe:
 * encrypted resolvers addressed by IP literal and dialed through the outbound
 * proxy/group, because under TUN the OS resolver is the plaintext path the
 * setting exists to close.
 */
export interface MihomoDnsConfig {
  /**
   * Route upstream DNS queries through the outbound (the generated proxy group,
   * or the TUN upstream proxy when one is configured). Default `true`; `false`
   * dials the resolvers directly from this machine.
   */
  viaProxy?: boolean;
  /**
   * Upstream resolvers: IP-literal endpoints (`https://1.1.1.1/dns-query`,
   * `tls://8.8.8.8`, `223.5.5.5`, …) or `system` for the OS resolver. Hostname
   * resolvers and `#proxy` fragments are refused — a hostname would need a
   * resolver before the resolver exists. Absent = the shipped encrypted set.
   */
  nameservers?: string[];
  /** Global DNS split policy (default `'off'`):
   *  - `'off'`          → all public DNS via `nameservers` (strictest anti-leak default)
   *  - `'rules'`        → `respect-rules: true` + `direct-nameserver` (region-neutral; optional `directCountry` adds geosite policy)
   *  - `'geo-fallback'` → `direct-nameserver` primary with overseas `fallback` + `fallback-filter` for `directCountry` */
  splitMode?: MihomoDnsSplitMode;
  /** Direct resolvers used when `splitMode` is enabled. Default `['system']`
   *  (region-neutral); non-`system` entries are rendered with `#DIRECT`. */
  directNameservers?: string[];
  /** Optional ISO 3166-1 alpha-2 country code (e.g. `'CN'`, `'JP'`, `'DE'`)
   *  for geo-based DNS split/fallback policy. */
  directCountry?: string;
}

/**
 * One named outbound endpoint in `manual` mode (ADR-0022 amendment 2026-12-28).
 * `id` is the stable key the operator references; `name` is the human label that
 * `proxy.routes[].endpoint` points at (and that the console renders). `url` is
 * the dialable proxy URL — same scheme rules as the legacy `proxy.url`.
 *
 * These are URL-mode endpoints only: a plain HTTP/SOCKS dialer, never a
 * mihomo proxy group. They are the URL-mode counterpart of the core's named
 * groups — a route pointing at an endpoint name in URL mode mirrors a route
 * pointing at a group name in mihomo mode. `mode: 'mihomo'` ignores this list
 * (the core's own groups govern there).
 *
 * At most one row carries `primary: true`; it is the endpoint a plain
 * `proxy.includes` hit resolves to, and the one an include without a matching
 * route falls back to. The sanitizer enforces exactly one primary. When this
 * list is absent or empty, the legacy `proxy.url` is the single (primary)
 * endpoint, so a pre-amendment file is unchanged.
 */
export interface ProxyEndpoint {
  /** Stable id, `[A-Za-z0-9_-]{1,64}`; unique among endpoints. */
  id: string;
  /**
   * Human label referenced by `proxy.routes[].endpoint` and shown in the
   * console. New/changed names use the same 1-64-character rule as mihomo
   * group names (excluding commas and control characters); a route
   * lookup is case-insensitive. Legacy names already on disk are kept as-is.
   */
  name: string;
  /** Dialable proxy URL (same scheme rules as `proxy.url`); empty = direct. */
  url: string;
  /** True = the endpoint a plain include resolves to. At most one row. */
  primary?: boolean;
}

/**
 * One model-split route (ADR-0022 amendment 2026-12-28). A route is an include
 * that names WHICH target the match rides: it both authorizes the proxy for its
 * pattern (so it is an allowlist entry, like `proxy.includes`) and refines the
 * target beyond the default. The meaning of `endpoint` follows `proxy.mode`:
 *   - `url`    → a named manual endpoint (`proxy.endpoints[].name`).
 *   - `mihomo` → a proxy GROUP name; the gateway dials the mixed port with that
 *     group's derived credential so an `IN-USER` rule steers it to the group.
 *
 * A dangling name falls back to the primary endpoint / default mixed port (then
 * `no-endpoint` if neither resolves) rather than breaking the dial — the route is
 * a refinement, not a hard binding. A route for a pattern also present in
 * `proxy.excludes` is inert, because excludes always win.
 */
export interface ProxyRoute {
  /** Glob over `provider/modelId`, bare provider, bare model — same vocabulary
   *  as `proxy.includes` (provider-level `anthropic`-slash-star, model-level
   *  star-slash-`claude-*`, or bare `claude-*`). NOTE: examples are spelled out
   *  to avoid a literal star-slash closing this comment. */
  pattern: string;
  /** Target name: a `proxy.endpoints[].name` in URL mode, a proxy group name in
   *  mihomo mode. Matching is case-insensitive both ways, and endpoint names are
   *  written into the group charset, so one token can name both targets and the
   *  route survives a mode switch. Free text — existence is a runtime fact,
   *  resolved at dial time. */
  endpoint: string;
}

/** A model-scoped egress rule. Direct rules always precede proxy rules. */
export interface ModelEgressRule {
  pattern: string;
  egress: 'direct' | 'proxy';
  /** Omitted for the mode's default endpoint; otherwise a named target. */
  endpoint?: string;
}

/** A host-scoped egress rule. Direct rules always precede proxy rules.
 *  `pattern` is a glob over the bare hostname (`api.openai.com`, `*.example.com`). */
export interface HostEgressRule {
  pattern: string;
  egress: 'direct' | 'proxy';
  /** Named proxy target: an endpoint name in URL mode, a proxy group in mihomo mode. */
  endpoint?: string;
}

/**
 * Outbound proxy for upstream calls (model providers, judge, catalog sync).
 * Resolution order: loopback targets are NEVER proxied → excludes (force direct)
 * → includes (allowlist: an EMPTY list means nothing is proxied) → the effective
 * endpoint → direct.
 *
 * The effective endpoint is `proxy.url` in `url` mode (or the primary row of
 * `proxy.endpoints`, when that list is set) and
 * `http://127.0.0.1:<mihomo.mixedPort>` in `mihomo` mode (ADR-0022).
 *
 * Patterns are wildcard globs matched against the composite `provider/modelId`
 * AND the bare model id, so both levels work:
 *   - `anthropic/*`       → provider level (all models of a provider)
 *   - `x/claude-*` (x=* ) → model level within any provider (leading star-slash)
 *   - `claude-*` / `claude` → bare model-id match (wildcard / substring)
 * If both lists are set, excludes are evaluated first (matched = force direct),
 * then includes gate what remains.
 *
 * Nothing is configured until a model is named: `enabled: true` with an empty
 * `includes` list sends every upstream call DIRECT (ADR-0022, amendment
 * 2026-12). A call with no `{ provider, model }` match target (catalog sync,
 * logo fetch, update check) is ALWAYS direct — `*` does not reach it either;
 * the connectivity probe DOES carry a match target and is gated normally.
 * Host-scoped `ingressProxy.rules` rows are a different vocabulary and use
 * `egressEndpointUrl()`, which has no list gate (ADR-0018 §4).
 */
export interface ProxyConfig {
  enabled?: boolean; // master switch; default false — activates the allowlist, never routes by itself
  mode?: ProxyMode; // default 'url' — pre-existing files keep proxy.url; legacy 'manual' reads as 'url'
  url?: string; // URL-mode proxy URL: http(s):// or socks5(h)://[user:pass@]host:port — HTTP(S) credentials become Proxy-Authorization; SOCKS5 uses RFC 1929 auth with remote DNS; empty = direct. Ignored while mode is mihomo, and superseded by a non-empty proxy.endpoints (whose primary row is the effective endpoint)
  /** Named URL-mode endpoints (ADR-0022 amendment 2026-12-28). Absent/empty
   *  ⇒ the legacy `url` is the single primary endpoint. Ignored in `mihomo` mode. */
  endpoints?: ProxyEndpoint[];
  /** One model routing table; direct rules take precedence over all proxy rows. */
  modelRules?: ModelEgressRule[];
  /** Host routing table. Applies after a call is already proxied: a matching
   *  host can force direct or pick a named endpoint / proxy group. */
  hostRules?: HostEgressRule[];
  /** Input compatibility for pre-v28 callers; on-disk migration removes these. */
  includes?: string[];
  excludes?: string[];
  routes?: ProxyRoute[];
  mihomo?: MihomoConfig;
}

/**
 * What happens at INGRESS for an ingress-proxy rule row (ADR-0018, second
 * revision — the two-field shape):
 *
 *   `intercept`   → MITM the connection (a SPECIFIC row means it; on the
 *                   catch-all row it is the default posture for hosts no
 *                   gateway plugin claims — ADR-0018 Revision 4)
 *   `passthrough` → blind-tunnel the bytes without decrypting
 *   `reject`      → 403 on admission, before any tunnel or certificate
 */
export type RuleIngress = 'intercept' | 'passthrough' | 'reject';

/**
 * The interception POSTURE (ADR-0018 Revision 4) — who decides that a host is
 * decrypted at all:
 *
 *   `claims` (default) → the hosts a live client-gateway plugin CLAIMS
 *                        (`listGatewayHosts()`) plus every SPECIFIC row the
 *                        operator wrote `ingress: intercept`. Everything else is
 *                        a blind tunnel: interception is a capability the
 *                        gateway declares and the operator extends, not a
 *                        blank-machine default whose breakage lands on all TLS.
 *   `all`              → every host is decrypted (the audit posture). Explicit
 *                        opt-in: warned at boot and banner-flagged on the
 *                        console.
 *
 * It gates ONLY the decrypt/tunnel axis. `egress` still comes from the matched
 * row, `reject` is unchanged, and loopback stays passthrough + direct.
 */
export type InterceptPosture = 'claims' | 'all';

/**
 * Where the bytes EXIT — out of this machine (`direct`), through `config.proxy`
 * (`proxy`), or through it when an endpoint is available and direct otherwise
 * (`auto`, ADR-0018 Revision 9). `auto` is the catch-all's neutral default;
 * `proxy` stays a refusal when no outbound proxy is configured.
 */
export type RuleEgress = 'direct' | 'proxy' | 'auto';

/** The EXIT half of a decision — where the bytes go (`RuleDecision.action`). */
export type RuleExit = 'direct' | 'proxy' | 'auto' | 'reject';

/** One row of the ingress-proxy rule table — ordered, first match wins. */
export interface IngressProxyRule {
  /** Glob over the BARE hostname (port is not matched; `*` crosses dots). */
  match: string;
  /** What happens at ingress (see RuleIngress). */
  ingress: RuleIngress;
  /** Where the bytes exit (see RuleEgress); a `reject` row uses `direct`. */
  egress: RuleEgress;
}

/**
 * Inbound ingress proxy (the HTTP_PROXY / HTTPS_PROXY server).
 *
 * INTERCEPTION IS DECIDED (ADR-0018 Revision 4): a proxied TLS connection is
 * MITM'd with a locally generated CA only when a rule row says `intercept`, when
 * a live client-gateway plugin claims the host, or when the operator turned on
 * the audit posture (`intercept: 'all'`); everything else is a blind tunnel. The
 * decrypted request is inspected — LLM-protocol traffic enters the routing
 * pipeline, anything else is forwarded transparently. The generated CA must be
 * trusted by the clients that DO use the intercepted transport (`<caDir>/ca.pem`).
 *
 * ONE ordered rule table (ADR-0018): each row names the host's whole outcome
 * with two fields — `ingress` (intercept / passthrough / reject) and `egress`
 * (direct / proxy / auto). First match wins: no specificity ranking, no category
 * precedence. `reject` is deny-first only because it is written first, and it
 * is an ADMISSION gate — 403 before any tunnel is opened or certificate minted.
 *
 * Invariants no rule can override: loopback is always passthrough + direct
 * (cycle safety + local dev). An unmatched host takes the catch-all row's
 * `egress` and is blind-tunneled unless it is CLAIMED by a live client-gateway
 * plugin or `intercept: all` is set (ADR-0018 Revision 4) — interception is a
 * declared capability, never a blank-machine default.
 *
 * Scope: traffic this gateway proxies or relays for a client. The gateway's own
 * upstream calls keep their provider/model-scoped `proxy:` policy, so a reject
 * rule can never silence inference.
 *
 * No credential: the inbound proxy authenticates NOBODY (ADR-0008 §3). It is a
 * loopback-only transport, and the ONLY identity it ever reasons about comes
 * from the client-gateway plugin's own settings (`accountKeyId`) at the moment
 * a claimed host's model traffic is dispatched. Proxy admission therefore has
 * nothing to answer — which is why `host` is pinned to loopback and why the
 * retired `ingressProxy.requireCredential` switch no longer exists.
 */
/**
 * Raw TCP forwarding policy for traffic entering the ingress proxy:
 *   `rules`  → the ordered rule table / plugin claims decide (default)
 *   `proxy`  → force the outbound proxy endpoint (blocked when none configured)
 *   `direct` → force a direct dial
 * Loopback stays direct regardless (cycle safety). Intercepted LLM traffic is
 * unaffected — it is dispatched by the gateway, not tunneled.
 */
export type IngressForwardTcpMode = 'rules' | 'proxy' | 'direct';

/**
 * UDP forwarding policy for captured UDP (TUN helper / SOCKS5 UDP ASSOCIATE):
 *   `reject` → refuse/drop UDP (default; forces QUIC to fall back to TCP)
 *   `proxy`  → relay through the outbound proxy; requires a UDP-capable
 *              endpoint (`socks5://` manual URL or the mihomo mixed port)
 *   `direct` → dial the destination directly
 */
export type IngressForwardUdpMode = 'reject' | 'proxy' | 'direct';

export interface IngressForwardConfig {
  tcp?: IngressForwardTcpMode;
  udp?: IngressForwardUdpMode;
}

export interface IngressProxyConfig {
  enabled?: boolean; // master switch; default false (opt-in — full-capture MITM must be enabled consciously)
  port?: number; // listen port; default 4555
  /**
   * Loopback SOCKS5 listener port (CONNECT + UDP ASSOCIATE). Default 4556;
   * distinct from `port`. It carries no credential either and is loopback-only.
   */
  socksPort?: number;
  /**
   * Forwarding switches for raw TCP and UDP traffic entering through the HTTP
   * proxy / SOCKS5 listener / TUN capture (see IngressForwardConfig). Hot-applies
   * on save; `udp: 'proxy'` needs a UDP-capable outbound proxy.
   */
  forward?: IngressForwardConfig;
  /**
   * Listen address; default '127.0.0.1'. MUST be a literal loopback address:
   * the inbound proxy carries NO credential of its own (ADR-0008 §3), so a
   * listener reachable from another machine would be an unauthenticated
   * full-capture MITM proxy. A non-loopback value fails the start with an
   * explanatory error (the console shows it on the Proxy Access card); reach a
   * remote client with a tunnel (SSH port-forward / socat), not a wide bind.
   */
  host?: string;
  /**
   * Access log for the transparent-forward path: records EVERY non-intercepted
   * HTTP exchange (and CONNECT tunnel decisions) in a memory ring, viewable on
   * the console /proxy/ingress/log tab. Bodies are capped per side (a larger body
   * spills to a raw body file while persisting); headers pass the shared
   * credential deny-list. Hot-applies on save.
   */
  accessLog?: {
    /** Record non-intercepted traffic; default true. */
    enabled?: boolean;
    /** Per-side inline body cap in bytes; absent = the default cap
     *  (`DEFAULT_PROXY_ACCESS_LOG_BODY_BYTES`, 1 MiB), 0 = headers only. An
     *  overflow spills the whole body to a raw file when persisting. */
    bodyBytes?: number;
    /** Persist events as daily JSONL under <ocrHome>/ingress-proxy/access-log/; default true. */
    persist?: boolean;
    /** Day-file retention for auto-cleanup (spilled body sidecars are swept with a one-day grace); default 7. */
    persistDays?: number;
  };
  /**
   * The rule table (see IngressProxyRule). Absent = every host takes the
   * unmatched fallback (catch-all egress, blind tunnel unless claimed — see
   * `intercept`). Hot-applies on save.
   */
  rules?: IngressProxyRule[];
  /**
   * Interception posture (see InterceptPosture; ADR-0018 Revision 4). Default
   * `'claims'`: only plugin-claimed hosts and explicit `ingress: intercept`
   * rows are decrypted. `'all'` restores machine-wide decryption (audit mode) —
   * warned at boot and banner-flagged on the console. Hot-applies on save.
   */
  intercept?: InterceptPosture;
  /**
   * Concurrent inbound socket cap on the proxy listener; sockets opened past it
   * are destroyed immediately. Default 512, clamp 16..8192. Hot-applies on save.
   */
  maxConnections?: number;
  caDir?: string; // MITM CA dir; default ~/.omnicell-router/ingress-proxy
  /**
   * Upstream TLS trust for the proxy's ORIGIN connections (ADR-0019).
   *
   * The proxy validates the REAL target certificate on every origin connection, so an
   * origin signed by a PRIVATE CA (a corporate TLS-inspection chain, an internal
   * service, a staging box) fails closed with a 502 until that CA is trusted
   * here. Hot-applies on save (the options are resolved per request and an h2
   * session established under the old policy is never reused).
   */
  upstreamTls?: {
    /** PEM bundle appended to the system trust store (never replacing it). A
     *  missing/unreadable file warns once and leaves the system store in force. */
    caFile?: string;
    /** Disable upstream certificate verification entirely. Escape hatch for a
     *  broken chain; default false. Warned at boot and on the console. */
    insecure?: boolean;
  };
}

/**
 * The pre-rename TYPE name is gone on purpose.
 *
 * `v0-to-v1.ts` is frozen against behaviour, not against a type spelling: its
 * disk shape still names the old KEY `forwardProxy` (that is what an old file
 * carries), but it types that value with `IngressProxyConfig`, the same
 * structural type it always was. Keeping a `ForwardProxyConfig` alias would be
 * a second name for one thing.
 */

/**
 * Routing judge configuration. The judge calls a REGISTERED model over the
 * gateway's own System One protocol — there is no vendor endpoint,
 * credential or wire format to configure: `provider`, `baseUrl` and `apiKey`
 * are gone. Point `model` at any registered id (any chat model serves via
 * protocol conversion); when it is omitted, `systemone.defaultModel` is used.
 */
export interface JudgeConfig {
  enabled: boolean;
  /**
   * The DECIDER name whose candidate chain answers the tier question (ADR-0001 §4,
   * `providers/decider-candidates.ts`): a registered model id, a combo (its
   * registered members in config order), a bare tier alias (that rung's
   * decision-surface pool), or empty / `'auto'` to fall back to
   * `systemone.defaultModel`. Health only ORDERs the chain — an unhealthy head is
   * tried last, never dropped — and the whole chain shares `timeoutMs`.
   */
  model?: string;
  /** Total budget for the WHOLE candidate chain, not a per-model wait. */
  timeoutMs?: number;
  /**
   * Minimum self-reported confidence for the judge to serve its tier
   * directly. Below it the default plus tier answers. Default 0.65.
   */
  adoptThreshold?: number;
  decisionCache?: { // reuse prior judge decisions for identical contexts
    enabled?: boolean; // default true
    ttlSeconds?: number; // default 1800
    maxEntries?: number; // default 500
  };
  /**
   * Judge decision DATASET sampling — single-key gate: records sampled
   * decisions (state + answer + tier) to data/judge-decisions.jsonl for
   * future decision-model distillation. Default OFF (state carries user
   * conversation content); hot-applied on config save — no restart; writes
   * pause once the file exceeds 512 MB. NOT to be confused with the
   * requestCapture audit log, which captures the judge's HTTP exchange under
   * the single capture master instead.
   */
  collectEnabled?: boolean;
  /**
   * Judge-decided thinking level (ADR-0012): the judge's System One call also
   * asks for an effort level (7-level ladder) for requests that omit
   * `reasoning_effort`. Default FALSE — a judge-decided level spends thinking
   * tokens nobody explicitly ordered, so it is opt-in. The decision cache
   * namespaces on this flag, so toggling never resurrects stale effort answers.
   */
  effortDecision?: boolean;
  /**
   * Lowest effort level the judge may assign (ADR-0011). Only bounds the
   * model's own answer — a client-explicit `reasoning_effort` is never
   * touched (the effort question is not even asked then). Default 'low':
   * automatic machinery never silently strips thinking below that, while
   * explicit `` remains the user's own lever.
   */
  effortFloor?: ReasoningEffort;
  // Retired keys `decisionCapture` (pre-collectEnabled) are stripped at load.
}

/**
 * Escalation directives (`@ocr-*`, ADR-0011). `prefix` is the reserved
 * namespace, tokens are `<prefix><suffix>` (`tier-up`, `tier-down`,
 * `effort-up`, `effort-down`); it must be `@` + slug + a trailing separator
 * (`-`, `_`, `.`, `:`), 3–32 chars, and anything invalid falls back to the
 * default. Configurable because 'ocr' is a common industry acronym — a prompt
 * may legitimately contain `@ocr-pipeline`. `enabled: false` disables BOTH the
 * scrub and the effect (tokens then travel as ordinary text).
 */
export interface DirectivesConfig {
  enabled?: boolean; // default true
  prefix?: string; // default '@ocr-'
}

/**
 * RouteEntry experience table (ADR-0011): the persistent "this prompt routed
 * well at X" memory. `enabled` gates the whole subsystem (lookup, writes,
 * ledger); `snippetEnabled` gates the 200-char prompt snippet stored for
 * console browsing (privacy-sensitive, opt-out). Escalation is no longer
 * automatic — `@ocr-*` directives are the only escalation surface, so there is
 * no retry-policy knob here any more.
 */
export interface RouteEntriesConfig {
  enabled?: boolean; // default true
  snippetEnabled?: boolean; // default true
  maxEntries?: number; // default 5000
}

export interface SessionConfig {
  enabled: boolean;
  strategy?: 'monotonic' | 'sticky' | 'stateless';
  ttlSeconds?: number; // default: 3600 (1 hour)
  maxSessions?: number; // default: 10000
}

/**
 * Client-facing stream mode — the SHAPE written back to the caller.
 * - `allow` (default): the client's own `stream` flag decides; a non-boolean
 *   truthy value keeps the C-3 normalization (only `=== true` streams).
 * - `deny`: a `stream: true` request is refused with a 400. For clients that
 *   cannot consume SSE, or an operator who wants one response shape.
 * - `always`: the gateway answers in SSE even when the client asked for JSON.
 *   Surfaces without a chunk encoder (anthropic / responses) emit their
 *   buffered SSE frame sequence instead, so "always" never degrades to JSON.
 */
export type StreamingClientMode = 'allow' | 'deny' | 'always';

/**
 * Upstream transport mode — how the PROVIDER is called, independent of
 * the client. The two axes exist separately because "the client wants JSON"
 * and "the gateway wants SSE from the provider" are different questions
 * (Kong's `response_streaming` is the same split; ADR-0008 §1).
 * - `stream` (default): use the upstream SSE reader wherever the wire has
 *   one, and ACCUMULATE when the client wants JSON. Buys gateway-side TTFT /
 *   stall measurement and a uniform transport on wires that treat non-stream
 *   requests differently; it does NOT make a JSON client's response arrive
 *   earlier (the body still needs the whole generation).
 * - `follow`: upstream SSE iff the client is being streamed to and the
 *   serving wire has a streaming executor — the pre-2026-11 default, kept
 *   as the conservative rollback.
 * - `buffered`: never use upstream SSE (the pre-streaming rollback lever,
 *   formerly `streaming.enabled: false`).
 *
 * Capability still bounds every mode: a wire without a chunk encoder
 * (anthropic / google today) stays buffered whichever mode is set. Chat and
 * responses both relay upstream chunks one-for-one — responses does it with
 * its `streamStart`/`encodeChunk`/`streamEnd` lifecycle, since its SSE events
 * are not chat-chunk shaped. The schema-assertion cascade's lite lead stays
 * buffered because its whole turn may be voided. Both axes are HOT-applied
 * (read per request).
 */
export type StreamingUpstreamMode = 'follow' | 'stream' | 'buffered';

/**
 * Inference streaming posture — two independent axes (ADR-0008 §1).
 */

/**
 * Hot-applied: `loadConfig`'s live ref swaps the section on save and both
 * save handlers re-seed the pipeline gate, so a mode change lands on the next
 * request (a `deny` mid-flight turn is unaffected — every request reads the
 * posture once, at admission).
 */
export interface StreamingConfig {
  /** Response shape written to the caller. Absent = `allow`. */
  client?: { mode?: StreamingClientMode };
  /** Provider call transport. Absent = `follow`. */
  upstream?: { mode?: StreamingUpstreamMode };
}

/**
 * Per-key model access policy. ABSENT = unrestricted (see & use every model —
 * the backward-compatible default for existing keys).
 * - mode 'allow' (whitelist): ONLY the listed model ids are visible/routable.
 * - mode 'deny'  (blacklist): every model EXCEPT the listed ids.
 * Ids are registry model ids (physical models). Virtual `auto*` ids and combo
 * ids are not listed directly — they are enforced at the execution choke point
 * (executeCandidatePool) against the physical models that would actually serve.
 */
export interface ModelAccessConfig {
  mode: 'allow' | 'deny';
  models: string[];
}

/**
 * One sliding-window rate-limit rule. `window` is a Go/Prometheus duration
 * string (`30s` / `5m` / `1h` / `1d`). At least one countable is set; more
 * than one is legal — each becomes an INDEPENDENT constraint sharing the
 * window (`{ window: 1m, requests: 10, tokens: 50000 }` = two constraints).
 * Deny = ANY constraint of the subject full. See ratelimit/rate-limiter.ts.
 */
export interface RateLimitRule {
  window: string;
  /** admitted requests per window */
  requests?: number;
  /** consumed tokens (prompt + completion) per window — recorded on completion */
  tokens?: number;
  /** USD budget per window (recorded on completion) */
  costUsd?: number;
}

/**
 * Governance overlay for ONE upstream credential (identity:
 * `keyHashPrefix`). The credential itself lives in the
 * CredentialStore; this entry only attaches outbound limit rules to it.
 */
export interface CredentialLimitConfig {
  keyHashPrefix: string;
  limits: RateLimitRule[];
}

export interface ApiKeyConfig {
  id: string; // Unique identifier, e.g. 'key-xxxxxx'
  name: string; // Client / application name, e.g. 'Cursor IDE', 'NextChat'
  key: string; // The token string, e.g. 'sk-ocr-xxxxxx'
  enabled: boolean;
  createdAt: string;
  expiresAt?: string;
  description?: string;
  modelAccess?: ModelAccessConfig;
  /** Inbound sliding-window limits enforced at the auth gate (429 + Retry-After). */
  limits?: RateLimitRule[];
}

/**
 * Catalog source registry — remote sources are fully config-declared.
 * `type` maps to a normalizer registered in opencode/catalog/sources/registry.ts;
 * adding a new source of a KNOWN type is pure configuration (no code).
 * `priority`: lower number = higher precedence when merging (config=10, service=20;
 * remote sources should use >=30).
 */
export interface CatalogSourceConfig {
  id: string;
  type: 'provider-catalog' | 'model-list' | 'openai-compatible' | 'custom';
  url: string;
  enabled?: boolean;
  priority?: number;
  /**
   * Type: 'custom' ONLY — declarative field mapping from the source payload to
   * OCR standard fields (CatalogModel). Lets a NEW response shape be onboarded
   * with pure configuration, no normalizer code.
   */
  map?: SourceMapConfig;
}

/**
 * Declarative mapping for type: 'custom' sources. Field values are dotted paths
 * into each item (e.g. 'pricing.prompt'). `costScale` multiplies raw price
 * values into $/1M (1 = already $/1M; 1e-6 = $/token; 1e-3 = $/K).
 */
export interface SourceMapConfig {
  /** dotted path to the models array inside the response (default: root array) */
  items?: string;
  /** REQUIRED: dotted path to the model id */
  id: string;
  name?: string;
  /** → limit.context / limit.output */
  context?: string;
  output?: string;
  /** → cost.input / cost.output / cost.cache_read / cost.cache_write (× costScale) */
  inputCost?: string;
  outputCost?: string;
  cacheReadCost?: string;
  cacheWriteCost?: string;
  /** multiplier into $/1M (default 1 = already $/1M; 1e6 = source is $/token; 1e3 = $/K) */
  costScale?: number;
  toolCall?: string;
  reasoning?: string;
  modalitiesInput?: string;
  modalitiesOutput?: string;
}

export interface CatalogConfig {
  syncIntervalMs?: number;
  sources?: CatalogSourceConfig[];
  /**
   * Locally anchored model ids (bare model id, applies across providers): a
   * locked id that already has a local/defs-file definition keeps its
   * maintained values — INCLUDING explicit zero prices — no remote source may
   * overwrite them. Read live from config.yaml (hot, no restart needed).
   */
  lockedModels?: string[];
  /**
   * Auto-pull models for every defs-file provider on each sync period
   * (live /v1/models first, static catalog fallback). ADD-ONLY: existing
   * definitions are never overwritten. Default: true.
   *
   * OPT-IN PER PROVIDER: the sweep only pulls providers declared in
   * `autoPullPatterns` — a provider absent there (or mapped to a blank
   * string) is never auto-pulled, and a declared provider is pulled only
   * within its pattern. Manual console pulls are unaffected.
   */
  autoPullModels?: boolean;
  /**
   * Per-provider auto-pull whitelists (providerId → glob pattern over model
   * ids; comma-separated alternates — same DSL as the console pull route).
   * Declaring a provider here is what makes the periodic sweep (and the
   * post-create top-up) pull it; the pattern bounds how far the pull
   * reaches, e.g. `zhipu/glm-*` or `openai/*, anthropic/*`. Read live from
   * config.yaml (hot — no restart needed).
   */
  autoPullPatterns?: Record<string, string>;
}

/**
 * The baseline catalog source is MANDATORY: the console locks it against
 * removal/disabling, and `resolveSources` re-injects it when a hand-edited
 * `catalog.sources` omits the row — only the baseline seeds model ENTRIES.
 */
export const BUILTIN_SOURCE_ID = 'models-dev';

/** The baseline row, exported so `resolveSources` re-injects THIS copy (no drift twin). */
export const BASELINE_CATALOG_SOURCE: CatalogSourceConfig = {
  // Baseline: models.dev — the canonical origin of the catalog (MIT, the same
  // project the OpenCode client reads) — lowest priority number, processed first,
  // so its non-blank values win and later sources only fill blanks.
  id: BUILTIN_SOURCE_ID,
  type: 'provider-catalog',
  url: 'https://models.dev/api.json',
  enabled: true,
  priority: 10,
};

export const DEFAULT_CATALOG_SOURCES: CatalogSourceConfig[] = [
  BASELINE_CATALOG_SOURCE,
  // Extension sources fill missing fields only (never overwrite non-blank values).
  { id: 'openrouter', type: 'model-list', url: 'https://openrouter.ai/api/v1/models', enabled: true, priority: 30 },
  // No second provider-catalog row: models.opencode.ai serves the byte-identical
  // payload (measured 2026-12-23: same size, sha256 and ETag) through the client
  // project's own hostname, so a mirror of it cross-checks nothing. An operator
  // who wants one adds it under their own id; `opencode` + that url is the
  // retired default, handled by the read alias in sources/registry.ts.
];

/**
 * Token Saver compression (rtk tool-output compression + headroom context
 * compression + caveman output-style injection). Applied inside
 * PipelineOrchestrator after prompt normalization & session resolution.
 * All stages fail open; every engine has its own `enabled` flag.
 */
export interface CompressionConfig {
  rtk?: {
    enabled?: boolean; // compress tool-result text (git/grep/ls/tree/logs/build output); default false
  };
  headroom?: {
    enabled?: boolean; // whole-context compression via headroom sidecar POST /v1/compress; default false
    url?: string; // headroom proxy base URL, e.g. http://127.0.0.1:8787 (loopback-only by default)
    timeoutMs?: number; // default 3000; on timeout the original messages flow upstream unchanged
    autoStart?: boolean; // at boot: probe <url>/health → adopt a running sidecar, else detached-spawn one (loopback URLs only); default false
  };
  caveman?: {
    enabled?: boolean; // terse-style system-prompt injection to cut output tokens; default false
    level?: 'lite' | 'full' | 'ultra' | 'wenyan-lite' | 'wenyan' | 'wenyan-ultra'; // default 'full'
  };
}

/**
 * Request capture (full request/response body audit log). Every orchestrated
 * turn — successes AND failures — is appended as one JSONL line, archived by
 * local-date directory and session id:
 *   <dir>/<YYYY-MM-DD>/<sanitized-sessionId>.jsonl
 *
 * OFF by default (opt-in): captured bodies may contain sensitive data, and the
 * console /api/admin/* endpoints are auth-exempt — enable consciously.
 * Request header names are recorded; credential-shaped header VALUES are
 * redacted ([REDACTED]) by the exchange serializer. `redactSecrets` is
 * always forced on at runtime (false is ignored) — live credentials must
 * never land in the archive.
 *
 * The requestCapture tree (audit-log capture config).
 */
export interface RequestCaptureConfig {
  enabled?: boolean; // master switch; default false
  dir?: string; // default: ~/.omnicell-router/capture
  retentionDays?: number; // default 30 (DEFAULT_RETENTION_DAYS); date dirs older than today-N are swept (at boot + hourly)
  maxTotalMB?: number; // default 2048; oldest date dirs are deleted first when exceeded
  maxBodyBytes?: number; // default 16777216 (16 MB) — sized so one 2M-token context body fits untruncated
  maxSessionMB?: number; // default 512; a single session archive seals (stops appending) at this size — guard against O(n²) agent-loop growth
  /**
   * Offload base64 media payloads (images, documents, any long base64 blob)
   * from captured REQUEST bodies to content-addressed files under
   * `<dir>/<YYYY-MM-DD>/media/<sha256>.<ext>` and replace them in the
   * archive with `[MEDIA …]` placeholders. Default true: agent loops resend
   * every screenshot on every turn, so raw base64 blows the per-body budget
   * O(turns)-times over; offload keeps one copy per distinct payload. When
   * false (or a disk write fails), the payload is STILL replaced by the
   * placeholder — just without the `file=` pointer, so the archive never
   * stores binary bytes.
   */
  storeMedia?: boolean;
  /**
   * Credential redaction for captured headers, query strings and bodies
   * (always on). The key remains for forward-compat YAML; a false value is
   * ignored at load/apply time.
   */
  redactSecrets?: boolean;
}

export interface TracePersistConfig {
  enabled?: boolean; // default true
  dir?: string; // default: ~/.omnicell-router/traces (traces.db)
  retentionDays?: number; // default 30 (DEFAULT_RETENTION_DAYS); rows older than now-N are deleted (at boot + hourly)
  maxTotalMB?: number; // default 3072 (3 GiB); oldest rows deleted first when the database's allocated bytes exceed the budget
}

/**
 * Session-snapshot handoff store (ADR-0038). The semantic, turn-level transcript
 * of a conversation — the canonical request as the provider call saw it (post
 * admission-scrub, pre-compression) plus the canonical response — written at the
 * trace seam so a conversation can be MOVED to another instance.
 *
 * Distinct from `requestCapture`: that plane is a byte-faithful DEBUG log
 * (O(turns²) growth, date-partitioned, 7-day clock, secret-redacted) and is the
 * wrong shape to hand a conversation on. This plane is incremental (one line per
 * turn, ~O(turns)), content-addressed media, and exportable as a bundle.
 *
 * Default ON — separate from request capture and the Responses recovery log. This plane is the
 * PREREQUISITE for the console's message list/tree view and for handoff, so
 * defaulting it off would ship a feature that looks unimplemented. Turning a
 * log plane off costs a copy; turning this off costs the feature.
 *
 * NO secret redaction, by decision: the transcript is a fidelity instrument —
 * a resumed conversation should carry exactly what the model saw, and blanket
 * redaction would silently rewrite history. The privacy bound is the retention
 * window and the size caps; an operator who needs nothing on disk disables the
 * plane.
 */
export interface SessionSnapshotConfig {
  enabled?: boolean; // master switch; default true
  dir?: string; // default: <env>/snapshots
  retentionDays?: number; // default 30; session files older than today-N are swept (at boot + hourly)
  maxTotalMB?: number; // default 1024; oldest sessions deleted first when the dir exceeds the budget
  /**
   * Per-turn ceiling (default 8 MB). A turn bigger than this is refused and the
   * session is marked INCOMPLETE (export refuses) rather than storing a partial
   * history — a handoff that silently lost a tool result is worse than no handoff.
   */
  maxTurnMB?: number;
}

/**
 * Responses `previous_response_id` conversation-tree budgets (`ops.responsesChain`,
 * ADR-0062 §10). Persistence is always active when the request allows storage;
 * defaults are sized for 100–256+ concurrent sessions.
 */
export interface ResponsesChainConfig {
  /** Idle session retention in days, measured from the session's latest activity (default 7). */
  retentionDays?: number;
  /** Soft disk budget for `responses-chain.jsonl` in MiB (default 4096; 1.5× hard cap). */
  maxTotalMB?: number;
  /** Resident node memory budget in MiB (default 256); LRU-unpins cold chains when exceeded. */
  maxMemoryMB?: number;
  /** Concurrent resolved chains kept pinned in memory (default 256). */
  maxPinnedChains?: number;
}

/**
 * Protocol-native upstream chain snapshot budgets (`ops.nativeChain`, ADR-0062 §8).
 * Sized for 100–256+ concurrent cross-protocol sessions.
 */
export interface NativeChainConfig {
  /** Session idle TTL in days, measured from the session's latest activity (default 7). */
  ttlDays?: number;
  /** Total directory disk budget in MiB across all sessions (default 4096). */
  maxTotalMB?: number;
  /** Resident loaded-node memory budget in MiB (default 512); unloads cold payloads first. */
  maxMemoryMB?: number;
  /** Session headers + CAS revision states kept resident in memory (default 512). */
  memorySessions?: number;
  /** Maximum session directories retained on disk (default 4096). */
  maxDiskSessions?: number;
  /** Per-session snapshot ceiling across same-protocol deployment scopes in MiB (default 64). */
  maxSessionMB?: number;
  /** Per-scope chain ceiling in MiB before prefix trimming (default 32). */
  maxScopeMB?: number;
  /** Per-scope node count ceiling before prefix trimming (default 2048). */
  maxScopeNodes?: number;
}

/**
 * Daemon-process log rotation (size-based). Only applies when the gateway is
 * started via `ocr start` — a manual `bun backend/src/index.ts` logs to its
 * own console and bypasses rotation entirely.
 * Rotation runs once per daemon start (not per write): if `ocr.log` exceeds
 * `maxSizeMB`, it is renamed to `ocr.log.1` (existing `.N` files shift up to
 * `.N+1`), and archives beyond `keepArchives` are deleted.
 */
export interface LoggingConfig {
  maxSizeMB?: number; // default 10
  keepArchives?: number; // default 7
}

/**
 * Console (web UI) login credentials. The password is stored ONLY as a
 * scrypt hash (`scrypt$<saltHex>$<hashHex>`), never in plaintext. When the
 * gateway binds a non-loopback host, `enabled: true` is MANDATORY — boot
 * refuses to start otherwise (see auth/web-auth.ts validateWebAuthStartup).
 */
export interface WebAuthConfig {
  enabled?: boolean; // default false; forced on for non-loopback binding
  username?: string;
  passwordHash?: string; // scrypt$<saltHex>$<hashHex>
}

/**
 * System One protocol surface (POST /v1/systemone). Every registered model
 * serves via chat-model conversion. `defaultModel` backs requests that omit
 * `model` (or send 'auto') — never routed through the tier cascade, i.e. no
 * router scoring and no session ratchet.
 */
export interface SystemoneSurfaceConfig {
  /**
   * The chain a bare `auto` request falls onto. Same four spellings as
   * `judge.model`: a registered model id, a combo id (members in config order),
   * a bare tier alias (that rung's decision-surface pool) or `auto` (nothing
   * routable — the request 404s). Health ORDERs the chain, never admits, and
   * resolving it never advances a combo rotation cursor.
   */
  defaultModel?: string;
  /**
   * Total wall-clock budget for the WHOLE candidate chain, in milliseconds —
   * a candidate starts only while what remains can still deliver its answer, so
   * a chain costs no more time than the single model it replaced. Unset or
   * non-positive means the inbound request bound; the ceiling is the 15-minute
   * operator sanity cap, and each dial keeps its own provider timeout inside it.
   */
  timeoutMs?: number;
}

/**
 * Console-only memory (per environment): a write-through mirror of the
 * client-hook form's selections — the picked model refs and the model-list
 * draft. Never consulted by routing or by the hook itself — restoring the UI
 * selection across page reloads, gateway restarts and teardown is its single
 * job. Keyed by client name (reserved for future clients' forms).
 */
export interface ClientProfileMemoryEntry {
  /** Write-through mirror of the form drafts (the console saves on every
   *  pick, see ClientsPage rememberDraft): models = slot → model-ref draft
   *  (pi/omp main pick, plain slot clients); agentModels = role/agent → raw
   *  draft ref (opencode agents, pi/omp role rows, native pins included).
   *  Absent = restore falls back to slot defaults. */
  models?: Record<string, string>;
  agentModels?: Record<string, string>;
  /** Custom model-list draft (the manual extra models picked on the form). */
  extraModels?: string[];
  /** Custom virtual-tier draft (auto/lite/plus/pro/ultra): the explicit set
   *  the form shows for the client's switcher. Undefined = untouched draft —
   *  the setup payload omits `virtualModels` and the adapter injects its own
   *  default block; an array (possibly empty) scopes the block to that set. */
  virtualModels?: string[];
  /** Model-list source on the opencode form: `'default'` = the console's
   *  "Default" tab — no concrete models added, the adapter's own
   *  virtual-entry block applies (pre-v4 files stored this as `'none'`; the
   *  boot migration renames it), `'follow'` derives the extra-model set from
   *  the selected API key's effective access, `'custom'` keeps the manual
   *  picker. The displayed label lives in the i18n tables under
   *  `clients.modelMode*`. The hook writes a static list snapshot; on a pool
   *  rebuild default/custom snapshots are replayed to refresh model metadata
   *  (list unchanged), while follow snapshots also rewrite the list. */
  modelMode?: 'default' | 'custom' | 'follow';
  /** Last-written gateway key id (apiKeys[].id). The client-hook setup ALWAYS
   *  writes the selected key (client config backups cover regrets); the form
   *  re-seeds the picker from this id, and a stale id (key deleted since)
   *  seeds nothing. */
  apiKeyId?: string;
  /** Context window (tokens) the last setup applied for this client. A
   *  re-apply (resync / repeated takeover) reuses it so a written window
   *  never silently decays to the 256K default. UI-only. */
  contextWindow?: number;
  /** Agent/role link table visibility (opencode, pi). OFF = the form declares
   *  "not configuring subagents": the table hides and setup OMITS the agent
   *  payload entirely (no sweep, no writes — existing overrides survive).
   *  Absent = seed from whether links exist. */
  linksOn?: boolean;
}

/**
 * Rate-limit policy knobs (the caller-side policy of the engine —
 * ratelimit/rate-limiter.ts stays verdict-not-action and holds no policy).
 * The windows themselves are data: `apiKeys[].limits` (inbound) and the
 * `credentials:` overlay (outbound), never config-tree members.
 */
export interface RateLimitPersistConfig {
  /**
   * Persist the triggered-event ledger (ratelimit/event-log.ts) to the
   * shared SQLite file so a restart no longer wipes "what fired before the
   * restart". Default on; the store is fail-open — an observability write
   * never breaks the request path, and a non-bun runtime degrades to
   * memory-only.
   */
  enabled?: boolean;
}

/**
 * Body-admission caps for the two HTTP planes, operator-tunable (disk
 * `client.bodyLimits`). Boot-frozen: Fastify reads a route's `bodyLimit` at
 * REGISTRATION time, so a new value applies on the next controlled restart
 * (ADR-0007), never mid-flight — which is also what makes an in-flight request
 * impossible to police twice under two different numbers.
 *
 * These are the ceilings the gateway AGREES TO HOLD IN MEMORY for one request,
 * measured on the DECOMPRESSED body (an `gzip` bomb is admission-sized by what it
 * inflates to, not by what it arrived as). Not the capture archive's truncation
 * window (`requestCapture.maxBodyBytes` — what is RECORDED), and not a statement
 * about what a model can read: a request that fits the cap can still exceed a
 * model's context, and that is the model's error to return.
 */
export interface BodyLimitsConfig {
  /**
   * Inference plane (`/v1/*` — chat, responses, anthropic, systemone + the MITM
   * and h2 forward transports, which share the one number). Default
   * `GATEWAY_MAX_BODY_BYTES`; sized for a multi-million-token context plus base64
   * attachments. Every admin upload route keeps its own declared cap and is never
   * lowered by this value.
   */
  maxBytes?: number;
  /**
   * Control plane (every other `/api/*` route, as the Fastify INSTANCE default —
   * the placement that stops a route which forgets to declare a limit from
   * silently inheriting framework default). Default `ADMIN_MAX_BODY_BYTES`, the
   * number `POST /api/admin/config/raw` needs to send a whole `config.yaml`.
   */
  adminMaxBytes?: number;
}

export interface RateLimitConfig {
  /**
   * Bounded grace wait in ms: when an inbound denial reopens its window
   * within this budget, the auth preHandler sleeps the exact `retryAfterMs`
   * out and re-checks the window ONCE (no loop) instead of answering 429 —
   * absorbing sub-second bursts so a coding agent never sees a user-visible
   * error for a blip shorter than its own retry would cost. Denials beyond
   * the budget keep fast-failing: the per-key limits stay a contract, and
   * long waits must not turn the gateway into a hidden queue. 0 disables
   * grace entirely. Clamped to MAX_INBOUND_GRACE_MS at load.
   */
  inboundGraceMs?: number;
  /** Event-ledger persistence (see RateLimitPersistConfig). */
  persist?: RateLimitPersistConfig;
}

/**
 * Console-side default models — the picks the gateway itself spends on
 * (internal calls, never client routing). One entry today: the translation
 * model; the System One fallback stays on its own protocol-surface section
 * (`systemone.defaultModel`).
 */
export interface DefaultModelsConfig {
  /**
   * `modelRef` for the console's internal description/README translations
   * (translation/index.ts). Accepts any gateway-visible modelRef: a tier
   * alias ('lite' | 'plus' | 'pro' | 'ultra') or a registered model id.
   * Unset = the `lite` alias. The chain never escalates to `auto` ON ITS OWN
   * (an internal, non-critical call must not have unbounded spend): a
   * configured model that fails degrades to `lite`, and a failing `lite`
   * errors honestly. Resolvability is checked at request time — models
   * register at boot, so config load cannot validate the id. Cached
   * translations are NOT invalidated by changing this (the store is derived
   * data keyed by text+language; the serving model is recorded per entry).
   */
  translation?: string;
}

/**
 * Operator mirrors for ANONYMOUS public GitHub reads (ADR-0048).
 *
 * There is deliberately no shipped mirror: a mirror is a regional workaround,
 * and a hardcoded one would send every operator's traffic through a third
 * party. `mirrors` is an ordered list of HTTPS prefixes
 * (`https://gh-proxy.com/`) or `{url}` templates
 * (`https://gh-proxy.com/{url}`); the origin stays the final fallback and
 * authenticated requests never use a mirror.
 */
export interface GitHubConfig {
  mirrors?: string[];
}

export interface RouterConfig {
  port: number;
  host: string;
  /** Admin key (client.adminKey on disk): full /v1/* access, never metered,
   *  and the programmatic Bearer path for /api/admin/* when webAuth is active. */
  adminKey?: string;
  /** Per-client inference keys (client.apiKeys on disk): each sk-ocr-* key has
   *  its own limits / modelAccess / expiry and is metered. */
  apiKeys?: ApiKeyConfig[];
  webAuth?: WebAuthConfig;
  opencode?: OpenCodeConfig;
  /** Anonymous public GitHub mirror list (ADR-0048). Hot-readable. */
  github?: GitHubConfig;
  proxy?: ProxyConfig;
  ingressProxy?: IngressProxyConfig;
  compression?: CompressionConfig;
  /** Request capture (audit log). */
  requestCapture?: RequestCaptureConfig;
  tracePersist?: TracePersistConfig;
  /** Session-snapshot handoff store (ADR-0038). */
  sessionSnapshots?: SessionSnapshotConfig;
  /** Responses `previous_response_id` conversation-tree budgets (ADR-0062 §10). */
  responsesChain?: ResponsesChainConfig;
  /** Cross-protocol native-chain snapshot budgets (ADR-0062 §8). */
  nativeChain?: NativeChainConfig;
  logging?: LoggingConfig;
  catalog?: CatalogConfig;
  tiers?: TiersConfig;
  routing?: RoutingConfig;
  fallback: FallbackConfig;
  judge?: JudgeConfig;
  /** System One protocol surface (POST /v1/systemone). */
  systemone?: SystemoneSurfaceConfig;
  /**
   * Inference streaming posture (see StreamingConfig). Absent = enabled: the
   * upstream SSE body is relayed to the client frame by frame wherever the
   * serving wire can stream.
   */
  streaming?: StreamingConfig;
  routeEntries?: RouteEntriesConfig;
  directives?: DirectivesConfig;
  session?: SessionConfig;
  circuitBreaker?: CircuitBreakerConfig;
  retry?: RetryConfig;
  /** Rate-limit policy (see RateLimitConfig); the windows themselves live in `apiKeys[].limits` / `credentials:`. */
  rateLimit?: RateLimitConfig;
  /**
   * Body-admission caps for both planes (see BodyLimitsConfig; disk
   * `client.bodyLimits`). Absent = the shipped defaults in `config/defaults.ts`.
   * Boot-frozen — applied when the routes are registered.
   */
  bodyLimits?: BodyLimitsConfig;
  /**
   * When true (default), Key `modelAccess` / model-pool mutations event-drive a
   * rewrite of every hooked follow-mode client catalog and every gateway
   * plugin with `modelListMode=follow` (disk `client.autoResyncFollowCatalogs`).
   * A pool rebuild also refreshes model metadata in other config-hook snapshots
   * while replaying their recorded model list unchanged.
   * Hot-readable — no restart. Not a profile write-through (ADR-0031).
   */
  autoResyncFollowCatalogs?: boolean;
  models?: ModelRegistration[];
  combos?: ComboConfig[];
  /**
   * Outbound rate-limit overlay for upstream credentials: provider id → list
   * of per-credential rules keyed by the credential identity
   * (`keyHashPrefix`). The credentials themselves live in the CredentialStore;
   * this section only attaches window caps to them (see ratelimit/rate-limiter.ts).
   */
  credentials?: Record<string, CredentialLimitConfig[]>;
  /** Per-client console form memory (see ClientProfileMemoryEntry) — UI-only, never routed. */
  clientProfileMemory?: Record<string, ClientProfileMemoryEntry>;
  /** Console-side default models (see DefaultModelsConfig) — gateway-internal spend picks. */
  defaultModels?: DefaultModelsConfig;
  /**
   * Quota tracking: long-tail custom probe declarations keyed by
   * provider id. Each entry carries a relative `url` (sanitized to stay inside
   * that provider's inference origin), reuses the inference bearer auth, GET-
   * only, one URL per entry, cacheTtl clamped [60s, 24h]. The built-in
   * coverage (L-b table + L-c code adapters) ships with the release and is
   * NOT configured here — this section only adds the long tail and explicit
   * forks (an entry overriding a built-in must name it via `override:`).
   */
  quotaProbes?: Record<string, QuotaProbeConfigEntry[]>;
  /** Quota scheduler knobs (enabled default-on; intervalMs default 30s). */
  quota?: QuotaConfig;
  /**
   * Outbound client identity shaping (ADR-0052). Read per request through
   * `getRuntimeConfigRef()`, so a console save takes effect on the next dial.
   * The gateway keeps SEEING the client's identity — routing, capture and
   * client-profile memory all read the inbound request — this section only
   * decides which HEADERS are forwarded to an upstream. Headers only: the
   * request body is the operator's prompt and a gateway never edits it.
   * No runtime default: the v18→v19 migration materialises the shipped values
   * on disk, so config.yaml is the whole truth.
   */
  clientIdentity?: ClientIdentityConfig;
}

/**
 * Quota tracking scheduler knobs. The KNOWLEDGE (probe table +
 * code adapters) ships with the release; this section only tunes scheduling:
 * `enabled` is the kill switch (default ON — activation follows credentials,
 * a covered provider's credential appearing activates its probes), `intervalMs`
 * is the due-based tick (clamped [10s, 1h] at construction).
 */
export interface QuotaConfig {
  enabled?: boolean;
  intervalMs?: number;
}

export type { CircuitBreakerConfig, RetryConfig };
