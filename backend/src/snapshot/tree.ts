import { visitMedia } from './media.js';
import crypto from 'node:crypto';
import type { InputItem, OutputItem } from '../ir/types.js';
import { SessionManager } from '../session/session-manager.js';
import {
  mediaRefOf,
  type SnapshotAbortReason,
  type SnapshotMediaEntry,
  type SnapshotTurn,
  type SnapshotTurnOutcome,
} from './types.js';

/**
 * Message tree reconstruction for the snapshot plane (ADR-0038 §8).
 *
 * The snapshot stores one record per REQUEST, each holding the FULL pre-compression
 * history that request carried plus its own output. A conversation therefore
 * arrives as a sequence of finished prefixes, and its TREE shape must be derived,
 * not read: nothing on the wire names a parent node (Responses'
 * `previous_response_id` is the one exception, and it has its own store).
 *
 * Derivation is an ALIGNMENT, not a prefix test. A client does not resend the
 * history byte-for-byte: it routinely drops items it need not carry (reasoning,
 * empty assistant messages) and may resend reasoning before the answer it
 * belongs to. So each commit's input is aligned against the last COMPLETED
 * commit's full node sequence:
 *
 *  - an item that matches the base reuses that node;
 *  - a base item the client need not resend (and did not) is skipped, not a divergence;
 *  - a replayable base item the client no longer keeps IS a divergence (a branch);
 *  - whatever follows the base is an extension.
 *
 * Node identity is a MERKLE id: sha16(parentId \0 canonical serialization), the
 * canonical form being `SessionManager.serializeMessage` — the SAME one the
 * session anchors hash (cache breakpoints and volatile wrapper fields normalized
 * away). The same item under a different parent is a different node, so a
 * repeated prompt or answer cannot collapse two positions into one; and a
 * replayed fragment or a checkout of an abandoned branch re-derives the id it
 * already has instead of duplicating it.
 *
 * Deliberately NOT derived from text similarity, message counts or timestamps:
 * those are guesses, and a wrong guess renders a wrong conversation.
 */

/** One message node in the derived tree. */
export interface TreeNode {
  /** Stable id: `<sha16>` of `parentId \0 canonical serialization` — unique per position, not per content. */
  id: string;
  /** Parent node id; `null` is the conversation root. */
  parentId: string | null;
  /** Node kind drives rendering (a `user` bubble vs a tool chip, etc.). */
  kind: 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'reasoning' | 'system' | 'image' | 'other';
  /** The canonical item this node was derived from. */
  item: InputItem | OutputItem;
  /** The id of the commit (turn record) that first introduced this node. */
  commitId: string;
  /** Creation timestamp of that commit (ms). */
  ts: number;
  /**
   * Monotonic creation order across the WHOLE tree (0 = first item ever seen).
   *
   * `ts` cannot order messages: every item of one turn shares that turn's single
   * timestamp, so a reader sorting by `ts` falls through to whatever tie-break it
   * has — and `id` is a Merkle hash, i.e. effectively random. That is what made
   * the console's list view read as shuffled. This counter is the real write
   * order: input items as the turn carried them, then that turn's output.
   */
  seq: number;
  /** Offloaded media referenced by this node (including nested document parts). */
  media?: string[];
}

/** One commit = one snapshot turn record, as a chain link. */
export interface TreeCommit {
  /** The snapshot turn's `requestId`. */
  id: string;
  /** Write-time turn ordinal — display only (ADR-0024: never a tree boundary). */
  turnIndex: number | null;
  ts: number;
  /** How this turn ended (ADR-0040). Non-`completed` output is NOT replayable. */
  outcome: SnapshotTurnOutcome;
  abortReason?: SnapshotAbortReason;
  /** Number of input items this commit carried (its history length). */
  inputCount: number;
  /** Node ids the commit's INPUT contained, in canonical order. */
  inputNodes: string[];
  /** Node ids its OUTPUT introduced. */
  outputNodes: string[];
  /**
   * False when this commit did not continue the last completed commit's chain:
   * it no longer keeps a replayable item that chain still holds (a branch, a
   * regenerate, a compacted/reset history), or it retreated. The reader then
   * hangs it off the last node the client actually kept.
   */
  extendsPrevious: boolean;
  /**
   * True when this commit RETREATED: its input matched a non-empty prefix of
   * the previous history without adding new items and stopped before the last
   * replayable base item — the client went back to an earlier point (a revert /
   * edit-and-resend / regenerate) rather than continuing. An empty input drops
   * the entire prior history and opens a new root, so it is a divergence
   * (reset), not a revert. Distinct from a plain branch, where the history
   * diverges at a NEW item.
   */
  reverted: boolean;
  /** Deeper than 0 only on a branch/regenerate. */
  branchDepth: number;
}

export interface SessionMessageTree {
  sessionId: string;
  /** Every node, keyed by id (deduped across commits). */
  nodes: Record<string, TreeNode>;
  /** Root node ids (single root on a linear conversation). */
  roots: string[];
  commits: TreeCommit[];
  /** True when at least one commit did not extend its predecessor. */
  branched: boolean;
  /** Distinct media content hashes referenced anywhere in the tree. */
  media: Record<string, SnapshotMediaEntry>;
}

const ID_LEN = 16;

/**
 * How far ahead a non-replayable input item may find its base copy. A client
 * that resends reasoning before the answer it follows moves it by a position or
 * two, never further; anything else is a different item.
 */
const REORDER_WINDOW = 4;

/** One node of the last completed commit, as the alignment base. */
interface BaseNode {
  id: string;
  /** Canonical serialization of the item. */
  key: string;
  replayable: boolean;
}

/**
 * Would a client resend this item on the next turn? Reasoning and empty
 * assistant messages are routinely dropped (`serializeInput` drops reasoning
 * for the same reason), so the base may hold them while a commit's input does not.
 */
function isReplayable(item: InputItem | OutputItem): boolean {
  if (item.type === 'reasoning') return false;
  if (item.type === 'message' && item.role === 'assistant') {
    return !item.content.every((part) => (part.type === 'text' || part.type === 'refusal') && !part.text);
  }
  return true;
}

/** Merkle node id: the same item under a different parent is a different node. */
function nodeIdOf(parentId: string | null, canonical: string): string {
  return crypto.createHash('sha256').update(`${parentId ?? ''}\u0000${canonical}`).digest('hex').slice(0, ID_LEN);
}

/** Index of the last replayable base node in `[from, before)`, or `-1`. */
function lastReplayableBefore(base: readonly BaseNode[], from: number, before: number): number {
  for (let k = before - 1; k >= from; k--) {
    if (base[k]!.replayable) return k;
  }
  return -1;
}

/**
 * Verify that matching `base[ahead]` out of order at input index `idx` will
 * not strand any replayable base node in `[probe, ahead)`. Simulates up to
 * `REORDER_WINDOW * 2` subsequent input items (strictly O(1)), escalating
 * `targetReplayable` across any nested lookahead so a branch cannot diverge
 * mid-window after grafting onto an unkept replayable ancestor.
 */
function canMatchAhead(
  base: readonly BaseNode[],
  probe: number,
  ahead: number,
  consumed: ReadonlySet<number>,
  inputKeys: readonly string[],
  inputReplayable: readonly boolean[],
  idx: number,
): boolean {
  let targetReplayable = lastReplayableBefore(base, probe, ahead);
  if (targetReplayable < 0) return true;
  let simPtr = probe;
  const simConsumed = new Set<number>(consumed);
  simConsumed.add(ahead);
  const maxSteps = REORDER_WINDOW * 2;
  for (let step = 0, m = idx + 1; step < maxSteps && simPtr <= targetReplayable; step++, m++) {
    if (m >= inputKeys.length) return false;
    const mk = inputKeys[m]!;
    let sp = simPtr;
    while (sp < base.length && (simConsumed.has(sp) || (base[sp]!.key !== mk && !base[sp]!.replayable))) {
      sp++;
    }
    if (sp < base.length && !simConsumed.has(sp) && base[sp]!.key === mk) {
      simPtr = sp + 1;
    } else if (!inputReplayable[m]) {
      let found = -1;
      const end = Math.min(base.length, sp + REORDER_WINDOW);
      for (let j = sp; j < end; j++) {
        if (!simConsumed.has(j) && base[j]!.key === mk) {
          found = j;
          break;
        }
      }
      if (found < 0) return false;
      simConsumed.add(found);
      const nestedTarget = lastReplayableBefore(base, sp, found);
      if (nestedTarget > targetReplayable) targetReplayable = nestedTarget;
    } else {
      return false;
    }
  }
  return simPtr > targetReplayable;
}

function kindOf(item: InputItem | OutputItem): TreeNode['kind'] {
  switch (item.type) {
    case 'tool_call':
      return 'tool_call';
    case 'tool_result':
      return 'tool_result';
    case 'reasoning':
      return 'reasoning';
    case 'message':
      return item.role === 'user'
        ? 'user'
        : item.role === 'assistant'
          ? 'assistant'
          : item.role === 'system' || item.role === 'developer'
            ? 'system'
            : 'other';
    default:
      return 'other';
  }
}

function mediaKeysIn(item: InputItem | OutputItem): string[] {
  if (item.type !== 'message' && item.type !== 'tool_result') return [];
  const out: string[] = [];
  visitMedia(item.content, part => {
    const ref = mediaRefOf(part);
    if (ref) out.push(ref);
  });
  return out;
}

/**
 * Derive the message tree for a session from its snapshot turns.
 *
 * The caller passes turns in write order (the store appends them chronologically).
 */
export function buildMessageTree(sessionId: string, turns: readonly SnapshotTurn[]): SessionMessageTree {
  const nodes: Record<string, TreeNode> = {};
  const commits: TreeCommit[] = [];
  const media: Record<string, SnapshotMediaEntry> = {};
  /**
   * The last COMPLETED turn's full node sequence (input + output): what a
   * client may resend. An ABORTED turn's fragment is not replayable — the next
   * request never carried it — so it must never become the base (ADR-0040).
   */
  let base: BaseNode[] | null = null;
  /** Index of the last base node a client must resend; `-1` when it has none. */
  let baseLastReplayable = -1;
  let branchDepth = 0;
  /**
   * Monotonic creation counter. `ts` is per-TURN, so every item of one turn
   * shares it and a `ts` sort cannot order messages inside a turn (it falls
   * through to the Merkle-hash id = random). This is the real write order and
   * the only field a list reading may sort on.
   */
  let seqCounter = 0;

  const childrenByParent = new Map<string | null, string[]>();
  const keyById = new Map<string, string>();

  /** Outcome of the turn that created each node. An aborted fragment is kept
   *  in the tree, but a later fork must not graft onto it. */
  const outcomeByNode = new Map<string, string>();
  const addNode = (id: string, key: string, item: InputItem | OutputItem, parentId: string | null, turn: SnapshotTurn): void => {
    if (nodes[id]) return;
    outcomeByNode.set(id, turn.outcome ?? 'completed');
    const mediaKeys = mediaKeysIn(item);
    nodes[id] = {
      id,
      parentId,
      kind: kindOf(item),
      item,
      commitId: turn.requestId,
      ts: turn.ts,
      seq: seqCounter++,
      ...(mediaKeys.length ? { media: mediaKeys } : {}),
    };
    keyById.set(id, key);
    const siblings = childrenByParent.get(parentId);
    if (siblings) siblings.push(id);
    else childrenByParent.set(parentId, [id]);
  };

  /**
   * Reconstruct the topological root-to-leaf chain ending at `tailId` so `base`
   * always keeps parent-before-child order even when a client reordered
   * reasoning before its parent answer.
   */
  const chainTo = (tailId: string | null): BaseNode[] => {
    const path: BaseNode[] = [];
    let cur = tailId;
    while (cur !== null) {
      const node = nodes[cur]!;
      path.push({ id: cur, key: keyById.get(cur)!, replayable: isReplayable(node.item) });
      cur = node.parentId;
    }
    path.reverse();
    return path;
  };

  /**
   * Look up an existing child with `key` under `parentId`, stepping through any
   * intermediate non-replayable nodes (dropped reasoning / empty assistant
   * messages). That lets checking out an abandoned branch reuse its nodes even
   * when that branch originally extended past a dropped non-replayable tail.
   */
  const findExistingChild = (parentId: string | null, key: string): string | undefined => {
    const direct = nodeIdOf(parentId, key);
    if (nodes[direct]) return direct;
    const queue = (childrenByParent.get(parentId) ?? []).filter((cid) => !isReplayable(nodes[cid]!.item));
    const seen = new Set<string>(queue);
    while (queue.length > 0) {
      const cid = queue.shift()!;
      const hit = nodeIdOf(cid, key);
      if (nodes[hit]) return hit;
      for (const next of childrenByParent.get(cid) ?? []) {
        if (!seen.has(next) && !isReplayable(nodes[next]!.item)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    return undefined;
  };

  /**
   * In a divergent (checked-out) commit, an input item may be a replayable
   * ancestor the chain already traversed but whose item was resent AFTER its
   * descendants (a local reasoning reorder), or simply an ancestor still
   * pending. Only the node already on the chain qualifies: the commit's tail
   * never regresses, so every input node stays an ancestor of the output.
   */
  const unmatchedAncestorOnChain = (
    tailId: string | null,
    key: string,
    matched: ReadonlySet<string>,
  ): string | undefined => {
    let cur: string | null = tailId;
    while (cur !== null) {
      if (keyById.get(cur) === key && !matched.has(cur)) return cur;
      cur = nodes[cur]!.parentId;
    }
    return undefined;
  };

  /**
   * A non-replayable item resent BEFORE its replayable ancestors on a
   * checked-out branch (the same local reorder the base alignment accepts):
   * reuse a non-replayable descendant of `tailId` only when the path from the
   * tail down to it is made of replayable nodes that the IMMEDIATELY FOLLOWING
   * input items resend, in order, and the whole move stays within
   * REORDER_WINDOW levels. Ambiguity (more than one candidate) is refused:
   * minting keeps ancestry closed, guessing could hang a branch under the
   * wrong node.
   */
  const findReorderCheckout = (
    tailId: string | null,
    key: string,
    keys: readonly string[],
    idx: number,
  ): string | undefined => {
    const hits: string[] = [];
    const walk = (parentId: string | null, depth: number): void => {
      if (depth > REORDER_WINDOW) return;
      for (const child of childrenByParent.get(parentId) ?? []) {
        const node = nodes[child]!;
        const childKey = keyById.get(child);
        if (childKey === key && !isReplayable(node.item)) hits.push(child);
        // An intermediate can only be the next input item at its own depth;
        // anything else can never complete a reordered path.
        if (isReplayable(node.item) && childKey === keys[idx + depth]) walk(child, depth + 1);
      }
    };
    walk(tailId, 1);
    return hits.length === 1 ? hits[0] : undefined;
  };

  /**
   * Follow a sole-child chain of non-replayable nodes starting at `startId`
   * ONLY when it ends at a dead-end leaf (zero children, zero branches, zero
   * replayable descendants). Otherwise return `startId` unchanged so a fork
   * never grafts onto another branch's reasoning.
   */
  const nonReplayableLeafTail = (startId: string): string => {
    let cur = startId;
    for (;;) {
      const kids = childrenByParent.get(cur);
      if (!kids || kids.length === 0) return cur;
      if (kids.length > 1) return startId;
      const only = kids[0]!;
      // A fragment from a turn that did not complete is not this branch's tail.
      if (isReplayable(nodes[only]!.item) || (outcomeByNode.get(only) ?? 'completed') !== 'completed') return startId;
      cur = only;
    }
  };

  for (const turn of turns) {
    const input = turn.request.input;
    const inputKeys = input.map((it) => SessionManager.serializeMessage(it));
    const inputReplayable = input.map(isReplayable);
    const inputNodes: string[] = [];
    /** How far into `base` this commit has matched. */
    let ptr = 0;
    /** Last node of THIS commit's chain. */
    let lastId: string | null = null;
    /** Last base node the probe passed (matched or skipped) — the chain an extension continues. */
    let chainId: string | null = null;
    let diverged = false;
    let reusedExisting = false;
    /** Input items that matched no base node. */
    let minted = 0;
    /**
     * Deepest base index this commit has matched (in order or via a verified
     * reorder). The commit's tail is the deepest node it actually sent, never a
     * node recessed below a reordered item, so the output always hangs under
     * every input node.
     */
    let deepestBase = -1;
    /** Base indices consumed out of order by THIS turn (never mutate `base`: an aborted turn leaves it live for the retry). */
    const consumed = new Set<number>();

    for (let idx = 0; idx < input.length; idx++) {
      const item = input[idx]!;
      const key = inputKeys[idx]!;
      let id: string | undefined;
      let matchedBaseIndex = -1;
      if (base && !diverged) {
        let probe = ptr;
        // Track skipped base nodes locally so a speculative scan never pollutes
        // `chainId` if this item turns out to diverge.
        let skippedTail: string | null = chainId;
        // A base item the client need not resend (and did not) is not a divergence.
        while (
          probe < base.length &&
          (consumed.has(probe) || (base[probe]!.key !== key && !base[probe]!.replayable))
        ) {
          skippedTail = base[probe]!.id;
          probe++;
        }
        if (probe < base.length && !consumed.has(probe) && base[probe]!.key === key) {
          id = base[probe]!.id;
          chainId = id;
          ptr = probe + 1;
          matchedBaseIndex = probe;
        } else if (!inputReplayable[idx]) {
          // A client may resend reasoning in its own order (before the answer).
          let ahead = -1;
          const windowEnd = Math.min(base.length, probe + REORDER_WINDOW);
          for (let j = probe; j < windowEnd; j++) {
            if (!consumed.has(j) && base[j]!.key === key) {
              ahead = j;
              break;
            }
          }
          if (ahead >= 0 && canMatchAhead(base, probe, ahead, consumed, inputKeys, inputReplayable, idx)) {
            id = base[ahead]!.id;
            chainId = id;
            consumed.add(ahead);
            matchedBaseIndex = ahead;
          } else if (ptr <= baseLastReplayable) {
            // A new non-replayable item introduced before the last replayable
            // base item diverges at `lastId`, never hanging off a skipped node
            // from the other branch or creating a dead-end fork mid-chain.
            diverged = true;
          } else {
            chainId = skippedTail;
            ptr = probe;
          }
        } else if (ptr <= baseLastReplayable) {
          diverged = true; // the base still holds a replayable item this client no longer keeps
        } else {
          // Clean extension past the last replayable base item: advance `ptr`
          // and `chainId` past any dropped non-replayable tail once so
          // subsequent new input items chain off each other.
          chainId = skippedTail;
          ptr = probe;
        }
      }
      if (id !== undefined) {
        // Matched the base chain in order (or at a verified reorder offset).
        reusedExisting = false;
        inputNodes.push(id);
        if (matchedBaseIndex >= 0) {
          deepestBase = Math.max(deepestBase, matchedBaseIndex);
          lastId = base![deepestBase]!.id;
        } else {
          lastId = id;
        }
      } else if (base && !diverged) {
        // Extension past the base chain's replayable prefix.
        let parentId = chainId;
        let existingId = findExistingChild(parentId, key);
        if (existingId !== undefined) {
          id = existingId;
          reusedExisting = true;
        } else {
          if (reusedExisting && parentId !== null) parentId = nonReplayableLeafTail(parentId);
          id = nodeIdOf(parentId, key);
          addNode(id, key, item, parentId, turn);
          reusedExisting = false;
        }
        chainId = id;
        minted++;
        inputNodes.push(id);
        lastId = id;
      } else {
        // DIVERGENT / no base: this commit builds its own chain starting at
        // `lastId` (the last node it kept — its fork point). Every accepted
        // node must keep the commit's ancestry closed: a replayable ancestor
        // is honoured by the input that resent it, never grafted blindly.
        const matched = new Set(inputNodes);
        // 1. An ancestor still pending on the chain (reasoning resent after
        //    its answer, or an item the checkout traversal already passed).
        let nodeId = unmatchedAncestorOnChain(lastId, key, matched);
        if (nodeId !== undefined) {
          // The tail does not regress: the output still hangs off the deepest
          // node every input item is an ancestor of.
          reusedExisting = true;
        } else {
          // 2. An existing child of the tail, direct or through dropped
          //    non-replayable intermediates.
          nodeId = findExistingChild(lastId, key);
          // 3. A non-replayable item resent before its ancestors on a branch.
          if (nodeId === undefined && !inputReplayable[idx]) {
            nodeId = findReorderCheckout(lastId, key, inputKeys, idx);
          }
          if (nodeId !== undefined) {
            lastId = nodeId;
            reusedExisting = true;
          } else {
            // Mint a new node. A checked-out branch continues beneath a sole
            // dead-end non-replayable leaf instead of creating a dead-end fork.
            const parentId = lastId !== null && reusedExisting ? nonReplayableLeafTail(lastId) : lastId;
            nodeId = nodeIdOf(parentId, key);
            addNode(nodeId, key, item, parentId, turn);
            lastId = nodeId;
            reusedExisting = false;
          }
        }
        minted++;
        id = nodeId;
        inputNodes.push(id);
      }
      // When matching a base node catches `ptr` up to already-consumed
      // non-replayable descendants, advance `ptr`/`chainId`/`lastId` to the
      // deepest consumed descendant (never crossing a replayable node) so any
      // subsequent fork or revert hangs off the true tail of the kept prefix.
      if (base && !diverged && consumed.size > 0) {
        // Only a contiguous consumed prefix is already behind us. Jumping to a
        // later consumed node would skip an unconsumed item sitting between them
        // that a later input item may still match.
        let advanced = false;
        while (ptr < base.length && consumed.has(ptr) && !base[ptr]!.replayable) {
          ptr++;
          advanced = true;
        }
        if (advanced) chainId = base[ptr - 1]!.id;
      }
    }

    // RETREAT: the input matched a non-empty prefix of the base without adding
    // new items and stopped before the last replayable base item (a revert /
    // edit-and-resend / regenerate). An empty input drops the entire prior
    // history and opens a new root, so it is a divergence (reset), not a revert.
    const hasReplayableLeft = base !== null && ptr <= baseLastReplayable;
    const reverted = hasReplayableLeft && minted === 0 && inputNodes.length > 0;
    if (hasReplayableLeft && (minted > 0 || inputNodes.length === 0)) {
      diverged = true;
    }
    const extendsPrevious = !diverged && !reverted;
    // `branchDepth` counts only real forks so the console's branch badge does
    // not fire on every revert.
    if (extendsPrevious || reverted) branchDepth = 0;
    else branchDepth += 1;

    // When a commit extends `base` without adding input items (e.g. resending
    // history after dropping a trailing reasoning block), advance `chainId`
    // past that dropped non-replayable tail so the output continues the chain
    // instead of forking alongside it.
    if (base && extendsPrevious && minted === 0) {
      let tail = ptr;
      while (tail < base.length && (consumed.has(tail) || !base[tail]!.replayable)) {
        chainId = base[tail]!.id;
        tail++;
      }
    }

    // Output nodes hang off the LAST input node (or the extended chain tail
    // when extending past a dropped non-replayable tail); a tool call and its
    // later result attach to the same tail, which is what the client's own tree
    // does too.
    const outputNodes: string[] = [];
    let prevOut = base && extendsPrevious ? chainId : lastId;
    if (diverged && reusedExisting && prevOut !== null) {
      prevOut = nonReplayableLeafTail(prevOut);
    }
    for (const item of turn.response.output) {
      const key = SessionManager.serializeMessage(item);
      const id = nodeIdOf(prevOut, key);
      addNode(id, key, item, prevOut, turn);
      outputNodes.push(id);
      prevOut = id;
    }

    if (turn.media) Object.assign(media, turn.media);
    commits.push({
      id: turn.requestId,
      turnIndex: turn.turnIndex,
      ts: turn.ts,
      outcome: turn.outcome ?? 'completed',
      ...(turn.abortReason ? { abortReason: turn.abortReason } : {}),
      inputCount: inputNodes.length,
      inputNodes,
      outputNodes,
      extendsPrevious,
      reverted,
      branchDepth,
    });
    // Only a COMPLETED turn becomes the next base, rebuilt from the tree's true
    // root-to-leaf chain so parent always precedes child even after reorders.
    if ((turn.outcome ?? 'completed') === 'completed') {
      base = chainTo(prevOut);
      baseLastReplayable = lastReplayableBefore(base, 0, base.length);
    }
  }

  // Roots: nodes no one parented. A linear conversation has exactly one.
  const roots = Object.values(nodes)
    .filter((n) => n.parentId === null)
    .map((n) => n.id);

  return {
    sessionId,
    nodes,
    roots,
    commits,
    branched: commits.some((c, i) => i > 0 && !c.extendsPrevious && !c.reverted),
    media,
  };
}
