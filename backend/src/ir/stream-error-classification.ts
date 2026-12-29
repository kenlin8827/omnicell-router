/**
 * Shared canonical stream-error classification across outbound SSE encoders.
 *
 * All three wire encoders (OpenAI Chat, Anthropic Messages, Google Gemini) map
 * an upstream error code through this single taxonomy so no carrier drifts on
 * `throttl`, `too_large`/`413`, `failed_precondition`, `context_length`, or
 * numeric error codes.
 */
export type CanonicalStreamErrorKind =
  | 'rate_limit'
  | 'overloaded'
  | 'authentication'
  | 'permission'
  | 'not_found'
  | 'request_too_large'
  | 'failed_precondition'
  | 'invalid_request'
  | 'timeout'
  | 'server';

/** Safely normalize a wire error code (string or number) into `string | undefined`. */
export function normalizeStreamErrorCode(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/** Classify a canonical stream error code into one wire-neutral kind. */
export function classifyStreamErrorCode(code: unknown): CanonicalStreamErrorKind {
  const token = String(code ?? '').toLowerCase();
  if (/rate.?limit|too.?many|429|resource.?exhausted|quota|throttl/.test(token)) return 'rate_limit';
  if (/overload|529|503|unavailable|service.?unavailable|capacity/.test(token)) return 'overloaded';
  if (/unauthenticated|invalid.?api.?key|unauthor|auth|401/.test(token)) return 'authentication';
  if (/permission|403|forbidden/.test(token)) return 'permission';
  if (/not.?found|404/.test(token)) return 'not_found';
  if (/too.?large|413/.test(token)) return 'request_too_large';
  if (/failed.?precondition/.test(token)) return 'failed_precondition';
  if (/invalid|unsupported|bad.?request|400|422|context.?length/.test(token)) return 'invalid_request';
  if (/timeout|deadline.?exceeded|504|408/.test(token)) return 'timeout';
  return 'server';
}

export function chatWireErrorType(code: unknown): string {
  switch (classifyStreamErrorCode(code)) {
    case 'rate_limit':
      return 'rate_limit_error';
    case 'authentication':
    case 'permission':
    case 'not_found':
    case 'request_too_large':
    case 'failed_precondition':
    case 'invalid_request':
      return 'invalid_request_error';
    default:
      return 'api_error';
  }
}

export function anthropicWireErrorType(code: unknown): string {
  switch (classifyStreamErrorCode(code)) {
    case 'rate_limit':
      return 'rate_limit_error';
    case 'overloaded':
      return 'overloaded_error';
    case 'authentication':
      return 'authentication_error';
    case 'permission':
      return 'permission_error';
    case 'not_found':
      return 'not_found_error';
    case 'request_too_large':
      return 'request_too_large';
    case 'failed_precondition':
    case 'invalid_request':
      return 'invalid_request_error';
    default:
      return 'api_error';
  }
}

export function geminiWireErrorStatus(code: unknown): { code: number; status: string } {
  switch (classifyStreamErrorCode(code)) {
    case 'rate_limit':
      return { code: 429, status: 'RESOURCE_EXHAUSTED' };
    case 'overloaded':
      return { code: 503, status: 'UNAVAILABLE' };
    case 'authentication':
      return { code: 401, status: 'UNAUTHENTICATED' };
    case 'permission':
      return { code: 403, status: 'PERMISSION_DENIED' };
    case 'not_found':
      return { code: 404, status: 'NOT_FOUND' };
    case 'failed_precondition':
      return { code: 400, status: 'FAILED_PRECONDITION' };
    case 'request_too_large':
    case 'invalid_request':
      return { code: 400, status: 'INVALID_ARGUMENT' };
    case 'timeout':
      return { code: 504, status: 'DEADLINE_EXCEEDED' };
    default:
      return { code: 500, status: 'INTERNAL' };
  }
}

/** Map a canonical stream error code to its representative HTTP status for breaker/ledger accounting. */
export function streamErrorHttpStatus(code: unknown): number {
  switch (classifyStreamErrorCode(code)) {
    case 'rate_limit':
      return 429;
    case 'overloaded':
      return 503;
    case 'authentication':
      return 401;
    case 'permission':
      return 403;
    case 'not_found':
      return 404;
    case 'request_too_large':
      return 413;
    case 'failed_precondition':
    case 'invalid_request':
      return 400;
    case 'timeout':
      return 504;
    default:
      return 500;
  }
}
