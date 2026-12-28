/**
 * Chronology-rail locate math — pure, so the page→page-index computation and
 * the ancestor-chain unfold are unit-testable without rendering the whole
 * sessions surface (which would couple to the full {@link SessionRecord} shape).
 */

/**
 * The 1-indexed page holding the session at `index` when pages are `pageSize`
 * wide. The summary order shares the table's `lastActiveAt`-desc sort and the
 * flat sorted-`all` page boundaries, so this is exact — forest folding does not
 * move a row's index.
 */
export const pageForIndex = (index: number, pageSize: number): number =>
  Math.floor(index / Math.max(1, pageSize)) + 1;

/**
 * ids of {@link id}'s ancestor chain (parent, grandparent, …), stopping at a
 * root, an unknown id, or a cycle guard. Used to unfold collapsed branches so a
 * located subagent row becomes reachable: folding a parent hides its children,
 * so every folded ancestor of the target must be expanded.
 */
export const ancestorChain = (
  id: string,
  parentOf: Map<string, string | null>,
  maxDepth = 64,
): string[] => {
  const chain: string[] = [];
  let cur = parentOf.get(id) ?? null;
  let guard = 0;
  while (cur && guard++ < maxDepth) {
    chain.push(cur);
    const next = parentOf.get(cur) ?? null;
    if (next === cur) break; // self-loop defence
    cur = next;
  }
  return chain;
};
