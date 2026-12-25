/** Inline base64 media URL shared by protocol adapters (supports multiline RFC 2045 base64). */
export const DATA_URL_RE = /^data:(.+?);base64,([\s\S]*)$/;

/** Strict bare base64 payload (whitespace already stripped). */
const STRICT_BARE_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Parse a `data:<mediaType>;base64,<data>` URL, tolerating embedded whitespace
 * (such as RFC 2045 line breaks) in the base64 payload while preserving the
 * full declared media type (including parameters like `;charset=utf-8`) for
 * lossless round-tripping on carriers that accept them.
 */
export function parseBase64DataUrl(raw: string): { mediaType: string; data: string } | null {
  const match = DATA_URL_RE.exec(raw);
  if (!match) return null;
  const mediaType = match[1]!.trim();
  if (!mediaType) return null;
  const data = match[2]!.replace(/\s+/g, '');
  return { mediaType, data };
}

/**
 * Extract the bare IANA MIME type (`type/subtype`) without parameters such as
 * `;charset=utf-8` for outbound wires (Anthropic, Gemini) that validate strict
 * MIME tokens.
 */
export function baseMimeType(mediaType: string): string {
  return mediaType.split(';')[0]!.trim().toLowerCase();
}

/**
 * Parse a bare base64 file payload (no `data:` prefix) when strict base64
 * encoding is present, inferring MIME type from filename extension if known.
 */
export function parseBareBase64Payload(
  raw: string,
  filename?: string,
  fallbackMime = 'application/pdf',
): { mediaType: string; data: string } | null {
  const data = raw.replace(/\s+/g, '');
  if (data.length < 4 || data.length % 4 !== 0 || !STRICT_BARE_BASE64_RE.test(data)) return null;
  const ext = filename?.split('.').pop()?.trim().toLowerCase();
  const mediaType = (ext && EXT_TO_MIME[ext]) || fallbackMime;
  return { mediaType, data };
}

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
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/ogg': 'ogg',
  'audio/webm': 'webm',
  'audio/flac': 'flac',
  'audio/aac': 'aac',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'application/pdf': 'pdf',
  'application/json': 'json',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'text/html': 'html',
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
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  webm: 'audio/webm',
  flac: 'audio/flac',
  aac: 'audio/aac',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  pdf: 'application/pdf',
  json: 'application/json',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  html: 'text/html',
};

/** Map an audio MIME type (e.g. `audio/mpeg`, `audio/wav`) to OpenAI's short format token. */
export function audioFormatFromMime(mediaType: string): string {
  const mime = baseMimeType(mediaType);
  if (mime === 'audio/mpeg' || mime === 'audio/mp3') return 'mp3';
  if (mime === 'audio/wav' || mime === 'audio/x-wav' || mime === 'audio/wave') return 'wav';
  if (mime === 'audio/ogg') return 'ogg';
  if (mime === 'audio/flac') return 'flac';
  if (mime === 'audio/aac') return 'aac';
  if (mime === 'audio/webm') return 'webm';
  const slash = mime.indexOf('/');
  return slash >= 0 ? mime.slice(slash + 1) : mime;
}

/** True for UTF-8 text-like document MIME types that Anthropic expects under `source.type: "text"`. */
export function isTextLikeMime(mediaType: string): boolean {
  const mime = baseMimeType(mediaType);
  return (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/javascript' ||
    mime === 'application/x-yaml'
  );
}

/** True when the bare MIME type is `application/pdf`. */
export function isPdfMime(mediaType: string): boolean {
  return baseMimeType(mediaType) === 'application/pdf';
}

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

/**
 * Deterministic prompt-bearing text rendering for `FilePart.context` on wires
 * (Responses, Gemini) that have no native document-context field alongside the
 * attachment. Anthropic keeps the native `document.context` field verbatim.
 */
export function documentContextText(context: string, filename?: string): string {
  return filename ? `[Document context (${filename})]: ${context}` : `[Document context]: ${context}`;
}
