/**
 * Unified provider/model catalog — normalized across sources.
 *
 * Data shapes are aligned 1:1 with the OpenCode / models.dev standard metadata
 * schema (snake_case): models carry `tool_call`, `limit{context,output}`,
 * `cost{input,output,cache_read,cache_write}`, `attachment`, `temperature`,
 * `modalities` — so normalizer output is near-identity and writing definitions
 * into the defs file needs no reshaping. Pricing/cost unit: USD per 1M tokens
 * (models.dev `cost` is already $/1M; OpenRouter is converted at the source).
 */

import type { ReasoningEffort } from '../../types/router.js';

/**
 * The tags a record can carry. Deliberately WITHOUT the retired baseline spellings
 * (`'builtin'`, `'opencode'`): those exist only inside old on-disk payloads and are
 * lifted to `'models-dev'` where a payload is read (`sources/registry.ts`
 * `liftRetiredSourceTags`), so no consumer has to branch on a dead name. The id is also
 * open-ended in practice — a source row the OPERATOR names is stamped verbatim
 * (`repository.ts:875` casts `def.id`), which is why every consumer of this type must
 * treat an unlisted tag as "a user row", never as the baseline.
 */
export type CatalogSourceId =
  | 'models-dev'
  | 'openrouter'
  | 'openai-compatible'
  | 'config'
  | 'mapped'
  | 'service';

export interface CatalogCost {
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
}

export interface CatalogLimit {
  context?: number;
  /** max INPUT tokens (models.dev `limit.input`) — prompt-side cap, distinct from context */
  input?: number;
  output?: number;
}

export interface CatalogModalities {
  input?: string[];
  output?: string[];
}

/** One models.dev `reasoning_options` entry — loose shape, tolerant of upstream schema drift. */
export interface CatalogReasoningOption {
  type: string;
  values?: string[];
  min?: number;
  [k: string]: unknown;
}

/**
 * A model's KIND (what it is FOR) — the single-value enum copied verbatim from
 * the models.dev schema (`ModelTypeV2Values`). OCR names the field `type`, the
 * SAME word models.dev publishes, so there is one vocabulary: the upstream
 * spelling, the stored field, and the console all say `type`.
 *
 * One model has exactly ONE type in models.dev (multi-capability lives in
 * `modalities` / `capabilities`). Admission therefore needs a single value: it
 * answers "is this model's PRIMARY use chat?", which a multi-valued category
 * set cannot express without an ordering convention.
 */
export const CATALOG_MODEL_TYPES = [
  'chat',
  'image',
  'video',
  'embedding',
  'reranking',
  'decision',
  'transcription',
  'speech',
  'realtime',
  'extraction',
  // Non-speech audio generation (music, sound effects); text-to-speech is `speech`.
  'audio',
] as const;
export type CatalogModelType = (typeof CATALOG_MODEL_TYPES)[number];

/** The types that belong in the TEXT routing pool. */
export const TEXT_MODEL_TYPES: ReadonlySet<CatalogModelType> = new Set(['chat']);

/**
 * Is this model type a text-chat model? An ABSENT value is `chat` (the
 * models.dev documented default). Any value NOT in `CATALOG_MODEL_TYPES` — a
 * source drift or a future type — is treated as NON-TEXT, so it can never
 * silently enter the text pool; the caller reports the exclusion.
 */
export function isTextModelType(type: string | undefined): boolean {
  if (type === undefined) return true;
  return TEXT_MODEL_TYPES.has(type as CatalogModelType);
}

export interface CatalogModel {
  id: string;
  name?: string;
  /**
   * Model-level outbound protocol set (ordered). models.dev publishes a
   * singular `model.provider.npm`; ingest translates it to `protocols: [id]`.
   * Beats the provider-level list when present — e.g. opencode(Zen) is
   * `openai-chat` overall, but a model may list `openai-responses`.
   */
  protocols?: string[];
  /** Model-default thinking level (OCR extension — pinned when the client omits `reasoning_effort`). */
  defaultEffort?: ReasoningEffort;
  attachment?: boolean;
  reasoning?: boolean;
  /**
   * OCR extension (ADR-0035): the vendor's on/off fact for a thinking model.
   * `false` = the model ALWAYS thinks — `none` must never enter its effort
   * ladder, even when the def carries no reasoningOptions (the boolean would
   * otherwise expand to the full ladder INCLUDING `none`, and the router
   * would send thinking-off into the vendor's 1210 refusal). `true`/absent =
   * off allowed / not stated. Written by the shared catalog-def mapper.
   */
  reasoningDisableable?: boolean;
  tool_call?: boolean;
  temperature?: boolean;
  /**
   * models.dev `type` — the model's single PRIMARY use (the `CatalogModelType`
   * enum). Absent = `chat`, the documented default. Read through
   * `isTextModelType()`; a value outside the enum is source drift and is
   * treated as non-text.
   */
  type?: string;
  /**
   * Override-only capability flag (no catalog source publishes role support):
   * `supportsDeveloperRole` — see ModelRegistration for the semantics. Kept
   * for config forward-compatibility; currently inert because the IR -> Chat
   * projection folds all developer blocks into one `system` message.
   */
  supportsDeveloperRole?: boolean;
  /**
   * Hidden from CLIENT-facing catalogs — kept in the aggregate (the console
   * catalog viewer and /models still list it) but excluded from the boot-direct
   * routing pool, so `/v1/models` omits it and nothing can be pinned to it.
   * Written by the overrides layer (`OverrideEntry.disabled`) and, for
   * hand-written configs, carried over from a def-level `disabled` flag.
   */
  disabled?: boolean;
  /**
   * models.dev `reasoning_options` — the model's real reasoning-tier declaration,
   * kept verbatim (the shape varies per vendor): `{type:'effort', values:[...]}`
   * = exact tier table / `{type:'budget_tokens', min, max}` = a reasoning-token
   * WINDOW (the window maps onto the ladder; `min`/`max` bound it, they do not
   * declare tiers) / `{type:'toggle'}` = on/off only. An EMPTY array is itself a
   * declaration ("reasoning, but no caller-visible level control"), distinct
   * from `undefined` ("nothing stated"). boot-direct derives
   * supportedReasoningEfforts from this instead of assuming "boolean expands
   * into the full ladder"; see ADR-0035 §3a–3e.
   */
  reasoningOptions?: CatalogReasoningOption[];
  /**
   * Named thinking-level variants (def shape `{id, settings{reasoningEffort}}`,
   * routable as sibling `<id>-<variant>` ids and via `#variant` syntax).
   * Sourced values never carry it; overrides.json materializes it.
   */
  variants?: { id: string; settings?: { reasoningEffort?: string } }[];
  /** interleaved thinking output field (models.dev `interleaved.field`, e.g. 'reasoning_content') */
  interleaved?: { field?: string };
  /** structured/JSON output support (models.dev `structured_output`) */
  structured_output?: boolean;
  /** model lifecycle: 'deprecated' | 'beta' | 'alpha' (models.dev `status`) */
  status?: string;
  // ── passthrough display metadata (non-routing; kept verbatim for UI/future consumers) ──
  description?: string;
  family?: string;
  release_date?: string;
  last_updated?: string;
  open_weights?: boolean;
  knowledge?: string;
  canonical_model_id?: string;
  /** models.dev `experimental` blob (e.g. { modes: { fast: { cost, provider } } }) — verbatim */
  experimental?: Record<string, unknown>;
  modalities?: CatalogModalities;
  cost?: CatalogCost;
  limit?: CatalogLimit;
  source: CatalogSourceId;
}

export interface CatalogProviderRecord {
  id: string;
  name?: string;
  /** models.dev logo asset (svg); frontend falls back to an initial-letter avatar on error */
  logo?: string;
  /** Outbound protocol set. models.dev `npm` is translated at ingest. */
  protocols?: string[];
  /** default API base from the catalog */
  api?: string;
  /** effective base URL override (defs-file definition wins, then live service) */
  baseURL?: string;
  doc?: string;
  env?: string[];
  /** DYNAMIC custom tag — derived from builtin-catalog coverage at aggregation time, never stored (repository.ts step 5). */
  custom: boolean;
  /** has a usable credential (auth.json entry or inline key) */
  connected: boolean;
  sources: CatalogSourceId[];
  models: CatalogModel[];
}

export interface CatalogSourceState<T> {
  fetchedAt: number;
  data: T;
}
