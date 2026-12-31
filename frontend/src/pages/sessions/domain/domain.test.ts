import { describe, expect, it } from 'vitest';
import type { SessionRecord, TraceRecord } from '../../../lib/api';
import {
  buildSessionCardTree,
  buildSessionForest,
  buildSwitchTimeline,
  commonProviderOf,
  compressionTip,
  compressionTraceTip,
  droppedToolsTip,
  droppedToolsTraceTip,
  fixedPrefixAdvisory,
  formatCompressionSkippedReasons,
  formatDroppedTools,
  formatNativeChainReasons,
  fmtStallRatio,
  groupByTurn,
  modelFullRef,
  nativeChainTip,
  nativeChainTraceTip,
  tokenDisplay,
  traceDecisionModeOf,
} from './index';

const session = (id: string, over: Partial<SessionRecord> = {}): SessionRecord =>
  ({ id, parentSessionId: null, ...over }) as unknown as SessionRecord;

interface TraceFixture {
  timestamp: number;
  turnIndex: number | null;
  latencyMs?: number;
  model?: string;
  input?: number;
  output?: number;
  cached?: number;
  costUsd?: number;
  fallbackOccurred?: boolean;
  failoverOccurred?: boolean;
  failoverPath?: string[];
  fallbackReason?: string;
  reasonCode?: string;
  reason?: string;
  ratchetApplied?: boolean;
  decisionSource?: 'forced' | 'mode' | 'route_entry' | 'combo' | 'judge_prior' | 'default' | 'session_pinned';
  isPrimary?: boolean;
}

const trace = (o: TraceFixture): TraceRecord =>
  ({
    timestamp: o.timestamp,
    turnIndex: o.turnIndex,
    execution: {
      latencyMs: o.latencyMs ?? 0,
      modelUsed: o.model ?? 'p/m',
      fallbackOccurred: o.fallbackOccurred ?? false,
      failoverOccurred: o.failoverOccurred ?? false,
      failoverPath: o.failoverPath,
      fallbackReason: o.fallbackReason,
    },
    routing:
      o.reasonCode || o.reason || o.ratchetApplied || o.decisionSource || o.isPrimary !== undefined
        ? {
            reasonCode: o.reasonCode,
            reason: o.reason,
            sessionRatchetApplied: o.ratchetApplied,
            decisionSource: o.decisionSource,
            isPrimary: o.isPrimary,
            reasonParams: undefined,
            confidence: undefined,
          }
        : undefined,
    finops: {
      inputTokens: o.input ?? 0,
      outputTokens: o.output ?? 0,
      cachedTokens: o.cached ?? 0,
      costUsd: o.costUsd,
    },
  }) as unknown as TraceRecord;

const t = (key: string): string => key;

describe('buildSessionForest', () => {
  it('nests children under present parents and keeps orphans as roots', () => {
    const sessions = [
      session('a'),
      session('b'),
      session('c', { parentSessionId: 'a' }),
      session('d', { parentSessionId: 'c' }),
      session('e', { parentSessionId: 'missing' }),
      session('f', { parentSessionId: 'f' }),
    ];
    const rows = buildSessionForest(sessions, new Set(['a', 'c']));
    expect(rows.map((r) => r.session.id)).toEqual(['a', 'c', 'd', 'b', 'e', 'f']);
    expect(rows.map((r) => r.depth)).toEqual([0, 1, 2, 0, 0, 0]);
    expect(rows.find((r) => r.session.id === 'a')?.childCount).toBe(1);
    expect(rows.find((r) => r.session.id === 'c')?.childCount).toBe(1);
    expect(rows.find((r) => r.session.id === 'e')?.childCount).toBe(0);
  });

  it('hides the whole subtree of a branch that is not expanded', () => {
    const sessions = [
      session('a'),
      session('b'),
      session('c', { parentSessionId: 'a' }),
      session('d', { parentSessionId: 'c' }),
    ];
    const rows = buildSessionForest(sessions, new Set());
    expect(rows.map((r) => r.session.id)).toEqual(['a', 'b']);
    const expanded = buildSessionForest(sessions, new Set(['a']));
    expect(expanded.map((r) => r.session.id)).toEqual(['a', 'c', 'b']);
  });

  it('rebuilds the card tree from the flat forest without crossing branches', () => {
    const sessions = [
      session('a'),
      session('b'),
      session('c', { parentSessionId: 'a' }),
      session('d', { parentSessionId: 'c' }),
      session('e', { parentSessionId: 'a' }),
    ];
    const rows = buildSessionForest(sessions, new Set(['a', 'c']));
    const tree = buildSessionCardTree(rows);
    expect(tree.map((n) => n.row.session.id)).toEqual(['a', 'b']);
    expect(tree[0]!.children.map((n) => n.row.session.id)).toEqual(['c', 'e']);
    expect(tree[0]!.children[0]!.children.map((n) => n.row.session.id)).toEqual(['d']);
    expect(tree[0]!.children[1]!.children).toEqual([]);
  });
});

describe('groupByTurn', () => {
  const traces = [
    trace({ timestamp: 100, turnIndex: 1, latencyMs: 50, input: 10, output: 5, cached: 2, costUsd: 0.01 }),
    trace({ timestamp: 300, turnIndex: null, latencyMs: 20, input: 3, output: 1, costUsd: undefined }),
    trace({ timestamp: 120, turnIndex: 1, latencyMs: 10, input: 4, output: 2, cached: 1, costUsd: 0.02 }),
    trace({ timestamp: 50, turnIndex: 0, latencyMs: 5, input: 1, output: 1, cached: 0, costUsd: 0 }),
  ];

  it('groups exchanges by turn, folds null-turn traces into one bucket and sorts by start', () => {
    const groups = groupByTurn(traces);
    expect(groups.map((g) => g.key)).toEqual(['turn:0', 'turn:1', 'turn:none']);
    expect(groups.map((g) => g.traces.length)).toEqual([1, 2, 1]);
  });

  it('summarizes range, token sums, cost and unpriced count', () => {
    const turn1 = groupByTurn(traces).find((g) => g.key === 'turn:1')!;
    expect(turn1.start).toBe(100);
    expect(turn1.end).toBe(150);
    expect(turn1.inputTokens).toBe(14);
    expect(turn1.outputTokens).toBe(7);
    expect(turn1.cachedTokens).toBe(3);
    expect(turn1.costUsd).toBeCloseTo(0.03);
    expect(turn1.unpriced).toBe(0);

    const noTurn = groupByTurn(traces).find((g) => g.key === 'turn:none')!;
    expect(noTurn.turnIndex).toBeNull();
    expect(noTurn.costUsd).toBe(0);
    expect(noTurn.unpriced).toBe(1);
  });
});

describe('buildSwitchTimeline', () => {
  it('tags first / ratchet / fallback / reset transitions and skips helper calls', () => {
    const traces = [
      trace({ timestamp: 100, turnIndex: 0, model: 'p/a', reason: 'initial route' }),
      // turnIndex null = helper call; must not fabricate a switch
      trace({ timestamp: 200, turnIndex: null, model: 'p/x' }),
      trace({ timestamp: 300, turnIndex: 1, model: 'p/a' }),
      trace({ timestamp: 400, turnIndex: 2, model: 'p/b', reasonCode: 'session.escalated', reason: 'tier up' }),
      trace({ timestamp: 500, turnIndex: 3, model: 'p/c', fallbackOccurred: true, fallbackReason: 'timeout' }),
      trace({ timestamp: 600, turnIndex: 4, model: 'p/a', reasonCode: 'session.ratchet_reset', reason: 'reset' }),
      trace({
        timestamp: 700,
        turnIndex: 5,
        model: 'p/d',
        failoverOccurred: true,
        failoverPath: ['p/a', 'p/b', 'p/d'],
        reason: 'routing',
      }),
    ];
    const events = buildSwitchTimeline(traces, t);
    expect(events.map((e) => e.kind)).toEqual(['first', 'ratchet', 'fallback', 'reset', 'fallback']);
    expect(events[0]).toMatchObject({ from: null, to: 'p/a', detail: 'initial route' });
    expect(events[1]).toMatchObject({ from: 'p/a', to: 'p/b', detail: 'tier up' });
    expect(events[2]).toMatchObject({ from: 'p/b', to: 'p/c', detail: 'timeout' });
    expect(events[3]).toMatchObject({ from: 'p/c', to: 'p/a', detail: 'reset' });
    // Failover narrative only when the path tells a story (>1 entry); a bare
    // single-entry path never clobbers the routing reason.
    expect(events[4]).toMatchObject({ from: 'p/a', to: 'p/d', detail: 'p/a → p/b → p/d' });
  });

  it('keeps the routing reason when a failover path has a single entry', () => {
    const events = buildSwitchTimeline(
      [
        trace({ timestamp: 1, turnIndex: 0, model: 'p/a' }),
        trace({
          timestamp: 2,
          turnIndex: 1,
          model: 'p/b',
          failoverOccurred: true,
          failoverPath: ['p/b'],
          reason: 'routing reason',
        }),
      ],
      t,
    );
    expect(events[1]).toMatchObject({ kind: 'fallback', detail: 'routing reason' });
  });
});

describe('session metrics', () => {
  it('fixedPrefixAdvisory only fires above the advisory share and with measured turns', () => {
    const base = { fixedPrefixTurns: 2, fixedPrefixInputTokens: 2000, fixedPrefixBytes: 2880 } as SessionRecord;
    expect(fixedPrefixAdvisory(base)).toEqual({ pct: 40, kb: 1 });
    expect(fixedPrefixAdvisory({ ...base, fixedPrefixTurns: 0 })).toBeNull();
    expect(fixedPrefixAdvisory({ ...base, fixedPrefixBytes: 720 })).toBeNull();
  });

  it('formats stall ratio, token counts and model refs', () => {
    expect(fmtStallRatio(undefined)).toBe('\u00A0');
    expect(fmtStallRatio(0)).toBe('0%');
    expect(fmtStallRatio(0.004)).toBe('<1%');
    expect(fmtStallRatio(0.126)).toBe('13%');

    expect(tokenDisplay(99999)).toBe('99,999');
    expect(tokenDisplay(4_300_000)).toBe('4.3M');

    expect(modelFullRef('p/m', 'p')).toBe('p/m');
    expect(modelFullRef('p/m', 'q')).toBe('q/p/m');
    expect(modelFullRef('m', null)).toBe('m');
    expect(modelFullRef(null)).toBe('—');

    expect(commonProviderOf(['p/a', 'p/b', null])).toBe('p');
    expect(commonProviderOf(['p/a', 'q/b'])).toBeNull();
    expect(commonProviderOf([])).toBeNull();
  });

  it('formats dropped tools and builds session and per-request tooltips', () => {
    expect(formatDroppedTools(undefined)).toBe('');
    expect(
      formatDroppedTools([
        { type: 'custom', name: 'apply_patch' },
        { type: 'builtin', name: 'web_search', count: 2 },
        { type: 'builtin', name: 'web_search', count: 1 },
      ]),
    ).toBe('apply_patch (custom) · web_search (builtin) ×2 · web_search (builtin)');

    const tooltip = droppedToolsTip(
      {
        droppedToolTurns: 2,
        droppedToolDefs: 3,
        droppedTools: [
          { type: 'builtin', name: 'web_search', count: 2 },
          { type: 'custom', name: 'apply_patch', count: 1 },
        ],
      } as SessionRecord,
      (key, params) => `${key}:${params?.count ?? ''}:${params?.defs ?? ''}`,
    );
    expect(tooltip.split('\n')).toEqual([
      'sessions.droppedToolsTip:2:3',
      'web_search (builtin) ×2 · apply_patch (custom)',
    ]);

    const legacyTip = droppedToolsTip(
      { droppedToolTurns: 1, droppedToolDefs: 1, droppedTools: [] } as unknown as SessionRecord,
      (key, params) => `${key}:${params?.count ?? ''}:${params?.defs ?? ''}`,
    );
    expect(legacyTip).toBe('sessions.droppedToolsTip:1:1');

    const traceTip = droppedToolsTraceTip(2, [
      { type: 'custom', name: 'apply_patch' },
      { type: 'builtin', name: 'web_search' },
    ], (key, params) => `${key}:${params?.defs ?? ''}`);
    expect(traceTip.split('\n')).toEqual([
      'sessions.droppedToolsTraceTip:2',
      'apply_patch (custom) · web_search (builtin)',
    ]);
  });

  it('formats native-chain reason counts and builds session and per-request tooltips', () => {
    expect(formatNativeChainReasons(undefined)).toBe('');
    expect(
      formatNativeChainReasons([
        { reason: 'prefix_mismatch', count: 2 },
        { reason: 'trimmed', count: 1 },
      ]),
    ).toBe('prefix_mismatch ×2 · trimmed');

    const tip = nativeChainTip(
      {
        nativeChain: {
          requests: 5,
          initialized: 1,
          attached: 3,
          rebased: 1,
          failed: 0,
          disabled: 0,
          restoredItems: 7,
          droppedNativeItems: 2,
          committed: 4,
          cleanupScopes: 1,
          reasons: [{ reason: 'prefix_mismatch', count: 1 }],
        },
      } as SessionRecord,
      (key, params) =>
        key === 'sessions.nativeChainReasons'
          ? `${key}:${params?.reasons ?? ''}`
          : `${key}:${params?.requests ?? ''}:${params?.restored ?? ''}:${params?.reasons ?? ''}`,
    );
    expect(tip.split('\n')).toEqual([
      'sessions.nativeChainTip:5:7:',
      'sessions.nativeChainReasons:prefix_mismatch',
    ]);

    expect(nativeChainTip({} as SessionRecord, t)).toBe('');

    const traceTip = nativeChainTraceTip(
      {
        outcome: 'attached',
        protocol: 'anthropic-messages',
        reason: 'prefix_mismatch',
        restoredItems: 3,
        droppedNativeItems: 1,
        committed: true,
        cleanupScopes: 2,
      },
      (key, params) =>
        key === 'sessions.nativeChainCommitted' || key === 'sessions.nativeChainCleanup'
          ? key
          : `${key}:${params?.outcome ?? ''}:${params?.reason ?? ''}:${params?.restored ?? ''}:${params?.dropped ?? ''}`,
    );
    expect(traceTip.split('\n')).toEqual([
      'sessions.nativeChainTraceTip:attached: (prefix_mismatch):3:1',
      'sessions.nativeChainCommitted',
      'sessions.nativeChainCleanup 2',
    ]);

    const noCommitTip = nativeChainTraceTip(
      { outcome: 'disabled', reason: 'store_false', committed: false },
      (key, params) => `${key}:${params?.outcome ?? ''}:${params?.restored ?? ''}:${params?.dropped ?? ''}`,
    );
    expect(noCommitTip).toBe('sessions.nativeChainTraceTip:disabled:0:0');
  });

  it('formats compression skip reasons and builds session and per-request tooltips', () => {
    expect(formatCompressionSkippedReasons(undefined)).toBe('');
    expect(
      formatCompressionSkippedReasons([
        { reason: 'sidecar unavailable', count: 2 },
        { reason: 'opaque context', count: 1 },
      ]),
    ).toBe('sidecar unavailable ×2 · opaque context');

    const tip = compressionTip(
      {
        compression: {
          turns: 3,
          rtkTurns: 2,
          rtkSavedBytes: 120,
          headroomTurns: 1,
          headroomSavedTokens: 40,
          headroomReplayedTurns: 1,
          skippedTurns: 1,
          skippedReasons: [{ reason: 'sidecar unavailable', count: 1 }],
          cavemanTurns: 2,
        },
      } as SessionRecord,
      (key, params) =>
        key === 'sessions.compressionSkippedReasons'
          ? `${key}:${params?.reasons ?? ''}`
          : `${key}:${params?.turns ?? ''}:${params?.rtkTurns ?? ''}:${params?.rtkSaved ?? ''}:${params?.headroomTurns ?? ''}:${params?.headroomSaved ?? ''}:${params?.replayed ?? ''}:${params?.skipped ?? ''}:${params?.caveman ?? ''}`,
    );
    expect(tip.split('\n')).toEqual([
      'sessions.compressionTip:3:2:120:1:40:1:1:2',
      'sessions.compressionSkippedReasons:sidecar unavailable',
    ]);

    expect(compressionTip({} as SessionRecord, t)).toBe('');

    const traceTip = compressionTraceTip(
      {
        rtk: { bytesBefore: 100, bytesAfter: 40, hits: 2, kinds: ['git-status', 'ls'] },
        headroom: { tokensBefore: 100, tokensAfter: 60, tokensSaved: 40, sessionReplayed: true },
        caveman: { level: 'full' },
      },
      (key, params) => {
        if (key === 'sessions.compressionHeadroomReplayed') return key;
        if (key === 'sessions.compressionRtk') return `${key}:${params?.bytes ?? ''}:${params?.kinds ?? ''}`;
        if (key === 'sessions.compressionHeadroom') {
          return `${key}:${params?.tokens ?? ''}:${params?.before ?? ''}:${params?.after ?? ''}`;
        }
        return `${key}:${params?.level ?? ''}`;
      },
    );
    expect(traceTip.split('\n')).toEqual([
      'sessions.compressionRtk:60:git-status, ls',
      'sessions.compressionHeadroom:40:100:60',
      'sessions.compressionHeadroomReplayed',
      'sessions.compressionCaveman:full',
    ]);

    const skipTip = compressionTraceTip(
      { headroomSkippedReason: 'sidecar unavailable' },
      (key, params) => `${key}:${params?.reason ?? ''}`,
    );
    expect(skipTip).toBe('sessions.compressionSkipped:sidecar unavailable');
  });
});


describe('traceDecisionModeOf (manual vs automatic routing)', () => {
  it('classifies explicit/manual sources and directive overrides', () => {
    expect(traceDecisionModeOf(trace({ timestamp: 1, turnIndex: 0, decisionSource: 'forced' }).routing)).toBe('manual');
    expect(traceDecisionModeOf(trace({ timestamp: 1, turnIndex: 0, decisionSource: 'combo' }).routing)).toBe('manual');
    expect(traceDecisionModeOf(trace({ timestamp: 1, turnIndex: 0, decisionSource: 'mode' }).routing)).toBe('manual');
    expect(
      traceDecisionModeOf(trace({ timestamp: 1, turnIndex: 0, decisionSource: 'default', reasonCode: 'directive.tier_up' }).routing),
    ).toBe('manual');
  });

  it('classifies automatic sources and skips continuations', () => {
    expect(traceDecisionModeOf(trace({ timestamp: 1, turnIndex: 0, decisionSource: 'judge_prior' }).routing)).toBe('auto');
    expect(traceDecisionModeOf(trace({ timestamp: 1, turnIndex: 0, decisionSource: 'route_entry' }).routing)).toBe('auto');
    expect(traceDecisionModeOf(trace({ timestamp: 1, turnIndex: 0, decisionSource: 'default' }).routing)).toBe('auto');
    expect(
      traceDecisionModeOf(trace({ timestamp: 1, turnIndex: 0, decisionSource: 'session_pinned', isPrimary: false }).routing),
    ).toBeNull();
    expect(
      traceDecisionModeOf(trace({ timestamp: 1, turnIndex: 0, decisionSource: 'forced', isPrimary: false }).routing),
    ).toBeNull();
  });

  it('carries the per-trace mode onto switch timeline events', () => {
    const events = buildSwitchTimeline(
      [
        trace({ timestamp: 100, turnIndex: 0, model: 'p/a', decisionSource: 'forced' }),
        trace({ timestamp: 200, turnIndex: 1, model: 'p/b', decisionSource: 'judge_prior' }),
        trace({ timestamp: 300, turnIndex: 2, model: 'p/c', decisionSource: 'session_pinned', isPrimary: false }),
      ],
      t,
    );
    expect(events.map((e) => e.decisionMode)).toEqual(['manual', 'auto', undefined]);
  });
});
