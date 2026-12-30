import { ModelRegistration, ModelVariant, ProviderConfig } from '../config/types.js';
import { DispatchingProvider } from './executors/dispatch.js';
import type { LLMProvider } from './base.js';
import type { ProviderRegistry } from './registry.js';
import type { CatalogModel } from '../opencode/catalog/types.js';
import { CATALOG_MODEL_TYPES, isTextModelType } from '../opencode/catalog/types.js';
import { TierLevel, EFFORT_LADDER, EFFORT_TO_BUDGET, type ReasoningEffort } from '../types/router.js';
import { loadConfig } from '../config/index.js';
import { resolveTierMembers, claimModel, comboRefLookupFromConfig, expandComboRefs, markExactFullIds } from './member-match.js';
import {
  hasAnyAutoTier,
  isAutoTier,
  overlayMembershipRules,
  withResolvedMembershipMode,
} from './tier-membership-mode.js';
import { autoMembersToRules, catalogFactsFromRecords, computeAutoTierMembership, lookupCatalogFacts } from './tier-auto-policy.js';
import { pricingFromCost } from './virtual-meta.js';
import { catalogDisableable } from '../opencode/catalog/reasoning-declaration.js';
import { catalogRepository } from '../opencode/catalog/repository.js';
import {
  getProviderNodeById,
  getProviderModelDefs,
  expandEnvTemplate,
  legacyShapedSlotEntries,
} from '../opencode/user-config.js';
import { getCredentialStore, getCredentialStoreStatus } from '../opencode/credentials/index.js';
import { keyHashPrefix } from '../opencode/credentials/types.js';
import { sanitizeExtraHeaders } from '../utils/http-headers.js';
import { assertAllowedUpstream, UpstreamUrlError } from '../utils/upstream-url-guard.js';
import type { CallCredential, RawCred, ResolvedCredential } from '../opencode/credentials/types.js';
import { WireKind, wireFor, unroutableInfo, baseForWire } from './wire.js';
import { normalizeProtocols, primaryProtocol } from './protocols-field.js';
import { getProviderTakedownStore } from './provider-takedown.js';
import type { WithheldModel, WithheldReasonCode } from './withheld-models.js';
import { getModelServicePlugin, pluginDeclinesCredentials, pluginRunsCredentialless } from '../plugins/host.js';
import { noteQuotaCoverageInputsChanged } from '../quota/coverage-generation.js';
import {
  LOCAL_BASE_SENTINEL,
  LOCAL_PROVIDER_ID,
  LocalDialProvider,
  localModelRegistrations,
} from '../local/local-provider.js';

/**
 * Build the direct execution pool WITHOUT the opencode daemon.
 * Truth sources:
 *   - the OCR provider-defs file's provider nodes (baseURL/headers/npm/model defs)
 *     [provider-defs.ts via user-config.ts]
 *   - the bound CredentialStore (opencode v2 db, the v2
 *     read-only fallback, or the OCR file — whichever the factory bound at boot) [credentials/]
 *   - models.dev catalog (pricing/capabilities/provider+model npm)     [catalogRepository]
 * Wire per model = wireFor(model npm > config npm > provider npm, base hint).
 * OAuth providers are excluded explicitly; token refresh is owned elsewhere.
 */

export interface DirectBootResult {
  /** logical provider name → resolved wire set (one DispatchingProvider per entry) */
  instances: {
    name: string;
    config: ProviderConfig;
    wires: WireKind[];
    wireBases: Partial<Record<WireKind, string>>;
    /**
     * The provider's ordered credentials for per-call
     * selection (active head first). INVARIANT: `credentialChain[0].key ===
     * config.apiKey` — the inline credential is prepended as head when it
     * outranks the store (Decision 1), so the baked default always equals the
     * default credential. RAW KEYS IN MEMORY ONLY: this payload goes to
     * `registry.registerProvider` and nothing else — never serialize it into
     * a console/API surface (masked views keep using `CredentialMeta`).
     */
    credentialChain: CallCredential[];
  }[];
  models: ModelRegistration[];
  /**
   * Reason text is human-readable; reasonCode is machine-readable (present on
   * store-level entries merged from the binding and on provider-level
   * takedowns — `operator_disabled`).
   */
  excluded: { provider: string; model?: string; reason: string; reasonCode?: string }[];
  /**
   * The ids this build KNOWS but deliberately kept out of `models` (a provider
   * takedown, a model the operator disabled, a provider with no credential, a
   * definition that cannot be routed). The registry installs them as the
   * withheld index so the addressing ladder refuses a pinned id loudly instead
   * of falling through to `auto` and serving a different model. Transient
   * exclusions (`db_unreadable`, `bind_failed`, `reconcile_push_failed`) are
   * never listed here — a store read that fails once must not turn every
   * pinned request into a 404.
   */
  withheld: WithheldModel[];
}

/** Machine-readable exclusion code → withheld reason. Unknown or transient
 *  codes return undefined on purpose: an id the gateway cannot attribute with
 *  certainty stays unresolved and keeps the documented `auto` fallback. */
function withheldCodeForReason(reasonCode: string | undefined): WithheldReasonCode | undefined {
  switch (reasonCode) {
    case 'operator_disabled':
      return 'operator_disabled';
    case 'no_credential':
    case 'no_routable_credential':
      return 'no_credential';
    case 'legacy_shaped_node':
      return 'legacy_shaped_node';
    case 'self_loop':
      return 'self_loop';
    case 'non_text_model_type':
    case 'unknown_model_type':
      return 'model_not_routable';
    default:
      // `unroutable_<code>` is the wire axis; everything else (transient store
      // codes, future codes) is left out.
      return reasonCode?.startsWith('unroutable_') ? 'model_not_routable' : undefined;
  }
}

/**
 * The withheld index input, derived from the FINAL `excluded` list (after the
 * store-status merge, which may replace a provider-level entry) plus the
 * side-channel codes recorded at exclusion sites whose entry carries no
 * `reasonCode`. A model universe is the provider's defs node (the same universe
 * the model loop walks); an id that ended up registered is never withheld.
 */
export function withheldModelsFromExcluded(
  excluded: DirectBootResult['excluded'],
  directCodes: ReadonlyMap<string, WithheldReasonCode>,
  catalog: readonly { id: string; models?: readonly { id: string; variants?: unknown }[] }[],
  registeredIds: ReadonlySet<string>,
): WithheldModel[] {
  const out: WithheldModel[] = [];
  const seen = new Set<string>();
  const catalogById = new Map(catalog.map((rec) => [rec.id, rec]));
  const emit = (provider: string, mid: string, reasonCode: WithheldReasonCode, defs: Record<string, unknown>): void => {
    const id = `${provider}/${mid}`;
    if (!mid || registeredIds.has(id) || seen.has(id)) return;
    seen.add(id);
    const def = defs[mid] as { modelID?: unknown; variants?: unknown } | undefined;
    const catModel = catalogById.get(provider)?.models?.find((m) => m.id === mid);
    const rawVariants = def?.variants ?? catModel?.variants;
    const variantIds = Array.isArray(rawVariants)
      ? rawVariants
          .map((v) => (v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string' ? (v as { id: string }).id : ''))
          .filter((v): v is string => v.length > 0)
      : [];
    out.push({
      id,
      provider,
      upstreamModel: def && typeof def.modelID === 'string' && def.modelID ? def.modelID : mid,
      reasonCode,
      ...(variantIds.length > 0 ? { variantIds } : {}),
    });
  };
  for (const entry of excluded) {
    // `bind_failed` and friends carry a wildcard provider — nothing to attribute.
    if (!entry.provider || entry.provider === '*') continue;
    // The side-channel map FIRST, then the reason-code mapping: the map is keyed
    // per exclusion site and already typed as a withheld code, while an entry's
    // `reasonCode` may be a finer diagnostic the mapper deliberately does not
    // enumerate (an UpstreamUrlError variant like `invalid_upstream_scheme`).
    // Reading reasonCode first would SKIP a provider whose URL guard fired — the
    // silent `auto` drift this whole index exists to prevent. Transient codes are
    // never in the map, so a store-level transient still withholds nothing.
    const code =
      directCodes.get(entry.model ?? entry.provider) ??
      (entry.reasonCode ? withheldCodeForReason(entry.reasonCode) : undefined);
    if (!code) continue;
    const defs = (getProviderModelDefs(entry.provider) || {}) as Record<string, unknown>;
    if (entry.model) {
      const prefix = `${entry.provider}/`;
      emit(entry.provider, entry.model.startsWith(prefix) ? entry.model.slice(prefix.length) : entry.model, code, defs);
      continue;
    }
    for (const mid of Object.keys(defs)) emit(entry.provider, mid, code, defs);
  }
  return out;
}

/** Raw key + display identity → the per-call selectable credential (P3 step 1).
 *  `label` stays absent when the operator never named the credential — the
 *  store's machine id is NOT a display name (it used to leak as a UUID).
 *  Exported for the console's hot chain rebuild (`registry.refreshCredentialChain`
 *  callers) — the same mapping the boot pool uses, never a second convention. */
export function toCallCredential(key: string, label?: string, weight?: number): CallCredential {
  return { key, keyHashPrefix: keyHashPrefix(key), ...(label ? { label } : {}), ...(weight !== undefined ? { weight } : {}) };
}

/**
 * Normalize a model def's `variants` array into the gateway's routable form.
 * Only effort-bearing variants are kept — the gateway serves a variant by
 * pinning a reasoning effort, so variants without `settings.reasoningEffort` /
 * `settings.effort` have nothing routable to contribute. Unknown effort
 * values and duplicate ids are dropped; undefined = no variants.
 */
export function routableVariants(raw: unknown): ModelVariant[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: ModelVariant[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const id = typeof (entry as any).id === 'string' ? (entry as any).id.trim() : '';
    if (!id || seen.has(id)) continue;
    const settings =
      (entry as any).settings && typeof (entry as any).settings === 'object' ? (entry as any).settings : {};
    const effortRaw = settings.reasoningEffort ?? settings.effort;
    if (typeof effortRaw !== 'string' || !(EFFORT_LADDER as readonly string[]).includes(effortRaw)) continue;
    seen.add(id);
    out.push({ id, reasoningEffort: effortRaw as ReasoningEffort });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * `catalogDisableable` lives in `catalog/reasoning-declaration.ts` so both
 * `boot-direct` and `virtual-meta` can read the derived on/off fact without a
 * module cycle. Re-exported here because this is where the boot/routing side has
 * always imported it from.
 */
export { catalogDisableable } from '../opencode/catalog/reasoning-declaration.js';

/**
 * Catalog `reasoning_options` → the gateway's effort ladder for
 * `supportedReasoningEfforts`.
 *  - `effort`: intersect values with EFFORT_LADDER — the real tiers
 *    (glm-5.3 only has low/high/max, o3 has no xhigh, so the "boolean expands
 *    into the full ladder" assumption over-declares for this model set). A
 *    `toggle` beside the table means off is its own control, so `none` joins
 *    the table even when the vendor did not spell it as a level;
 *  - `budget_tokens` (no table): the window maps onto the ladder. `min > 0`
 *    with no off-toggle forbids `none` (zero is out of range — Gemini 2.5 Pro,
 *    Anthropic claude's native shape); `min` absent/≤0 allows it; a `toggle`
 *    beside the budget always allows it. `max` drops levels beyond the funded
 *    window. Every rung is a real budget on the native-budget wire, so nothing
 *    is invented — and the capability (`none` plus the levels) is preserved
 *    rather than collapsed to `[]`;
 *  - `toggle` alone: `[]` — on/off with no levels (a bare toggle is the ONE
 *    honest no-level shape, and resolving it to `[]` is what stops the qoder
 *    1210 replay; it is never `undefined`, which would re-expand to a ladder);
 *  - legacy data with no reasoning_options: fall back to the boolean-expanded
 *    ladder (backward compatibility).
 *
 * Shapes that read as "nothing declared" but mean three DIFFERENT things:
 *  - `reasoningOptions === []` (per-source declaration): the vendor publishes
 *    a table-less, toggle-less row — always-on, no control → `[]`, never the
 *    full ladder. Otherwise 971 always-on rows would advertise all seven
 *    levels and every ask would be "downgraded" onto a level the model does
 *    not name (ADR-0035 rule 3a).
 *  - `reasoningOptions === undefined` on a model the def marks reasoning-only:
 *    same honest `[]` when the model is `reasoningDisableable: false` (a
 *    hand-written def, or a plugin that withheld the table deliberately);
 *  - `reasoningOptions === undefined` otherwise: nothing declared → the
 *    documented boolean expansion.
 */
export function effortLadderFor(
  catModel: CatalogModel | undefined,
  isReasoning: boolean
): readonly ReasoningEffort[] | undefined {
  const opts = catModel?.reasoningOptions;
  if (Array.isArray(opts) && opts.length === 0) {
    // Always-on, no level control (models.dev's empty `reasoning_options`) OR a
    // def that deliberately withheld the table on an always-think model. Both
    // are "no explicit level", never the boolean-expanded ladder.
    if (catModel?.reasoningDisableable === false) return [];
    return isReasoning ? [] : undefined;
  }
  if (!Array.isArray(opts)) {
    // Legacy data with no options at all: the boolean expands to the full
    // ladder — minus `none` when the def states the model always thinks.
    return isReasoning ? fullLadder(catModel?.reasoningDisableable) : undefined;
  }
  const disableableForWithholding = catModel?.reasoningDisableable ?? catalogDisableable(catModel);
  const budget = opts.find((o) => o?.type === 'budget_tokens');
  const minBudget = budget && typeof budget.min === 'number' && budget.min > 0 ? budget.min : undefined;
  const maxBudget = budget && typeof budget.max === 'number' ? budget.max : undefined;
  const effortOpt = opts.find((o) => o?.type === 'effort');
  if (effortOpt && Array.isArray(effortOpt.values) && effortOpt.values.length > 0) {
    const allowed = effortOpt.values.filter(
      (v): v is ReasoningEffort => (EFFORT_LADDER as readonly string[]).includes(v)
    );
    if (allowed.length > 0) {
      // A declared `toggle` beside the table means off is a real control; the
      // table simply does not spell it as a level. Restore `none` so a client's
      // explicit off (and the `none` ladder rung) reaches the wire as on/off.
      const withToggleNone =
        opts.some((o) => o?.type === 'toggle') && !allowed.includes('none') ? ['none' as ReasoningEffort, ...allowed] : allowed;
      // A budget window BESIDE the table bounds only what it describes: a rung
      // whose budget estimate OVERFLOWS `max` is one the vendor rejects (e.g.
      // `max` 65536 on a `{max:63999}` relay) → trim. A rung whose estimate sits
      // BELOW `min` is still a legal request (the adapter's `Math.max(floor, …)`
      // raises it; the estimate is an abstraction, not the field value), so it
      // is KEPT. `none` is a DISABLED block the table itself declares, NOT a tiny
      // budget, so a positive `min` never trims a `none` the table spelled — the
      // table is the authority for off on a table+budget row (a budget-only row
      // is judged by `catalogDisableable` instead). Only `max` is a hard bound.
      const trimmed = budget
        ? withToggleNone.filter((e) => e === 'none' || maxBudget === undefined || EFFORT_TO_BUDGET[e] <= maxBudget)
        : withToggleNone;
      return withoutForbiddenNone(trimmed, disableableForWithholding);
    }
  }
  // A declared `toggle` beside an unnamable/absent table is the ONE "on/off,
  // no levels" truth (the bare toggle) — but only when there is NO budget, which
  // is itself a control (handled just below).
  if (!budget) {
    if (opts.some((o) => o?.type === 'toggle')) return [];
    // A declared table with NO usable level is "no explicit level control" —
    // never expanded into a full ladder. `[]` already withholds `none`: the
    // router reads it as "no level to offer", and the wire-side clamp keeps the
    // model's own always-think behaviour (the qoder 1210 replay is the net).
    return [];
  }
  // A budget IS the model's reasoning control (with or without a toggle beside
  // it — Gemini 2.5 Flash / claude-haiku ship `toggle + budget`): the caller
  // sets a token window, so map the window onto the ladder so a level ask
  // becomes a concrete budget on the native-budget wire. The ladder must stay
  // INSIDE the window on BOTH ends:
  //  - `max` drops rungs whose budget estimate exceeds the funded ceiling;
  //  - `min` drops every rung whose budget is BELOW the vendor's floor — except
  //    `none` when a toggle (or a zero-legal `min`) says off exists, because
  //    "off" is a DISABLED block, not a tiny budget. Without this, a `none` ask
  //    on an always-think budget model clamps to `minimal` (512) and sends a
  //    budget the vendor rejects (measured: 135 rows, e.g. claude `min: 1024`).
  // Every surviving rung is a budget the model accepts, so nothing is invented.
  if (!isReasoning) return undefined;
  const hasToggle = opts.some((o) => o?.type === 'toggle');
  const noneAllowed = hasToggle || minBudget === undefined;
  const base = disableableForWithholding === false || !noneAllowed
    ? EFFORT_LADDER.filter((e) => e !== 'none')
    : EFFORT_LADDER;
  const within = base.filter((e) => {
    if (e === 'none') return noneAllowed; // off = disabled block, not a budget
    const b = EFFORT_TO_BUDGET[e];
    if (maxBudget !== undefined && b > maxBudget) return false;
    if (minBudget !== undefined && b < minBudget) return false;
    return true;
  });
  // Never an empty array (the model was SELECTED and must be served at some
  // level — `[]` reads as "no control"). When the window filtered everything,
  // fall back to the rung nearest the window's floor/ceiling.
  if (within.length > 0) return within;
  const preferred = minBudget !== undefined
    ? [...base].filter((e) => e !== 'none').sort((a, b) => EFFORT_TO_BUDGET[a] - EFFORT_TO_BUDGET[b])[0]
    : base[0];
  return [preferred ?? base[0]!];
}

/** The boolean-expanded ladder, honouring an always-think declaration. */
function fullLadder(disableable: boolean | undefined): readonly ReasoningEffort[] {
  return disableable === false ? EFFORT_LADDER.filter((e) => e !== 'none') : EFFORT_LADDER;
}

/** Strip `none` from a declared table when the def says the model always
 *  thinks. A table that empties under the strip stays EMPTY (no level control)
 *  — it must never fall back to a ladder that re-admits the forbidden level. */
function withoutForbiddenNone(
  levels: readonly ReasoningEffort[],
  disableable: boolean | undefined
): readonly ReasoningEffort[] {
  if (disableable !== false) return levels;
  return levels.filter((e) => e !== 'none');
}

/** One shared line for a node the reader refuses to route (Decision 11). */
function retiredShapeReason(paths: string[]): string {
  return `provider def node is a retired shape (${paths.join(', ')}): retired shapes are not routable — use the protocols/settings shape`;
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Normalize a def's `compatibility` blob into the facts the chat adapter
 * consumes. Anything unrecognized is dropped, so a stale/hand-written def can
 * never smuggle an arbitrary field onto the wire. `reasoningField` is trimmed;
 * `suppressReasoningEffort` is the explicit "this upstream rejects the field"
 * switch; `foldMidConversationSystem` is the explicit "this upstream cannot
 * carry an instruction after the first user turn" opt-out.
 */
function normalizeCompatibility(
  raw: unknown
): import('../config/types.js').ModelCompatibility | undefined {
  if (!isPlainObj(raw)) return undefined;
  const out: import('../config/types.js').ModelCompatibility = {};
  if (typeof raw.reasoningField === 'string' && raw.reasoningField.trim()) {
    out.reasoningField = raw.reasoningField.trim();
  }
  if (raw.suppressReasoningEffort === true) out.suppressReasoningEffort = true;
  if (raw.foldMidConversationSystem === true) out.foldMidConversationSystem = true;
  for (const key of ['multimodalToolResult', 'chatFileInput', 'chatAudioInput', 'chatAudioOutput'] as const) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const VALID_INPUT_MODALITIES = new Set(['text', 'image', 'audio', 'video', 'pdf']);
const VALID_OUTPUT_MODALITIES = new Set(['text', 'image', 'audio']);

function normalizeModalities(
  raw: unknown,
  fallbackAttachment?: boolean,
): import('../config/types.js').ModelModalities | undefined {
  const out: import('../config/types.js').ModelModalities = {};
  if (isPlainObj(raw)) {
    if (Array.isArray(raw.input)) {
      const input = raw.input.filter(
        (v): v is import('../plugins/catalog-def.js').ModalityInput =>
          typeof v === 'string' && VALID_INPUT_MODALITIES.has(v),
      );
      if (input.length > 0) out.input = [...new Set(input)];
    }
    if (Array.isArray(raw.output)) {
      const output = raw.output.filter(
        (v): v is import('../plugins/catalog-def.js').ModalityOutput =>
          typeof v === 'string' && VALID_OUTPUT_MODALITIES.has(v),
      );
      if (output.length > 0) out.output = [...new Set(output)];
    }
  }
  if (fallbackAttachment === true) {
    // models.dev `attachment:true` is an image-input claim alongside the
    // textual modality list, not a fallback only when input is missing.
    if (!out.input) out.input = ['text', 'image'];
    else if (!out.input.includes('image')) out.input = [...out.input, 'image'];
  }
  return out.input || out.output ? out : undefined;
}

function withoutImageInput(
  modalities: import('../config/types.js').ModelModalities | undefined
): import('../config/types.js').ModelModalities | undefined {
  if (!modalities?.input?.includes('image')) return modalities;
  const input = modalities.input.filter((value) => value !== 'image');
  const next: import('../config/types.js').ModelModalities = {
    ...modalities,
    ...(input.length > 0 ? { input } : {}),
  };
  if (input.length === 0) delete next.input;
  return next.input || next.output ? next : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export async function buildDirectPool(): Promise<DirectBootResult> {
  const catalog = await catalogRepository.list();
  // credentials come from the BOOT-BOUND CredentialStore, not
  // from auth.json directly. buildDirectPool is the boot/pool-rebuild path,
  // the ONLY sanctioned caller class for the raw `resolveKey`/`resolveKeyChain`
  //; the head key is baked once into instances[].config
  // and the full chain rides on the instance payload (registry-only).
  const store = await getCredentialStore();
  const storeStatus = await getCredentialStoreStatus();
  const instances: DirectBootResult['instances'] = [];
  const models: ModelRegistration[] = [];
  const excluded: DirectBootResult['excluded'] = [];
  // Side-channel withheld codes for exclusion sites whose `excluded` entry has
  // no `reasonCode` (the entry shape is asserted verbatim by tests). Keyed like
  // `excluded`: the provider id for a provider-level exclusion, the full model
  // id for a model-level one. See providers/withheld-models.ts.
  const directCodes = new Map<string, WithheldReasonCode>();

  // Decision 11: a retired-shape node is dropped by the reader (its wire config
  // is unproven — the node parses, but a retired opencode-v1 `options` bag may be
  // ignored, which would point the provider at a silently wrong endpoint), so the
  // drop is reported here rather than leaving the operator to wonder where their
  // provider went.
  const retiredShapes = new Map(legacyShapedSlotEntries().map((e) => [e.id, e.paths]));

  for (const rec of catalog) {
    const takedown = getProviderTakedownStore().get(rec.id);
    if (takedown) {
      excluded.push({
        provider: rec.id,
        reasonCode: 'operator_disabled',
        reason: takedown.reason
          ? `disabled by operator: ${takedown.reason}`
          : 'disabled by operator (console provider takedown)',
      });
      continue;
    }
    const retired = retiredShapes.get(rec.id);
    if (retired) {
      retiredShapes.delete(rec.id);
      excluded.push({ provider: rec.id, reasonCode: 'legacy_shaped_node', reason: retiredShapeReason(retired) });
      continue;
    }
    const def = getProviderNodeById(rec.id);

    // Decision 1 last bullet: inline `{env:VAR}` / `options.apiKey` stay
    // ABOVE the store; the store supplies only the "store segment" the old
    // `auth.key || auth.access` lookup covered.
    const inlineKey = expandEnvTemplate(def?.options?.apiKey);
    // P2-9: a per-provider store read that THROWS (file unreadable mid-loop)
    // must not kill the whole pool rebuild — the affected provider lands as an
    // excluded entry (reasonCode db_unreadable) and the loop continues with the
    // others.
    let resolved: ResolvedCredential | null;
    // the same try-guarded read also fetches the
    // ordered chain (active head first); routable rows only.
    let storeCreds: RawCred[];
    try {
      resolved = store.resolveKey(rec.id);
      storeCreds = store.resolveKeyChain(rec.id);
    } catch (e) {
      excluded.push({
        provider: rec.id,
        reason: `store read failed: ${e instanceof Error ? e.message : String(e)}`,
        reasonCode: 'db_unreadable',
      });
      continue;
    }
    // Bake the default credential (P3 step 1); `resolved?.key` stays the defensive
    // fallback for a store whose chain read came back empty while resolveKey
    // answered — head === baked key is an invariant the registry relies on.
    const pkg = primaryProtocol(normalizeProtocols(def?.protocols));
    const plugin = pkg ? getModelServicePlugin(wireFor(pkg)) : undefined;
    // A plugin that declares only `none` owns login. A stored OCR key is not an account and is not required to route.
    const credentialless = pluginDeclinesCredentials(plugin);
    // `none` among the methods — even beside a key or a web login — says the same
    // login-less state is supported: the plugin's own door carries the provider,
    // so an absent credential must not drop it from the pool.
    const runsWithoutKey = pluginRunsCredentialless(plugin);
    let apiKey = inlineKey || storeCreds[0]?.key || resolved?.key;
    if (credentialless) {
      apiKey = '';
      storeCreds = [];
      resolved = null;
    } else if (!apiKey) {
      if (!runsWithoutKey) {
        // catalog-universe providers without credentials are structural noise —
        // only surface when the user actually defined a config node for them.
        // the credential candidates are the inline def and
        // the BOUND store (auth.json is no longer named here — it is not a sink).
        if (def) excluded.push({ provider: rec.id, reasonCode: 'no_credential', reason: 'no credential (neither inline nor in the credential store)' });
        continue;
      }
      // Two doors and the operator chose the one outside the store: register with
      // no key instead of excluding the provider. A stored key would still be
      // routable (the chain is untouched here), and the plugin answers for the
      // login it owns when there is none.
      apiKey = '';
    }
    // models.dev `api` (canonical) beats the daemon's runtime hint; per-wire
    // mounts can differ (e.g. Zen exposes chat+responses under /zen/v1 while
    // the daemon's effective base is a newer inference mount), and the hint
    // may be stale project-scoped state.
    const baseURL = expandEnvTemplate(def?.options?.baseURL) || rec.api || rec.baseURL;
    if (!baseURL) {
      directCodes.set(rec.id, 'base_url_undetermined');
      excluded.push({ provider: rec.id, reason: 'baseURL undetermined (no config definition and no catalog default api)' });
      continue;
    }
    // The gateway must never route THROUGH itself: a baseURL pointing back at
    // this gateway's own listen endpoint would make every routed request
    // recurse into the gateway again. Checked on the RESOLVED value — an
    // env-templated `{env:SELF_URL}` expands exactly above, so a guard on the
    // raw record would miss it. The criterion is the URL, never the id — a
    // `omnicell-router` def pointing at ANOTHER instance is a legitimate
    // federation upstream. Excluded loudly, never silently (ADR-0005 §2:
    // unroutable is excluded and reported, never a boot abort).
    try {
      assertAllowedUpstream(baseURL, loadConfig().port);
    } catch (err) {
      directCodes.set(rec.id, err instanceof UpstreamUrlError && err.reasonCode === 'self_upstream_refused' ? 'self_loop' : 'invalid_upstream_url');
      if (err instanceof UpstreamUrlError && err.reasonCode === 'self_upstream_refused') {
        excluded.push({
          provider: rec.id,
          reason: `provider baseURL (${baseURL}) points at this gateway — the gateway cannot be its own upstream`,
          reasonCode: 'self_loop',
        });
      } else {
        excluded.push({
          provider: rec.id,
          reason: err instanceof UpstreamUrlError ? err.message : String(err),
          reasonCode: err instanceof UpstreamUrlError ? err.reasonCode : 'invalid_upstream_url',
        });
      }
      continue;
    }

    const defs = getProviderModelDefs(rec.id) || {};
    const catById = new Map(rec.models.map((m) => [m.id, m]));
    // The provider's defs node IS its model universe (connect-time doctrine,
    // ADR-0010): every connected provider owns a node, and the catalog is a
    // SOURCE for that node, never a fallback universe. An empty node means
    // "nothing maintained yet" and must not re-expand to the catalog listing —
    // pull or add models to make them routable. There is no per-model hidden
    // flag: removing a model from routing means removing its definition.
    const modelIds = Object.keys(defs);
    if (modelIds.length === 0) {
      excluded.push({ provider: rec.id, reason: 'no models maintained in the config (pull or add them)' });
      continue;
    }

    const wires = new Set<WireKind>();
    const wireBases = new Map<string, string>();
    for (const mid of modelIds) {
      const d = (defs as any)[mid];
      const catModel = catById.get(mid);
      // Operator takedown, CLIENT-only by contract: the model stays in the
      // console (catalog viewer, /models) but leaves the routing pool, so
      // /v1/models omits it and no client request can be pinned to it.
      // Read from the AGGREGATE so both write paths are honored by this one
      // check (overrides.json wins over a def-level flag).
      if (catModel?.disabled === true) {
        directCodes.set(`${rec.id}/${mid}`, 'model_disabled');
        excluded.push({ provider: rec.id, model: `${rec.id}/${mid}`, reason: 'hidden from the client catalog (disabled)' });
        continue;
      }
      // The routing pool speaks chat/responses/anthropic only —
      // image/audio/video OUTPUT models (qwen-image, TTS, ASR…) belong to tool
      // extension mechanisms and would answer 400 ModelProtocolUnsupported or
      // garbage on any text wire. The catalog `type` is authoritative:
      // `modalities.output` cannot distinguish them (an embedding or ASR row
      // declares `output: ['text']`). An UNKNOWN type is treated as non-text so
      // source drift can never silently enter the text pool.
      const catType = catModel?.type;
      if (!isTextModelType(catType)) {
        const known = (CATALOG_MODEL_TYPES as readonly string[]).includes(catType ?? '');
        excluded.push({
          provider: rec.id,
          model: `${rec.id}/${mid}`,
          reasonCode: known ? 'non_text_model_type' : 'unknown_model_type',
          reason: `non-chat model type '${catType}', not in the text routing pool`,
        });
        continue;
      }
      // Config-defined models without modality data pass through (no evidence
      // they are non-text).
      const outMods = catModel?.modalities?.output;
      if (Array.isArray(outMods) && outMods.length > 0 && !outMods.includes('text')) {
        directCodes.set(`${rec.id}/${mid}`, 'model_not_routable');
        excluded.push({ provider: rec.id, model: `${rec.id}/${mid}`, reason: `non-text output model (modalities.output=${outMods.join('/')}), not in the text routing pool` });
        continue;
      }
      // Ordered dial set (ADR-0033): model override → catalog model → provider
      // def → catalog provider. ONE level fully wins (a declared list is never
      // patched item-by-item across levels); the boot primary is its head, and
      // the per-attempt dialer re-picks from the same list.
      const modelProtocols =
        normalizeProtocols(d?.provider?.protocols).length > 0
          ? normalizeProtocols(d?.provider?.protocols)
          : normalizeProtocols(catModel?.protocols).length > 0
            ? normalizeProtocols(catModel?.protocols)
            : normalizeProtocols(def?.protocols).length > 0
              ? normalizeProtocols(def?.protocols)
              : normalizeProtocols(rec.protocols);
      const npm = modelProtocols.length > 0 ? modelProtocols[0] : undefined;
      const wire = wireFor(npm, baseURL || rec.api);
      if (wire === 'unroutable') {
        const info = unroutableInfo(npm);
        excluded.push({
          provider: rec.id,
          model: `${rec.id}/${mid}`,
          reasonCode: `unroutable_${info.code}`,
          reason: `wire not routable (${info.code}): ${info.npm || 'unknown package'}`,
        });
        continue;
      }
      wires.add(wire);
      wireBases.set(wire, baseForWire(wire, baseURL));

      const isReasoning =
        catModel?.reasoning === true ||
        d?.capabilities?.reasoning === true ||
        (d as any)?.reasoning === true;
      // No pricing fallback: a model whose price is unknown keeps `undefined`
      // (a fabricated number is indistinguishable from a real quote downstream
      // and erases the per-model differences the cost surfaces exist to show).
      // The one cost→pricing rule is shared with the combo envelope; a
      // provider-def cost is the fallback when the aggregate lacks one.
      const pricing = pricingFromCost(catModel?.cost) ?? pricingFromCost((d as any)?.cost);

      // The defs-file model definition may declare an EXPLICIT tier — an operator
      // pin that the member lists can never move (no `autoTier` stamp below).
      // Everything else starts with NO home tier: the member lists are the one
      // membership source, and the loop over `claimModel` at the end of this
      // function assigns the derived home view for every claimed model. Nothing
      // classifies by price, name pattern or capability any more.
      const explicitTier = (v: unknown): TierLevel | undefined =>
        v === 'lite' || v === 'plus' || v === 'pro' || v === 'ultra' ? (v as TierLevel) : undefined;
      const configTier = explicitTier(d?.tier);
      const variants = routableVariants((d as any)?.variants ?? catModel?.variants);
      // Model-default thinking level: override (catalog) wins over the def's
      // `settings.reasoningEffort`; invalid values are dropped defensively.
      const rawDefaultEffort = catModel?.defaultEffort ?? (d?.settings?.reasoningEffort as string | undefined);
      const defaultEffort = (EFFORT_LADDER as readonly string[]).includes(rawDefaultEffort ?? '')
        ? (rawDefaultEffort as ReasoningEffort)
        : undefined;

      // The vendor's on/off fact — read from an explicit plugin/override
      // declaration, else derived from the catalog declaration itself: a
      // `toggle` or a table carrying `none` ⇒ off exists; a table WITHOUT `none`
      // (no toggle, no budget) ⇒ always-think. `budget.min` never decides it —
      // it is a thinking-on floor, not an on/off fact (ADR-0035 §3b). ONE value
      // feeds both the boot ladder and the registration so `none` is withheld
      // at every resolution, not only on the published table (ADR-0035 rule 2).
      const defReasoningDisableable =
        typeof (d as any)?.reasoningDisableable === 'boolean' ? (d as any).reasoningDisableable : undefined;
      const disableable =
        catModel?.reasoningDisableable ?? catalogDisableable(catModel) ?? defReasoningDisableable;

      // Catalog wins; the provider def's own limit is the fallback for
      // definitions outside the aggregated catalog. Both limits are positive
      // finite only — a malformed catalog value must not hide a valid def one.
      const contextWindow =
        positiveNumber(catModel?.limit?.context) ?? positiveNumber((d as any)?.limit?.context);
      const maxOutputTokens =
        positiveNumber(catModel?.limit?.output) ?? positiveNumber((d as any)?.limit?.output);
      const upstreamModel = (d && typeof d === 'object' && d.modelID ? String(d.modelID) : mid);
      const defAttachment = (d as any)?.attachment;
      const defModalities = normalizeModalities((d as any)?.modalities, defAttachment === true);
      // A def-level `attachment:false` is an explicit image-input denial; it
      // suppresses the catalog's attachment-derived image when the def states
      // no input modalities of its own, while preserving other catalog axes.
      const catModalities =
        defAttachment === false && !defModalities?.input
          ? withoutImageInput(normalizeModalities(catModel?.modalities, catModel?.attachment))
          : normalizeModalities(catModel?.modalities, catModel?.attachment);
      const declaredModalities = (() => {
        const input = defModalities?.input ?? catModalities?.input;
        const output = defModalities?.output ?? catModalities?.output;
        if (!input && !output) return undefined;
        return {
          ...(input ? { input } : {}),
          ...(output ? { output } : {}),
        };
      })();
      const defToolCall =
        typeof d?.capabilities?.tools === 'boolean'
          ? d.capabilities.tools
          : typeof (d as any)?.tool_call === 'boolean'
            ? (d as any).tool_call
            : undefined;
      const declaredToolCall = defToolCall ?? catModel?.tool_call;
      const defStructuredOutput =
        typeof d?.capabilities?.structuredOutput === 'boolean'
          ? d.capabilities.structuredOutput
          : typeof (d as any)?.structuredOutput === 'boolean'
            ? (d as any).structuredOutput
            : typeof (d as any)?.structured_output === 'boolean'
              ? (d as any).structured_output
              : undefined;
      const declaredStructuredOutput = defStructuredOutput ?? catModel?.structured_output;
      const compat = normalizeCompatibility(d?.compatibility);
      const effectiveCompat = (() => {
        const speaksGemini = wire === 'google-gemini' || modelProtocols.includes('google-gemini');
        const isGemini3 = /(?:^|\/)gemini-3(?:$|[.-])/i.test(upstreamModel);
        if (speaksGemini && isGemini3 && compat?.multimodalToolResult === undefined) {
          return { ...compat, multimodalToolResult: true };
        }
        return compat;
      })();
      const defReasoningOptions = (d as any)?.reasoningOptions;
      const ladderSource: CatalogModel | undefined = catModel
        ? {
            ...catModel,
            reasoningDisableable: disableable,
            ...(catModel.reasoningOptions === undefined && Array.isArray(defReasoningOptions)
              ? { reasoningOptions: defReasoningOptions }
              : {}),
          }
        : Array.isArray(defReasoningOptions) || defReasoningDisableable !== undefined
          ? ({
              id: mid,
              ...(defReasoningDisableable !== undefined
                ? { reasoningDisableable: defReasoningDisableable }
                : {}),
              ...(Array.isArray(defReasoningOptions)
                ? { reasoningOptions: defReasoningOptions }
                : {}),
            } as CatalogModel)
          : undefined;
      models.push({
        id: `${rec.id}/${mid}`,
        provider: rec.id,
        upstreamModel,
        contextWindow,
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(declaredModalities ? { modalities: declaredModalities } : {}),
        ...(declaredToolCall !== undefined ? { toolCall: declaredToolCall } : {}),
        ...(declaredStructuredOutput !== undefined ? { structuredOutput: declaredStructuredOutput } : {}),
        // Absent for machine-derived models: the claim loop at the end of this
        // function assigns the home tier from the member lists.
        tier: configTier,
        isDefaultInTier: false,
        // Catalog reasoning_options → the real effort tiers (see effortLadderFor).
        // The legacy `supportsReasoningEffort` boolean is intentionally NOT set:
        // `supportedReasoningEfforts` is always resolved here, and the legacy
        // true-branch would resurrect a full-ladder claim for [] (toggle) models.
        supportedReasoningEfforts: effortLadderFor(ladderSource, isReasoning),
        // The vendor's on/off fact rides the registration so EVERY routing
        // resolution (modelSupportsEfforts) withholds `none` for an always-think
        // model — not only the boot ladder above (ADR-0035 rule 2).
        ...(disableable === false ? { reasoningDisableable: false } : {}),
        // Tri-state sampling-parameter capability flag — the provider layer
        // strips params for temperature:false models. The aggregate catalog
        // row usually carries the def value already; the direct def fallback
        // covers a definition outside the catalog.
        temperature:
          catModel?.temperature ??
          (typeof (d as any)?.temperature === 'boolean' ? (d as any).temperature : undefined),
        // Per-model request-shape hooks. The console writes `body` /
        // `compatibility` onto the MODEL def (`bodyToModelDef`), so they must be
        // read HERE, off `d`, to become wire behaviour — reading them off the
        // provider node was the write-only dead-field bug.
        ...(isPlainObj(d?.body) && Object.keys(d.body).length > 0 ? { body: d.body as Record<string, unknown> } : {}),
        ...(effectiveCompat ? { compatibility: effectiveCompat } : {}),
        // Tri-state developer-role capability flag (override-only; default =
        // the openai wire rewrites `developer` → `system`).
        supportsDeveloperRole: catModel?.supportsDeveloperRole,
        supportsPromptCaching: wire === 'anthropic-messages' || (catModel?.cost?.cache_read != null ? true : undefined),
        // Variants become routable sibling ids (`<id>-<variant>`) + `#variant`
        // syntax; the jsonc def is the source (catalog records may mirror it).
        variants,
        // Pinned when the client omits `reasoning_effort` (orchestrator).
        defaultEffort,
        wire,
        // The full ordered dial set the boot primary above heads (ADR-0033).
        ...(modelProtocols.length > 0 ? { protocols: modelProtocols } : {}),
        // Provenance stamp: the registry is allowed to re-project this model's
        // home tier from the member lists at every commit. Only machine-derived
        // models carry it — an explicit `tier` in the defs file keeps it out so
        // member-list edits can never move a hand-configured model.
        ...(configTier ? { configTier } : { autoTier: true as const }),
        ...(pricing ? { pricing } : {}),
      });
    }

    if (wires.size === 0) {
      directCodes.set(rec.id, 'model_not_routable');
      excluded.push({ provider: rec.id, reason: 'every model of this provider is not directly routable' });
      continue;
    }
    // per-call selection chain. One instance per provider
    // even with N credentials: the head is baked as the default, the full
    // ordered chain rides on the payload (registry-only, raw keys in memory).
    // Single-credential providers get a length-1 chain — behavior byte-identical.
    const credentialChain: CallCredential[] = storeCreds.map((c) =>
      toCallCredential(c.key, c.label, c.weight)
    );
    // Defensive fallback consistency: if the chain read was empty but resolveKey
    // supplied the baked key, represent it so head === config.apiKey always holds.
    if (credentialChain.length === 0 && resolved) {
      credentialChain.push(toCallCredential(resolved.key, resolved.credential.label));
    }
    // Inline {env}/options.apiKey outranks the store for the baked default
    // (Decision 1) — it becomes the chain HEAD too, keeping the invariant
    // head === config.apiKey; store credentials stay selectable below it.
    if (inlineKey && !credentialless) credentialChain.unshift(toCallCredential(inlineKey, 'inline'));
    instances.push({
      name: rec.id,
      config: {
        name: rec.id,
        type: 'dispatch',
        baseUrl: baseURL,
        // Boot-baked credential: the active default credential —
        // the same key resolveKey picks when a provider holds exactly one
        // credential. Per-call selection reads the chain below; the baked key
        // remains the no-selector default.
        apiKey,
        headers: sanitizeExtraHeaders(def?.options?.headers),
      },
      wires: [...wires],
      wireBases: Object.fromEntries(wireBases) as Partial<Record<WireKind, string>>,
      credentialChain,
    });
  }

  // A retired node for an id the catalog universe doesn't carry would otherwise be
  // invisible — the config side of the pool is exactly where such providers live.
  for (const [id, paths] of retiredShapes) {
    excluded.push({ provider: id, reasonCode: 'legacy_shaped_node', reason: retiredShapeReason(paths) });
  }

  // ─── store-binding exclusions merge ────────────────
  // Degraded-binding exclusions from the factory (excludedWithReason — the
  // boot hook used to console.log them only) surface in the same excluded[]
  // array, carrying their machine-readable reasonCode. Merge policy:
  //  - 'no_routable_credential' is skipped when the provider loop already
  //    produced a provider-level entry (its OAuth / no-credential reason is
  //    more specific than the overview-derived generic one);
  //  - 'no_routable_credential' is ALSO skipped when the provider ended up with
  //    an instance anyway — an inline `{env:VAR}`/settings key or an imported
  //    credential can make it routable after the binding snapshot was taken, and
  //    reporting "no routable credential" for a provider that is serving traffic
  //    is a false exclusion (the binding's credential overview is store-scoped and
  //    cannot see the config-side credential);
  //  - every other store-level code REPLACES a provider-level loop entry
  //    (stranded-key diagnostics, e.g. "db unreadable, key present in the
  //    auth.json snapshot", explain the absence better than the generic
  //    no-credential line can).
  for (const ex of storeStatus.excluded) {
    const dupIndex = excluded.findIndex((e) => e.provider === ex.provider && !e.model);
    if (ex.reasonCode === 'no_routable_credential' && dupIndex !== -1) continue;
    if (ex.reasonCode === 'no_routable_credential' && instances.some((i) => i.name === ex.provider)) continue;
    if (dupIndex !== -1) excluded.splice(dupIndex, 1);
    excluded.push({ provider: ex.provider, reason: `${ex.reasonCode}: ${ex.detail}`, reasonCode: ex.reasonCode });
  }

  // ─── the core-owned `local` provider (ADR-0044 §1) ───
  // Synthesized here, never written to providers.json: it is not an
  // operator-defined provider (ADR-0010 stays whole), it carries no credential
  // and no endpoint of its own. Its models' endpoints resolve per call from the
  // LIVE run registry, which is why a run start or stop needs no pool rebuild.
  // Riding this builder is what gives local models the same reconciliation,
  // retirement and /v1/models listing as every other model — one refresh path.
  const localModels = localModelRegistrations();
  if (localModels.length > 0) {
    instances.push({
      name: LOCAL_PROVIDER_ID,
      config: {
        name: LOCAL_PROVIDER_ID,
        type: 'openai-chat',
        // A sentinel, not an upstream: nothing is ever dialed at :0.
        baseUrl: LOCAL_BASE_SENTINEL,
        apiKey: '',
      },
      wires: ['openai-chat'],
      wireBases: {},
      credentialChain: [],
    });
    models.push(...localModels);
  }

  // ─── membership: each rung is manual lists OR the auto policy ──
  // DEFAULT_CONFIG.tiers starts every rung in auto over an empty member
  // shell. Auto projects that rung from the live universe and does not
  // write members. Manual keeps `tiers.<t>.members` as the only source.
  // Membership itself is a per-tier projection computed live at every pool
  // build (registry.buildTierPoolEntries) — a model may join several tiers.
  // What is written here is the DERIVED HOME view for single-tier consumers
  // (first claim in tier order lite→plus→pro→ultra: tier, chain priority,
  // list-leader flag, home effortMap).
  const cfgTiers = withResolvedMembershipMode(loadConfig().tiers);
  const registeredIds = new Set(models.map((m) => m.id));
  const registeredLower = new Set(models.map((m) => m.id.toLowerCase()));
  const lookup = comboRefLookupFromConfig(loadConfig().combos, (id) => registeredIds.has(id));
  const catalogFacts = catalogFactsFromRecords(catalog);
  const expanded = expandComboRefs(resolveTierMembers(cfgTiers).tiers, lookup);
  // Hand-written FULL ids pin exactly like combo-expanded members (the console's
  // "full id = exact match" contract): `deepseek/v4-flash` must not claim the
  // longer sibling `deepseek/v4-flash-vision-exp`. Partial patterns stay
  // substring patterns. Auto rules are already exact ids.
  const manualTiers = markExactFullIds(expanded.tiers, (id) => registeredLower.has(id.toLowerCase()));
  const autoTiers = hasAnyAutoTier(cfgTiers)
    ? autoMembersToRules(computeAutoTierMembership(models, (m) => lookupCatalogFacts(catalogFacts, m), cfgTiers.exclude))
    : manualTiers;
  const resolved = {
    dead: expanded.dead.filter((d) => !isAutoTier(cfgTiers, d.tier)),
    tiers: overlayMembershipRules(cfgTiers, manualTiers, autoTiers),
  };
  for (const d of resolved.dead) {
    console.warn(
      `[Boot] Tier '${d.tier}' references combo '${d.ref.slice('combo:'.length)}' that contributes no members ` +
        `(unknown / disabled / shadowed / zero registered models) — check it on the /tiers page.`,
    );
  }
  let claimed = 0;
  for (const m of models) {
    // An explicit defs-file tier is an operator PIN: the member lists may
    // project the model into pools, but they never rewrite its home view.
    // It still POPULATES its tier pool (hand-configured branch), so it counts
    // toward "pools are non-empty" — otherwise an all-pinned deployment would
    // log a false "pools are EMPTY" warning.
    if (m.configTier) {
      claimed++;
      continue;
    }
    const home = claimModel(m.id, resolved.tiers);
    if (home === 'unclassified') {
      m.tier = undefined;
      continue;
    }
    claimed++;
    m.tier = home.tier;
    m.priority = home.index + 1; // home list order (derived view)
    m.isDefaultInTier = home.index === 0; // the home list leader
    if (home.rule.effortMap) m.effortMap = home.rule.effortMap;
  }
  // Warn only when models exist but none is claimed — with zero registered
  // models (no provider credentials yet) the actionable gap is "add models",
  // not "add tier members", and the server already logs the empty registry.
  if (claimed === 0 && models.length > 0) {
    console.warn(
      hasAnyAutoTier(cfgTiers)
        ? '[OCR] Auto tier policy admitted no models — all four routing pools (lite/plus/pro/ultra) are EMPTY and `auto` cannot route. ' +
            'Connect a cloud chat model, or switch an auto rung to manual membership on the console /tiers page. ' +
            'Every other model remains directly callable by full id; nothing was seeded or written.'
        : '[OCR] No model matches any tier member rule — all four routing pools (lite/plus/pro/ultra) are EMPTY and `auto` cannot route. ' +
            'Add members on the console /tiers page (or in config.yaml under `tiers: <tier>: members:`). ' +
            'Every other model remains directly callable by full id; nothing was seeded or written.',
    );
  }

  const withheld = withheldModelsFromExcluded(excluded, directCodes, catalog, registeredIds);

  return { instances, models, excluded, withheld };
}

/**
 * The executor for one direct-pool instance. The `local` provider is the ONE
 * exception to the per-provider DispatchingProvider: its endpoint is per MODEL,
 * so its executor resolves the base at call time instead of baking it
 * (ADR-0044 §1). Boot and every hot rebuild go through this single factory, so
 * the two paths can never construct different executors for the same name.
 */
export function providerForInstance(inst: DirectBootResult['instances'][number]): LLMProvider {
  if (inst.name === LOCAL_PROVIDER_ID) return new LocalDialProvider();
  return new DispatchingProvider(inst.config, inst.wireBases);
}

/**
 * Hot pool rebuild (console provider-def mutations): the runtime twin of the
 * boot path — the SAME builder with the SAME invariants, reconciled into the
 * live registry without a gateway restart. Fail-open at the caller: a rebuild
 * error must never take routing down; the existing registry keeps serving.
 */
/** Serialize rebuilds so two overlapping refreshes cannot interleave registry writes. */
let refreshTail: Promise<void> = Promise.resolve();

export function refreshDirectPool(registry: ProviderRegistry): Promise<DirectBootResult> {
  const run = refreshTail.then(() => refreshDirectPoolNow(registry));
  refreshTail = run.then(() => undefined, () => undefined);
  return run;
}

async function refreshDirectPoolNow(registry: ProviderRegistry): Promise<DirectBootResult> {
  const boot = await buildDirectPool();
  registry.setCatalogFactsFromProviders(await catalogRepository.list());
  registry.applyDirectPool(
    boot.instances.map((inst) => ({
      name: inst.name,
      provider: providerForInstance(inst),
      config: inst.config,
      credentialChain: inst.credentialChain,
    })),
    boot.models,
    boot.withheld
  );
  // Quota coverage resolves provider ids to wires off the defs map (ADR-0009
  // §5), and this rebuild is the commit point for every def mutation — a plan
  // computed before it would keep the previous wire resolution (a provider that
  // just gained a `quotaCheck`-capable plugin would stay uncovered).
  noteQuotaCoverageInputsChanged();
  // Event-drive follow-catalog rewrites off the same seam every pool rebuild
  // already shares (console mutations, catalog auto-pull, config save). Fail-open:
  // a sync scheduling error must never undo a successful pool rebuild.
  try {
    const { requestFollowCatalogSync } = await import('../cli/clients/follow-catalog-sync.js');
    requestFollowCatalogSync({ reason: 'pool' });
  } catch (err) {
    console.warn(
      `[pool] follow-catalog sync schedule failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return boot;
}
