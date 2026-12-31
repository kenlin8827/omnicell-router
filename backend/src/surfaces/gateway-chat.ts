import type { PipelineOrchestrator } from '../pipeline/orchestrator.js';
import { dispatchSurface } from './dispatch.js';
import { chatSurface } from './chat.js';
import type { ModelAccessGate, TransportContext } from './types.js';
import type {
  GatewayCatalog,
  GatewayChatOptions,
  GatewayChatSink,
  GatewayClientFingerprint,
  GatewayModelResolution,
} from '../plugins/types.js';
import { CLIENT_HINT_HEADER } from '../utils/client-families.js';
import { resolveModel } from '../providers/model-resolution.js';
import { GatewayCatalogProjection } from './gateway-catalog.js';
import { loadConfig } from '../config/index.js';
import type { ApiKeyConfig, ModelRegistration } from '../config/types.js';
import { checkModelAccess, getModelAccessPolicy } from '../auth/model-access.js';
import { isApiKeyUsable } from '../auth/api-keys.js';
import { apiKeySubject, getRateLimiter } from '../ratelimit/rate-limiter.js';
import { recordRateLimitEvent } from '../ratelimit/event-log.js';

/**
 * In-process chat seam for client-gateway plugins (ADR-0017).
 *
 * `startIngressProxy` wires the services once with the live orchestrator; a
 * gateway then runs ONE canonical OpenAI-shaped completion through the SAME
 * `dispatchSurface` pipeline as /v1/chat/completions — model resolution,
 * tiers, breakers, captures all apply — and receives exactly the SSE frames
 * the /v1 wire would have written. The transport below is the third
 * implementation of the frozen TransportContext terminal-send discipline
 * (Fastify shim, node-http, now callback sink).
 *
 * Key binding (ADR-0017 §4): OCR-routed turns REQUIRE an identity — the
 * CONNECT credential of the tunnel, else the plugin's console-picked
 * `accountKeyId`. With neither, the turn is refused with 401: proxy admission
 * is transport, model usage is keyed. When a key is present its inbound
 * `apiKeys[].limits` are consumed, `modelAccess` gates the requested model, and
 * usage/capture attribute to it. Vendor-native requests are relayed
 * byte-verbatim and never enter this seam, so passthrough keeps working with
 * no key at all.
 *
 * Capture: gateway-driven completions have no client request object, so
 * `captureProcessContext()` returns only the bound key identity — the chat
 * pipeline records the turn with key attribution but no synthetic HTTP exchange.
 */

export interface GatewayChatRunOptions extends GatewayChatOptions {
  /** Console-picked `apiKeys[].id` the OCR-routed turn is charged to. */
  keyId?: string;
}

/** Max characters kept from one display-only client fingerprint field. */
const MAX_CLIENT_FINGERPRINT_CHARS = 512;

function fingerprintHeaderValue(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > MAX_CLIENT_FINGERPRINT_CHARS
    ? cleaned.slice(0, MAX_CLIENT_FINGERPRINT_CHARS)
    : cleaned;
}

/**
 * Turn the plugin-supplied fingerprint into the ONLY headers the synthetic
 * gateway transport carries. Both are display-only inputs to trace/session
 * classification (ADR-0002), never identities; nothing else from the inbound
 * request is forwarded.
 */
function clientFingerprintHeaders(fp: GatewayClientFingerprint | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  const userAgent = fingerprintHeaderValue(fp?.userAgent);
  if (userAgent) headers['user-agent'] = userAgent;
  const clientHint = fingerprintHeaderValue(fp?.clientHint);
  if (clientHint) headers[CLIENT_HINT_HEADER] = clientHint;
  return headers;
}

export interface GatewayChatServices {
  /** One canonical chat completion; terminal discipline via the sink. */
  run(
    body: Record<string, unknown>,
    sink: GatewayChatSink,
    signal: AbortSignal | undefined,
    opts?: GatewayChatRunOptions
  ): Promise<void>;
  /** Current routing surface (+ capability map) for AvailableModels-style fabrication. */
  catalog(): GatewayCatalog;
  /** Wait for the catalog capability snapshot to reflect the live registry/catalog. */
  refreshCatalog?(): Promise<void>;
  /** Draw-free description of what an id addresses (see resolveModel). */
  resolveModel?(modelId: string): GatewayModelResolution;
}

function explicitResolution(
  kind: 'registered' | 'variant' | 'legacy',
  model: ModelRegistration,
  rawModelId: string,
  factModelName?: string
): GatewayModelResolution {
  return {
    kind,
    rawModelId,
    factModelId: model.id,
    provider: model.provider,
    ...(model.wire ? { wire: model.wire } : {}),
    ...(factModelName ? { factModelName } : {}),
  };
}

let services: GatewayChatServices | undefined;

/** Wired once by ingress-proxy/index.ts (it holds the orchestrator). */
export function setGatewayChatServices(s: GatewayChatServices | undefined): void {
  services = s;
}

/** Lookup for the plugin-host SDK (undefined = core not booted yet). */
export function getGatewayChatServices(): GatewayChatServices | undefined {
  return services;
}

/** Resolve a console-bound `apiKeys[].id` to its live config. */
export type GatewayKeyResolver = (keyId: string) => ApiKeyConfig | undefined;

const lookupConfiguredKey: GatewayKeyResolver = (id) =>
  (loadConfig().apiKeys ?? []).find((k) => k.id === id);

/** Bound key config, or undefined when the id is absent/unknown/disabled/expired. */
export function resolveGatewayKey(
  keyId: string | undefined,
  lookup: GatewayKeyResolver = lookupConfiguredKey
): ApiKeyConfig | undefined {
  const id = keyId?.trim();
  if (!id) return undefined;
  const key = lookup(id);
  return key && isApiKeyUsable(key) ? key : undefined;
}

/** Build the services over an orchestrator: dispatch + callback transport. */
export function buildGatewayChatServices(
  orchestrator: PipelineOrchestrator,
  resolveKey: GatewayKeyResolver = lookupConfiguredKey
): GatewayChatServices {
  // ONE projection per boot: the capability map is rebuilt in the background
  // when the registry drifts, so the synchronous `catalog()` seam stays free
  // of per-request aggregation.
  const catalog = new GatewayCatalogProjection(orchestrator.getRegistry(), async () =>
    (await import('../opencode/catalog/repository.js')).catalogRepository.list()
  );
  return {
    catalog: () => catalog.get(),
    refreshCatalog: () => catalog.ensureFresh(),
    // Registry ladder plus the catalog name snapshot — no session, no
    // selection, no cursor advance. This is the same ladder the chat dispatch
    // will walk, so an explicit ref's physical model (and therefore its prompt
    // family) is known up front; the display name is the last family signal
    // when the id and upstream name are both opaque.
    resolveModel: (modelId) => {
      const resolved = resolveModel(modelId, orchestrator.getRegistry());
      switch (resolved.kind) {
        case 'registered':
          return explicitResolution(
            'registered',
            resolved.model,
            modelId,
            catalog.nameOf(resolved.model.id)
          );
        case 'legacy':
          return explicitResolution(
            'legacy',
            resolved.model,
            modelId,
            catalog.nameOf(resolved.model.id)
          );
        case 'variant':
          return {
            ...explicitResolution(
              'variant',
              resolved.model,
              modelId,
              catalog.nameOf(resolved.model.id)
            ),
            variantId: resolved.variantId,
          };
        case 'tier':
          return { kind: 'tier', rawModelId: modelId };
        case 'combo':
          return { kind: 'combo', rawModelId: modelId };
        case 'auto':
          return { kind: 'auto', rawModelId: modelId };
        case 'unresolved':
          return { kind: 'unresolved', rawModelId: modelId };
        case 'error':
          return { kind: 'unknown', rawModelId: modelId, error: resolved.message };
      }
    },
    run: async (body, sink, signal, opts) => {
      const boundKeyId = opts?.keyId?.trim() ?? '';
      const key = resolveGatewayKey(boundKeyId, resolveKey);
      if (!key) {
        // No identity = no OCR routing. Vendor-native requests never reach this
        // seam, so passthrough keeps working without a key; only our own
        // inference is refused. This is the policy split: proxy admission is
        // transport (it carries no identity at all, ADR-0008 §3), model usage is
        // keyed.
        sink.onJson(401, {
          error: {
            message: boundKeyId
              ? `Bound API key '${boundKeyId}' is missing, disabled or expired — pick a valid key in Client Hub`
              : 'OCR routing requires an API key: bind one to this plugin in Client Hub (proxy admission carries no credential)',
            type: 'invalid_request_error',
            code: 'invalid_api_key',
          },
        });
        return;
      }

      // Promise.withResolvers is unavailable on the backend tsconfig lib.
      let resume: (() => void) | undefined;
      const finished = new Promise<void>((resolve) => {
        resume = resolve;
      });
      let terminaled = false;
      const subject = apiKeySubject(key.id);
      let tokenEstimate = 0;
      const releaseReservation = (): void => {
        if (subject && tokenEstimate > 0) getRateLimiter().releaseEstimate(subject, tokenEstimate);
      };
      const terminal = (fn: () => void): void => {
        if (terminaled) return;
        terminaled = true;
        releaseReservation();
        fn();
        resume?.();
      };

      // Inbound admission, the same contract the Fastify auth gate enforces
      // (apiKeys[].limits): ONE request slot per admitted turn, plus the
      // chars/4 token pre-reservation released at the terminal.
      {
        let estimate = 0;
        try {
          estimate = Math.ceil(JSON.stringify(body).length / 4);
        } catch {
          estimate = 0; // estimation must never gate a request by itself failing
        }
        const rl = getRateLimiter();
        const verdict =
          estimate > 0 ? rl.tryDispatchWithEstimate(subject, estimate) : rl.tryDispatch(subject);
        if (!verdict.allowed) {
          const retryAfterSec = Math.max(1, Math.ceil(verdict.retryAfterMs / 1000));
          recordRateLimitEvent({
            direction: 'inbound',
            kind: 'denied',
            subject,
            rule: verdict.rule,
            limitedBy: verdict.limitedBy,
            limit: verdict.limit,
            used: verdict.used,
            retryAfterMs: verdict.retryAfterMs,
            apiKeyName: key.name,
            note: 'gateway-routed turn',
          });
          sink.onJson(
            429,
            {
              error: {
                message: `Rate limit exceeded (${verdict.rule}); retry after ${retryAfterSec}s`,
                type: 'rate_limit_error',
                code: 'rate_limit_exceeded',
                param: verdict.limitedBy,
              },
            },
            {
              'retry-after': String(retryAfterSec),
              'ratelimit-limit': String(verdict.limit),
              'ratelimit-remaining': '0',
              'ratelimit-reset': String(retryAfterSec),
            }
          );
          return;
        }
        tokenEstimate = estimate;
      }

      const access: ModelAccessGate = {
        kind: 'key',
        keyId: key.id,
        keyName: key.name,
        policy: getModelAccessPolicy(key),
        enforce: (requestedModel: string) => {
          const verdict = checkModelAccess(orchestrator.getRegistry(), key, requestedModel);
          if (verdict.ok) return true;
          terminal(() =>
            sink.onJson(403, {
              error: {
                message: verdict.message,
                type: 'invalid_request_error',
                code: 'model_not_allowed',
              },
            })
          );
          return false;
        },
      };

      const t: TransportContext = {
        method: 'POST',
        url: '/gateway-chat',
        headers: clientFingerprintHeaders(opts?.clientHeaders),
        clientIp: undefined,
        access,
        captureProcessContext: () => (key ? { clientKey: { id: key.id, name: key.name } } : {}),
        sendJson: (status, payload, headers) =>
          terminal(() => {
            try {
              sink.onJson(status, payload, headers);
            } catch {
              // A gateway sinking the terminal answer must not break the pipeline.
            }
          }),
        // Verbatim origin relay for the gateway: keep the bytes
        // protocol-faithful — SSE bodies flow through the chunk path
        // unchanged, anything else surfaces as a JSON terminal.
        relayUpstream: (up) => {
          const isSse = String(up.headers['content-type'] ?? '').includes('text/event-stream');
          if (!isSse) {
            const chunks: Buffer[] = [];
            up.stream.on('data', (c: Buffer) => chunks.push(c));
            up.stream.on('end', () =>
              terminal(() => {
                try {
                  sink.onJson(up.statusCode, { gatewayRelayBody: Buffer.concat(chunks).toString('utf8') });
                } catch {}
              })
            );
            up.stream.on('error', () => terminal(() => sink.onJson(502, { error: { message: 'Upstream relay failed' } })));
            return;
          }
          up.stream.on('data', (c: Buffer) => {
            try {
              sink.onChunk(c.toString('utf8'));
            } catch {}
          });
          up.stream.on('end', () => terminal(() => sink.onEnd()));
          up.stream.on('error', () => terminal(() => sink.onEnd()));
        },
        beginSse: () => {
          // Gateway sink owns the wire; headers are a no-op here.
        },
        writeSseChunk: (chunk) => {
          try {
            sink.onChunk(chunk);
          } catch {}
        },
        endSse: () => terminal(() => sink.onEnd()),
        isClientGone: () => signal?.aborted === true,
        clientAbortSignal: () => signal,
        logError: (err, message) => {
          console.error(`[OCR] gateway-chat: ${message}`, err instanceof Error ? err.message : String(err));
        },
      };
      // dispatchSurface never throws past terminal sends (pipeline's own catch);
      // a pre-terminal throw lands here → single JSON error terminal.
      try {
        await dispatchSurface(t, chatSurface, orchestrator, body);
      } catch {
        terminal(() => sink.onJson(500, { error: { message: 'Internal Router Error', type: 'api_error' } }));
      }
      return finished;
    },
  };
}
