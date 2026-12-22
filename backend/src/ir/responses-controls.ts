import type { CanonicalRequest } from './types.js';

/** Strip Responses-only request controls before dialing a non-Responses wire. */
export function stripResponsesControlsForNonResponses(request: CanonicalRequest): CanonicalRequest {
  const {
    contextManagement: _contextManagement,
    store: _store,
    include: _include,
    previousResponseId: _previousResponseId,
    reasoning,
    ...rest
  } = request;
  let changed = request.contextManagement !== undefined
    || request.store !== undefined
    || request.include !== undefined
    || request.previousResponseId !== undefined;
  let nextReasoning = reasoning;
  if (reasoning?.include !== undefined) {
    const { include: _reasoningInclude, ...remaining } = reasoning;
    changed = true;
    nextReasoning = Object.keys(remaining).length > 0 ? remaining : undefined;
  }
  if (!changed) return request;
  return {
    ...rest,
    ...(nextReasoning !== undefined ? { reasoning: nextReasoning } : {}),
  };
}
