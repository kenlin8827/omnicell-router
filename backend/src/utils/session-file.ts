import crypto from 'node:crypto';

/**
 * Filesystem-safe file name for a (client-controlled) session id.
 *
 * ONE spelling, shared by every per-session on-disk store — the capture
 * archive and the session-snapshot store both key a file by the gateway
 * session id, and two divergent sanitizers would let one id name two
 * different files (or two ids collide on one). Read and write call this
 * verbatim, so names match by construction; there is no per-side
 * normalization to keep in sync.
 *
 * An id that is already safe is kept verbatim for browsability; anything
 * else (path traversal, separators, excess length) falls back to a stable
 * content hash. `HASH_NAME_RE` reserves the hash output namespace: an id
 * literally shaped like this function's own digest output goes through the
 * hash branch (hash-of-hash), so a crafted `h_<16hex>` can never alias some
 * other unsafe id's file. Case-insensitive because the verbatim branch
 * accepts uppercase hex, which aliases the lowercase digest on
 * case-insensitive filesystems (Windows/macOS).
 *
 * Migration note (capture): archives written before that guard for a literal
 * `h_<16hex>` id keep their old verbatim name and become read-side orphans
 * (the reader now resolves that id to the hash-of-hash name). They stay
 * visible and deletable through the captures directory browser, and the
 * retention sweep backstops them — existing files are never rewritten.
 */
export const SAFE_SESSION_RE = /^[\w.@:-]{1,80}$/;
export const HASH_NAME_RE = /^h_[0-9a-f]{16}$/i;

export function sessionFileName(sessionId: string, suffix = '.jsonl'): string {
  if (SAFE_SESSION_RE.test(sessionId) && !HASH_NAME_RE.test(sessionId)) return sessionId + suffix;
  const hash = crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
  return `h_${hash}${suffix}`;
}
