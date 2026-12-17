import type { SessionRecord } from '../../../lib/api';

/**
 * One rendered row of the conversation forest: the session plus the tree
 * facts both views need (indent depth, whether it has a fold toggle).
 */
export type SessionRowModel = { session: SessionRecord; depth: number; childCount: number };

/**
 * Fold the loaded page into a conversation forest. The server pages by
 * `lastActiveAt`, so a parent may live on another page — a child whose
 * direct parent is absent stays a root row and keeps its parent chip. When
 * both are present, the child nests under the parent (and can be folded),
 * which is what makes an agent run legible at a glance.
 */
export const buildSessionForest = (
  sessions: SessionRecord[],
  collapsedBranches: Set<string>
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
    if (collapsedBranches.has(s.id)) return;
    for (const child of children) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  return rows;
};
