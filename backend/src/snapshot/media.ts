import crypto from 'node:crypto';
import { MIME_TO_EXT } from '../ir/media.js';
import type { ContentPart, InputItem, OutputItem } from '../ir/types.js';
import {
  SNAPSHOT_MEDIA_REF_PREFIX,
  type SnapshotMediaEntry,
} from './types.js';

/**
 * Media offload for the snapshot plane.
 *
 * The canonical IR holds inline payloads as `source.kind === 'base64'` with the
 * base64 bytes in `source.data` — a shape the adapters already produce, so the
 * snapshot store does not need the capture recorder's base64-shape heuristics;
 * it walks typed parts and rewrites only `base64` sources. Every other source
 * (`url`, `file` id) is preserved verbatim, because a URL/file-id reference is
 * the carrier's own addressing and re-hosting it would change what the resumed
 * conversation points at.
 *
 * The rewrite is IN PLACE over a deep clone the caller made, so the live
 * request object the orchestrator keeps serving is never touched.
 */

export interface OffloadedMedia {
  /** Payloads referenced by the walked items, keyed by `sha256.ext`. */
  entries: Record<string, SnapshotMediaEntry>;
}

/** Returns the payload's sha256, handing the raw bytes to `store`. */
export type MediaSink = (raw: Buffer, sha256: string, ext: string) => boolean;

/** A reader for rehydration: sha256 -> raw bytes (null when unavailable). */
export type MediaSource = (sha256: string) => Buffer | null;

const REF_RE = /^([0-9a-f]{64})\.([a-z0-9]{1,8})$/;

function offloadValue(part: { source?: unknown }, sink: MediaSink, out: OffloadedMedia): void {
  const source = part.source as { kind?: string; mediaType?: string; data?: string } | undefined;
  if (!source || source.kind !== 'base64' || typeof source.data !== 'string' || !source.data) return;
  const mediaType = source.mediaType ?? 'application/octet-stream';
  // `data` is already base64 (the adapter produced it from a data URL); decode
  // leniently — a payload node's base64 decoder never throws.
  const raw = Buffer.from(source.data, 'base64');
  if (raw.length === 0) return;
  const sha = crypto.createHash('sha256').update(raw).digest('hex');
  const ext = MIME_TO_EXT[mediaType.toLowerCase()] ?? 'bin';
  if (!sink(raw, sha, ext)) return; // write failed — keep the inline bytes, never the raw blob silently dropped
  const key = `${sha}.${ext}`;
  out.entries[key] = { sha256: sha, ext, mediaType, bytes: raw.length };
  source.data = SNAPSHOT_MEDIA_REF_PREFIX + key;
}

/**
 * Traverse nested document payloads in source order on write, replay and display.
 *
 * `source` is required by the IR types, but this walk also runs over
 * adapter-produced and client-supplied content (an imported bundle, a
 * hand-edited transcript), so a missing source must never throw — in the write
 * worker a throw abandons the whole turn.
 */
type MediaPart = Extract<ContentPart, { type: 'image' | 'file' | 'audio' | 'video' }>;

export function visitMedia(parts: ContentPart[], visit: (part: MediaPart) => void): void {
  for (const part of parts) {
    const source = (part as { source?: { kind?: string; parts?: ContentPart[] } }).source;
    if (part.type === 'file' && source?.kind === 'content' && Array.isArray(source.parts)) visitMedia(source.parts, visit);
    else if (part.type === 'image' || part.type === 'file' || part.type === 'audio' || part.type === 'video') visit(part);
  }
}

/** Offload every inline base64 payload reachable from one turn's items. */
export function offloadInputMedia(
  input: InputItem[],
  sink: MediaSink
): OffloadedMedia {
  const out: OffloadedMedia = { entries: {} };
  for (const item of input) {
    if (item.type === 'message' || item.type === 'tool_result') visitMedia(item.content, part => offloadValue(part, sink, out));
  }
  return out;
}

export function offloadOutputMedia(
  output: OutputItem[],
  sink: MediaSink
): OffloadedMedia {
  const out: OffloadedMedia = { entries: {} };
  for (const item of output) {
    if (item.type === 'message') visitMedia(item.content, part => offloadValue(part, sink, out));
  }
  return out;
}

function rehydrateValue(part: { source?: unknown }, read: MediaSource): void {
  const source = part.source as { data?: string } | undefined;
  const data = source && typeof source.data === 'string' ? source.data : undefined;
  if (!data || !data.startsWith(SNAPSHOT_MEDIA_REF_PREFIX)) return;
  const key = data.slice(SNAPSHOT_MEDIA_REF_PREFIX.length);
  const m = REF_RE.exec(key);
  if (!m) return;
  const raw = read(m[1]!);
  if (!raw) return;
  source!.data = raw.toString('base64');
}

function walkRehydrate(parts: ContentPart[], read: MediaSource): void {
  visitMedia(parts, part => rehydrateValue(part, read));
}

/** Restore inline base64 payloads referenced from one turn's items. */
export function rehydrateInputMedia(input: InputItem[], read: MediaSource): void {
  for (const item of input) {
    if (item.type === 'message') walkRehydrate(item.content, read);
    else if (item.type === 'tool_result') walkRehydrate(item.content, read);
  }
}

export function rehydrateOutputMedia(output: OutputItem[], read: MediaSource): void {
  for (const item of output) {
    if (item.type === 'message') walkRehydrate(item.content, read);
  }
}

/** Files referenced by a turn, in stable order (for a bundle's `media/` entries). */
export function mediaKeysOf(entries: Record<string, SnapshotMediaEntry> | undefined): string[] {
  return Object.keys(entries ?? {}).sort();
}
