import { useEffect, useState } from 'react';
import { api, type SessionMessageTree } from '../../../lib/api';

export interface SessionMessageTreeState {
  /** `null` without an error is the NORMAL "no transcript" answer (404 — the
   *  snapshot plane is opt-in), not a load failure. */
  tree: SessionMessageTree | null;
  loading: boolean;
  /** Real non-404 load failure message; `null` otherwise. */
  error: string | null;
}

/**
 * Load one session's snapshot message tree (ADR-0039). Shared by the
 * transcript dialog and the standalone handoff dialog so both apply the same
 * gate (no transcript / incomplete transcript = nothing to hand off).
 */
export function useSessionMessageTree(sessionId: string): SessionMessageTreeState {
  const [tree, setTree] = useState<SessionMessageTree | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setTree(null);
    api
      .getSessionMessageTree(sessionId)
      .then((res) => {
        if (alive) setTree(res);
      })
      .catch((err) => {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [sessionId]);

  return { tree, loading, error };
}
