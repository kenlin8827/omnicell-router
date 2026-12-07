import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { I18nProvider } from '../i18n/I18nContext';
import type { SessionMessageTree, SessionTreeNode } from '../lib/api';

/**
 * Render-count regression for the handoff transcript at session scale.
 *
 * Every row of a message tree is expensive: NodeBody flattens the full message
 * body (`textOf`), derives a preview and scans media parts on EVERY render. The
 * SessionsPage parent re-renders on a 5 s poll and on every hover/keystroke in
 * the handoff footer, so without a memo boundary the whole transcript re-renders
 * on each of those. For a several-hundred-turn session that is an O(full-
 * transcript-bytes) sweep per keystroke.
 *
 * The Wrench icon renders exactly once per tool row, which makes it a render
 * probe for rows: counting its invocations counts row re-renders without
 * touching the component's production code.
 */
const counts = vi.hoisted(() => ({ wrench: 0 }));

vi.mock('lucide-react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('lucide-react')>();
  const React = await import('react');
  return {
    ...actual,
    Wrench: (props: Record<string, unknown>) => {
      counts.wrench += 1;
      return React.createElement(actual.Wrench, props as never);
    },
  };
});

import { SessionMessageView } from './SessionMessageView';

/** Rows rendered before the sentinel pulls in the next page. */
const PAGE = 400;

/** A linear chain of long-bodied tool calls — every row is long + carries a Wrench. */
function toolTree(n: number): SessionMessageTree {
  const nodes: Record<string, SessionTreeNode> = {};
  const roots: string[] = [];
  let prev: string | null = null;
  for (let i = 0; i < n; i++) {
    const id = `n${i}`;
    nodes[id] = {
      id,
      parentId: prev,
      kind: 'tool_call',
      item: { name: 'read', arguments: 'x'.repeat(300) },
      commitId: 'c0',
      ts: i,
      seq: i,
    };
    if (prev === null) roots.push(id);
    prev = id;
  }
  return {
    object: 'session_message_tree',
    sessionId: 's1',
    incomplete: null,
    branched: false,
    roots,
    commits: [
      {
        id: 'c0',
        turnIndex: 0,
        ts: 0,
        outcome: 'completed',
        inputCount: 0,
        inputNodes: [],
        outputNodes: [],
        extendsPrevious: true,
        reverted: false,
        branchDepth: 0,
      },
    ],
    nodes,
    media: {},
  };
}

/**
 * Parent that can force a re-render while holding the SAME tree reference.
 * The poke state must live INSIDE the provider: the provider builds its
 * context value inline, so re-rendering it would legitimately re-render
 * every consumer and mask what the memo boundary alone does.
 */
function Harness({ tree }: { tree: SessionMessageTree }) {
  return (
    <I18nProvider>
      <Poker tree={tree} />
    </I18nProvider>
  );
}

function Poker({ tree }: { tree: SessionMessageTree }) {
  const [tick, setTick] = useState(0);
  return (
    <>
      <button type="button" onClick={() => setTick((t) => t + 1)}>
        poke {tick}
      </button>
      <SessionMessageView tree={tree} />
    </>
  );
}

/** IntersectionObserver stub the test fires by hand. */
class FakeIO {
  static instances: FakeIO[] = [];
  cb: IntersectionObserverCallback;
  constructor(cb: IntersectionObserverCallback) {
    this.cb = cb;
    FakeIO.instances.push(this);
  }
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
  fire() {
    this.cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

function renderView(tree: SessionMessageTree) {
  return render(
    <I18nProvider>
      <SessionMessageView tree={tree} />
    </I18nProvider>
  );
}

beforeEach(() => {
  counts.wrench = 0;
  FakeIO.instances = [];
  localStorage.setItem('ocr_lang', 'en');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SessionMessageView render cost', () => {
  it('does not re-render the transcript when the parent re-renders with the same tree', () => {
    const tree = toolTree(3);
    render(<Harness tree={tree} />);
    expect(counts.wrench).toBe(3);

    fireEvent.click(screen.getByText(/^poke/));
    // Without a memo boundary every row re-renders here (the 5 s polls /
    // footer keystrokes of the sessions page do exactly this).
    expect(counts.wrench).toBe(3);
  });

  it('mounts one page of rows and grows by a page when the sentinel intersects', () => {
    const n = PAGE * 2 + 50;
    const tree = toolTree(n);
    vi.stubGlobal('IntersectionObserver', FakeIO);
    renderView(tree);

    expect(counts.wrench).toBe(PAGE);

    const lastIo = () => FakeIO.instances[FakeIO.instances.length - 1]!;

    act(() => lastIo().fire());
    expect(counts.wrench).toBe(PAGE * 2);

    act(() => lastIo().fire());
    expect(counts.wrench).toBe(n);
  });

  it('renders every row when IntersectionObserver is unavailable', () => {
    const tree = toolTree(PAGE + 3);
    renderView(tree);
    expect(counts.wrench).toBe(PAGE + 3);
  });

  it('expanding one message body re-renders only that row', () => {
    const tree = toolTree(4);
    renderView(tree);
    expect(counts.wrench).toBe(4);

    const expand = screen
      .getAllByRole('button')
      .find((b) => b.textContent?.trim() === 'Expand')!;
    fireEvent.click(expand);

    // The clicked row re-renders once; its three siblings must not.
    expect(counts.wrench).toBe(5);
    expect(screen.getByText('x'.repeat(300))).toBeTruthy();
  });
});
