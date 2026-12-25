/**
 * `routing.auto.workProfile` → the criteria variant the routing judge reads
 * (ADR-0001 §4a).
 *
 * The whole decision is ONE question: which ladder does this request's tier
 * question carry? Nothing else moves — the default tier stays `plus`, the
 * adoption floor and `allowedTiers` still gate the answer, and a client tier
 * pin / mode pin / combo / route entry still outranks the judge entirely.
 *
 * `auto` is a CLOSED classification, never a guess:
 *   1. an operator pin (`coding` / `general`) wins outright;
 *   2. a family the client table classifies (`CLIENT_WORK_KINDS`) names the
 *      variant — a coding agent's traffic is software work, a chat frontend's
 *      is knowledge work;
 *   3. anything the table leaves unclassified (an SDK, an HTTP library, an
 *      editor host, an unknown User-Agent, no fingerprint at all) falls back to
 *      REQUEST SHAPE: tools or tool history mean an agent loop, so the coding
 *      criteria read; otherwise the neutral `balanced` ladder does.
 *
 * `balanced` is therefore never "the coding one, but worse" — it is the ladder
 * with no domain assumption, and every unclassifiable request reads it.
 */
import type { CriteriaProfile, WorkProfile } from '../types/router.js';
import { clientWorkKindOf } from '../utils/client-families.js';

/** The request facts the resolver is allowed to look at. */
export interface WorkProfileInput {
  /**
   * Resolved client family id (`clientFamilyOfFingerprint` / the orchestrator's
   * `clientFamiliesOf(...)[0]?.id`). Absent when the request carried no usable
   * fingerprint — which is an `unknown` kind, not an error.
   */
  clientFamily?: string;
  /** `extractRequestCapabilities(request).needsTools` — tools or tool history. */
  needsTools: boolean;
}

/**
 * Resolve one request's criteria variant. Never throws: an unrecognized
 * `configured` value (a hand-edited file, a stale console tab) behaves exactly
 * like `auto`, which is also what `sanitizeRoutingInput` normalizes it to.
 */
export function resolveCriteriaProfile(
  configured: WorkProfile | undefined,
  input: WorkProfileInput,
): CriteriaProfile {
  if (configured === 'coding' || configured === 'general') return configured;
  const kind = clientWorkKindOf(input.clientFamily);
  if (kind === 'coding') return 'coding';
  if (kind === 'general') return 'general';
  return input.needsTools ? 'coding' : 'balanced';
}
