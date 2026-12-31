/**
 * Seed the DEV environment with a full-matrix rate-limit dataset so the
 * console Rate-limit page (/admin/rate-limit) exercises every branch:
 *
 *  - Seed-owned config constraints (replaced idempotently on every run):
 *      · apiKey `key-seed-matrix` (disabled, name "Seed - Matrix"): all 7 windows
 *        (500ms, 1s, 30s, 1m, 5m, 1h, 1d) × all 3 countables (requests, tokens,
 *        costUsd) — 21 constraints, the live-window full matrix.
 *      · apiKey `key-seed-empty` (disabled, name "Seed - Empty"): 3 constraints
 *        seeded with zero usage (30s/requests, 1m/tokens, 1d/costUsd).
 *      · credentials overlay provider `seed-demo` (2 synthetic credentials:
 *        deed0001beef, feed0002cafe) covering outbound windows/countables.
 *    Disabled keys cannot authenticate; the limiter still compiles their rules
 *    (the console lists them) and the auth view still projects their names.
 *
 *  - Event ledger (~44 rows, ids seed-rl-001…):
 *      · rule matrix: every window × countable with trigger-time limit/used
 *      · every kind (denied, grace-admitted, skipped, forced, shaped), both
 *        directions, inbound apiKeys (configured keys, seed keys, anonymous raw
 *        id) and outbound credentials (live credential chain, synthetic prefix,
 *        credential×model subjects)
 *      · every noteCode (grace-wait, grace-exhausted, keep-bound,
 *        last-candidate, spread, failover), one raw-note row without a code,
 *        one row with no note
 *      · throttle rules (`upstream-throttle`) rendering used/limit as "—"
 *      · rows without limit/used (legacy mirrored rows) rendering "—"
 *      · coalesced repeats (count up to 12) and all time-range buckets
 *        (≤5m, 5m–1h, 1h–24h, 24h–7d, >7d)
 *
 *  - Window checkpoints: every constraint resolved from the effective env
 *    config (real + seed) gets a live snapshot row with deterministic usage
 *    (at-cap / high / mid; configured keys stay below cap). Window timestamps
 *    sit 5 minutes ahead of now so the boot-time rebase lands every row's
 *    newest entry on boot-now; sub-second/1s rows still decay right after
 *    boot (live engine — that is the point). Start the dev stack within 5
 *    minutes of seeding so the rebase keeps all seeded windows populated.
 *
 * Live credentials are read from the OCR CredentialStore (masked metadata only)
 * so labeled/unlabeled real credentials in this environment carry their real
 * chain rows without hard-coding operator ids or prefixes.
 *
 * Usage:  bun --no-env-file scripts/seed-dev-ratelimit.ts
 * Runs only against a sandbox environment (it rewrites the active env config and
 * deletes every rate-limit window row); OCR_SEED_FORCE=1 overrides the refusal.
 * The dev gateway must be STOPPED while this runs (boot replays windows and the
 * event ring from SQLite; a running gateway's checkpoint would overwrite the
 * seeded window rows). Start the dev stack afterwards.
 * Idempotent: previous seed-owned config entries, seed-rl-* events and all
 * window rows are purged first.
 */
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { parse, stringify } from 'yaml';
import { getEnvPaths, listEnvs } from '../backend/src/config/env.js';
import { getRawConfig, loadConfig, saveRawConfig } from '../backend/src/config/index.js';
import {
  apiKeySubject,
  compileRules,
  credentialModelSubject,
  credentialSubject,
  type Countable,
} from '../backend/src/ratelimit/rate-limiter.js';
import {
  openRateLimitEventStore,
  type RateLimitEvent,
  type RateLimitEventDirection,
  type RateLimitEventKind,
  type RateLimitNoteCode,
} from '../backend/src/ratelimit/event-log.js';
import { openRateLimitWindowStore } from '../backend/src/ratelimit/window-store.js';
import { getCredentialStore } from '../backend/src/opencode/credentials/index.js';
import { EVENT_RING_CAPACITY } from '../backend/src/utils/event-ring.js';

const S = 1_000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const WINDOWS = ['500ms', '1s', '30s', '1m', '5m', '1h', '1d'] as const;
type WindowKey = (typeof WINDOWS)[number];
const COUNTABLES = ['requests', 'tokens', 'costUsd'] as const;

/** Per-window caps used by the seed matrix (also the trigger-time limits on the matrix events). */
const LIMIT_TABLE: Record<WindowKey, Record<Countable, number>> = {
  '500ms': { requests: 20, tokens: 2_000, costUsd: 0.05 },
  '1s': { requests: 40, tokens: 4_000, costUsd: 0.1 },
  '30s': { requests: 200, tokens: 20_000, costUsd: 0.5 },
  '1m': { requests: 600, tokens: 60_000, costUsd: 1 },
  '5m': { requests: 4_000, tokens: 200_000, costUsd: 5 },
  '1h': { requests: 20_000, tokens: 3_000_000, costUsd: 20 },
  '1d': { requests: 200_000, tokens: 50_000_000, costUsd: 100 },
};

const WINDOW_MS: Record<WindowKey, number> = {
  '500ms': 500,
  '1s': S,
  '30s': 30 * S,
  '1m': MIN,
  '5m': 5 * MIN,
  '1h': HOUR,
  '1d': DAY,
};

const SEED_KEY_PREFIX = 'key-seed-';
const KEY_MATRIX_ID = 'key-seed-matrix';
const KEY_EMPTY_ID = 'key-seed-empty';
const SEED_PROVIDER = 'seed-demo';
const SEED_PREFIX_A = 'deed0001beef';
const SEED_PREFIX_B = 'feed0002cafe';

// ─── Config: seed-owned api keys + credentials overlay ──────────────────────

function seedApiKeys(): Record<string, unknown>[] {
  const createdAt = new Date().toISOString();
  const matrixLimits = WINDOWS.map((w) => ({ window: w, ...LIMIT_TABLE[w] }));
  return [
    {
      id: KEY_MATRIX_ID,
      name: 'Seed - Matrix',
      key: 'sk-ocr-00000000000000000000000000000001',
      enabled: false,
      createdAt,
      limits: matrixLimits,
    },
    {
      id: KEY_EMPTY_ID,
      name: 'Seed - Empty',
      key: 'sk-ocr-00000000000000000000000000000002',
      enabled: false,
      createdAt,
      limits: [
        { window: '30s', requests: 50 },
        { window: '1m', tokens: 100_000 },
        { window: '1d', costUsd: 25 },
      ],
    },
  ];
}

function seedCredentialEntries(): Record<string, unknown>[] {
  return [
    {
      keyHashPrefix: SEED_PREFIX_A,
      limits: [
        { window: '500ms', requests: 20 },
        { window: '30s', requests: 100 },
        { window: '1m', tokens: 60_000 },
        { window: '5m', costUsd: 5 },
        { window: '1h', requests: 2_000 },
        { window: '1d', tokens: 50_000_000 },
      ],
    },
    {
      keyHashPrefix: SEED_PREFIX_B,
      limits: [
        { window: '1m', requests: 600 },
        { window: '5m', tokens: 200_000 },
        { window: '1h', costUsd: 20 },
        { window: '1d', requests: 200_000 },
      ],
    },
  ];
}

function applySeedConfig(): void {
  const doc = parse(getRawConfig()) as Record<string, unknown>;
  const client = doc.client && typeof doc.client === 'object' ? (doc.client as Record<string, unknown>) : {};
  const apiKeys = Array.isArray(client.apiKeys) ? (client.apiKeys as Array<Record<string, unknown>>) : [];
  client.apiKeys = [...apiKeys.filter((k) => !String(k?.id ?? '').startsWith(SEED_KEY_PREFIX)), ...seedApiKeys()];
  doc.client = client;
  const upstream = doc.upstream && typeof doc.upstream === 'object' ? (doc.upstream as Record<string, unknown>) : {};
  const credentials =
    upstream.credentials && typeof upstream.credentials === 'object'
      ? (upstream.credentials as Record<string, unknown>)
      : {};
  credentials[SEED_PROVIDER] = seedCredentialEntries();
  upstream.credentials = credentials;
  doc.upstream = upstream;
  const saved = saveRawConfig(stringify(doc));
  if (!saved.success) throw new Error(`saveRawConfig failed: ${saved.error ?? 'unknown error'}`);
}

// ─── Event specs ────────────────────────────────────────────────────────────

interface SeedEvent {
  direction: RateLimitEventDirection;
  kind: RateLimitEventKind;
  subject: string;
  rule: string;
  limitedBy: Countable;
  limit?: number;
  used?: number;
  retryAfterMs: number;
  /** Age of `lastTs` relative to now (drives the time-range buckets). */
  ageMs: number;
  count?: number;
  provider?: string;
  keyHashPrefix?: string;
  model?: string;
  note?: string;
  noteCode?: RateLimitNoteCode;
  noteParams?: { ms?: number };
}

interface Cred {
  provider: string;
  prefix: string;
}

function syntheticCred(provider: string, prefix: string): Cred {
  return { provider, prefix };
}

/** Live credentials resolved from the OCR store, split by labeled vs unlabeled. */
interface LiveChain {
  labeled: Cred[];
  unlabeled: Cred[];
}

async function loadLiveChain(): Promise<LiveChain> {
  try {
    const store = await getCredentialStore();
    const labeled: Cred[] = [];
    const unlabeled: Cred[] = [];
    for (const ov of store.credentialsOverview()) {
      for (const meta of store.listCredentials(ov.providerId)) {
        const prefix = meta.keyHashPrefix?.trim().toLowerCase();
        if (!prefix) continue;
        const cred = { provider: ov.providerId, prefix };
        if (meta.label || meta.machineLogin) labeled.push(cred);
        else unlabeled.push(cred);
      }
    }
    return { labeled, unlabeled };
  } catch (err) {
    console.warn(`[seed] credential store unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return { labeled: [], unlabeled: [] };
  }
}

type ModelsFor = (provider: string) => string[];

function makeModelsFor(config: ReturnType<typeof loadConfig>): ModelsFor {
  const byProvider = new Map<string, string[]>();
  for (const model of config.models ?? []) {
    const list = byProvider.get(model.provider) ?? [];
    list.push(model.id);
    byProvider.set(model.provider, list);
  }
  return (provider) => {
    const ids = byProvider.get(provider);
    return ids && ids.length > 0 ? ids : [`${provider}/demo-model`];
  };
}

function inbound(fields: Omit<SeedEvent, 'direction'>): SeedEvent {
  return { direction: 'inbound', ...fields };
}

function outbound(
  cred: Cred,
  fields: Omit<SeedEvent, 'direction' | 'subject' | 'provider' | 'keyHashPrefix' | 'model'> & {
    model?: string;
    /** Subject is `credential:<provider>:<prefix>#<model>` (per-model window) instead of the credential itself. */
    credentialModel?: boolean;
  },
): SeedEvent {
  const { model, credentialModel, ...rest } = fields;
  const subject =
    model && credentialModel
      ? credentialModelSubject(cred.provider, cred.prefix, model)
      : credentialSubject(cred.provider, cred.prefix);
  return {
    direction: 'outbound',
    subject,
    provider: cred.provider,
    keyHashPrefix: cred.prefix,
    ...(model ? { model } : {}),
    ...rest,
  };
}

function noteFor(kind: RateLimitEventKind, k: number): Pick<SeedEvent, 'note' | 'noteCode' | 'noteParams'> {
  switch (kind) {
    case 'denied': {
      const ms = 900 + (k % 4) * 50;
      return { noteCode: 'grace-exhausted', note: `grace wait ${ms}ms exhausted`, noteParams: { ms } };
    }
    case 'grace-admitted': {
      const ms = 640 + (k % 3) * 110;
      return { noteCode: 'grace-wait', note: `admitted after ${ms}ms grace wait`, noteParams: { ms } };
    }
    case 'skipped':
      return { noteCode: 'failover', note: 'failover to next candidate' };
    case 'forced':
      return k % 2 === 0
        ? { noteCode: 'keep-bound', note: 'keep-bound session' }
        : { noteCode: 'last-candidate', note: 'last candidate' };
    case 'shaped':
      return { noteCode: 'spread', note: 'spread to another chain member' };
  }
}

function roundCountable(countable: Countable, value: number): number {
  if (countable === 'costUsd') return Math.round(value * 10_000) / 10_000;
  return Math.max(1, Math.round(value));
}

/** 21 rule-matrix events: every window × countable, cycling subjects/kinds/ages. */
function matrixEvents(config: ReturnType<typeof loadConfig>, live: LiveChain): SeedEvent[] {
  const ages = [
    12 * S, 35 * S, 70 * S, 150 * S, 260 * S, // ≤5m
    7 * MIN, 15 * MIN, 30 * MIN, 55 * MIN, // 5m–1h
    2 * HOUR, 5 * HOUR, 12 * HOUR, 22 * HOUR, // 1h–24h
    30 * HOUR, 2 * DAY, 3 * DAY + 12 * HOUR, 5 * DAY, 6 * DAY + 12 * HOUR, // 24h–7d
    8 * DAY, 12 * DAY, 30 * DAY, // >7d
  ];
  const configuredKeyIds = (config.apiKeys ?? []).map((k) => k.id).filter((id) => !id.startsWith(SEED_KEY_PREFIX));
  const inboundKeys = [...configuredKeyIds, KEY_MATRIX_ID, KEY_EMPTY_ID];
  const synthetic = syntheticCred('seed-demo', '5eed0001cafe');
  const seedA = { provider: SEED_PROVIDER, prefix: SEED_PREFIX_A };
  const seedB = { provider: SEED_PROVIDER, prefix: SEED_PREFIX_B };
  const outboundCreds: Cred[] = [
    ...live.labeled.slice(0, 2),
    ...live.unlabeled.slice(0, 2),
    synthetic,
    seedA,
    seedB,
  ];
  const modelsFor = makeModelsFor(config);
  const outboundKinds: RateLimitEventKind[] = ['skipped', 'forced', 'shaped'];
  const events: SeedEvent[] = [];
  let k = 0;
  for (const w of WINDOWS) {
    for (const c of COUNTABLES) {
      const limit = LIMIT_TABLE[w][c];
      const overFactor = 1 + 0.01 + (k % 4) * 0.015;
      const used = c === 'requests' ? limit + (k % 3) : roundCountable(c, limit * overFactor);
      const windowMs = WINDOW_MS[w];
      const isInbound = k % 3 === 0;
      const kind: RateLimitEventKind = isInbound ? (k % 4 === 3 ? 'grace-admitted' : 'denied') : outboundKinds[k % 3];
      const retryAfterMs =
        kind === 'grace-admitted' ? 0 : Math.max(120, Math.round(windowMs * (0.12 + (k % 5) * 0.09)));
      const common: Omit<SeedEvent, 'direction' | 'subject'> = {
        kind,
        rule: `${w}/${c}`,
        limitedBy: c,
        limit,
        used,
        retryAfterMs,
        ageMs: ages[k],
        count: k % 5 === 2 ? 2 + ((k * 3) % 11) : 1,
        ...noteFor(kind, k),
      };
      if (isInbound) {
        const keyId = inboundKeys[k % inboundKeys.length] ?? KEY_MATRIX_ID;
        events.push({ direction: 'inbound', subject: apiKeySubject(keyId), ...common });
      } else {
        const cred = outboundCreds[k % outboundCreds.length];
        const perModel = k % 2 === 0;
        const candidates = modelsFor(cred.provider);
        const model = perModel ? candidates[k % candidates.length] : undefined;
        events.push(
          outbound(cred, {
            ...common,
            ...(model ? { model, credentialModel: true } : {}),
          }),
        );
      }
      k++;
    }
  }
  return events;
}

/** Hand-crafted rows for edge cases: throttle rules, missing thresholds, raw note, anonymous key, coalescing. */
function extraEvents(config: ReturnType<typeof loadConfig>, live: LiveChain): SeedEvent[] {
  const configuredKeyIds = (config.apiKeys ?? []).map((k) => k.id).filter((id) => !id.startsWith(SEED_KEY_PREFIX));
  const defaultKeyId = configuredKeyIds[0] ?? KEY_MATRIX_ID;
  const defaultKeySubject = apiKeySubject(defaultKeyId);
  const seededLabeled = live.labeled[0];
  const seededUnlabeled = live.unlabeled[0] ?? live.labeled[1] ?? syntheticCred(SEED_PROVIDER, SEED_PREFIX_A);
  const labeledModel = seededLabeled ? makeModelsFor(config)(seededLabeled.provider)[0] : undefined;
  const unlabeledModel = makeModelsFor(config)(seededUnlabeled.provider)[0];
  const seedB = { provider: SEED_PROVIDER, prefix: SEED_PREFIX_B };
  const seedA = { provider: SEED_PROVIDER, prefix: SEED_PREFIX_A };
  const synthetic = syntheticCred('seed-demo', '5eed0001cafe');
  return [
    // Inbound: configured key, coalesced burst with grace-exhausted note.
    inbound({ kind: 'denied', subject: defaultKeySubject, rule: '1m/requests', limitedBy: 'requests', limit: 600, used: 600, retryAfterMs: 42_000, ageMs: 12 * S, count: 3, noteCode: 'grace-exhausted', note: 'grace wait 1005ms exhausted', noteParams: { ms: 1005 } }),
    // Inbound: grace-admitted (waited out the window: retryAfterMs 0).
    inbound({ kind: 'grace-admitted', subject: defaultKeySubject, rule: '1h/tokens', limitedBy: 'tokens', limit: 20_000_000, used: 20_450_000, retryAfterMs: 0, ageMs: 55 * S, noteCode: 'grace-wait', note: 'admitted after 1250ms grace wait', noteParams: { ms: 1250 } }),
    // Inbound: seed matrix key, coalesced.
    inbound({ kind: 'denied', subject: apiKeySubject(KEY_MATRIX_ID), rule: '5m/requests', limitedBy: 'requests', limit: 4_000, used: 4_030, retryAfterMs: 31_000, ageMs: 25 * S, count: 5, noteCode: 'grace-exhausted', note: 'grace wait 1005ms exhausted', noteParams: { ms: 1005 } }),
    // Inbound: anonymous apiKey id (not in config → raw id shown), raw note without a code (pre-noteCode row).
    inbound({ kind: 'denied', subject: 'apikey:key-raw', rule: '30s/requests', limitedBy: 'requests', limit: 200, used: 204, retryAfterMs: 12_000, ageMs: 3 * DAY, note: 'upstream refused request' }),
    // Inbound: legacy mirrored row (no limit/used → used/limit renders "—") and no note.
    inbound({ kind: 'denied', subject: 'apikey:key-raw', rule: '5m/requests', limitedBy: 'requests', retryAfterMs: 90_000, ageMs: 5 * DAY }),
    // Inbound: used exceeds the cap by one request.
    inbound({ kind: 'denied', subject: defaultKeySubject, rule: '1m/requests', limitedBy: 'requests', limit: 600, used: 601, retryAfterMs: 5_500, ageMs: 4 * MIN + 20 * S, count: 2 }),
    // Inbound: grace-admitted on the empty-usage seed key's 1m tokens cap.
    inbound({ kind: 'grace-admitted', subject: apiKeySubject(KEY_EMPTY_ID), rule: '1m/tokens', limitedBy: 'tokens', limit: 100_000, used: 100_500, retryAfterMs: 0, ageMs: 2 * MIN, noteCode: 'grace-wait', note: 'admitted after 980ms grace wait', noteParams: { ms: 980 } }),
    // Inbound: older than the 7d range (visible only with the all-time range).
    inbound({ kind: 'denied', subject: defaultKeySubject, rule: '1d/costUsd', limitedBy: 'costUsd', limit: 100, used: 104.5, retryAfterMs: 8 * HOUR, ageMs: 9 * DAY }),
    // Inbound: 1h token cap on the matrix key (5m–1h bucket).
    inbound({ kind: 'denied', subject: apiKeySubject(KEY_MATRIX_ID), rule: '1h/tokens', limitedBy: 'tokens', limit: 3_000_000, used: 3_012_000, retryAfterMs: 5 * MIN, ageMs: 18 * MIN }),

    // Outbound: labeled live credential × model, failover skip, coalesced.
    ...(seededLabeled && labeledModel
      ? [outbound(seededLabeled, { kind: 'skipped', rule: '5m/requests', limitedBy: 'requests', limit: 120, used: 121, retryAfterMs: 95_000, ageMs: 50 * MIN, count: 2, model: labeledModel, noteCode: 'failover', note: 'failover to next candidate' })]
      : []),
    // Outbound: throttle rule (`upstream-throttle` → rate-limit) on credential × model, keep-bound force-through, used/limit "—".
    ...(seededLabeled && labeledModel
      ? [outbound(seededLabeled, { kind: 'forced', rule: 'upstream-throttle', limitedBy: 'requests', limit: 0, used: 0, retryAfterMs: 45_000, ageMs: 2 * MIN, model: labeledModel, credentialModel: true, noteCode: 'keep-bound', note: 'keep-bound session' })]
      : []),
    // Outbound: synthetic prefix (no live credential → "#5eed0001cafe"), throttle rule, coalesced.
    outbound(synthetic, { kind: 'skipped', rule: 'upstream-throttle', limitedBy: 'requests', limit: 0, used: 0, retryAfterMs: 24_000, ageMs: 20 * S, count: 4, noteCode: 'failover', note: 'failover to next candidate' }),
    // Outbound: unlabeled live credential × model, last candidate force-through.
    outbound(seededUnlabeled, { kind: 'forced', rule: '1h/tokens', limitedBy: 'tokens', limit: 1_000_000, used: 1_040_000, retryAfterMs: 22 * MIN, ageMs: 15 * HOUR, model: unlabeledModel, credentialModel: true, noteCode: 'last-candidate', note: 'last candidate' }),
    // Outbound: unlabeled live credential, 1d cost shaping.
    outbound(seededUnlabeled, { kind: 'shaped', rule: '1d/costUsd', limitedBy: 'costUsd', limit: 100, used: 100.25, retryAfterMs: 9 * HOUR, ageMs: 26 * HOUR, noteCode: 'spread', note: 'spread to another chain member' }),
    // Outbound: seed-demo credential at cap, no note text beyond the code.
    outbound(seedB, { kind: 'skipped', rule: '1m/requests', limitedBy: 'requests', limit: 600, used: 600, retryAfterMs: 40 * S, ageMs: 70 * S, noteCode: 'failover', note: 'failover to next candidate' }),
    // Outbound: seed-demo credential, costUsd force-through.
    outbound(seedA, { kind: 'forced', rule: '5m/costUsd', limitedBy: 'costUsd', limit: 5, used: 5.1234, retryAfterMs: 3 * MIN, ageMs: 10 * MIN, noteCode: 'keep-bound', note: 'keep-bound session' }),
    // Outbound: seed-demo credential, 1d token shaping.
    outbound(seedA, { kind: 'shaped', rule: '1d/tokens', limitedBy: 'tokens', limit: 50_000_000, used: 50_125_000, retryAfterMs: 20 * HOUR, ageMs: 4 * HOUR, noteCode: 'spread', note: 'spread to another chain member' }),
    // Outbound: legacy mirrored row (no limit/used → "—"), older than 7d.
    ...(seededUnlabeled
      ? [outbound(seededUnlabeled, { kind: 'skipped', rule: '1h/requests', limitedBy: 'requests', retryAfterMs: 10 * MIN, ageMs: 9 * DAY, noteCode: 'failover', note: 'failover to next candidate' })]
      : []),
    // Outbound: seed-demo credential × model, 1d request shaping (24h–7d bucket).
    outbound(seedB, { kind: 'shaped', rule: '1d/requests', limitedBy: 'requests', limit: 200_000, used: 200_400, retryAfterMs: 16 * HOUR, ageMs: 6 * DAY, model: `${SEED_PROVIDER}/demo-model`, credentialModel: true, noteCode: 'spread', note: 'spread to another chain member' }),
    // Outbound: labeled live credential (no per-model subject), last candidate force-through.
    ...(seededLabeled && labeledModel
      ? [outbound(seededLabeled, { kind: 'forced', rule: '30s/requests', limitedBy: 'requests', limit: 200, used: 210, retryAfterMs: 25 * S, ageMs: 3 * HOUR, model: labeledModel, noteCode: 'last-candidate', note: 'last candidate' })]
      : []),
    // Outbound: sub-second window deny-class skip with sub-second retry.
    outbound(seededUnlabeled, { kind: 'skipped', rule: '500ms/requests', limitedBy: 'requests', limit: 20, used: 21, retryAfterMs: 380, ageMs: 5 * S, noteCode: 'failover', note: 'failover to next candidate' }),
    // Outbound: 1s token shaping.
    ...(seededLabeled
      ? [outbound(seededLabeled, { kind: 'shaped', rule: '1s/tokens', limitedBy: 'tokens', limit: 4_000, used: 4_100, retryAfterMs: 620, ageMs: 8 * S, noteCode: 'spread', note: 'spread to another chain member' })]
      : []),
  ];
}

function buildEvents(config: ReturnType<typeof loadConfig>, live: LiveChain, now: number): RateLimitEvent[] {
  const specs = [...matrixEvents(config, live), ...extraEvents(config, live)];
  return specs.map((spec, i) => {
    const count = spec.count ?? 1;
    const lastTs = now - spec.ageMs;
    const ts = lastTs - (count > 1 ? Math.min((count - 1) * 400, 8_000) : 0);
    return {
      id: `seed-rl-${String(i + 1).padStart(3, '0')}`,
      ts,
      lastTs,
      count,
      direction: spec.direction,
      kind: spec.kind,
      subject: spec.subject,
      rule: spec.rule,
      limitedBy: spec.limitedBy,
      ...(spec.limit !== undefined ? { limit: spec.limit } : {}),
      ...(spec.used !== undefined ? { used: spec.used } : {}),
      retryAfterMs: spec.retryAfterMs,
      ...(spec.provider ? { provider: spec.provider } : {}),
      ...(spec.keyHashPrefix ? { keyHashPrefix: spec.keyHashPrefix } : {}),
      ...(spec.model ? { model: spec.model } : {}),
      ...(spec.note ? { note: spec.note } : {}),
      ...(spec.noteCode ? { noteCode: spec.noteCode } : {}),
      ...(spec.noteParams ? { noteParams: spec.noteParams } : {}),
    };
  });
}

// ─── Window checkpoints ─────────────────────────────────────────────────────

interface WindowConstraint {
  subject: string;
  windowMs: number;
  countable: Countable;
  limit: number;
}

function collectConstraints(): WindowConstraint[] {
  const cfg = loadConfig();
  const out: WindowConstraint[] = [];
  for (const key of cfg.apiKeys ?? []) {
    const subject = apiKeySubject(key.id);
    for (const c of compileRules(key.limits, subject)) {
      out.push({ subject, windowMs: c.windowMs, countable: c.countable, limit: c.limit });
    }
  }
  for (const [provider, entries] of Object.entries(cfg.credentials ?? {})) {
    for (const entry of entries) {
      const prefix = entry.keyHashPrefix.trim().toLowerCase();
      if (!prefix) continue;
      const subject = credentialSubject(provider, prefix);
      for (const c of compileRules(entry.limits, subject)) {
        out.push({ subject, windowMs: c.windowMs, countable: c.countable, limit: c.limit });
      }
    }
  }
  return out;
}

function hash01(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 0xffffffff;
}

/** Deterministic at-cap rows so the "at limit" badge / red water-level bars show on seed subjects. */
const AT_CAP = new Set<string>([
  `${apiKeySubject(KEY_MATRIX_ID)}|${MIN}|requests`,
  `${apiKeySubject(KEY_MATRIX_ID)}|${5 * MIN}|costUsd`,
  `${apiKeySubject(KEY_MATRIX_ID)}|${S}|tokens`,
  `${credentialSubject(SEED_PROVIDER, SEED_PREFIX_A)}|${MIN}|tokens`,
  `${credentialSubject(SEED_PROVIDER, SEED_PREFIX_B)}|${5 * MIN}|tokens`,
]);

function seededUsed(c: WindowConstraint, defaultKeyId: string): number {
  const key = `${c.subject}|${c.windowMs}|${c.countable}`;
  if (c.subject === apiKeySubject(KEY_EMPTY_ID)) return 0;
  let raw: number;
  if (c.subject === apiKeySubject(defaultKeyId)) {
    // Configured key: never seeded at cap (keeps its live headroom honest).
    raw = c.limit * (0.15 + hash01(key) * 0.35);
  } else if (AT_CAP.has(key)) {
    raw = c.limit;
  } else {
    const h = hash01(key);
    if (h < 0.2) raw = c.limit;
    else if (h < 0.45) raw = c.limit * (0.85 + (h - 0.2) * 0.45); // 85%–96%
    else raw = c.limit * (0.1 + h * 0.6);
  }
  if (c.countable === 'costUsd') return Math.round(raw * 10_000) / 10_000;
  return Math.max(1, Math.round(raw));
}

/**
 * Split usage into `[wallTs, amount]` entries whose newest timestamp lands on
 * `futureBase` — the boot-time rebase shifts every row's newest entry onto
 * boot-now, so all window sizes replay with their full seeded usage.
 */
function windowEntries(used: number, windowMs: number, futureBase: number, countable: Countable): [number, number][] {
  if (!(used > 0)) return [];
  const span = Math.min(windowMs * 0.4, 10 * MIN);
  const divisor = countable === 'costUsd' ? 10_000 : 1;
  const units = Math.round(used * divisor);
  const n = Math.min(countable === 'requests' ? 24 : 4, Math.max(1, units));
  const base = Math.floor(units / n);
  const rem = units - base * n;
  const entries: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const amount = (base + (i === n - 1 ? rem : 0)) / divisor;
    if (!(amount > 0)) continue;
    const ts = n === 1 ? futureBase : Math.round(futureBase - span * ((n - 1 - i) / (n - 1)));
    entries.push([ts, amount]);
  }
  return entries;
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const envPaths = getEnvPaths();
  const activeEnv = listEnvs().find((e) => e.active);
  if (activeEnv?.type !== 'sandbox' && process.env.OCR_SEED_FORCE !== '1') {
    throw new Error(
      `Refusing to seed environment "${activeEnv?.name ?? 'unknown'}" (type: ${activeEnv?.type ?? 'unknown'}): ` +
        'this script rewrites the active env config and deletes every rate-limit window row. ' +
        'Switch to a sandbox environment, or set OCR_SEED_FORCE=1 to override.'
    );
  }
  const tracesDir = envPaths.tracesDir;
  const dbPath = path.join(tracesDir, 'traces.db');
  const now = Date.now();
  const futureBase = now + 5 * MIN;

  applySeedConfig();

  const config = loadConfig();
  const live = await loadLiveChain();
  const configuredKeys = (config.apiKeys ?? []).filter((k) => !k.id.startsWith(SEED_KEY_PREFIX));
  const defaultKeyId = configuredKeys[0]?.id ?? KEY_MATRIX_ID;
  const events = buildEvents(config, live, now);
  const constraints = collectConstraints();
  const windowRows: { key: string; data: string }[] = [];
  for (const c of constraints) {
    const used = seededUsed(c, defaultKeyId);
    const entries = windowEntries(used, c.windowMs, futureBase, c.countable);
    if (entries.length === 0) continue;
    windowRows.push({ key: `${c.subject}|${c.windowMs}|${c.countable}`, data: JSON.stringify(entries) });
  }

  const eventStore = await openRateLimitEventStore(tracesDir);
  if (!eventStore) throw new Error(`openRateLimitEventStore failed for ${tracesDir}`);
  const windowStore = await openRateLimitWindowStore(tracesDir);
  if (!windowStore) {
    eventStore.close();
    throw new Error(`openRateLimitWindowStore failed for ${tracesDir}`);
  }

  // Purge previous seed rows (and stale window checkpoints) before writing.
  const db = new Database(dbPath, { create: true });
  try {
    db.run('PRAGMA journal_mode = WAL;');
    db.query("DELETE FROM ratelimit_events WHERE id LIKE 'seed-rl-%'").run();
    db.run('DELETE FROM ratelimit_windows');
  } finally {
    db.close();
  }

  for (const ev of events) eventStore.upsert(ev);
  eventStore.trim(EVENT_RING_CAPACITY);
  for (const row of windowRows) windowStore.save(row.key, row.data);

  eventStore.close();
  windowStore.close();

  const byKind: Record<string, number> = {};
  for (const ev of events) byKind[ev.kind] = (byKind[ev.kind] ?? 0) + 1;
  console.log(`[seed] env dir: ${envPaths.dataDir}`);
  console.log(`[seed] config: ${envPaths.configPath}`);
  console.log(`[seed] db:     ${dbPath}`);
  console.log(`[seed] config seed entries: apiKey ${KEY_MATRIX_ID} (${WINDOWS.length * COUNTABLES.length} constraints), apiKey ${KEY_EMPTY_ID} (3 constraints), credentials provider ${SEED_PROVIDER} (2 synthetic prefixes)`);
  console.log(`[seed] constraints: ${constraints.length} → window rows: ${windowRows.length}`);
  console.log(`[seed] events: ${events.length} (seed-rl-001..${String(events.length).padStart(3, '0')}) ${JSON.stringify(byKind)}`);
  console.log('[seed] window checkpoints are timed 5 minutes ahead; start the dev stack within 5 minutes so boot rebases them onto boot-now.');
  console.log('[seed] next: start the dev stack (bun --no-env-file scripts/dev.ts) — the gateway is expected to be stopped while seeding.');
}

await main();
