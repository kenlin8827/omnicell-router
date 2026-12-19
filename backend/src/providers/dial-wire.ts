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
import { planCacheMarkers } from '../ir/cache-markers.js';
import { degradePortableChatTools } from '../ir/portable-chat-compat.js';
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
   * Cache markers this wire accepts but cannot place, so it drops them (ADR-0053).
   * Present only when the scan ran AND admitted — an unknown or refused wire has
   * no plan. Reported so the drop is never silent; it costs no bytes.
   */
  absorbedCacheMarkers?: number;
}

interface Admission {
  admitted: boolean | undefined;
  refusal?: IrUnsupportedError;
  absorbedCacheMarkers?: number;
}

function admits(ir: CanonicalRequest, protocol: string): Admission {
  if (!CORE_SURFACE_WIRES.has(protocol) && protocol !== 'google-gemini') {
    // Plugin / decision wires: capability matrix may not list them; keep them
    // eligible only via inbound match or as declaration fallback.
    return { admitted: undefined };
  }
  try {
    // Scan with the SAME carrier-extension policy the dialing executor uses: the
    // generic Chat wire (and the plugin chat bridge) always dials with
    // `carrierExtensions: false`, so a foreign cache marker is stripped there, not
    // refused (AGENTS.md cache-integrity gate). Scanning without the strip would
    // make this verdict stricter than the wire it describes and skip a candidate
    // that would in fact have served.
    assertCanonicalRequestSupported(ir, protocol as ProtocolId, {
      stripCarrierExtensions: protocol === 'openai-chat',
    });
    const { absorbed } = planCacheMarkers(ir, protocol);
    return absorbed > 0 ? { admitted: true, absorbedCacheMarkers: absorbed } : { admitted: true };
  } catch (err) {
    // Only the gate's own typed refusal describes the wire; anything else is an
    // unexpected throw and stays an unattributed `false` (never a skippable one).
    return err instanceof IrUnsupportedError ? { admitted: false, refusal: err } : { admitted: false };
  }
}

/** Second-chance admission: the portable Chat wire drops hosted/builtin and
 *  custom tools its contract cannot carry, so only a remaining refusal is real. */
function admitsAfterChatToolDegradation(ir: CanonicalRequest, protocol: string): Admission | undefined {
  if (protocol !== 'openai-chat') return undefined;
  const degraded = degradePortableChatTools(ir);
  if (degraded.dropped.length === 0) return undefined;
  try {
    assertCanonicalRequestSupported(degraded.request, protocol as ProtocolId, { stripCarrierExtensions: true });
    const { absorbed } = planCacheMarkers(degraded.request, protocol);
    return absorbed > 0 ? { admitted: true, absorbedCacheMarkers: absorbed } : { admitted: true };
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
 */
export function pickDialWireDecision(
  protocols: readonly string[] | undefined,
  inboundWire: string | undefined,
  request: CanonicalRequest,
): DialWirePick {
  const list = protocols && protocols.length > 0 ? [...protocols] : [primaryProtocol(undefined)];
  const inbound = inboundWire?.trim();
  if (inbound && list.includes(inbound)) {
    // No scan runs on this path: answering `true` would be a promise nothing
    // verified, and `false` would invent a refusal. Unknown is the honest state.
    return { wire: inbound as WireKind, admitted: undefined };
  }
  let refusal: IrUnsupportedError | undefined;
  let unknownWire: WireKind | undefined;
  let degraded: { wire: WireKind; absorbedCacheMarkers?: number } | undefined;
  let degradedRefusal: { wire: WireKind; refusal: IrUnsupportedError } | undefined;
  // Declaration order decides, full stop. A wire that ADMITS the request is
  // never traded for a nominally more faithful one: swapping carriers changes
  // the rendered prompt, so a mid-session swap (a failed tool result appearing,
  // then not appearing, in the history) cold-starts the prefix cache in both
  // directions for a session that was otherwise hitting it. Fidelity is the
  // request's property, not a tie-breaker over the operator's declared order.
  for (const id of list) {
    if (inbound && id === inbound) continue;
    const admission = admits(request, id);
    if (admission.admitted) {
      return admission.absorbedCacheMarkers === undefined
        ? { wire: id as WireKind, admitted: true }
        : { wire: id as WireKind, admitted: true, absorbedCacheMarkers: admission.absorbedCacheMarkers };
    }
    if (admission.refusal) {
      refusal ??= admission.refusal;
      if (degraded === undefined) {
        const viaDegrade = admitsAfterChatToolDegradation(request, id);
        if (viaDegrade?.admitted) {
          degraded = viaDegrade.absorbedCacheMarkers === undefined
            ? { wire: id as WireKind }
            : { wire: id as WireKind, absorbedCacheMarkers: viaDegrade.absorbedCacheMarkers };
        } else if (viaDegrade?.refusal) {
          degradedRefusal ??= { wire: id as WireKind, refusal: viaDegrade.refusal };
        }
      }
    } else unknownWire ??= id as WireKind;
  }
  // A conclusive refusal requires every wire to have refused. Prefer a
  // verified admission above, then try the earliest unclassified wire, then the
  // portable Chat wire's tool-kind degradation before reporting a refusal.
  if (unknownWire !== undefined) return { wire: unknownWire, admitted: undefined };
  if (degraded !== undefined) {
    return degraded.absorbedCacheMarkers === undefined
      ? { wire: degraded.wire, admitted: true }
      : { wire: degraded.wire, admitted: true, absorbedCacheMarkers: degraded.absorbedCacheMarkers };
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
 */
export function pickDialWire(
  protocols: readonly string[] | undefined,
  inboundWire: string | undefined,
  request: CanonicalRequest,
): WireKind {
  return pickDialWireDecision(protocols, inboundWire, request).wire;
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
