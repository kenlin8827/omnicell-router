/**
 * Gemini ingress path grammar — ONE source of truth for the surface, the
 * Fastify route registration and the capture recorder.
 *
 * Gemini addresses its model IN the URL path (`/v1beta/models/<model>:<action>`),
 * and OCR's gateway-visible model ids are `provider/model` composites (ADR-0003).
 * Clients paste that id into the path without percent-encoding the slash, so the
 * model segment spans multiple path segments; the route must match a wildcard
 * and a malformed `<model>:<action>` tail must be rejected loudly by the surface.
 */

/** Fastify route: the wildcard admits single-segment ids and multi-segment `provider/model` ids. */
export const GEMINI_ROUTE = '/v1beta/models/*';

/** One or more non-empty path segments; `:` is excluded so the action tail splits cleanly. */
export const GEMINI_MODEL_SEGMENTS = '[^:/]+(?:\\/[^:/]+)*';

/** `<model>:<action>` tail of a Gemini inference path (any prefix, MITM-friendly). */
export const GEMINI_PATH = new RegExp(`\\/v1beta\\/models\\/(${GEMINI_MODEL_SEGMENTS}):([^/]+)$`, 'i');

/** Inference-action paths only — surface detection and inference metering. */
export const GEMINI_INFER_PATH = new RegExp(
  `\\/v1beta\\/models\\/${GEMINI_MODEL_SEGMENTS}:(?:generateContent|streamGenerateContent)$`,
  'i'
);

/** Any path under the Gemini model mount (used to reject malformed tails loudly). */
export const GEMINI_MOUNT = /\/v1beta\/models\//i;

/** Request-line gate for the capture protocol badge (anchored at the path start). */
export const GEMINI_INFER_REQUEST_LINE = new RegExp(
  `^\\/v1beta\\/models\\/${GEMINI_MODEL_SEGMENTS}:(?:generateContent|streamGenerateContent)$`,
  'i'
);
