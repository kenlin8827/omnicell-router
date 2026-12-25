import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SessionRecord } from '../../../../lib/api';
import { PROMPT_BYTES_PER_TOKEN } from '../../../../lib/defaults';

/**
 * Regression pin for the advisory surfaces of the tokens cell/tile.
 *
 * Advisories used to be printed TWICE — as visible rows/chips AND inside the
 * hover card — and the two lists drifted. They now come from ONE source
 * (`sessionAdvisories`): the visible surface shows only the trailing
 * `AdvisoryMark` count, and every definition lives in the hover card. These
 * tests pin both halves of that contract.
 */

vi.mock('../../../../i18n/I18nContext', () => ({
  useI18n: () => ({ t }),
}));

const t = (key: string, params?: Record<string, string | number>): string =>
  params ? `${key}:${Object.values(params).join(':')}` : key;

import { AdvisoryMark, sessionAdvisories, tokensTip } from './stat';

const base = (over: Partial<SessionRecord> = {}): SessionRecord =>
  ({
    inputTokens: 1000,
    cachedTokens: 400,
    outputTokens: 200,
    ...over,
  }) as unknown as SessionRecord;

/** Every advisory at once, with the two informational ones in a HEALTHY state. */
const flagged = (over: Partial<SessionRecord> = {}): SessionRecord =>
  base({
    fixedPrefixTurns: 2,
    fixedPrefixInputTokens: 1000,
    fixedPrefixBytes: 1000 * PROMPT_BYTES_PER_TOKEN * 0.5,
    droppedCacheTurns: 1,
    droppedCacheMarkers: 1,
    degradedToolResultTurns: 1,
    degradedToolResultParts: 2,
    droppedToolTurns: 2,
    droppedToolDefs: 3,
    droppedTools: [{ name: 'web_search', type: 'builtin', count: 3 }],
    strippedSignatureTurns: 1,
    strippedSignatures: 1,
    nativeChain: {
      requests: 1,
      initialized: 1,
      attached: 0,
      rebased: 0,
      failed: 0,
      disabled: 0,
      restoredItems: 0,
      droppedNativeItems: 0,
      committed: 1,
      cleanupScopes: 0,
      reasons: [],
    },
    compression: {
      turns: 2,
      rtkTurns: 2,
      rtkSavedBytes: 10,
      headroomTurns: 0,
      headroomSavedTokens: 0,
      headroomReplayedTurns: 0,
      cavemanTurns: 0,
      skippedTurns: 0,
      skippedReasons: [],
    },
    ...over,
  } as Partial<SessionRecord>);

describe('sessionAdvisories', () => {
  it('reports nothing for a session that triggered no advisory', () => {
    expect(sessionAdvisories(base(), t)).toEqual([]);
  });

  it('lists every triggered advisory once, in a stable order', () => {
    expect(sessionAdvisories(flagged(), t).map((a) => a.key)).toEqual([
      'prefix',
      'dropped-cache',
      'degraded-tool-result',
      'dropped-tools',
      'stripped-signatures',
      'native-chain',
      'compression',
    ]);
  });

  it('marks a loss or a fail-open skip as degraded and healthy activity as not', () => {
    const byKey = Object.fromEntries(sessionAdvisories(flagged(), t).map((a) => [a.key, a.degraded]));
    expect(byKey).toEqual({
      prefix: true,
      'dropped-cache': true,
      'degraded-tool-result': true,
      'dropped-tools': true,
      'stripped-signatures': true,
      // A healthy chain snapshot and a clean compression run are informational.
      'native-chain': false,
      compression: false,
    });
  });

  it('degrades a rebased chain and a skipped compression stage', () => {
    const s = flagged();
    const degraded = sessionAdvisories(
      {
        ...s,
        nativeChain: { ...s.nativeChain!, rebased: 1 },
        compression: { ...s.compression!, skippedTurns: 1 },
      } as SessionRecord,
      t,
    );
    expect(degraded.find((a) => a.key === 'native-chain')?.degraded).toBe(true);
    expect(degraded.find((a) => a.key === 'compression')?.degraded).toBe(true);
  });
});

describe('AdvisoryMark', () => {
  it('renders nothing when the session triggered no advisory', () => {
    const { container } = render(<AdvisoryMark s={base()} />);
    expect(container.textContent).toBe('');
  });

  it('renders ONE trailing count instead of a label per advisory', () => {
    const { container, getByLabelText } = render(<AdvisoryMark s={flagged()} />);
    expect(container.textContent).toBe('7');
    expect(getByLabelText('sessions.advisoryMark:7')).toBeTruthy();
    // The visible mark must never spell an advisory out — that is the hover card's job.
    expect(container.textContent).not.toContain('sessions.');
  });
});

describe('tokensTip', () => {
  it('carries the full definition of every advisory the mark counts', () => {
    const { container } = render(<>{tokensTip(flagged(), t)}</>);
    for (const key of [
      'sessions.prefixShare',
      'sessions.cacheDropped',
      'sessions.toolResultDegraded',
      'sessions.droppedTools',
      'sessions.signatureStripped',
      'sessions.nativeChain',
      'sessions.compression',
    ]) {
      expect(container.textContent).toContain(key);
    }
  });

  it('still explains advisories for a session that carries no tokens', () => {
    const { container } = render(
      <>{tokensTip(base({ inputTokens: 0, cachedTokens: 0, outputTokens: 0, droppedCacheTurns: 1, droppedCacheMarkers: 1 }), t)}</>,
    );
    expect(container.textContent).toContain('sessions.cacheDropped');
  });
});
