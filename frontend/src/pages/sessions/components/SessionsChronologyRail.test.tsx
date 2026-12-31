import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionSummary } from '../../../lib/api';
import { I18nProvider } from '../../../i18n/testing';
import { SessionsChronologyRail } from './SessionsChronologyRail';

/**
 * Regression pin for the chronology rail: day-bucket grouping, the selected-node
 * styling, and the locate callback. The index→page math lives in
 * `SessionsPage` (covered there); this locks the rail's own contracts.
 */

const now = Date.now();
const DAY = 86_400_000;

const mk = (over: Partial<SessionSummary>): SessionSummary => ({
  id: 'sess_x',
  createdAt: now,
  lastActiveAt: now,
  maxTier: 'plus',
  internal: false,
  agentRole: null,
  parentSessionId: null,
  firstUserMessage: null,
  clientFamilies: [],
  ...over,
});

const renderRail = (props: React.ComponentProps<typeof SessionsChronologyRail>) =>
  render(
    <I18nProvider>
      <SessionsChronologyRail {...props} />
    </I18nProvider>,
  );

describe('SessionsChronologyRail', () => {
  afterEach(cleanup);

  it('groups nodes by active-day bucket', () => {
    const summaries = [
      mk({ id: 'a', lastActiveAt: now }),
      mk({ id: 'b', lastActiveAt: now - 2 * DAY }),
      mk({ id: 'c', lastActiveAt: now }),
    ];
    const { container } = renderRail({
      summaries,
      total: summaries.length,
      loading: false,
      onLocate: () => {},
    });
    // Two day buckets: today holds a + c, two-days-ago holds b.
    const nodes = container.querySelectorAll('[data-session-node]');
    expect(nodes).toHaveLength(3);
    const todayIds = [...container.querySelectorAll('[data-session-node]')].map((n) => n.getAttribute('data-session-node'));
    expect(todayIds).toContain('a');
    expect(todayIds).toContain('c');
    expect(todayIds).toContain('b');
  });

  it('shows client marks and retains all client names in the row tooltip', () => {
    const { container } = renderRail({
      summaries: [mk({ id: 'clients', firstUserMessage: 'Hello', clientFamilies: [
        { id: 'claude-code', label: 'Claude Code' },
        { id: 'pi', label: 'pi' },
        { id: 'opencode', label: 'OpenCode' },
      ] })],
      total: 1,
      loading: false,
      onLocate: () => {},
    });
    const row = container.querySelector('[data-session-node="clients"]')!;
    expect(row.querySelector('[aria-label="Claude Code, pi, OpenCode"]')?.textContent).toContain('+1');
    expect(row.getAttribute('title')).toContain('Claude Code, pi, OpenCode');
  });

  it('renders a parent before its subagent even when the child was active later', () => {
    const summaries = [
      mk({ id: 'child', lastActiveAt: now, agentRole: 'subagent', parentSessionId: 'parent' }),
      mk({ id: 'parent', lastActiveAt: now - 1000 }),
      mk({ id: 'other', lastActiveAt: now - 2000 }),
    ];
    const { container } = renderRail({
      summaries,
      total: 3,
      loading: false,
      onLocate: () => {},
    });
    const ids = [...container.querySelectorAll('[data-session-node]')].map((n) =>
      n.getAttribute('data-session-node'),
    );
    expect(ids).toEqual(['parent', 'child', 'other']);
  });

  it('marks subagent rows with a branch glyph naming the parent and leaves roots unmarked', () => {
    const summaries = [
      mk({ id: 'root' }),
      mk({ id: 'child', agentRole: 'subagent', parentSessionId: 'root' }),
    ];
    const { container } = renderRail({
      summaries,
      total: 2,
      loading: false,
      onLocate: () => {},
    });
    const root = container.querySelector('[data-session-node="root"]') as HTMLElement;
    const child = container.querySelector('[data-session-node="child"]') as HTMLElement;
    expect(root.dataset.railSubagent).toBeUndefined();
    expect(child.dataset.railSubagent).toBe('true');
    expect(child.querySelector('[role="img"]')?.getAttribute('aria-label')).toContain('root');
    expect(root.querySelector('[role="img"]')).toBeNull();
  });

  it('reports a context-menu request on a node with its id, cursor point and trigger', () => {
    const onSessionMenu = vi.fn();
    const { container } = renderRail({
      summaries: [mk({ id: 'target', lastActiveAt: now })],
      total: 1,
      loading: false,
      onLocate: () => {},
      onSessionMenu,
    });
    const node = container.querySelector('[data-session-node="target"]') as HTMLElement;
    fireEvent.contextMenu(node, { clientX: 120, clientY: 80 });
    expect(onSessionMenu).toHaveBeenCalledTimes(1);
    expect(onSessionMenu.mock.calls[0][0]).toBe('target');
    expect(onSessionMenu.mock.calls[0][1]).toBe(120);
    expect(onSessionMenu.mock.calls[0][2]).toBe(80);
    expect(onSessionMenu.mock.calls[0][3]).toBe(node);
  });

  it('fires onLocate with the clicked node id', () => {
    const onLocate = vi.fn();
    const summaries = [mk({ id: 'target', lastActiveAt: now, firstUserMessage: 'Find me' })];
    const { container } = renderRail({
      summaries,
      total: 1,
      loading: false,
      onLocate,
    });
    fireEvent.click(container.querySelector('[data-session-node="target"]')!);
    expect(onLocate).toHaveBeenCalledWith('target');
  });

  it('renders the empty state when there are no summaries', () => {
    const { container } = renderRail({
      summaries: [],
      total: 0,
      loading: false,
      onLocate: () => {},
    });
    expect(container.querySelectorAll('[data-session-node]')).toHaveLength(0);
  });

  it('styles the located node as active (inset accent bar)', () => {
    const summaries = [
      mk({ id: 'plain', lastActiveAt: now }),
      mk({ id: 'located', lastActiveAt: now }),
    ];
    const { container } = renderRail({
      summaries,
      total: 2,
      loading: false,
      selectedSessionId: 'located',
      onLocate: () => {},
    });
    const located = container.querySelector('[data-session-node="located"]') as HTMLElement;
    const plain = container.querySelector('[data-session-node="plain"]') as HTMLElement;
    expect(located.style.boxShadow).toContain('inset');
    expect(located.style.boxShadow).toContain('var(--accent)');
    expect(located.style.background).not.toBe('transparent');
    expect(plain.style.boxShadow).not.toContain('inset');
  });

  it('omits its own header inline and grows one only when onCollapse is given', () => {
    // Inline: the toolbar toggle already names the rail and shows the count, so
    // a second title inside the panel is noise.
    const inline = renderRail({
      summaries: [mk({ id: 'a', lastActiveAt: now })],
      total: 547,
      loading: false,
      onLocate: () => {},
    });
    expect(inline.container.querySelector('button.sessions-rail-close')).toBeNull();
    expect(inline.container.querySelector('.sessions-rail')!.textContent).not.toContain('547');
    inline.unmount();

    // Drawer: title + count + the close chevron, because no toolbar is reachable.
    const onCollapse = vi.fn();
    const drawer = renderRail({
      summaries: [mk({ id: 'a', lastActiveAt: now })],
      total: 547,
      loading: false,
      selectedSessionId: undefined,
      onLocate: () => {},
      onCollapse,
    });
    const close = drawer.container.querySelector('button.sessions-rail-close') as HTMLElement | null;
    expect(close).not.toBeNull();
    expect(drawer.container.querySelector('.sessions-rail')!.textContent).toContain('547');
    fireEvent.click(close!);
    expect(onCollapse).toHaveBeenCalledTimes(1);
  });

  it('progressively renders nodes in batches with a load-more / reached-bottom control', () => {
    // INITIAL_CAP is 60; build 65 same-day nodes so the first batch is capped.
    const summaries = Array.from({ length: 65 }, (_, i) =>
      mk({ id: `n${i}`, lastActiveAt: now }),
    );
    const { container } = renderRail({
      summaries,
      total: 65,
      loading: false,
      onLocate: () => {},
    });
    // First paint: exactly 60 nodes mounted, plus a "load more" button.
    expect(container.querySelectorAll('[data-session-node]')).toHaveLength(60);
    const moreBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('more') ?? false,
    );
    expect(moreBtn).toBeTruthy();
    fireEvent.click(moreBtn!);
    // After one load-more step (cap 60 → 120), all 65 are mounted and the
    // "reached bottom" label shows instead of the button.
    expect(container.querySelectorAll('[data-session-node]')).toHaveLength(65);
    const reached = [...container.querySelectorAll('*')].find((e) =>
      e.textContent?.includes('bottom') ?? false,
    );
    expect(reached).toBeTruthy();
  });

  it('reveals and scrolls the selected node past the render cap', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const summaries = Array.from({ length: 65 }, (_, i) =>
      mk({ id: `n${i}`, lastActiveAt: now }),
    );
    const { container } = renderRail({
      summaries,
      total: 65,
      loading: false,
      selectedSessionId: 'n64',
      selectionSeq: 1,
      onLocate: () => {},
    });
    await waitFor(() => expect(container.querySelector('[data-session-node="n64"]')).not.toBeNull());
    expect(scrollIntoView).toHaveBeenCalled();
    expect(scrollIntoView.mock.instances).toContain(container.querySelector('[data-session-node="n64"]'));
  });

  it('unfolds the selected day bucket on a repeated selection request', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const summaries = [
      mk({ id: 'today', lastActiveAt: now }),
      mk({ id: 'older', lastActiveAt: now - 2 * DAY }),
    ];
    const view = renderRail({
      summaries,
      total: 2,
      loading: false,
      selectedSessionId: 'older',
      selectionSeq: 1,
      onLocate: () => {},
    });
    await waitFor(() => expect(view.container.querySelector('[data-session-node="older"]')).not.toBeNull());

    const dayButtons = view.container.querySelectorAll('.sessions-rail-day');
    expect(dayButtons).toHaveLength(2);
    fireEvent.click(dayButtons[1]);
    expect(view.container.querySelector('[data-session-node="older"]')).toBeNull();

    view.rerender(
      <I18nProvider>
        <SessionsChronologyRail
          summaries={summaries}
          total={2}
          loading={false}
          selectedSessionId="older"
          selectionSeq={2}
          onLocate={() => {}}
        />
      </I18nProvider>,
    );
    await waitFor(() => expect(view.container.querySelector('[data-session-node="older"]')).not.toBeNull());
  });
});
