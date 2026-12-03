/** Inline base64 media URL shared by protocol adapters. */
export const DATA_URL_RE = /^data:(.+?);base64,(.*)$/;

/**
 * media_type → file extension for an offloaded payload (unknown → bin).
 * ONE table: the capture archive and the session-snapshot store both offload
 * base64 with the same content-addressed naming, so a payload offloaded by one
 * plane must be readable by the other's rules.
 */
export const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
};

/** Reverse map for a read route's Content-Type. */
export const EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
  pdf: 'application/pdf',
  txt: 'text/plain',
};

/**
 * A bare (no data-URL prefix) base64 payload worth offloading: ≥256 chars of
 * strict alphabet. Prose, code, or paths carry spaces/punctuation and never
 * match — the guard's false-positive class is "long base64-ish token", which is
 * exactly what image/audio/document blobs look like.
 */
export const BASE64_SHAPE_RE = /^[A-Za-z0-9+/]{256,}={0,2}$/;

/** Content-addressed media file name: `<sha256>.<ext>`. */
export const MEDIA_FILE_RE = /^[0-9a-f]{16,64}\.[a-z0-9]{1,8}$/;
/** A hash prefix accepted by a media read route (16–64 hex). */
export const MEDIA_HASH_RE = /^[0-9a-f]{16,64}$/;
