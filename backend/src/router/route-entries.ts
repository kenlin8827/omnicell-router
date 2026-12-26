import path from 'node:path';
import crypto from 'node:crypto';
import { CRITERIA_PROFILES, TierLevel, ReasoningEffort, type CriteriaProfile } from '../types/router.js';
import { DEFAULT_ROUTE_ENTRIES_MAX } from '../config/defaults.js';
import { RouteEntriesConfig } from '../config/types.js';
import { getEnvPaths } from '../config/env.js';
import { loadConfig } from '../config/index.js';
import { JsonStore } from '../kv/json-store.js';

/**
 * RouteEntry experience table — persistent routing memory. One entry per
 * NORMALIZED user prompt (sha256 prefix of the whitespace-collapsed text):
 * the tier (and optional effort) that served
 * it well, where it was seen, and how the knowledge was earned. A row earned
 * by the routing judge belongs to the criteria variant that earned it — it is
 * stored under (promptHash, variant) and served only while a request resolves
 * to that variant (ADR-0001 §4a), so a work-profile change never replays a
 * judgment made under another ladder. A `human` row carries no variant and
 * applies to every one of them.
 *
 * Write whitelist (ADR-0011) — exactly two producers, nothing else:
 *   - 'judge_confident': a routing judge decision at/above the confidence bar,
 *     recorded after the turn actually served (the served tier is the truth,
 *     except when the SESSION ratchet rewrote it — that is session evidence,
 *     not this prompt's evidence, and is never persisted).
 *   - 'human'       : a console edit. confidence 1.0, and it can NEVER be
 *     overwritten by the automatic producer (operator intent outranks
 *     observed evidence; delete the row instead).
 * `@ocr-*` directives never write back: a manual override is a decision, not
 * statistical experience.
 *
 * Storage: <envRoot>/data/route-entries.json, whole-file JSON through the
 * shared L1 document store (ADR-0061) with a debounced save (2s) — atomic
 * temp+rename, so a crash mid-write can no longer tear the table. The table is
 * bounded (maxEntries LRU by updatedAt), so a full rewrite stays cheap. Crash
 * window loses at most the debounce window of increments; every persisted byte
 * stays consistent.
 *
 * Privacy: the snippet (first 200 chars of the prompt, display/edit aid only)
 * rides `routeEntries.snippetEnabled` (default ON — same default-visible +
 * explicit-opt-out stance as session attachOrigin; the flag turns OFF new
 * snippets without deleting stored ones).
 */

export type RouteEntrySource = 'judge_confident' | 'human';

export interface RouteEntry {
  /** sha256 hex prefix of the normalized prompt (see promptHashOf). */
  promptHash: string;
  tier: TierLevel;
  /** Optional reasoning-effort the entry carries (part of the experience). */
  effort?: ReasoningEffort;
  source: RouteEntrySource;
  /** Decision confidence, or 1.0 for human rows. */
  confidence: number;
  /** Last-touched session ids, most recent first, capped at 20 (LRU bubble). */
  sessions: string[];
  hitCount: number;
  createdAt: number;
  /** Bumped on hit and on write — drives LRU eviction. */
  updatedAt: number;
  /** First 200 chars of the prompt (console display/edit aid; optional). */
  snippet?: string;
  /**
   * The criteria variant this LEARNED row belongs to (ADR-0001 §4a) — part of
   * the row's identity (storage key `promptHash#criteriaProfile`), not a note:
   * the lookup serves the row only while the request resolves to this variant.
   * Always present on a learned row (a row written before the field existed is
   * a `balanced` row — that was the only ladder then); never present on a
   * `human` row (operator intent applies to every variant).
   */
  criteriaProfile?: CriteriaProfile;
  /**
   * A learned row earned BEFORE criteria variants existed. It is stored as a
   * `balanced` row (that was the only ladder then) but, unlike a row a judge
   * earned under `balanced` on purpose, it is not a judgment about the neutral
   * ladder — it predates the question. So it still serves a request that
   * resolves to another variant, as a weaker prior, instead of silently
   * vanishing on upgrade. Cleared the moment a producer rewrites the row.
   */
  legacyVariant?: boolean;
}

export interface RouteEntryUpsert {
  promptHash: string;
  tier: TierLevel;
  effort?: ReasoningEffort;
  source: RouteEntrySource;
  confidence: number;
  snippet?: string;
  /** The criteria variant a LEARNED write belongs to (defaults to `balanced`);
   *  ignored for a `human` write, which carries none. */
  criteriaProfile?: CriteriaProfile;
}

const SESSIONS_CAP = 20;
const SAVE_DEBOUNCE_MS = 2_000;
/** routing judge decisions at/above this confidence earn an entry (frozen design). */
export const JUDGE_CONFIDENT_THRESHOLD = 0.85;

/** Collapse whitespace and trim: the normalization behind promptHashOf. */
export function normalizePrompt(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Stable prompt identity for the experience table:
 * sha256 of the whitespace-collapsed prompt, hex-prefixed to 16 chars
 * (64 bits — collision-negligible at the table's cap, half the storage).
 * Multimodal content joins its text parts first (same rule as the trace's
 * userPromptSummary).
 */
export function promptHashOf(userText: string): string {
  return crypto.createHash('sha256').update(normalizePrompt(userText), 'utf8').digest('hex').slice(0, 16);
}

/** Storage key of a learned row: one row per (prompt, criteria variant). A
 *  human row lives at the plain promptHash and outranks every variant of it.
 *  `#` cannot appear in a 16-hex hash, so the two key shapes never collide. */
function entryKeyOf(promptHash: string, criteriaProfile: CriteriaProfile): string {
  return `${promptHash}#${criteriaProfile}`;
}

/** Read-side guard for a stored variant value. */
function asCriteriaProfile(value: unknown): CriteriaProfile | undefined {
  return typeof value === 'string' && (CRITERIA_PROFILES as readonly string[]).includes(value)
    ? (value as CriteriaProfile)
    : undefined;
}

interface RouteEntriesFile {
  version: 2;
  entries: Record<string, RouteEntry>;
}

/* ─── Live config gate (decision-capture pattern: console hot-apply) ─────── */

let liveConfig: RouteEntriesConfig | null = null;

/** Seed from disk config until a console save hot-applies a fresher node. */
export function applyRouteEntriesConfig(cfg?: RouteEntriesConfig): RouteEntriesConfig {
  liveConfig = { ...loadConfig().routeEntries, ...cfg };
  return liveConfig;
}

function gate(): RouteEntriesConfig {
  return liveConfig ?? applyRouteEntriesConfig();
}

/** Current gate snapshot (orchestrator + routes read through this). */
export function routeEntriesGate(): RouteEntriesConfig {
  return gate();
}

/* ─── Store ──────────────────────────────────────────────────────────────── */

export class RouteEntryStore {
  private entries = new Map<string, RouteEntry>();
  private filePath: string;
  private loaded = false;
  private readonly doc: JsonStore;

  constructor(filePath?: string) {
    this.filePath = filePath ?? path.join(getEnvPaths().dataDir, 'route-entries.json');
    this.doc = new JsonStore({
      filePath: this.filePath,
      debounceMs: SAVE_DEBOUNCE_MS,
      logTag: '[RouteEntries]',
    });
  }

  /** Load once from disk (absent/corrupt file = empty table, never a throw). */
  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    const outcome = this.doc.load((parsed) => {
      const file = parsed as Partial<RouteEntriesFile> | null | undefined;
      if (typeof file !== 'object' || file === null) return null;
      if (!file.entries || typeof file.entries !== 'object') return null;
      return file as RouteEntriesFile;
    });
    if (outcome.status !== 'ok') return;
    for (const [key, e] of Object.entries(outcome.value.entries ?? {})) {
      if (!e || typeof e.promptHash !== 'string' || !e.tier) continue;
      // Migration: the retired 'correction' producer (automatic retry
      // escalation) left learned rows behind, and the pre-rename automatic
      // source was spelled 'l2_confident'. Both are ordinary learned routes
      // now, so fold them into 'judge_confident' instead of rendering an
      // unknown source label on the console.
      const source: string = e.source;
      if (source === 'correction' || source === 'l2_confident') e.source = 'judge_confident';
      if (e.source === 'human') {
        // Operator intent applies to every criteria variant: the row lives at
        // the plain promptHash and carries no variant, and it REPLACES that
        // prompt's learned rows (they could never be hit again — keeping them
        // would only leave phantoms in the console).
        delete e.criteriaProfile;
        delete e.legacyVariant;
        for (const [other, row] of [...this.entries]) {
          if (row.promptHash === e.promptHash && other !== e.promptHash) this.entries.delete(other);
        }
        const prev = this.entries.get(e.promptHash);
        if (!prev || (e.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) this.entries.set(e.promptHash, e);
        continue;
      }
      // Learned rows are variant-scoped (ADR-0001 §4a). The variant comes from
      // the row, else from a `promptHash#variant` key suffix; a row written
      // before the field existed was earned under the only ladder that existed
      // then — today's `balanced`. An unknown value degrades to `balanced`.
      const suffix = key.includes('#') ? asCriteriaProfile(key.slice(key.indexOf('#') + 1)) : undefined;
      const explicitVariant = asCriteriaProfile(e.criteriaProfile);
      const criteriaProfile = explicitVariant ?? suffix ?? 'balanced';
      // A row that names NEITHER a variant nor a `#variant` key predates the
      // variants: it is not a `balanced` judgment, it is a pre-variant one, and
      // it keeps serving every variant until a producer rewrites it. Preserve
      // the marker across save+reload (after the first v2 write, the key gains
      // `#balanced` and `criteriaProfile` becomes `"balanced"`).
      const hasExplicitVariant = explicitVariant !== undefined || suffix !== undefined;
      const legacy = !hasExplicitVariant || (e.legacyVariant === true && criteriaProfile === 'balanced');
      e.criteriaProfile = criteriaProfile;
      if (legacy) e.legacyVariant = true;
      else delete e.legacyVariant;
      const variantKey = entryKeyOf(e.promptHash, criteriaProfile);
      const prev = this.entries.get(variantKey);
      if (!prev || (e.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) this.entries.set(variantKey, e);
    }
    // Invariant (the same one `upsert` keeps): a prompt with a human row has no
    // learned rows. Object order is not guaranteed, so enforce it once every
    // row is in — otherwise a learned row listed AFTER its human row would
    // survive as a phantom the console offers for edit but that can never hit.
    for (const [key, row] of [...this.entries]) {
      if (key !== row.promptHash && this.entries.get(row.promptHash)?.source === 'human') this.entries.delete(key);
    }
  }

  private buildFile(): RouteEntriesFile {
    return { version: 2, entries: Object.fromEntries(this.entries) };
  }

  private scheduleSave(): void {
    this.doc.requestSave(() => this.buildFile());
  }

  /** Flush immediately (also the test seam). */
  public saveNow(): void {
    this.doc.cancelPending();
    this.doc.write(this.buildFile());
  }

  /**
   * Pure lookup WITHOUT side effects (tests / console). A human row (plain
   * key) is returned first because it outranks every variant; with an explicit
   * `criteriaProfile` the learned row of that variant is the target, without
   * one the balanced row — else the prompt's most recently updated learned row.
   */
  public peek(promptHash: string, criteriaProfile?: CriteriaProfile): RouteEntry | undefined {
    this.ensureLoaded();
    const human = this.entries.get(promptHash);
    if (human) return human;
    if (criteriaProfile) return this.entries.get(entryKeyOf(promptHash, criteriaProfile));
    const balanced = this.entries.get(entryKeyOf(promptHash, 'balanced'));
    if (balanced) return balanced;
    let newest: RouteEntry | undefined;
    for (const e of this.entries.values()) {
      if (e.promptHash === promptHash && (!newest || e.updatedAt > newest.updatedAt)) newest = e;
    }
    return newest;
  }

  /**
   * Experience hit: returns the entry and registers the touch — hitCount++
   * and the session id LRU-bubbled into `sessions` (cap 20). Lookup and
   * creation both register; that is the 1:m session↔entry bookkeeping.
   *
   * A human row answers every variant (operator intent outranks the ladders);
   * otherwise only the LEARNED row of `criteriaProfile` — the variant this
   * request resolved — may hit. A row of another variant is a miss on purpose:
   * a judgment made under a different ladder is not a prior for this one. The
   * one exception is a row earned BEFORE the variants existed (`legacyVariant`):
   * it predates the question, so it still answers as a weaker prior instead of
   * silently vanishing on upgrade.
   */
  public hit(promptHash: string, sessionId?: string, criteriaProfile: CriteriaProfile = 'balanced'): RouteEntry | undefined {
    this.ensureLoaded();
    const entry = this.entries.get(promptHash)
      ?? this.entries.get(entryKeyOf(promptHash, criteriaProfile))
      ?? (criteriaProfile === 'balanced' ? undefined : this.preVariantRow(promptHash));
    if (!entry) return undefined;
    entry.hitCount += 1;
    entry.updatedAt = Date.now();
    if (sessionId) {
      entry.sessions = [sessionId, ...entry.sessions.filter((s) => s !== sessionId)].slice(0, SESSIONS_CAP);
    }
    this.scheduleSave();
    return entry;
  }

  /** The prompt's pre-variant learned row, if it still exists. */
  private preVariantRow(promptHash: string): RouteEntry | undefined {
    const balanced = this.entries.get(entryKeyOf(promptHash, 'balanced'));
    return balanced?.legacyVariant ? balanced : undefined;
  }

  /**
   * Whitelisted write (ADR-0011 §2). Priority: human > judge_confident — a
   * human row lives at the plain promptHash, answers every criteria variant
   * and is immutable to the automatic producer (delete it explicitly instead);
   * a learned row lives at `promptHash#criteriaProfile` (default `balanced`).
   * A learned write never creates a row while a human row exists for the
   * prompt: it could never be served. Creation registers the originating
   * session too.
   */
  public upsert(input: RouteEntryUpsert, sessionId?: string): RouteEntry {
    this.ensureLoaded();
    const now = Date.now();
    const existingHuman =
      this.entries.get(input.promptHash)?.source === 'human' ? this.entries.get(input.promptHash) : undefined;
    // Snippet: first write wins; the flag gates NEW snippets only.
    const snippetOf = (prev?: RouteEntry): string | undefined =>
      prev?.snippet ?? (gate().snippetEnabled === false ? undefined : input.snippet);

    if (input.source === 'human') {
      // Operator intent outranks every ladder: one human row per prompt, and it
      // replaces that prompt's learned rows (which could never be hit again —
      // keeping them would only leave phantoms in the console).
      const prior = existingHuman ?? this.peek(input.promptHash);
      for (const [key, e] of [...this.entries]) {
        if (e.promptHash === input.promptHash && key !== input.promptHash) this.entries.delete(key);
      }
      const entry: RouteEntry = existingHuman
        ? {
            ...existingHuman,
            tier: input.tier,
            effort: input.effort,
            source: 'human',
            confidence: 1.0,
            snippet: snippetOf(existingHuman),
            updatedAt: now,
          }
        : {
            // A prompt promoted from learned rows keeps their history (hits,
            // sessions, first-seen) instead of restarting from zero — the two
            // human write paths must not disagree about what a human row inherits.
            promptHash: input.promptHash,
            tier: input.tier,
            effort: input.effort,
            source: 'human',
            confidence: 1.0,
            sessions: prior?.sessions ?? (sessionId ? [sessionId] : []),
            hitCount: prior?.hitCount ?? 0,
            createdAt: prior?.createdAt ?? now,
            updatedAt: now,
            snippet: snippetOf(prior),
          };
      delete entry.criteriaProfile;
      delete entry.legacyVariant;
      if (sessionId) {
        entry.sessions = [sessionId, ...entry.sessions.filter((s) => s !== sessionId)].slice(0, SESSIONS_CAP);
      }
      this.entries.set(input.promptHash, entry);
      this.evictToCap();
      this.scheduleSave();
      return entry;
    }

    if (existingHuman) return existingHuman; // operator intent is immune to automatic rewrites
    // A learned row belongs to the variant the judge read: the same
    // (prompt, variant) refines in place, another variant gets its own row and
    // both coexist (an install on `auto` resolves variants per request).
    const criteriaProfile = input.criteriaProfile ?? 'balanced';
    const key = entryKeyOf(input.promptHash, criteriaProfile);
    const existing = this.entries.get(key);
    const entry: RouteEntry = existing
      ? {
          ...existing,
          tier: input.tier,
          effort: input.effort,
          source: input.source,
          confidence: input.confidence,
          criteriaProfile,
          snippet: snippetOf(existing),
          updatedAt: now,
        }
      : {
          promptHash: input.promptHash,
          tier: input.tier,
          effort: input.effort,
          source: input.source,
          confidence: input.confidence,
          criteriaProfile,
          sessions: sessionId ? [sessionId] : [],
          hitCount: 0,
          createdAt: now,
          updatedAt: now,
          snippet: snippetOf(),
        };
    if (sessionId && existing) {
      entry.sessions = [sessionId, ...entry.sessions.filter((s) => s !== sessionId)].slice(0, SESSIONS_CAP);
    }
    // A producer rewrote the row under a variant on purpose: it is no longer a
    // pre-variant row, so it stops answering other variants.
    delete entry.legacyVariant;
    this.entries.set(key, entry);
    this.evictToCap();
    this.scheduleSave();
    return entry;
  }

  /**
   * Console edit — always lands as an immutable human row (confidence 1.0).
   * `criteriaProfile` addresses a learned row by its variant; without one the
   * edit targets an existing human row, else the balanced row, else the
   * prompt's most recently updated learned row. The human row replaces every
   * learned row of the prompt (it answers all variants) and carries no variant
   * of its own.
   */
  public humanEdit(
    promptHash: string,
    tier: TierLevel,
    effort?: ReasoningEffort,
    sessionId?: string,
    criteriaProfile?: CriteriaProfile,
  ): RouteEntry | undefined {
    this.ensureLoaded();
    const human = this.entries.get(promptHash)?.source === 'human' ? this.entries.get(promptHash) : undefined;
    const target = criteriaProfile
      ? (this.entries.get(entryKeyOf(promptHash, criteriaProfile)) ?? human)
      : (human ?? this.peek(promptHash));
    if (!target) return undefined;
    const now = Date.now();
    for (const [key, e] of [...this.entries]) {
      if (e.promptHash === promptHash) this.entries.delete(key);
    }
    const entry: RouteEntry = {
      ...target,
      promptHash,
      tier,
      effort,
      source: 'human',
      confidence: 1.0,
      updatedAt: now,
    };
    delete entry.criteriaProfile;
    delete entry.legacyVariant;
    if (sessionId) {
      entry.sessions = [sessionId, ...entry.sessions.filter((s) => s !== sessionId)].slice(0, SESSIONS_CAP);
    }
    this.entries.set(promptHash, entry);
    this.scheduleSave();
    return entry;
  }

  /**
   * Delete. With `criteriaProfile` the target is that variant's learned row;
   * without one it removes the prompt's human row and any learned rows of the
   * prompt (a prompt with a human row has no learned rows left — the human row
   * replaced them).
   */
  public remove(promptHash: string, criteriaProfile?: CriteriaProfile): boolean {
    this.ensureLoaded();
    let removed = false;
    if (criteriaProfile) {
      removed = this.entries.delete(entryKeyOf(promptHash, criteriaProfile));
    } else {
      for (const [key, e] of [...this.entries]) {
        if (key === promptHash || e.promptHash === promptHash) {
          removed = this.entries.delete(key) || removed;
        }
      }
    }
    if (removed) this.scheduleSave();
    return removed;
  }

  /** Console bulk clear: wipe every learned row in one operator action (human rows included). */
  public clearAll(): number {
    this.ensureLoaded();
    const count = this.entries.size;
    this.entries.clear();
    if (count > 0) this.scheduleSave();
    return count;
  }

  /**
   * LRU eviction: drop lowest-updatedAt rows until within the cap. HUMAN rows
   * are exempt — operator intent outranks capacity pressure (ADR-0011 §2);
   * delete them explicitly instead. If every row is human the table may sit
   * above the cap until the operator prunes it — accepted trade-off.
   */
  private evictToCap(): void {
    const cap = gate().maxEntries ?? DEFAULT_ROUTE_ENTRIES_MAX;
    if (this.entries.size <= cap) return;
    const byAge = [...this.entries.entries()]
      .filter(([, e]) => e.source !== 'human')
      .sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    for (const [key] of byAge) {
      if (this.entries.size <= cap) break;
      this.entries.delete(key);
    }
  }

  /** Console listing: text filter (snippet / hash / variant / tier / session ids) + sort key — all DESC with updatedAt tiebreak. */
  public list(opts?: { limit?: number; offset?: number; q?: string; sort?: 'updatedAt' | 'hitCount' | 'sessionCount' }): { rows: RouteEntry[]; total: number } {
    this.ensureLoaded();
    const sort = opts?.sort ?? 'updatedAt';
    const score = (e: RouteEntry): number => (sort === 'sessionCount' ? e.sessions.length : e[sort]);
    let all = [...this.entries.values()].sort((a, b) => score(b) - score(a) || b.updatedAt - a.updatedAt);
    const q = opts?.q?.trim().toLowerCase();
    if (q) {
      all = all.filter(
        (e) =>
          (e.snippet ?? '').toLowerCase().includes(q) ||
          e.promptHash.includes(q) ||
          (e.criteriaProfile ?? '').toLowerCase().includes(q) ||
          e.tier.includes(q) ||
          e.sessions.some((s) => s.toLowerCase().includes(q))
      );
    }
    const total = all.length;
    const offset = opts?.offset ?? 0;
    const limit = opts?.limit ?? 100;
    return { rows: all.slice(offset, offset + limit), total };
  }

  /** Test seam: drop in-memory state + pending timer. */
  public resetForTests(): void {
    this.doc.cancelPending();
    this.entries.clear();
    this.loaded = false;
  }
}

let store: RouteEntryStore | null = null;

/** Process-wide store (binds to the ACTIVE environment's data dir at first use). */
export function getRouteEntryStore(): RouteEntryStore {
  if (!store) store = new RouteEntryStore();
  return store;
}

/** Test seam: swap the singleton for an isolated instance. */
export function setRouteEntryStoreForTests(s: RouteEntryStore | null): void {
  store = s;
}
