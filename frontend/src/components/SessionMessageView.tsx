import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, ChevronsUpDown, ChevronUp, CircleSlash2, GitBranch, Image as ImageIcon, List, ListTree, Undo2, Wrench } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { FONT_MONO } from '../lib/fonts';
import { SegGroup } from './SegGroup';
import type { SessionMessageTree, SessionTreeNode, SessionTreeCommit } from '../lib/api';

/**
 * Message-level conversation view: ONE transcript, TWO readings (ADR-0039 §view).
 *
 * This is deliberately NOT the request-level flat/tree toggle on the same page.
 * That one groups HTTP EXCHANGES (`turnIndex`) and answers "what did each request
 * cost"; this one lists MESSAGES (system/user/assistant/thinking/tool-call/tool-result)
 * and answers "what was said, in what order, and where did the conversation fork".
 *
 * `list` — the merged message stream in write order (what the model actually saw).
 * `tree` — the same nodes nested by `parentId`, tool calls collapsing the results
 *          that answer them, with a marker where the history did not extend its
 *          predecessor (a branch, a regenerate, a compaction).
 *
 * Both readings come from the SAME `nodes`, so switching never re-fetches and can
 * never disagree with itself.
 */

type View = 'list' | 'tree';

/**
 * Prefix the snapshot store writes into a `data` field when a payload was
 * offloaded — mirrors `SNAPSHOT_MEDIA_REF_PREFIX` in the backend contract.
 */
const MEDIA_REF_PREFIX = 'ocr-snapshot-media:';

const KIND_LABEL_KEY: Record<SessionTreeNode['kind'], string> = {
  user: 'sessions.msgUser',
  assistant: 'sessions.msgAssistant',
  tool_call: 'sessions.msgToolCall',
  tool_result: 'sessions.msgToolResult',
  reasoning: 'sessions.msgThinking',
  system: 'sessions.msgSystem',
  image: 'sessions.msgImage',
  other: 'sessions.msgOther',
};

const KIND_COLOR: Record<SessionTreeNode['kind'], string> = {
  user: 'var(--accent)',
  assistant: 'var(--accent-emerald)',
  tool_call: 'var(--accent-amber)',
  tool_result: 'var(--text-muted)',
  reasoning: 'var(--accent-rose)',
  system: 'var(--text-dim)',
  image: 'var(--accent)',
  other: 'var(--text-dim)',
};

/** Nested document payloads are bounded in the IR; a hand-edited or imported
 *  bundle may not be, so a self-referential `source.parts` must not blow the
 *  stack while rendering. */
const MAX_NESTED_DEPTH = 8;

/** Flatten a content-part array / string into display text. */
function textOf(item: Record<string, unknown>, depth = 0): string {
  const content = item.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || depth > MAX_NESTED_DEPTH) {
    if (typeof item.text === 'string') return item.text;
    if (typeof item.arguments === 'string') return item.arguments;
    return '';
  }
  const out: string[] = [];
  for (const part of content as Array<Record<string, unknown>>) {
    const source = part.source as { kind?: string; parts?: unknown[] } | undefined;
    if (part.type === 'file' && source?.kind === 'content') {
      if (typeof part.context === 'string') out.push(part.context);
      const nested = textOf({ content: source.parts }, depth + 1);
      if (nested) out.push(nested);
    } else if (typeof part.text === 'string') out.push(part.text);
    else if (typeof part.thinking === 'string') out.push(part.thinking);
  }
  return out.join('\n');
}

/**
 * Media parts of a message, resolved to the served URL. The snapshot offloads
 * base64 into a content-addressed `media/` dir and the node carries the keys, so
 * a thumbnail is a plain `<img src>` against the admin media route — no inline
 * base64 in the transcript (which is what kept the payload small enough to move).
 */
function mediaPartsOf(item: Record<string, unknown>, sessionId: string, depth = 0): Array<{ key: string; url: string; mimeType: string }> {
  const content = item.content;
  if (!Array.isArray(content) || depth > MAX_NESTED_DEPTH) return [];
  const out: Array<{ key: string; url: string; mimeType: string }> = [];
  for (const part of content as Array<Record<string, unknown>>) {
    const document = part.source as { kind?: string; parts?: unknown[] } | undefined;
    if (part.type === 'file' && document?.kind === 'content') {
      out.push(...mediaPartsOf({ content: document.parts }, sessionId, depth + 1));
      continue;
    }
    if (part.type !== 'image' && part.type !== 'file' && part.type !== 'audio' && part.type !== 'video') continue;
    const source = part.source as { data?: string; mediaType?: string } | undefined;
    const data = typeof source?.data === 'string' ? source.data : undefined;
    if (!data?.startsWith(MEDIA_REF_PREFIX)) continue;
    // `data` is `ocr-snapshot-media:<sha64>.<ext>`; the route keys on the hash.
    const key = data.slice(MEDIA_REF_PREFIX.length);
    const hash = key.slice(0, key.lastIndexOf('.'));
    out.push({
      key,
      url: `/api/admin/sessions/${encodeURIComponent(sessionId)}/snapshot/media/${hash}`,
      mimeType: source?.mediaType ?? 'application/octet-stream',
    });
  }
  return out;
}

/** Short one-line summary for a collapsed node (body already flattened). */
function previewTextOf(node: SessionTreeNode, body: string): string {
  if (node.kind === 'tool_call') {
    const rec = node.item as { name?: string; arguments?: unknown };
    const args = typeof rec.arguments === 'string' ? rec.arguments : JSON.stringify(rec.arguments ?? '');
    return `${rec.name ?? 'tool'} ${args}`.trim();
  }
  return body.split('\n').find((l) => l.trim()) ?? '';
}

/** Same rule as NodeBody: long enough to carry its own expand control. */
function isLongBody(body: string): boolean {
  return body.length > 240 || body.split('\n').length > 4;
}

/**
 * Everything a row derives from its node, computed ONCE per tree.
 *
 * These used to be recomputed inside NodeBody on every render (the body
 * flattened twice — once for display, once again by the preview), which made
 * every parent-level setState an O(transcript bytes) sweep: the sessions page
 * polls every 5 s and the handoff footer re-renders this dialog on every
 * keystroke. Rows now read stable references from this map instead.
 */
interface NodeView {
  body: string;
  previewText: string;
  media: Array<{ key: string; url: string; mimeType: string }>;
  long: boolean;
}

const Chip: React.FC<{ color: string; children: React.ReactNode }> = ({ color, children }) => (
  <span
    style={{
      // A UI LABEL, not machine text: the badge rides the console's sans stack
      // (mono is reserved for ids, arguments and raw output), one step up from
      // `2xs` — the old 10 px monospace label fell back to YaHei for CJK and
      // read cramped beside the sentence it introduces.
      fontSize: 'var(--text-xs)',
      fontWeight: 'var(--font-medium)',
      textTransform: 'uppercase',
      letterSpacing: 'var(--tracking-label)',
      color,
      border: `1px solid color-mix(in srgb, ${color} 40%, transparent)`,
      borderRadius: 4,
      padding: '0 5px',
      // An INLINE box sharing the header's text baseline — the chip label and the
      // preview are one run of text, so the browser's own baseline alignment is
      // the only centring that cannot drift with font size, DPI or zoom: no fixed
      // band, no `vertical-align`, no hand-measured `translateY` nudges. The
      // border box just wraps the label's 16 px line box.
      display: 'inline-block',
      lineHeight: '16px',
      whiteSpace: 'nowrap',
    }}
  >
    {children}
  </span>
);

const NodeBody: React.FC<{ node: SessionTreeNode; view: NodeView; expanded: boolean; onToggle: (id: string) => void }> =
  React.memo(function NodeBody({ node, view, expanded, onToggle }) {
  const { t } = useI18n();
  const { body, previewText, media, long } = view;
  const isTool = node.kind === 'tool_call' || node.kind === 'tool_result';
  return (
    // A plain column. Positioning (centre a collapsed row, top-align an expanded
    // one) is the ROW's job via its `alignItems` — putting `justifyContent` here
    // would only move the header inside a block the row already placed, which is
    // how an expanded row ended up with its header floating mid-body.
    <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column' }}>
      {/* The header is ONE inline run: the chip, the tool glyph and the preview
          share the block's text baseline, so the tag centres against its text by
          construction. The expand control stays a flex sibling so it can hold the
          right edge and pin itself to the first line. */}
      <div style={{ display: 'flex', alignItems: 'center', minWidth: 0 }}>
        <div
          style={{
            minWidth: 0,
            flex: 1,
            lineHeight: '18px',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          <Chip color={KIND_COLOR[node.kind]}>{(t as (k: string) => string)(KIND_LABEL_KEY[node.kind]!)}</Chip>
          {isTool && (
            <Wrench size={11} style={{ color: 'var(--text-dim)', marginLeft: 6, verticalAlign: 'middle' }} />
          )}
          {!expanded && body && (
            <span
              style={{
                // Prose previews read in the body typeface; a tool call's
                // `name + arguments` stays monospace — that IS machine text.
                fontFamily: isTool ? FONT_MONO : undefined,
                fontSize: isTool ? 'var(--text-xs)' : 'var(--text-sm)',
                color: 'var(--text-muted)',
                marginLeft: 6,
              }}
            >
              {previewText}
            </span>
          )}
        </div>
        {long && (
          // A real control, not bare text: the old 10 px unboxed label read as a
          // continuation of the sentence and was easy to miss. This rides the
          // console's `btn btn-sm` language trimmed to the row's scale (20 px
          // tall keeps the 34 px row pitch), and the chevron names the direction
          // — down reveals, up hides — matching the gutter caret's vocabulary.
          <button
            type="button"
            onClick={() => onToggle(node.id)}
            className="btn btn-sm"
            style={{
              marginLeft: 8,
              flexShrink: 0,
              // Overrides `.btn-sm`'s toolbar min-height (30 px, shell.css): a
              // 22 px box keeps the 34 px row pitch intact.
              height: 22,
              minHeight: 22,
              padding: '0 7px',
              gap: 3,
              borderRadius: 6,
              fontSize: 'var(--text-xs)',
              color: 'var(--text-dim)',
            }}
          >
            {expanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
            {expanded ? t('captures.collapse') : t('captures.expand')}
          </button>
        )}
      </div>
      {expanded && body && (
        <pre
          style={{
            margin: '4px 0 0',
            // Prose (user / assistant / thinking) reads in the console's body
            // typeface at the Playground bubble scale — 13 px sans, relaxed
            // leading; small monospace is for MACHINE text only (tool names,
            // JSON arguments, raw output), where column alignment earns it.
            // The sans side is explicit because the global `pre` rule would
            // otherwise win over inheritance.
            fontFamily: isTool ? FONT_MONO : 'var(--font-sans)',
            fontSize: isTool ? 'var(--text-xs)' : 'var(--text-md)',
            lineHeight: isTool ? 'var(--leading-normal)' : 'var(--leading-relaxed)',
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
            color: node.kind === 'reasoning' ? 'var(--text-muted)' : 'var(--text-main)',
          }}
        >
          {body}
        </pre>
      )}
      {/* Media renders as real thumbnails against the content-addressed media
          route: the snapshot stores a digest reference, never inline base64, so
          the replay stays small while the image is still viewable. A non-image
          (pdf/audio) gets a labelled chip instead of a broken <img>. */}
      {media.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
          {media.map((m) =>
            m.mimeType.startsWith('image/') ? (
              <a key={m.key} href={m.url} target="_blank" rel="noreferrer" title={m.key}>
                <img
                  src={m.url}
                  alt={m.key}
                  loading="lazy"
                  style={{
                    maxWidth: 180,
                    maxHeight: 120,
                    borderRadius: 6,
                    border: '1px solid var(--card-border)',
                    display: 'block',
                  }}
                />
              </a>
            ) : (
              <a
                key={m.key}
                href={m.url}
                target="_blank"
                rel="noreferrer"
                title={m.key}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  fontSize: 'var(--text-2xs)',
                  color: 'var(--accent)',
                  border: '1px solid var(--card-border)',
                  borderRadius: 6,
                  padding: '2px 6px',
                }}
              >
                <ImageIcon size={11} />
                {m.mimeType}
              </a>
            )
          )}
        </div>
      )}
    </div>
  );
});

/** Children index for the tree reading. */
function childrenOf(tree: SessionMessageTree): Map<string | null, string[]> {
  const byParent = new Map<string | null, string[]>();
  for (const node of Object.values(tree.nodes)) {
    const list = byParent.get(node.parentId) ?? [];
    list.push(node.id);
    byParent.set(node.parentId, list);
  }
  for (const list of byParent.values()) {
    // `seq` is the creation order — the ONLY correct sibling ordering. `ts` is
    // per-record (ties inside a record) and `id` is a content hash, so sorting
    // on those scrambled every message with more than one item.
    list.sort((a, b) => tree.nodes[a]!.seq - tree.nodes[b]!.seq);
  }
  return byParent;
}

/**
 * Visual depth of every node — incremented ONLY at real branch points.
 *
 * A conversation is normally one linear chain: each message has exactly one
 * child. Indenting every link of that chain (the naive `depth + 1` per level)
 * turns a 50-message session into a 50-step staircase that runs off the right
 * edge — strictly worse than the flat list reading, for the same content. So a
 * sole-child link stays at its parent's depth and only an actual FORK (a node
 * with two or more children) adds indentation. A linear conversation therefore
 * renders flat, and structure appears exactly where there IS structure.
 */
function branchDepthsOf(tree: SessionMessageTree, byParent: Map<string | null, string[]>): Map<string, number> {
  const depth = new Map<string, number>();
  // Breadth-first from the roots; depth is the count of FORKING ancestors.
  const queue: Array<{ id: string; d: number }> = tree.roots.map((id) => ({ id, d: 0 }));
  while (queue.length) {
    const { id, d } = queue.shift()!;
    if (depth.has(id)) continue;
    depth.set(id, d);
    const kids = byParent.get(id) ?? [];
    const forks = kids.length > 1;
    for (const kid of kids) queue.push({ id: kid, d: d + (forks ? 1 : 0) });
  }
  return depth;
}

/**
 * Flatten the tree into RENDER ROWS (depth-first), so the DOM is one flat list
 * rather than one nested <div> per level.
 *
 * Two problems the recursive renderer had, both invisible until a long session:
 *  - a linear 400-message conversation built 400 levels of nested DOM. Browsers
 *    survive it, but layout and the scroll container get measurably janky;
 *  - EVERY level had a collapse caret, so collapsing the first message of a
 *    linear conversation hid the next 399. That is a footgun, not a feature.
 *
 * Here a caret exists ONLY where a node actually FORKS (`kids.length > 1`) — the
 * one place collapsing expresses something real. A linear conversation therefore
 * renders as a plain flat list, pixel-identical to the `list` reading, which is
 * what makes `tree` safe to default to.
 */
interface RenderRow {
  id: string;
  /** Indentation level = number of forking ancestors (see `branchDepthsOf`). */
  depth: number;
  /** True when this node has 2+ children — the only collapsible kind. */
  fork: boolean;
}

function renderRowsOf(
  tree: SessionMessageTree,
  byParent: Map<string | null, string[]>,
  depths: Map<string, number>,
  collapsed: Set<string>
): RenderRow[] {
  const rows: RenderRow[] = [];
  const walk = (id: string): void => {
    const kids = byParent.get(id) ?? [];
    const fork = kids.length > 1;
    rows.push({ id, depth: depths.get(id) ?? 0, fork });
    // Only a FORK can be collapsed; a sole-child link is always expanded, which
    // is what keeps a linear conversation from being collapsible at every step.
    if (fork && collapsed.has(id)) return;
    for (const kid of kids) walk(kid);
  };
  for (const root of tree.roots) walk(root);
  return rows;
}

/**
 * One transcript row, memoized.
 *
 * Every prop is either a stable reference from the tree-level maps (node,
 * `NodeView`, commit) or a primitive flag, so toggling one row's body — or one
 * fork's subtree — re-renders exactly the rows whose input changed, never the
 * whole transcript.
 */
interface MessageRowProps {
  node: SessionTreeNode;
  view: NodeView;
  commit: SessionTreeCommit | undefined;
  depth: number;
  fork: boolean;
  forkCollapsed: boolean;
  bodyExpanded: boolean;
  showCarets: boolean;
  onToggleFork: (id: string) => void;
  onToggleBody: (id: string) => void;
}

const MessageRow: React.FC<MessageRowProps> = React.memo(function MessageRow({
  node,
  view,
  commit,
  depth,
  fork,
  forkCollapsed,
  bodyExpanded,
  showCarets,
  onToggleFork,
  onToggleBody,
}) {
  const { t } = useI18n();
  const branch = Boolean(commit && !commit.extendsPrevious && !commit.reverted && commit.branchDepth > 0);
  const reverted = Boolean(commit?.reverted);
  const outcome = commit?.outcome ?? 'completed';
  return (
    <div
      style={{
        display: 'flex',
        // A flex COLUMN squashes its children when the content outgrows the
        // scroller: every row is a flex item with the default
        // `flex-shrink: 1`, and `minHeight: 32` below is a floor, not a
        // content lock. Once expanded bodies make the transcript taller
        // than the fixed-height dialog, the column compresses every row to
        // that floor and each body paints straight over the rows below (the
        // overlapping-text report). `flexShrink: 0` hands the excess to
        // the scroller, where it belongs.
        flexShrink: 0,
        // Measured on the real console: with `borderTop` the row carried a
        // 1 px asymmetry (`content centre 13 px` vs `row centre 12.5 px`),
        // so every row sat 0.5 px low. The divider is now an INSET
        // BOX-SHADOW, which paints the line WITHOUT entering the layout
        // box — the row has no border, so `center` is exact.
        alignItems: bodyExpanded ? 'flex-start' : 'center',
        boxSizing: 'border-box',
        // The divider paints at the row's TOP edge (`inset 0 1px 0`), so a
        // plain inter-row `gap` all fell BELOW it: content sat 3 px under
        // its own rule and 11 px above the next one (measured: chip box
        // 416..434 between rules at 413 / 445) — visibly top-heavy. The
        // symmetric 7 px padding replaces the gap, so the 18 px content
        // band centres exactly between the dividers; at 7+18+7 the 32 px
        // row pitch is unchanged.
        paddingTop: 7,
        paddingBottom: 7,
        minHeight: 32,
        gap: 4,
        boxShadow: 'inset 0 1px 0 var(--divider)',
        // Indent only at a real fork (see `branchDepthsOf`); a linear
        // conversation stays flush in BOTH readings.
        ...(depth
          ? {
              marginLeft: 14,
              boxShadow: 'inset 1px 0 0 var(--divider), inset 0 1px 0 var(--divider)',
              paddingLeft: 8,
            }
          : {}),
      }}
    >
      {/* THE GUTTER: one fixed 18 px box matching NodeBody's header band,
          with its glyph centred by flex. Every previous attempt offset the
          glyph with a hand-tuned `marginTop` (1 px for the caret, 3.5 px for
          the markers), and the caret's 1 px put a 12 px glyph 2 px above the
          band's centre — the misalignment the operator sees. A same-height
          box + `alignItems: center` derives the offset instead of guessing
          it, so it stays correct at any icon or font size.
          A caret exists ONLY at a fork (a sole-child link has nothing to
          collapse) and ONLY in the tree reading. */}
      <span
        style={{
          flexShrink: 0,
          width: 14,
          height: 18,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        {showCarets ? (
          <button
            type="button"
            onClick={() => onToggleFork(node.id)}
            aria-label={forkCollapsed ? t('captures.expand') : t('captures.collapse')}
            style={{
              background: 'none',
              border: 'none',
              color: 'var(--text-dim)',
              cursor: 'pointer',
              padding: 0,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              visibility: fork ? 'visible' : 'hidden',
            }}
          >
            {forkCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
          </button>
        ) : branch ? (
          <GitBranch size={11} style={{ color: 'var(--accent-amber)' }} />
        ) : reverted ? (
          <Undo2 size={11} style={{ color: 'var(--accent-rose)' }} />
        ) : outcome === 'aborted' || outcome === 'failed' ? (
          <CircleSlash2 size={11} style={{ color: 'var(--accent-amber)' }} />
        ) : null}
      </span>
      <NodeBody node={node} view={view} expanded={bodyExpanded} onToggle={onToggleBody} />
    </div>
  );
});

/** Rows painted per page; the sentinel below the last row pulls in the next. */
const ROWS_PAGE = 400;

export const SessionMessageView: React.FC<{ tree: SessionMessageTree }> = React.memo(function SessionMessageView({ tree }) {
  const { t } = useI18n();
  const [view, setView] = useState<View>('tree');
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

  const byParent = useMemo(() => childrenOf(tree), [tree]);
  const depths = useMemo(() => branchDepthsOf(tree, byParent), [tree, byParent]);
  // List order = `seq`, the tree's monotonic creation counter — NOT `ts`.
  // `ts` is the parent TURN's timestamp, identical for every item of that turn,
  // so a `ts` sort left intra-turn order to the tie-break (the content-hash id,
  // i.e. random) and the list read as shuffled. See TreeNode.seq.
  const linear = useMemo(
    () => Object.values(tree.nodes).sort((a, b) => a.seq - b.seq),
    [tree]
  );
  /**
   * Per-node derived display data, computed ONCE per tree. Rows read these
   * stable references; the full-text flattening (`textOf`) and media scan are
   * no longer re-run on every render of every row.
   */
  const nodeViews = useMemo(() => {
    const map = new Map<string, NodeView>();
    for (const node of Object.values(tree.nodes)) {
      const body = textOf(node.item as Record<string, unknown>);
      map.set(node.id, {
        body,
        previewText: previewTextOf(node, body),
        media: mediaPartsOf(node.item as Record<string, unknown>, tree.sessionId),
        long: isLongBody(body),
      });
    }
    return map;
  }, [tree]);
  // Tree reading rows: flat DOM (no per-level nesting), caret only at forks.
  const treeRows = useMemo(
    () => renderRowsOf(tree, byParent, depths, collapsed),
    [tree, byParent, depths, collapsed]
  );
  /**
   * The rows actually rendered.
   *
   * `list` and `tree` are now the SAME flat row list; they differ only in how a
   * row is DECORATED — the list reading shows the branch/revert/abort markers and
   * is always fully expanded, while the tree reading shows a caret at real forks
   * and can hide a subtree. A linear conversation is therefore identical in both
   * readings, which is what makes `tree` a safe default: it cannot render
   * anything worse than the list.
   */
  const showCarets = view === 'tree';
  const rows = useMemo(
    () =>
      showCarets
        ? treeRows.map((r) => ({ node: tree.nodes[r.id]!, depth: r.depth, fork: r.fork }))
        // List: the SAME nodes in `seq` order, no indentation, nothing collapsed.
        : linear.map((node) => ({ node, depth: 0, fork: false })),
    [showCarets, treeRows, linear, tree.nodes]
  );
  const commitsById = useMemo(() => {
    const m = new Map<string, SessionTreeCommit>();
    for (const c of tree.commits) m.set(c.id, c);
    return m;
  }, [tree]);
  const interrupted = useMemo(
    () => tree.commits.filter((c) => c.outcome !== 'completed').length,
    [tree]
  );
  const revertedCount = useMemo(() => tree.commits.filter((c) => c.reverted).length, [tree]);

  const toggleFork = useCallback(
    (id: string) =>
      setCollapsed((cur) => {
        const next = new Set(cur);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    []
  );
  const toggleBody = useCallback(
    (id: string) =>
      setExpanded((cur) => {
        const next = new Set(cur);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    []
  );

  /** Nodes long enough to carry their own expand control (same rule as NodeBody). */
  const expandableIds = useMemo(
    () => linear.filter((n) => nodeViews.get(n.id)!.long).map((n) => n.id),
    [linear, nodeViews]
  );
  const allExpanded = expandableIds.length > 0 && expandableIds.every((id) => expanded.has(id));
  const toggleAllBodies = () =>
    setExpanded(allExpanded ? new Set() : new Set(expandableIds));

  // Progressive row rendering (same pattern as SessionTranscript's turn pager):
  // paint one page immediately, then pull in the next page when the sentinel
  // below the last painted row approaches the viewport. A several-hundred-turn
  // session therefore opens in one page's worth of mount work instead of
  // mounting every row up front.
  const [visibleRows, setVisibleRows] = useState(ROWS_PAGE);
  useEffect(() => {
    setVisibleRows(ROWS_PAGE);
  }, [tree]);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || visibleRows >= rows.length) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisibleRows(rows.length);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisibleRows((cur) => Math.min(cur + ROWS_PAGE, rows.length));
        }
      },
      { rootMargin: '600px 0px' }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [visibleRows, rows.length]);
  const shownRows = useMemo(() => rows.slice(0, visibleRows), [rows, visibleRows]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minHeight: 0, flex: '1 1 auto' }}>
      {/* ONE header line. It used to be two rows (title + badges, then counts),
          which read as clutter above a transcript whose whole job is the list.
          Left edge = information only (counts and the branch/abort/revert chips);
          right edge = the reading controls (bulk body expand + list/tree view). */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontWeight: 'var(--font-bold)', fontSize: 'var(--text-sm)', flexShrink: 0 }}>
          {t('sessions.messagesTitle', { count: String(linear.length) })}
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          {tree.branched && (
            <span
              title={t('sessions.messagesBranched')}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 3, color: 'var(--accent-amber)', fontSize: 'var(--text-2xs)' }}
            >
              <GitBranch size={11} />
              {t('sessions.messagesBranched')}
            </span>
          )}
          {interrupted > 0 && (
            <span
              title={t('sessions.msgInterruptedCount', { n: String(interrupted) })}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 3, color: 'var(--accent-amber)', fontSize: 'var(--text-2xs)' }}
            >
              <CircleSlash2 size={11} />
              {interrupted}
            </span>
          )}
          {revertedCount > 0 && (
            <span
              title={t('sessions.msgRevertedCount', { n: String(revertedCount) })}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 3, color: 'var(--accent-rose)', fontSize: 'var(--text-2xs)' }}
            >
              <Undo2 size={11} />
              {revertedCount}
            </span>
          )}
        </span>
        {/* Reading controls, right-aligned: bulk body expand (the same one-click
            affordance the request detail table has, only rendered when something
            IS expandable) and the list/tree view toggle. Both are `sm` controls
            (24 px, 11 px glyph) — the header row's size class, not the 30 px
            toolbar size. The toggle sits LAST so its right edge anchors the row
            and the expand button appearing/disappearing never shifts it. */}
        <span style={{ marginLeft: 'auto', flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {expandableIds.length > 0 && (
            <button
              type="button"
              onClick={toggleAllBodies}
              title={allExpanded ? t('captures.collapse') : t('captures.expand')}
              aria-label={allExpanded ? t('captures.collapse') : t('captures.expand')}
              style={{
                flexShrink: 0,
                width: 24,
                height: 24,
                background: 'none',
                border: '1px solid var(--divider)',
                borderRadius: 6,
                color: 'var(--text-dim)',
                cursor: 'pointer',
                padding: 0,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <ChevronsUpDown size={11} />
            </button>
          )}
          {/* View toggle: the principal reading control, but it must not out-weigh
              the header it belongs to. `sm` is the size this row wants — `--text-xs`
              labels beside the 11 px status chips and the `--text-sm` title, at the
              same 24 px height as the bulk-expand button next to it. (`md` was too
              big here; `--text-2xs` was too small — both read as a different
              control class from everything around them.)
              Default is `tree`: after the indentation fix a LINEAR conversation
              renders identically in both readings, so tree is never worse — and for
              the conversations where the choice matters (a fork) it is the reading
              that shows the structure. */}
          <SegGroup
            value={view}
            onChange={(v) => setView(v as View)}
            size="sm"
            height={24}
            options={[
              { value: 'list', label: t('sessions.msgViewList'), icon: <List size={11} /> },
              { value: 'tree', label: t('sessions.msgViewTree'), icon: <ListTree size={11} /> },
            ]}
          />
        </span>
      </div>

      {/* The body is the dialog's flex-fill scroller: it takes every pixel the
          header and footer leave, so the reading area is as large as the window
          allows instead of a fixed 52vh window with dead space below it. `minHeight: 0`
          is required for a flex child to actually shrink to its parent. No `gap`
          here: each row carries its own symmetric vertical padding, because the
          divider paints INSIDE the row's top edge (see the row style below). */}
      <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto', overflowY: 'auto', paddingRight: 2 }}>
        {shownRows.map(({ node, depth, fork }) => (
          <MessageRow
            key={node.id}
            node={node}
            view={nodeViews.get(node.id)!}
            commit={commitsById.get(node.commitId)}
            depth={depth}
            fork={fork}
            forkCollapsed={fork && collapsed.has(node.id)}
            bodyExpanded={expanded.has(node.id)}
            showCarets={showCarets}
            onToggleFork={toggleFork}
            onToggleBody={toggleBody}
          />
        ))}
        {visibleRows < rows.length && <div ref={sentinelRef} style={{ height: 1, flexShrink: 0 }} />}
      </div>
    </div>
  );
});
