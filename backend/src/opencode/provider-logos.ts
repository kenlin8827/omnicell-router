import fs from 'node:fs';
import path from 'node:path';
import { getOcrHomeDir } from '../cli/paths.js';
import { PROVIDER_LOGO_MAX_BYTES } from '../config/defaults.js';
import { writeFileAtomic } from '../utils/atomic-write.js';

/**
 * Operator-uploaded provider logos — console state beside the defs file.
 *
 * `<ocrHome>/provider-logos/<providerId>.<ext>` (svg | png | jpg | webp | ico).
 * ONE file per provider id; a re-upload with a different format writes the
 * new variant, then sweeps the others, so lookups never race two spellings.
 *
 * Deliberately NOT a field in providers.json (ADR-0010): the defs file is
 * the CONNECTION truth and the sync materializer's verbatim source, so a
 * console-only field there would travel into client configs and extend
 * the frozen v2 def shape. A logo is presentation state — same class as
 * the takedown ledger — with its own root and its own lifecycle: deleted
 * with the def (console delete route, plugin preset retirement), never
 * read by routing.
 *
 * The serving path is `/api/admin/opencode/providers/:id/logo`
 * (console.ts); views carry that path in `OpenCodeProviderView.logo`, so
 * every renderer goes through the existing logo chain.
 */

/** Filesystem-safety guard for an id used as a filename stem. The
 *  provider-id RULE (isValidProviderId) stays the single vocabulary
 *  authority — this stricter charclass only decides what may touch disk
 *  here; the routes validate ids before calling in. */
const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

/** Windows resolves device names case-insensitively and ignores a trailing
 *  dot, so `con`, `aux.foo` and `name.` address reserved hosts or collide with
 *  another stem — refuse them on every platform so a backup/copy stays valid. */
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

function isSafeLogoId(id: string): boolean {
  return SAFE_ID_RE.test(id) && !id.endsWith('.') && !WINDOWS_RESERVED_RE.test(id);
}

const EXT_MIME: Record<string, string> = {
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  ico: 'image/x-icon',
};

const MIME_EXT: Record<string, string> = Object.fromEntries(
  Object.entries(EXT_MIME).map(([ext, mime]) => [mime, ext])
);

export const SUPPORTED_LOGO_MIMES = Object.keys(MIME_EXT);

/** The MIME for a stored logo file (its extension IS the format —
 *  the sniff that accepted the upload decided it). The serving
 *  route reads this instead of hand-listing formats. */
export function logoMimeForFile(file: string): string | undefined {
  const ext = file.split('.').pop()?.toLowerCase();
  return ext ? EXT_MIME[ext] : undefined;
}

/** PNG `\x89PNG\r\n\x1a\n`, JPEG `FF D8 FF`, WEBP `RIFF····WEBP`,
 *  ICO `00 00 01 00` (reserved 0, type 1 = icon, count). */
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Sniff the payload — the upload's declared Content-Type is untrusted
 * (the browser sends what the file extension suggests), and the stored
 * extension decides the response MIME for the lifetime of the file.
 * SVG is detected by its root element (XML prolog or leading markup).
 */
export function sniffImageMime(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && PNG_MAGIC.equals(bytes.subarray(0, 8))) return 'image/png';
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00
  ) return 'image/x-icon';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12) {
    const riff = Buffer.from(bytes.subarray(0, 4)).toString('latin1');
    const webp = Buffer.from(bytes.subarray(8, 12)).toString('latin1');
    if (riff === 'RIFF' && webp === 'WEBP') return 'image/webp';
  }
  // SVG: scan a prefix window — a huge binary preamble would have hit a
  // raster magic above, so text under the size cap is cheap to inspect.
  const head = Buffer.from(bytes.subarray(0, 512)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (head.startsWith('<svg') || head.startsWith('<?xml')) return 'image/svg+xml';
  return undefined;
}

export function providerLogosDir(): string {
  return path.join(getOcrHomeDir(), 'provider-logos');
}

/** The stored logo file for `id`, or undefined (no upload). One
 *  readdir per call — the directory holds at most one file per provider
 *  and never accumulates variants (the writer sweeps them). */
export function providerLogoFile(id: string): string | undefined {
  if (!isSafeLogoId(id)) return undefined;
  let entries: string[];
  try {
    entries = fs.readdirSync(providerLogosDir());
  } catch {
    return undefined; // no uploads yet
  }
  const file = entries.find((name) => {
    const dot = name.lastIndexOf('.');
    if (dot <= 0) return false;
    return name.slice(0, dot) === id && Object.hasOwn(EXT_MIME, name.slice(dot + 1).toLowerCase());
  });
  return file ? path.join(providerLogosDir(), file) : undefined;
}

/** The console URL that serves `id`'s uploaded logo, or undefined.
 *  This is the ONE spelling of the serving path — views carry it and
 *  the frontend's logo chain recognizes it (prefix match against the
 *  base spelling, never string equality — see `?v=`).
 *
 *  The `?v=` bust is part of the spelling: a replace stores DIFFERENT
 *  bytes under the SAME path, and an `<img>` whose src string did not
 *  change is never re-fetched — the replace looked like a no-op. The
 *  version is the stored file's mtime+size; the server ignores the
 *  query (the ETag still validates the bytes, so unchanged logos stay
 *  304s). */
export function providerLogoApiPath(id: string): string | undefined {
  const file = providerLogoFile(id);
  if (!file) return undefined;
  let version = '0';
  try {
    const st = fs.statSync(file);
    version = `${st.mtimeMs}-${st.size}`;
  } catch {
    // raced unlink — serve without a version rather than losing the mark
  }
  return `/api/admin/opencode/providers/${encodeURIComponent(id)}/logo?v=${version}`;
}

/**
 * Store one upload. Sniffs the format (415-shaped refusal on a payload
 * that is none of the five), refuses over the cap, then atomically
 * replaces any previous variant. Returns the stored MIME.
 */
export function saveProviderLogo(
  id: string,
  bytes: Uint8Array
): { ok: true; mime: string } | { ok: false; error: string; statusCode: number } {
  if (!isSafeLogoId(id)) return { ok: false, error: `invalid provider id '${id}'`, statusCode: 400 };
  if (bytes.length === 0) return { ok: false, error: 'empty body', statusCode: 400 };
  if (bytes.length > PROVIDER_LOGO_MAX_BYTES) {
    return { ok: false, error: `logo exceeds ${Math.round(PROVIDER_LOGO_MAX_BYTES / 1024)} KiB`, statusCode: 413 };
  }
  const mime = sniffImageMime(bytes);
  if (!mime) {
    return { ok: false, error: 'unsupported logo format — send PNG, JPEG, WebP, ICO or SVG', statusCode: 415 };
  }
  const ext = MIME_EXT[mime];
  const dir = providerLogosDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    // Write the new variant FIRST: a failed write must not destroy the only
    // live logo by clearing the previous format before the replacement lands.
    writeFileAtomic(path.join(dir, `${id}.${ext}`), bytes);
    // ONE file per id: sweep the other formats so a png→svg replacement can
    // never leave two live spellings behind.
    for (const known of Object.keys(EXT_MIME)) {
      if (known === ext) continue;
      try {
        fs.unlinkSync(path.join(dir, `${id}.${known}`));
      } catch {
        // not present
      }
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), statusCode: 500 };
  }
  return { ok: true, mime };
}

/** Remove every stored variant of `id` (clear action + def delete). */
export function deleteProviderLogo(id: string): void {
  if (!isSafeLogoId(id)) return;
  for (const ext of Object.keys(EXT_MIME)) {
    try {
      fs.unlinkSync(path.join(providerLogosDir(), `${id}.${ext}`));
    } catch {
      // not present
    }
  }
}

/** Aggregate signature of the logo directory (catalog repository): an
 *  upload/delete/replacement must drift the ocr store so views never
 *  serve a stale logo set. '' = no logos. Dir mtimes lag on Windows
 *  (cached directory metadata), so the signature walks the ENTRIES —
 *  name + file mtime + size, all of which move synchronously. */
export function providerLogosSignature(): string {
  let dir: string;
  try {
    dir = providerLogosDir();
    const names = fs.readdirSync(dir).sort();
    if (names.length === 0) return '';
    const parts: string[] = [];
    for (const name of names) {
      try {
        const st = fs.statSync(path.join(dir, name));
        parts.push(`${name}:${st.mtimeMs}:${st.size}`);
      } catch {
        parts.push(`${name}:gone`); // raced unlink
      }
    }
    return parts.join('|');
  } catch {
    return '';
  }
}
