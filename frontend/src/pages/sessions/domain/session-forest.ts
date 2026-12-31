import type { SessionRecord, SessionSummary } from '../../../lib/api';

/**
 * One rendered row of the conversation forest: the session plus the tree
 * facts both views need (indent depth, whether it has a fold toggle).
 */
export type SessionRowModel = { session: SessionRecord; depth: number; childCount: number };

/** A rendered row plus its nested children (card view wraps child cards inside
 *  the parent card, so it needs the tree, not the flattened forest). */
export type SessionCardNode = { row: SessionRowModel; children: SessionCardNode[] };

/**
 * Fold the loaded page into a conversation forest. The server pages by
 * `lastActiveAt`, so a parent may live on another page — a child whose
 * direct parent is absent stays a root row and keeps its parent chip. When
 * both are present, the child nests under the parent (and can be folded),
 * which is what makes an agent run legible at a glance.
 *
 * Branches default to COLLAPSED: a parent's subtree renders only when its id
 * is in `expandedBranches`, so a page of agent runs opens on the parent rows
 * instead of every child session.
 */
export const buildSessionForest = (
  sessions: SessionRecord[],
  expandedBranches: Set<string>
): SessionRowModel[] => {
  const byId = new Map<string, SessionRecord>();
  for (const s of sessions) if (!byId.has(s.id)) byId.set(s.id, s);
  const childrenByParent = new Map<string, SessionRecord[]>();
  const roots: SessionRecord[] = [];
  for (const s of sessions) {
    const parentId = s.parentSessionId;
    if (parentId && parentId !== s.id && byId.has(parentId)) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(s);
      childrenByParent.set(parentId, list);
    } else {
      roots.push(s);
    }
  }
  const rows: SessionRowModel[] = [];
  const seen = new Set<SessionRecord>();
  const walk = (s: SessionRecord, depth: number): void => {
    if (seen.has(s)) return;
    seen.add(s);
    const children = childrenByParent.get(s.id) ?? [];
    rows.push({ session: s, depth, childCount: children.length });
    if (!expandedBranches.has(s.id)) return;
    for (const child of children) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  return rows;
};

/**
 * Forest-order for summary rows (the chronology rail's display order): parents
 * precede their descendants and siblings keep their incoming order
 * (`lastActiveAt` desc). A summary whose parent is absent from the set stays a
 * root in place; a cycle guard guarantees every input row is emitted once.
 * The locate math keeps using the raw summary order — only display reorders.
 */
export const orderSessionSummaryForest = (summaries: SessionSummary[]): SessionSummary[] => {
  const byId = new Map<string, SessionSummary>();
  for (const s of summaries) if (!byId.has(s.id)) byId.set(s.id, s);
  const childrenByParent = new Map<string, SessionSummary[]>();
  const roots: SessionSummary[] = [];
  for (const s of summaries) {
    const parentId = s.parentSessionId;
    if (parentId && parentId !== s.id && byId.has(parentId)) {
      const list = childrenByParent.get(parentId);
      if (list) list.push(s);
      else childrenByParent.set(parentId, [s]);
    } else {
      roots.push(s);
    }
  }
  const out: SessionSummary[] = [];
  const seen = new Set<string>();
  const walk = (s: SessionSummary): void => {
    if (seen.has(s.id)) return;
    seen.add(s.id);
    out.push(s);
    for (const child of childrenByParent.get(s.id) ?? []) walk(child);
  };
  for (const root of roots) walk(root);
  // Parent cycles have no root; emit their rows once so none vanish.
  for (const s of summaries) walk(s);
  return out;
};

/**
 * Rebuild the tree from the depth-first flat forest. `buildSessionForest`
 * already orders parents before their descendants and omits collapsed
 * subtrees, so a depth stack recovers the nesting without re-reading the
 * session list.
 */
export const buildSessionCardTree = (rows: SessionRowModel[]): SessionCardNode[] => {
  const roots: SessionCardNode[] = [];
  const stack: Array<{ depth: number; node: SessionCardNode }> = [];
  for (const row of rows) {
    const node: SessionCardNode = { row, children: [] };
    while (stack.length > 0 && stack[stack.length - 1]!.depth >= row.depth) stack.pop();
    if (stack.length > 0) stack[stack.length - 1]!.node.children.push(node);
    else roots.push(node);
    stack.push({ depth: row.depth, node });
  }
  return roots;
};
