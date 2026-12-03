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
 * not read: nothing on the wire names a parent node.
 *
 * Why derivation and not a stored `parentId`: the gateway sees HTTP requests,
 * not a client's node graph. The one structural fact it DOES observe is the
 * commit chain — the request that followed a response carried the previous
 * history EXTENDED by that response's output. `parseCommitChain` verifies
 * exactly that: every earlier record's items must be a PREFIX (in canonical
 * order) of the next record's items. When it holds, the conversation is linear
 * and the tree is a spine. When it breaks, the client kept a history the
 * gateway never served as one prefix — a branch, a regenerate, a compaction —
 * and the reader has to place the divergent record as a CHILD of the node it
 * actually followed, selected by deepest-common-prefix.
 *
 * Node identity is the canonical serialization of the followed prefix
 * (`SessionManager.serializeMessage`, the SAME canonical form the session
 * anchors hash: cache breakpoints and volatile wrapper fields normalized away).
 * That is what makes two branches sharing a common ancestry converge on the same
 * node ids instead of being duplicated.
 *
 * Deliberately NOT derived from text similarity, message counts or timestamps:
 * those are guesses, and a wrong guess renders a wrong conversation.
 */

/** One message node in the derived tree. */
export interface TreeNode {
  /** Stable id: `<sha16>` of the canonical serialization, unique per distinct item. */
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
   * has — and `id` is a content hash, i.e. effectively random. That is what made
   * the console's list view read as shuffled. This counter is the real write
   * order: input items as the turn carried them, then that turn's output.
   */
  seq: number;
  /** Offloaded media referenced by this node (image/file/audio parts). */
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
   * False when the previous commit's history is not a prefix of this one —
   * i.e. this record started from a different branch (or a compacted/reset
   * history). The reader then hangs it off the deepest common ancestor.
   */
  extendsPrevious: boolean;
  /**
   * True when this commit RETREATED: its input is a strict PREFIX of the
   * previous commit's input and it is SHORTER — the client went back to an
   * earlier point (a revert / edit-and-resend) rather than continuing. Distinct
   * from a plain branch, where the history diverges at a NEW item.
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

/** Stable node id from the canonical serialization of one item. */
function nodeIdOf(item: InputItem | OutputItem): string {
  // `serializeMessage` is the session anchor's canonical form: it normalizes
  // tool-call argument JSON, drops cache breakpoints and ignores reasoning.
  // Reusing it is what makes sibling branches collapse onto shared nodes.
  const canonical = SessionManager.serializeMessage(item as never);
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, ID_LEN);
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
  const parts = (item as { content?: unknown }).content;
  if (!Array.isArray(parts)) return [];
  const out: string[] = [];
  for (const part of parts as Array<Record<string, unknown>>) {
    const ref = mediaRefOf(part as never);
    if (ref) out.push(ref);
  }
  return out;
}

/**
 * Derive the message tree for a session from its snapshot turns.
 *
 * Returns `null` when there is nothing to render. The caller passes turns in
 * write order (the store appends them chronologically).
 */
export function buildMessageTree(sessionId: string, turns: readonly SnapshotTurn[]): SessionMessageTree {
  const nodes: Record<string, TreeNode> = {};
  const commits: TreeCommit[] = [];
  const media: Record<string, SnapshotMediaEntry> = {};
  /** Node id -> the commit that first introduced it (for stable ordering). */
  const introducedBy = new Map<string, string>();
  /** Cache: the last COMPLETED turn's full node sequence (the replayable history). */
  let prevReplayable: string[] | null = null;
  let branchDepth = 0;
  /**
   * Monotonic creation counter. `ts` is per-TURN, so every item of one turn
   * shares it and a `ts` sort cannot order messages inside a turn (it falls
   * through to the content-hash id = random). This is the real write order and
   * the only field a list reading may sort on.
   */
  let seqCounter = 0;

  for (const turn of turns) {
    const commitId = turn.requestId;
    const inputItems = turn.request.input;
    const outputItems = turn.response.output;

    const inputNodes: string[] = [];
    for (const item of inputItems) {
      const id = nodeIdOf(item);
      inputNodes.push(id);
      if (!nodes[id]) {
        nodes[id] = {
          id,
          parentId: null,
          kind: kindOf(item),
          item,
          commitId,
          ts: turn.ts,
          seq: seqCounter++,
          ...(mediaKeysIn(item).length ? { media: mediaKeysIn(item) } : {}),
        };
        introducedBy.set(id, commitId);
      }
    }

    // Does this commit's history extend the previous commit's? Both arrays are
    // canonical node ids, so "extends" is a prefix test over that sequence.
    //
    // The comparison is against `prevReplayable`, NOT the raw previous input:
    // an ABORTED turn's output is a fragment the model never finished, so the
    // next request never carried it (the client dropped it or replayed only part
    // of it). Comparing against the full previous history would therefore report
    // every post-abort turn as a "branch", when what actually happened is that a
    // fragment was discarded. See ADR-0040.
    let extendsPrevious = true;
    let reverted = false;
    const replayableBase = prevReplayable;
    if (replayableBase) {
      if (inputNodes.length < replayableBase.length) {
        extendsPrevious = false;
        // RETREAT test: the input is a strict PREFIX of the previous replayable
        // history. That is a revert / edit-and-resend (the client went back to
        // an earlier point), not a new branch. A branch diverges at a NEW item;
        // a revert simply stops early. Told apart here so the console can show
        // "reverted" rather than mislabelling it a fork.
        let isPrefix = true;
        for (let i = 0; i < inputNodes.length; i++) {
          if (inputNodes[i] !== replayableBase[i]) {
            isPrefix = false;
            break;
          }
        }
        reverted = isPrefix;
      } else if (inputNodes.length === replayableBase.length) {
        // Same length, same items = an idempotent resend (a retry of the same
        // turn). Not an extension and not a branch; nothing new was said.
        extendsPrevious = inputNodes.every((n, i) => n === replayableBase[i]);
      } else {
        for (let i = 0; i < replayableBase.length; i++) {
          if (inputNodes[i] !== replayableBase[i]) {
            extendsPrevious = false;
            break;
          }
        }
      }
    }
    // A branch is a divergence that is NOT a retreat. `branchDepth` counts only
    // real forks so the console's branch badge does not fire on every revert.
    if (extendsPrevious || reverted) branchDepth = 0;
    else branchDepth += 1;

    // Parent wiring for the input nodes: the chain is the item sequence itself,
    // so node[i] hangs off node[i-1]. Only fill a still-unparented node — a node
    // shared with an earlier commit already recorded its parent, and re-parenting
    // it would rewrite history for the branch that owns it.
    for (let i = 1; i < inputNodes.length; i++) {
      const child = nodes[inputNodes[i]!]!;
      if (child.parentId === null) child.parentId = inputNodes[i - 1]!;
    }

    // Output nodes hang off the LAST input node (the model's answer to the
    // history it was given); a tool call and its later result attach to the
    // same tail, which is what the client's own tree does too.
    const tailParent = inputNodes.length ? inputNodes[inputNodes.length - 1]! : null;
    const outputNodes: string[] = [];
    let prevOut = tailParent;
    for (const item of outputItems) {
      const id = nodeIdOf(item);
      outputNodes.push(id);
      if (!nodes[id]) {
        nodes[id] = {
          id,
          parentId: prevOut,
          kind: kindOf(item),
          item,
          commitId,
          ts: turn.ts,
          seq: seqCounter++,
          ...(mediaKeysIn(item).length ? { media: mediaKeysIn(item) } : {}),
        };
        introducedBy.set(id, commitId);
      }
      prevOut = id;
    }

    if (turn.media) Object.assign(media, turn.media);
    commits.push({
      id: commitId,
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
    // Only a COMPLETED turn's (input + output) is the history a client would
    // resend on its next turn. An aborted/failed turn's fragment is not: the
    // next request never carried it, so it must not become the comparison base.
    if ((turn.outcome ?? 'completed') === 'completed') {
      prevReplayable = [...inputNodes, ...outputNodes];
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
    branched: commits.some((c) => !c.extendsPrevious && !c.reverted && commits.indexOf(c) > 0),
    media,
  };
}

/** Re-export for the writer that needs the same canonical node identity. */
export { nodeIdOf };
