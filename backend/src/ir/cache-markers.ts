/**
 * Cache-control placement plan — WHERE each client marker lands, and what the wire
 * does with a control it has no field for.
 *
 * Three facts make an unplaceable control survivable without losing what the
 * client asked for:
 *
 * 1. A breakpoint is a HINT, not content. Auto-caching wires (Gemini implicit
 *    caching, Responses' automatic prompt cache) cache the longest stable prefix
 *    with no marker at all, and a breakpoint narrower than that prefix costs the
 *    client nothing they were already getting.
 * 2. The prefix is stable. ADR-0052/ADR-0051 keep system blocks and their
 *    separators deterministic, so the boundary a marker would have declared
 *    still exists byte-for-byte; the wire simply discovers it on its own.
 * 3. A request-level cache KEY names a key-addressed cache entry, and a wire
 *    with no such slot (Anthropic's breakpoint cache, Gemini's implicit cache)
 *    cannot steer the key. Dropping it leaves no address reachable that the wire
 *    could have honored, and no wire byte changes.
 *
 * So a wire declares `cacheDroppable` for the kinds whose DROP provably costs no
 * bytes, no position and no reachable cache entry — and only for those. A kind
 * that is neither `cache` (the wire places it natively) nor `cacheDroppable`
 * (the wire has no slot and the hint is free to drop) is `none`, and the gate
 * still refuses it: a lifetime (`retention` / `ttl`) shortens a paid cache when
 * dropped, so it is never droppable.
 *
 * This module is the ONE place the tier is decided, and it is also the count the
 * trace and the console report, so a dropped control is visible to the operator
 * instead of vanishing inside an adapter.
 */

import type { CacheKind, ProtocolCapabilities } from './capabilities.js';
import { capabilitiesFor } from './capabilities.js';
import type { CacheBreakpoint, CanonicalRequest, ContentPart, InputItem, ToolDef } from './types.js';

export function anthropicCacheOf(raw: unknown): CacheBreakpoint | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  const ttl = typeof value.ttl === 'string' ? value.ttl : undefined;
  // Reserve `raw` strictly for Responses opaque prompt_cache_breakpoint objects
  // so Anthropic cache_control never leaks across carriers.
  if (typeof value.type === 'string') {
    return { type: value.type, ...(ttl ? { ttl } : {}) };
  }
  return { raw: value };
}

/** The legacy systemCache field mirrors the first marked block. */
export function systemCacheMarkers(ir: CanonicalRequest): CacheBreakpoint[] {
  const vendor = ir.vendor?.anthropic;
  const blocks = vendor?.systemBlocks;
  if (Array.isArray(blocks)) {
    const markers: CacheBreakpoint[] = [];
    for (const block of blocks) {
      const cache = anthropicCacheOf(block?.cache_control);
      if (cache) markers.push(cache);
    }
    if (markers.length) return markers;
  }
  const first = vendor?.systemCache;
  return first && typeof first === 'object' ? [first as CacheBreakpoint] : [];
}

/** What a wire can do with one client-declared cache marker (ADR-0053). */
export type CacheTier = 'native' | 'dropped' | 'none';

/** Where in the canonical request the marker sat. */
export type CacheMarkerSite = 'request' | 'system' | 'item' | 'part' | 'tool';

/** One marker, its gate code, and the verdict this wire reached for it. */
export interface CacheMarkerVerdict {
  at: CacheMarkerSite;
  /** The gate code the marker would have refused with (`cache_part_breakpoint`, …). */
  code: string;
  tier: CacheTier;
}

export interface CachePlan {
  verdicts: CacheMarkerVerdict[];
  /**
   * Controls the wire cannot use but is allowed to drop. Rendered as bytes the
   * client did not ask for: ZERO. This is the number the trace reports.
   */
  dropped: number;
}

/**
 * Resolve one marker kind against a wire's declared abilities.
 *
 * `cache` wins over `cacheDroppable`: a wire that CAN place a marker places it, so
 * a drop is never a shortcut that skips real fidelity.
 */
export function cacheTierFor(
  caps: ProtocolCapabilities,
  kind: CacheKind,
): CacheTier {
  if (caps.cache[kind] === true) return 'native';
  if (caps.cacheDroppable?.[kind] === true) return 'dropped';
  return 'none';
}

/**
 * The request-level marker keys the GATE checks (`ir.cache`), which is the closed
 * set this plan must mirror. Part-, item- and tool-level markers live on the
 * items themselves, so a request-level array of them would be a second spelling
 * of one axis — it was removed rather than kept unread.
 */
const REQUEST_KINDS = ['key', 'retention', 'options'] as const;

function partVerdicts(
  parts: readonly ContentPart[] | undefined,
  caps: ProtocolCapabilities,
  out: CacheMarkerVerdict[],
): void {
  for (const part of parts ?? []) {
    if ('cache' in part && part.cache) {
      out.push({ at: 'part', code: 'cache_part_breakpoint', tier: cacheTierFor(caps, 'part_breakpoint') });
    }
    if (part.type === 'file' && part.source.kind === 'content') {
      partVerdicts(part.source.parts, caps, out);
    }
  }
}

function itemVerdicts(
  items: readonly InputItem[] | undefined,
  caps: ProtocolCapabilities,
  out: CacheMarkerVerdict[],
): void {
  for (const item of items ?? []) {
    // ONE marker per item: `tool_call` carries `cache` as its own field while a message
    // carries it beside its content, so both shapes are tested but never both counted.
    if ('cache' in item && item.cache) {
      out.push({ at: 'item', code: 'cache_item_breakpoint', tier: cacheTierFor(caps, 'item_breakpoint') });
    }
    if ('content' in item) partVerdicts(item.content, caps, out);
  }
}

function toolVerdicts(
  tools: readonly ToolDef[] | undefined,
  caps: ProtocolCapabilities,
  out: CacheMarkerVerdict[],
): void {
  for (const tool of tools ?? []) {
    const cache = tool.type === 'function' ? tool.function.cache : tool.type === 'custom' ? tool.cache : undefined;
    if (cache) {
      out.push({ at: 'tool', code: 'cache_tool_breakpoint', tier: cacheTierFor(caps, 'tool_breakpoint') });
    }
  }
}

/**
 * Walk every marker the canonical request carries and say what this wire will do
 * with it. `verdicts` is ordered request → system → tools → items, the order the
 * gate checks them in.
 */
export function planCacheMarkers(
  ir: CanonicalRequest,
  protocol: string,
): CachePlan {
  const caps = capabilitiesFor(protocol);
  const verdicts: CacheMarkerVerdict[] = [];
  for (const kind of REQUEST_KINDS) {
    const val = ir.cache?.[kind];
    if (val === undefined || (kind === 'key' && val === '')) continue;
    // One ladder for every request-level hint: `key` is native where the wire has
    // a key-addressed cache slot and dropped where it has none (ADR-0053
    // amendment). A lifetime (`retention`) has no droppable declaration and stays
    // a gate refusal.
    verdicts.push({
      at: 'request',
      code: `cache_${kind}`,
      tier: cacheTierFor(caps, kind),
    });
  }
  for (const _marker of systemCacheMarkers(ir)) {
    verdicts.push({
      at: 'system',
      code: 'cache_system_breakpoint',
      tier: cacheTierFor(caps, 'system_breakpoint'),
    });
  }
  toolVerdicts(ir.tools, caps, verdicts);
  itemVerdicts(ir.input, caps, verdicts);
  return { verdicts, dropped: verdicts.filter((v) => v.tier === 'dropped').length };
}
