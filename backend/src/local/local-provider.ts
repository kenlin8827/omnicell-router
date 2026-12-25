/**
 * The `local` provider — one addressable namespace over every live local run.
 *
 * ADR-0044 §1. Two things are deliberately separated here:
 *
 *  - the PROVIDER carries protocol, auth posture and transport policy (one
 *    `openai-chat` executor, no credential, never proxied — loopback);
 *  - the ENDPOINT belongs to the MODEL, because a local server's port is
 *    allocated per launch and is explicitly not a contract (ADR-0043 §5).
 *
 * A provider instance is therefore fixed while the endpoint is not: this class
 * is a DECORATOR over the ordinary chat executor. It resolves the base for the
 * model being served, caches one inner executor per base (very few bases — one
 * per live run), and delegates. `dialBaseFor(model)` is the seam that already
 * existed on `LLMProvider`; the stock executors ignore its `model` argument,
 * which is exactly why a per-model endpoint needed a decorator and not a
 * rewrite.
 *
 * The stopped case is a STATE, not a connection failure (ADR-0044 §3): it is
 * answered before any dial with `local_run_inactive` (503), and the error is
 * marked `breakerExempt` so an operator's deliberate stop can never trip a
 * breaker and turn into a cooldown.
 */
import { OpenAIChatProvider } from '../providers/executors/openai-chat.js';
import type { CallCredential, LLMProvider, UpstreamEventContext } from '../providers/base.js';
import type { CanonicalRequest, CanonicalResponse, StreamEvent } from '../ir/types.js';
import { IrUnsupportedError } from '../ir/errors.js';
import type { ModelRegistration, ProviderConfig } from '../config/types.js';
import { activeRunFor, servedNameFor, type LocalRun } from './runner.js';
import { engineById } from './engines.js';
import { readGgufMetaCached } from './gguf.js';
import { beginRequest, completeRequest, failRequest, markGeneratedDelta, skipRequest } from './run-stats.js';
import { listInstalledModels, profileFor, readInstalledModels, type InstalledModel } from './model-store.js';

/** The reserved provider id. Core-owned: never in `providers.json`. */
export const LOCAL_PROVIDER_ID = 'local';

/**
 * A base URL that is NEVER dialed. `ProviderConfig.baseUrl` must be a string and
 * the console shows it; port 0 is the honest spelling of "this provider has no
 * single endpoint" (RFC 3986 allows no default port, and nothing binds :0).
 */
export const LOCAL_BASE_SENTINEL = 'http://127.0.0.1:0/v1';

/** Registry id for one installed model: `local/<name>`. A record written by
 *  this build always carries a name (assigned at install/import, backfilled at
 *  boot by `migrateModelNames`), so the id tail IS the console's display name.
 *  The `local/<repo>/<filename>` spelling remains only as the legacy fallback
 *  for a registry file that still lacks a name (a hand-edited or pre-backfill
 *  record) — that spelling carries more than one slash, accepted deliberately:
 *  the provider field is explicit everywhere, and a flattened id would collide
 *  across owners. */
export function localModelId(model: InstalledModel): string {
  const name = model.name?.trim();
  return `${LOCAL_PROVIDER_ID}/${name || model.id}`;
}

/**
 * Registry-side model id → the installed-model row id, or null. The tail is
 * resolved against the registry: a name maps to its record first, then a
 * literal row id (the legacy spelling of a record written before automatic
 * naming, ADR-0044 §7). An unresolvable tail still comes back as the slice —
 * the registration only exists while the record does, so this path serves the
 * "registered but stopped" error, and a foreign id never reaches it.
 */
export function installedIdFromLocal(registryModelId: string): string | null {
  const prefix = `${LOCAL_PROVIDER_ID}/`;
  if (!registryModelId.startsWith(prefix)) return null;
  const slice = registryModelId.slice(prefix.length);
  const state = readInstalledModels();
  for (const row of Object.values(state)) {
    if (row.name !== undefined && row.name === slice) return row.id;
  }
  return slice;
}

/** Base URL of a live run, or null when nothing is serving that model. */
export function localBaseFor(installedId: string): { base: string; run: LocalRun } | null {
  const run = activeRunFor(installedId);
  if (!run || run.status !== 'ready') return null;
  // The engine always binds loopback (ADR-0044 §4), so the gateway dials the
  // recorded host directly. A record persisted before that rule can still say
  // `0.0.0.0`; dialing loopback for it is both correct and the only address
  // that is guaranteed to answer.
  const host = run.host === '0.0.0.0' ? '127.0.0.1' : run.host;
  return { base: `http://${host}:${run.port}${run.apiPath}`, run };
}

/**
 * Resolution failure that must never look like an upstream fault.
 * `breakerExempt` is read by the orchestrator's failure recording; `statusCode`
 * is what the surfaces turn into the client's answer.
 */
export class LocalRunInactiveError extends Error {
  public readonly statusCode = 503;
  public readonly code = 'local_run_inactive';
  public readonly breakerExempt = true;
  public readonly modelId: string;

  constructor(modelId: string, run: LocalRun | null) {
    const installedId = installedIdFromLocal(modelId);
    const detail = run && run.status === 'starting'
      ? `it is still loading (run ${run.id}); retry when the run reports ready`
      : 'it is not running right now; start it from the Local Models run page (/local-run)';
    super(
      `local model '${modelId}'${installedId ? '' : ' (unregistered)'} cannot be reached — ${detail}. ` +
        'Local runs are started by the gateway, not dialed directly: a stopped run is a state, not a broken endpoint.'
    );
    this.name = 'LocalRunInactiveError';
    this.modelId = modelId;
  }
}
/**
 * The engine that owns a live run cannot name its served id for this
 * registered model (the ADR-0049 §3 seam returned nothing). Like
 * `LocalRunInactiveError` this is a STATE the client can act on, never an
 * upstream fault: `breakerExempt` keeps a refused mapping from tripping the
 * provider's breaker, and the message names the fix instead of the engine's
 * bare `model_not_found` 404.
 */
export class LocalModelUnresolvedError extends Error {
  public readonly statusCode = 503;
  public readonly code = 'local_model_unresolved';
  public readonly breakerExempt = true;
  public readonly runId: string;

  constructor(modelId: string, runId: string, detail: string) {
    super(
      `local model '${modelId}' cannot be served by its live run (${runId}) — ${detail}. ` +
        'The gateway refuses to substitute a different model.',
    );
    this.name = 'LocalModelUnresolvedError';
    this.runId = runId;
  }
}

/** One cache entry per base URL — ports are reused, so this stays tiny. */
function innerFor(base: string): OpenAIChatProvider {
  const config: ProviderConfig = {
    name: LOCAL_PROVIDER_ID,
    type: 'openai-chat',
    baseUrl: base,
    // A local engine authenticates nothing. An empty key makes the executor
    // emit no Authorization header at all.
    apiKey: '',
  };
  return new OpenAIChatProvider(config);
}

/**
 * The decorator. Chat-only by construction: a local engine speaks the OpenAI
 * chat surface, which is what every local runtime ships.
 */
export class LocalDialProvider implements LLMProvider {
  public readonly name = LOCAL_PROVIDER_ID;
  private readonly cache = new Map<string, OpenAIChatProvider>();

  private baseline(model: ModelRegistration): string {
    const installedId = installedIdFromLocal(model.id);
    const resolved = installedId ? localBaseFor(installedId) : null;
    if (!resolved) {
      // Distinguish "registered but not running" from "not a local model at
      // all": the second is a bug in the caller, the first is an operator state.
      if (!installedId) throw new Error(`provider '${LOCAL_PROVIDER_ID}' cannot serve '${model.id}' (not a local model id)`);
      throw new LocalRunInactiveError(model.id, activeRunFor(installedId));
    }
    return resolved.base;
  }

  private innerAt(base: string): OpenAIChatProvider {
    let inner = this.cache.get(base);
    if (!inner) {
      inner = innerFor(base);
      this.cache.set(base, inner);
    }
    return inner;
  }

  dialBaseFor(model: ModelRegistration): string | undefined {
    try {
      return this.baseline(model);
    } catch {
      // Egress reporting must never throw — an unserved model has no dial.
      return undefined;
    }
  }

  supportsStreaming(): boolean {
    // Every local engine this console launches streams. Reporting a capability
    // must not depend on a live run: the router asks before the dial.
    return true;
  }

  async createCompletion(
    request: CanonicalRequest,
    model: ModelRegistration,
    upstreamEventContext?: UpstreamEventContext,
    credential?: CallCredential,
    sessionId?: string,
    signal?: AbortSignal
  ): Promise<CanonicalResponse> {
    // Accounting seam (ADR-0046 §2): this decorator is the one place that knows
    // WHICH run answers and what the request cost. The gauges are released in
    // `finally` so a throw can never leak an in-flight slot.
    const runId = this.runIdFor(model);
    const mark = beginRequest(runId);
    let base: string;
    try {
      base = this.baseline(model);
    } catch (err) {
      // `local_run_inactive` is an operator state, not a failure: release the
      // gauge and count NOTHING (ADR-0046 §2). Any other refusal is a real error.
      if (err instanceof LocalRunInactiveError) skipRequest(runId, mark);
      else failRequest(runId, mark, err);
      throw err;
    }
    try {
      const { request: dialRequest, upstreamModel } = await this.translated(request, model, base);
      const response = await this.innerAt(base).createCompletion(
        dialRequest,
        upstreamModel ? { ...model, upstreamModel } : model,
        upstreamEventContext,
        credential,
        sessionId,
        signal
      );
      completeRequest(
        runId,
        mark,
        {
          inputTokens: response.usage?.inputTokens,
          outputTokens: response.usage?.outputTokens,
          cachedInputTokens: response.usage?.cachedInputTokens,
        },
        { streamed: false }
      );
      return response;
    } catch (err) {
      // A client abort is client state, not an engine failure (the same
      // principle as `local_run_inactive` above): release the gauge and count
      // NOTHING, so the Local Models monitor never reads a routine hang-up as
      // an engine error.
      if (signal?.aborted === true) skipRequest(runId, mark);
      else failRequest(runId, mark, err);
      throw err;
    }
  }

  async createStream(
    request: CanonicalRequest,
    model: ModelRegistration,
    upstreamEventContext?: UpstreamEventContext,
    credential?: CallCredential,
    sessionId?: string,
    signal?: AbortSignal
  ): Promise<AsyncIterable<StreamEvent>> {
    // Both paths feed ONE accounting plane (ADR-0046 §2): the stream path
    // observes the same usage carrier the buffered path reads, as it passes
    // through. The wrapper is the accounting boundary — a consumer that stops
    // early still settles the gauges, because the inner iterator is closed in
    // `finally`.
    const runId = this.runIdFor(model);
    const mark = beginRequest(runId);
    let base: string;
    try {
      base = this.baseline(model);
    } catch (err) {
      if (err instanceof LocalRunInactiveError) skipRequest(runId, mark);
      else failRequest(runId, mark, err);
      throw err;
    }
    // `translated` can refuse before any inner stream exists (the engine named
    // no row for this file); that throw must release the gauge too, or the
    // in-flight counter climbs forever.
    let dialRequest: CanonicalRequest;
    let upstreamModel: string | undefined;
    try {
      ({ request: dialRequest, upstreamModel } = await this.translated(request, model, base));
    } catch (err) {
      failRequest(runId, mark, err);
      throw err;
    }
    return this.innerAt(base)
      .createStream(dialRequest, upstreamModel ? { ...model, upstreamModel } : model, upstreamEventContext, credential, sessionId, signal)
      .then((inner) => wrapStream(inner, runId, mark, signal))
      .catch((err: unknown) => {
        // Client abort = client state, never an engine failure (see the
        // createCompletion catch above): gauge released, error NOT counted.
        if (signal?.aborted === true) skipRequest(runId, mark);
        else failRequest(runId, mark, err);
        throw err;
      });
  }

  /**
   * The request as the ENGINE answers it. A registration's upstream model name
   * is the gateway's (ADR-0044 §7), but an engine whose served ids are its own
   * vocabulary (the ADR-0049 §3 `resolveModelId` seam — an engine's own
   * content-hash id) refuses that name. When the model's engine declares the
   * seam, ask it with the live base; undefined falls back to the registered
   * name (a built-in alias answers its own name, and an offline engine has no
   * better word).
   * One cache entry per (base, model id) — ports are reused, so this stays tiny.
   */
  private readonly resolvedIds = new Map<string, string>();
  private async translated(request: CanonicalRequest, model: ModelRegistration, base: string): Promise<{ request: CanonicalRequest; upstreamModel?: string }> {
    const installedId = installedIdFromLocal(model.id);
    if (!installedId) return { request };
    const run = activeRunFor(installedId);
    const engine = run ? engineById(run.engine) : null;
    const record = readInstalledModels()[installedId];
    const refusal = await engine?.runtime?.validateRequest?.(request, record && run ? {
      modelPath: record.filePath,
      meta: readGgufMetaCached(record.filePath, { fileType: true }),
      profile: profileFor(record, run.engine), base, runId: run.id,
    } : undefined);
    if (refusal) throw new IrUnsupportedError(refusal.parameter, refusal.reason, 'openai-chat');
    const resolve = engine?.runtime?.resolveModelId;
    if (!resolve) return { request };
    // The run id (not the base) keys the cache: a port is reused across
    // restarts, so a base key would serve a PREVIOUS run's inventory answer
    // to a new engine process whose scan may have formed different groups.
    const cacheKey = `${run!.id}|${model.id}`;
    let served = this.resolvedIds.get(cacheKey);
    if (served === undefined) {
      const row = readInstalledModels()[installedId];
      let answer: string | undefined;
      try {
        answer = await resolve({ modelId: model.upstreamModel, modelPath: row.filePath, profile: row ? profileFor(row, run!.engine) : {}, base });
      } catch {
        // A failed dial is retried on the next request — caching the failure
        // here turned one early request (sent before the engine finished its
        // first scan) into EVERY later request 404-ing for the whole run.
        return { request };
      }
      if (!answer) {
        // The engine answered and named no row for this registered file. With
        // the run-scoped inventory the cause is real (the engine refuses the
        // file, or its scan has not formed the group yet): FAIL CLOSED with a
        // self-explanatory refusal rather than passing the registered name
        // through, which the engine answers with a bare 404 model_not_found
        // that reads as "the run is broken". An empty inventory is the scan
        // still warming up, so the error says to retry.
        const inventory = await fetch(`${base.replace(/\/v\d+\/?$/, '')}/api/v1/local-models`, { signal: AbortSignal.timeout(5_000) })
          .then((res) => res.json() as Promise<{ models?: unknown[] }>)
          .then((body) => (body.models?.length ?? 0))
          .catch(() => -1);
        throw new LocalModelUnresolvedError(
          model.id,
          run!.id,
          inventory === 0
            ? 'its engine is still scanning its model inventory; retry in a moment'
            : `its engine (${run!.engine}) does not list the registered weights — restart the run from /local-run, and reinstall the engine if it keeps refusing`,
        );
      }
      served = answer;
      this.resolvedIds.set(cacheKey, served);
    }
    // The SERVED name rides the registration, not the request: the executor
    // (openai-chat payload) names the wire model from `model.upstreamModel` and
    // ignores `request.model`, so a per-call rewrite on the request alone was
    // silently discarded — the engine kept receiving the registered name.
    return served ? { request, upstreamModel: served } : { request };
  }

  /** The run that will answer `model` — the same resolution `baseline()` dials.
   *  Falls back to the model id when no run is resolvable, which only happens
   *  on a path that then throws `LocalRunInactiveError` before any upstream
   *  call (so the counters are released by `catch`). */
  private runIdFor(model: ModelRegistration): string {
    const installedId = installedIdFromLocal(model.id);
    if (!installedId) return model.id;
    const run = activeRunFor(installedId);
    return run?.id ?? installedId;
  }
}

/**
 * Pass a provider stream through unchanged while counting it. Usage arrives on
 * the terminal `response.usage` event; the first text delta closes the TTFT
 * window and opens the decode window (ADR-0046 §3). The gauges settle exactly
 * once — on normal completion, on an upstream error, and on early close.
 */
async function* wrapStream(
  inner: AsyncIterable<StreamEvent>,
  runId: string,
  mark: ReturnType<typeof beginRequest>,
  signal?: AbortSignal
): AsyncIterable<StreamEvent> {
  let usage: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number } = {};
  let settled = false;
  const settle = (error?: unknown): void => {
    if (settled) return;
    settled = true;
    if (error === undefined) completeRequest(runId, mark, usage, { streamed: true });
    // A client abort is client state, not an engine failure — count NOTHING
    // (same principle as `local_run_inactive`): the gauge still settles, so an
    // aborted local turn can never leak the in-flight slot while ALSO never
    // incrementing the run's error count.
    else if (signal?.aborted === true) skipRequest(runId, mark);
    else failRequest(runId, mark, error);
  };
  try {
    for await (const event of inner) {
      // EVERY generated carrier opens the window (ADR-0046 §3): a thinking
      // model emits its reasoning as `response.reasoning.delta`, and the engine
      // counts those tokens in `usage.outputTokens`. Opening the window only at
      // the first answer token divided reasoning-inclusive tokens by an
      // answer-only window and reported a rate several times the real one.
      if (
        event.type === 'response.output_text.delta' ||
        event.type === 'response.reasoning.delta' ||
        event.type === 'response.reasoning_summary.delta' ||
        event.type === 'response.refusal.delta' ||
        event.type === 'response.function_call.arguments.delta'
      ) {
        markGeneratedDelta(mark);
      } else if (event.type === 'response.usage') {
        usage = {
          inputTokens: event.usage?.inputTokens,
          outputTokens: event.usage?.outputTokens,
          cachedInputTokens: event.usage?.cachedInputTokens,
        };
      }
      yield event;
    }
    settle();
  } catch (err) {
    settle(err);
    throw err;
  } finally {
    // An early `break` by the consumer closes this generator without reaching
    // the loops' end — settle there too, so an aborted request still counts.
    settle();
  }
}

/**
 * The registrations the pooled builder injects, one per installed model.
 *
 * `tier: undefined` is load-bearing: a local model joins NO pool unless a
 * MANUAL tier member list claims `local/<id>` explicitly. `autoTier` is
 * stamped so that claim is replayed like every other direct-pool model; the
 * auto policy still excludes provider `local`, so the stamp never puts a
 * local model into an auto rung. Never auto-entering `auto` is the
 * difference between "I run this deliberately" and "the router quietly decided
 * to burn my GPU".
 *
 * `pricing: 0` is a DECLARED fact, not ADR-0035's banned fabrication: local
 * inference's marginal cost is genuinely zero, so cost surfaces read a true
 * number instead of "unknown".
 *
 * A DISABLED model (`InstalledModel.enabled === false`) registers NOTHING: it
 * stays a registry row (re-enableable from the installed-models page) but no
 * client catalog shows it and no request can address it. Ids therefore never
 * flap in client configs while a model is off — the same promise ADR-0044 §3
 * already makes for a stopped run.
 */
export function localModelRegistrations(): ModelRegistration[] {
  const out: ModelRegistration[] = [];
  for (const model of listInstalledModels()) {
    if (model.enabled === false) continue;
    out.push(registrationFor(model));
  }
  return out;
}

/**
 * The served context window, taken from the host-side last-launch forms
 * (`launchDefaults.<engine>.ctx`). The registration is what the gateway's
 * pre-dial context budget reads; without it every local model fell back to
 * the 16 384-token default even when the run served 32 768, so a request the
 * engine could take was refused before dial. Highest declared ctx across
 * engines wins (a multi-engine record's installed engines are alternatives,
 * and `meta.maxCtx` is the file's theoretical ceiling — never the served
 * window, so it is deliberately NOT used). Absent when no launch was ever
 * recorded: the budget keeps its default rather than inventing a number.
 */
function localContextWindow(model: InstalledModel): number | undefined {
  let max: number | undefined;
  for (const form of Object.values(model.launchDefaults ?? {})) {
    const ctx = form?.ctx;
    if (typeof ctx === 'number' && Number.isSafeInteger(ctx) && ctx > 0) {
      max = max === undefined ? ctx : Math.max(max, ctx);
    }
  }
  return max;
}

function registrationFor(model: InstalledModel): ModelRegistration {
  const contextWindow = localContextWindow(model);
  const hasProjector = Boolean(model.companions?.some((c) => c.role === 'projector'));
  return {
    id: localModelId(model),
    provider: LOCAL_PROVIDER_ID,
    upstreamModel: servedNameFor(model),
    // No home tier: see the note above — membership is opt-in.
    // The stamp lets a manual member list claim and replay this id; auto
    // admission still refuses provider `local`.
    autoTier: true,
    tier: undefined,
    pricing: { input: 0, output: 0, cacheRead: 0 },
    wire: 'openai-chat',
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    // Only declare vision explicitly when a projector companion is installed;
    // leave other local models undeclared (`unknown`) so externally discovered
    // projectors are never falsely excluded.
    ...(hasProjector ? { modalities: { input: ['text', 'image'], output: ['text'] } } : {}),
  };
}
