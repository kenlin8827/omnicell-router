import type { TraceRecord } from '../../../lib/api';

/**
 * One turn's slice of the request-detail tree: the `turnIndex` parent band and
 * the exchanges (HTTP requests) it drove as children. Children keep their
 * recorded order — the sort toggle only reorders the GROUPS — and the
 * `turnIndex: null` traces (no user prompt, one-shot helper calls, ADR-0024)
 * fold into ONE bucket because they belong to no turn.
 *
 * The trace plane knows no tool names: a child IS the exchange a tool result
 * fed, marked by its blank `userPromptSummary` in the prompt cell. Named tool
 * calls live in the capture archive, one click away.
 */
export interface TurnGroup {
  key: string;
  turnIndex: number | null;
  traces: TraceRecord[];
  start: number;
  end: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  unpriced: number;
}

const NO_TURN_KEY = 'turn:none';

/**
 * Numeric band summary of one turn's exchanges: time range, token sums, cost,
 * and the unpriced count. Extracted so the model-filtered tree can re-summarize
 * a SUBSET of a turn without re-deriving the band's identity (key / turnIndex)
 * or losing its prompt, which always comes from the FULL turn.
 */
export const summarizeTurn = (
  traces: TraceRecord[]
): Pick<TurnGroup, 'start' | 'end' | 'inputTokens' | 'outputTokens' | 'cachedTokens' | 'costUsd' | 'unpriced'> => {
  let start = traces[0].timestamp;
  let end = traces[0].timestamp + traces[0].execution.latencyMs;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let costUsd = 0;
  let unpriced = 0;
  for (const tr of traces) {
    start = Math.min(start, tr.timestamp);
    end = Math.max(end, tr.timestamp + tr.execution.latencyMs);
    inputTokens += tr.finops.inputTokens;
    outputTokens += tr.finops.outputTokens;
    cachedTokens += tr.finops.cachedTokens;
    if (tr.finops.costUsd !== undefined) costUsd += tr.finops.costUsd;
    else unpriced += 1;
  }
  return { start, end, inputTokens, outputTokens, cachedTokens, costUsd, unpriced };
};

export const groupByTurn = (traces: TraceRecord[]): TurnGroup[] => {
  const byKey = new Map<string, { turnIndex: number | null; traces: TraceRecord[] }>();
  for (const tr of traces) {
    const turnIndex = tr.turnIndex ?? null;
    const key = turnIndex === null ? NO_TURN_KEY : `turn:${turnIndex}`;
    let g = byKey.get(key);
    if (!g) {
      g = { turnIndex, traces: [] };
      byKey.set(key, g);
    }
    g.traces.push(tr);
  }
  return (
    [...byKey.entries()]
      .map(([key, g]) => ({ key, turnIndex: g.turnIndex, traces: g.traces, ...summarizeTurn(g.traces) }))
      // Chronological by first exchange: turn indexes are monotonic, and the
      // no-turn bucket sorts by where it actually ran instead of pinning to an
      // arbitrary end. The newest-first toggle reverses this array.
      .sort((a, b) => a.start - b.start)
  );
};
