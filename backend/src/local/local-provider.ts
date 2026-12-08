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
import type { ModelRegistration, ProviderConfig } from '../config/types.js';
import { activeRunFor, servedNameFor, type LocalRun } from './runner.js';
import { beginRequest, completeRequest, failRequest, markGeneratedDelta, skipRequest } from './run-stats.js';
import { listInstalledModels, readInstalledModels, type InstalledModel } from './model-store.js';
import { engineById } from './engines.js';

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

  private resolve(model: ModelRegistration): { base: string; upstream: ModelRegistration } {
    const installedId = installedIdFromLocal(model.id);
    const resolved = installedId ? localBaseFor(installedId) : null;
    if (!resolved) {
      // Distinguish "registered but not running" from "not a local model at
      // all": the second is a bug in the caller, the first is an operator state.
      if (!installedId) throw new Error(`provider '${LOCAL_PROVIDER_ID}' cannot serve '${model.id}' (not a local model id)`);
      throw new LocalRunInactiveError(model.id, activeRunFor(installedId));
    }
    // Some engines cannot be TOLD their served model id (ADR-0045 §3): a
    // facade that derives its advertised id from the `--model` path it was
    // launched with answers 404 for any other spelling. The upstream `model`
    // field is rewritten to the path; the registration's served name — what
    // the console shows and clients address — is unchanged.
    const rewrite = engineById(resolved.run.engine)?.runtime?.upstreamModelId;
    if (rewrite && installedId) {
      const record = readInstalledModels()[installedId];
      const upstreamModel = rewrite({
        modelPath: record?.filePath ?? '',
        ...(record?.name ? { name: record.name } : {}),
      });
      if (upstreamModel && upstreamModel !== model.upstreamModel) {
        return { base: resolved.base, upstream: { ...model, upstreamModel } };
      }
    }
    return { base: resolved.base, upstream: model };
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
      return this.resolve(model).base;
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
    credential?: CallCredential
  ): Promise<CanonicalResponse> {
    // Accounting seam (ADR-0046 §2): this decorator is the one place that knows
    // WHICH run answers and what the request cost. The gauges are released in
    // `finally` so a throw can never leak an in-flight slot.
    const runId = this.runIdFor(model);
    const mark = beginRequest(runId);
    let base: string;
    let upstream: ModelRegistration;
    try {
      const resolved = this.resolve(model);
      base = resolved.base;
      upstream = resolved.upstream;
    } catch (err) {
      // `local_run_inactive` is an operator state, not a failure: release the
      // gauge and count NOTHING (ADR-0046 §2). Any other refusal is a real error.
      if (err instanceof LocalRunInactiveError) skipRequest(runId, mark);
      else failRequest(runId, mark, err);
      throw err;
    }
    try {
      const response = await this.innerAt(base).createCompletion(
        request,
        upstream,
        upstreamEventContext,
        credential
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
      failRequest(runId, mark, err);
      throw err;
    }
  }

  createStream(
    request: CanonicalRequest,
    model: ModelRegistration,
    upstreamEventContext?: UpstreamEventContext,
    credential?: CallCredential
  ): Promise<AsyncIterable<StreamEvent>> {
    // Both paths feed ONE accounting plane (ADR-0046 §2): the stream path
    // observes the same usage carrier the buffered path reads, as it passes
    // through. The wrapper is the accounting boundary — a consumer that stops
    // early still settles the gauges, because the inner iterator is closed in
    // `finally`.
    const runId = this.runIdFor(model);
    const mark = beginRequest(runId);
    let base: string;
    let upstream: ModelRegistration;
    try {
      const resolved = this.resolve(model);
      base = resolved.base;
      upstream = resolved.upstream;
    } catch (err) {
      if (err instanceof LocalRunInactiveError) skipRequest(runId, mark);
      else failRequest(runId, mark, err);
      throw err;
    }
    return this.innerAt(base)
      .createStream(request, upstream, upstreamEventContext, credential)
      .then((inner) => wrapStream(inner, runId, mark))
      .catch((err: unknown) => {
        failRequest(runId, mark, err);
        throw err;
      });
  }

  /** The run that will answer `model` — the same resolution `resolve()` dials.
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
  mark: ReturnType<typeof beginRequest>
): AsyncIterable<StreamEvent> {
  let usage: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number } = {};
  let settled = false;
  const settle = (error?: unknown): void => {
    if (settled) return;
    settled = true;
    if (error === undefined) completeRequest(runId, mark, usage, { streamed: true });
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
 * `tier: undefined` is load-bearing: a local model joins NO pool unless a tier
 * member list claims `local/<id>` explicitly. Never auto-entering `auto` is the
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

function registrationFor(model: InstalledModel): ModelRegistration {
  return {
    id: localModelId(model),
    provider: LOCAL_PROVIDER_ID,
    upstreamModel: servedNameFor(model),
    // No home tier: see the note above — membership is opt-in.
    tier: undefined,
    pricing: { input: 0, output: 0, cacheRead: 0 },
    wire: 'openai-chat',
  };
}
