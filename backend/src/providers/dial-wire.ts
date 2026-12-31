/**
 * Prefer-native southbound dial from a model's `protocols[]` (ADR-0033).
 *
 * One attempt speaks exactly one wire. Selection:
 *  1. inbound surface id if listed in `protocols`
 *  2. first declaration-order entry that admits the canonical request
 *  3. first unknown wire, or the first refusal if all wires refuse
 *
 * Step 2 SKIPS a refusing wire but never re-orders for fidelity: see the
 * declaration-order comment in {@link pickDialWireDecision} for why a mid-session
 * carrier swap is a cache-integrity defect rather than an upgrade.
 */

import type { CanonicalRequest } from '../ir/types.js';
import type { ProtocolId } from '../ir/types.js';
import { assertCanonicalRequestSupported } from '../ir/validate.js';
import { resolveEffectiveCapabilities, type ModelCapabilityHints } from '../ir/capabilities.js';
import { planCacheMarkers } from '../ir/cache-markers.js';
import { degradePortableChatRequest } from '../ir/portable-chat-compat.js';
import { stripResponsesControlsForNonResponses } from '../ir/responses-controls.js';
import { stripForeignOpaqueState } from '../ir/opaque-state.js';
import { IrUnsupportedError } from '../ir/errors.js';
import type { WireKind } from './wire.js';
import { primaryProtocol } from './protocols-field.js';

const CORE_SURFACE_WIRES = new Set<string>([
  'openai-chat',
  'openai-responses',
  'anthropic-messages',
]);

/**
 * The selected wire PLUS what the encodability scan learned about it.
 *
 * `admitted` is tri-state on purpose:
 * - `true`  — the scan ran and this wire accepts the canonical request;
 * - `false` — the scan ran and it refuses; `refusal` is the gate's own error;
 * - `undefined` — UNKNOWN. No scan ran (the inbound-match short circuit) or the
 *   wire is a plugin/decision id the capability matrix does not describe. An
 *   unknown answer must never authorise a caller to skip the attempt.
 */
export interface DialWirePick {
  wire: WireKind;
  admitted: boolean | undefined;
  refusal?: IrUnsupportedError;
  /**
   * Cache controls (breakpoints or a request-level key) this wire accepts but
   * cannot use, so it drops them (ADR-0053). Present only when the scan ran AND
   * admitted — an unknown or refused wire has no plan. Reported so the drop is
   * never silent; it costs no bytes.
   */
  droppedCacheMarkers?: number;
}

interface Admission {
  admitted: boolean | undefined;
  refusal?: IrUnsupportedError;
  droppedCacheMarkers?: number;
}

function hasToolResultMedia(ir: CanonicalRequest): boolean {
  if (!Array.isArray(ir?.input)) return false;
  for (const item of ir.input) {
    if (item.type !== 'tool_result') continue;
    for (const part of item.content) {
      if (part.type !== 'text') return true;
    }
  }
  return false;
}

function admits(ir: CanonicalRequest, protocol: string, model?: ModelCapabilityHints): Admission {
  if (!CORE_SURFACE_WIRES.has(protocol) && protocol !== 'google-gemini') {
    // Plugin / decision wires: capability matrix may not list them; keep them
    // eligible only via inbound match or as declaration fallback.
    return { admitted: undefined };
  }
  try {
    // Cross-protocol candidates strip opaque state the target cannot verify
    // before encoding; probe the same shape so a signed inbound history never
    // looks like a structural refusal. Inside the try so any unexpected throw is
    // classified as a refusal, never escaping as a raw error (the gate's contract).
    const normalized = stripForeignOpaqueState(protocol === 'openai-responses' ? ir.input : stripResponsesControlsForNonResponses(ir).input, protocol as ProtocolId);
    const base = normalized === ir.input ? ir : { ...ir, input: normalized };
    const probe = protocol === 'openai-responses' ? base : stripResponsesControlsForNonResponses(base);
    // Scan with the SAME carrier-extension policy the dialing executor uses: the
    // generic Chat wire (and the plugin chat bridge) always dials with
    // `carrierExtensions: false`, so a foreign cache marker is stripped there, not
    // refused (AGENTS.md cache-integrity gate). Scanning without the strip would
    // make this verdict stricter than the wire it describes and skip a candidate
    // that would in fact have served.
    assertCanonicalRequestSupported(probe, protocol as ProtocolId, {
      stripCarrierExtensions: protocol === 'openai-chat',
      model,
    });
    const { dropped } = planCacheMarkers(probe, protocol);
    return dropped > 0 ? { admitted: true, droppedCacheMarkers: dropped } : { admitted: true };
  } catch (err) {
    // Only the gate's own typed refusal describes the wire; anything else is an
    // unexpected throw and stays an unattributed `false` (never a skippable one).
    return err instanceof IrUnsupportedError ? { admitted: false, refusal: err } : { admitted: false };
  }
}

/** Wires that dial through the portable projection before their strict gate. */
const PORTABLE_PROJECTION_WIRES = new Set<string>([
  'openai-chat',
  'openai-responses',
  'anthropic-messages',
  'google-gemini',
]);

/**
 * Second-chance admission: a wire whose contract has no field for one of the
 * portable projections (hosted/custom tool definitions, a reasoning item's
 * prompt-bearing `summary[]`, output-shaping controls such as the Responses
 * `include` list or Gemini `thinkingConfig.includeThoughts`) is scanned AGAIN
 * with the same projection its executor will render
 * (`degradePortableChatRequest(probe, protocol)`) — so only a remaining refusal
 * is real. Returns `undefined` when the projection changes nothing, so an
 * unrelated refusal is never re-scanned.
 */
function admitsAfterPortableProjection(
  ir: CanonicalRequest,
  protocol: string,
  model?: ModelCapabilityHints,
): Admission | undefined {
  if (!PORTABLE_PROJECTION_WIRES.has(protocol)) return undefined;
  try {
    const normalized = stripForeignOpaqueState(protocol === 'openai-responses' ? ir.input : stripResponsesControlsForNonResponses(ir).input, protocol as ProtocolId);
    const base = normalized === ir.input ? ir : { ...ir, input: normalized };
    const probe = protocol === 'openai-responses' ? base : stripResponsesControlsForNonResponses(base);
    const projection = degradePortableChatRequest(probe, protocol);
    if (projection.request === probe) return undefined;
    const stripCarrierExtensions = protocol === 'openai-chat';
    assertCanonicalRequestSupported(projection.request, protocol as ProtocolId, { stripCarrierExtensions, model });
    const { dropped } = planCacheMarkers(projection.request, protocol);
    return dropped > 0 ? { admitted: true, droppedCacheMarkers: dropped } : { admitted: true };
  } catch (err) {
    return err instanceof IrUnsupportedError ? { admitted: false, refusal: err } : { admitted: false };
  }
}

/**
 * Pick the outbound wire for this attempt and report whether it can encode the
 * request. The orchestrator uses the scan to skip a candidate that can NEVER
 * serve THIS request without spending a failover slot on it; `pickDialWire`
 * stays the wire-only view for callers that do not need the verdict.
 *
 * @param protocols ordered dial set (already resolved for the model)
 * @param inboundWire client surface protocol id, when known
 * @param request canonical IR for capability escalate
 * @param model optional model modality/compatibility hints for dual-axis gating
 */
export function pickDialWireDecision(
  protocols: readonly string[] | undefined,
  inboundWire: string | undefined,
  request: CanonicalRequest,
  model?: ModelCapabilityHints,
): DialWirePick {
  const list = protocols && protocols.length > 0 ? [...protocols] : [primaryProtocol(undefined)];
  const inbound = inboundWire?.trim();
  const toolMedia = hasToolResultMedia(request);
  // Lossless-first override for multimodal tool results: when a single model
  // declares BOTH a native `tool_result` wire (Responses / Anthropic / Gemini 3+)
  // and a text-only wire (Chat / legacy Gemini), pick the first admitting native
  // wire so screenshots/PDFs are not silently replaced with `[<kind> omitted]`.
  // Ordinary requests without tool-result media keep declaration order & inbound
  // short-circuit unchanged for prefix-cache stability.
  if (toolMedia && list.length > 1) {
    const hasNative = list.some((id) =>
      (CORE_SURFACE_WIRES.has(id) || id === 'google-gemini') &&
      resolveEffectiveCapabilities(id as ProtocolId, model).toolResultContent === 'native');
    const hasTextOnly = list.some((id) =>
      (CORE_SURFACE_WIRES.has(id) || id === 'google-gemini') &&
      resolveEffectiveCapabilities(id as ProtocolId, model).toolResultContent === 'text-only');
    if (hasNative && hasTextOnly) {
      for (const id of list) {
        if (!CORE_SURFACE_WIRES.has(id) && id !== 'google-gemini') continue;
        if (resolveEffectiveCapabilities(id as ProtocolId, model).toolResultContent !== 'native') continue;
        const admission = admits(request, id, model);
        if (admission.admitted) {
          return admission.droppedCacheMarkers === undefined
            ? { wire: id as WireKind, admitted: true }
            : { wire: id as WireKind, admitted: true, droppedCacheMarkers: admission.droppedCacheMarkers };
        }
      }
      for (const id of list) {
        if (!CORE_SURFACE_WIRES.has(id) && id !== 'google-gemini') continue;
        if (resolveEffectiveCapabilities(id as ProtocolId, model).toolResultContent !== 'native') continue;
        const viaDegrade = admitsAfterPortableProjection(request, id, model);
        if (viaDegrade?.admitted) {
          return viaDegrade.droppedCacheMarkers === undefined
            ? { wire: id as WireKind, admitted: true }
            : { wire: id as WireKind, admitted: true, droppedCacheMarkers: viaDegrade.droppedCacheMarkers };
        }
      }
    }
  }
  if (inbound && list.includes(inbound)) {
    // When model modality/compatibility hints are absent, preserve the legacy
    // UNKNOWN short-circuit contract. When hints ARE present, verify the model
    // actually supports the requested modalities before dialing.
    const hasModelHints = Boolean(
      model &&
      (model.modalities ||
        model.compatibility ||
        model.toolCall !== undefined ||
        model.structuredOutput !== undefined),
    );
    if (!hasModelHints) {
      return { wire: inbound as WireKind, admitted: undefined };
    }
    const inboundAdmission = admits(request, inbound, model);
    if (inboundAdmission.admitted !== false) {
      return inboundAdmission.droppedCacheMarkers === undefined
        ? { wire: inbound as WireKind, admitted: inboundAdmission.admitted }
        : { wire: inbound as WireKind, admitted: inboundAdmission.admitted, droppedCacheMarkers: inboundAdmission.droppedCacheMarkers };
    }
  }
  let refusal: IrUnsupportedError | undefined;
  let unknownWire: WireKind | undefined;
  let degraded: { wire: WireKind; droppedCacheMarkers?: number } | undefined;
  let degradedRefusal: { wire: WireKind; refusal: IrUnsupportedError } | undefined;
  // Declaration order decides, full stop. A wire that ADMITS the request is
  // never traded for a nominally more faithful one: swapping carriers changes
  // the rendered prompt, so a mid-session swap (a failed tool result appearing,
  // then not appearing, in the history) cold-starts the prefix cache in both
  // directions for a session that was otherwise hitting it. Fidelity is the
  // request's property, not a tie-breaker over the operator's declared order.
  const hasModelHints = Boolean(
    model &&
    (model.modalities ||
      model.compatibility ||
      model.toolCall !== undefined ||
      model.structuredOutput !== undefined),
  );
  for (const id of list) {
    if (inbound && id === inbound && !hasModelHints) continue;
    const admission = admits(request, id, model);
    if (admission.admitted) {
      return admission.droppedCacheMarkers === undefined
        ? { wire: id as WireKind, admitted: true }
        : { wire: id as WireKind, admitted: true, droppedCacheMarkers: admission.droppedCacheMarkers };
    }
    if (admission.refusal) {
      refusal ??= admission.refusal;
      if (degraded === undefined) {
        const viaDegrade = admitsAfterPortableProjection(request, id, model);
        if (viaDegrade?.admitted) {
          degraded = viaDegrade.droppedCacheMarkers === undefined
            ? { wire: id as WireKind }
            : { wire: id as WireKind, droppedCacheMarkers: viaDegrade.droppedCacheMarkers };
        } else if (viaDegrade?.refusal) {
          degradedRefusal ??= { wire: id as WireKind, refusal: viaDegrade.refusal };
        }
      }
    } else unknownWire ??= id as WireKind;
  }
  // A conclusive refusal requires every wire to have refused. Prefer a
  // verified admission above, then try the earliest unclassified wire, then the
  // portable projection's second chance before reporting a refusal.
  if (unknownWire !== undefined) return { wire: unknownWire, admitted: undefined };
  if (degraded !== undefined) {
    return degraded.droppedCacheMarkers === undefined
      ? { wire: degraded.wire, admitted: true }
      : { wire: degraded.wire, admitted: true, droppedCacheMarkers: degraded.droppedCacheMarkers };
  }
  // Declaration fallback: the wire the gate will refuse on at encode time, and
  // the refusal it will be, so a caller can report it without re-deriving it.
  const fallbackWire = list[0] as WireKind;
  const fallbackRefusal =
    degradedRefusal?.wire === fallbackWire ? degradedRefusal.refusal : refusal;
  return fallbackRefusal
    ? { wire: fallbackWire, admitted: false, refusal: fallbackRefusal }
    : { wire: fallbackWire, admitted: undefined };
}

/**
 * Wire-only view of {@link pickDialWireDecision}.
 * @param protocols ordered dial set (already resolved for the model)
 * @param inboundWire client surface protocol id, when known
 * @param request canonical IR for capability escalate
 * @param model optional model modality/compatibility hints for dual-axis gating
 */
export function pickDialWire(
  protocols: readonly string[] | undefined,
  inboundWire: string | undefined,
  request: CanonicalRequest,
  model?: ModelCapabilityHints,
): WireKind {
  return pickDialWireDecision(protocols, inboundWire, request, model).wire;
}

/**
 * One candidate this attempt could not even ENCODE, recorded so the trace states
 * why a member of the chain never served (ADR-0033 amendment: a structural
 * refusal is a verdict about the pair (wire × request shape), so it is reported
 * apart from failover instead of being counted as a failed attempt).
 */
export interface StructuralSkip {
  model: string;
  wire: string;
  /** Gate code, e.g. `extension_part`, `cache_retention`, `content_signature`. */
  code: string;
  /** Dial-context message, identical to what the client would have received. */
  message: string;
}
