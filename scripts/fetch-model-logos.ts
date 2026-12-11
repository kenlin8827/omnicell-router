/**
 * Bundled model-family logos: downloads one LobeHub glyph per family that
 * declares an `icon` stem into `frontend/public/model-logos/`. A family with
 * checked-in vendor artwork (`vendored: true`, e.g. Inkling) declares no stem
 * and is never fetched — the script only audits that its asset is present.
 *
 * WHY BUNDLE: the installed-models page must render identically offline /
 * behind an intranet. There is no model-level logo API to fall back to
 * (models.dev serves provider glyphs only), so the console ships the curated
 * family set it can recognize — an unknown family renders a monogram instead.
 *
 * Table drift is the failure this script exists to prevent: the family table
 * is the single source of truth, the asset name is the family id, and
 * `--check` verifies the on-disk set against it without touching the network.
 * `model-families.test.ts` asserts the same invariant for the test run.
 *
 * Source: https://github.com/lobehub/lobe-icons (MIT, see NOTICE.txt here).
 * The npm package version is pinned — republishing a version is not allowed,
 * so a rerun reproduces the same artwork.
 *
 * Run: `bun run logos:fetch` (network required) · `bun run logos:check`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { MODEL_FAMILIES } from '../frontend/src/lib/model-families';

const PIN = '1.102.0';
const OUT_DIR = path.resolve(import.meta.dir, '..', 'frontend', 'public', 'model-logos');
const NOTICE_FILE = path.join(OUT_DIR, 'NOTICE.txt');
const UA = 'OmniCellRouter-model-logo-fetch/1.0';
const iconUrl = (icon: string): string =>
  `https://cdn.jsdelivr.net/npm/@lobehub/icons-static-svg@${PIN}/icons/${encodeURIComponent(icon)}.svg`;

/** Refuse an SVG that could execute or call out when embedded. */
const unsafe = (svg: string): boolean =>
  /<script\b/i.test(svg) ||
  /\son[a-z]+\s*=/i.test(svg) ||
  /(?:xlink:)?href\s*=\s*["']https?:/i.test(svg);

async function fetchSvg(icon: string): Promise<string> {
  const url = iconUrl(icon);
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const svg = await res.text();
  if (!svg.toLowerCase().includes('<svg')) throw new Error(`not an SVG: ${url}`);
  if (unsafe(svg)) throw new Error(`refused unsafe SVG content: ${url}`);
  return svg;
}

/** Local-only audit: every declared family has its asset, and nothing else does. */
function check(): void {
  const declared = MODEL_FAMILIES.map((family) => `${family.id}.svg`);
  const present = fs.existsSync(OUT_DIR)
    ? fs.readdirSync(OUT_DIR).filter((file) => file.endsWith('.svg'))
    : [];
  const missing = declared.filter((file) => !present.includes(file));
  const stale = present.filter((file) => !declared.includes(file));
  if (!fs.existsSync(NOTICE_FILE)) missing.push(path.basename(NOTICE_FILE));
  if (missing.length > 0) console.error(`missing: ${missing.join(' ')}`);
  if (stale.length > 0) console.error(`stale: ${stale.join(' ')}`);
  if (missing.length > 0 || stale.length > 0) {
    process.exitCode = 1;
    return;
  }
  console.log(`model logos: ${declared.length} declared, all present`);
}

async function main(): Promise<void> {
  if (process.argv.includes('--check')) {
    check();
    return;
  }
  // Fetch every LobeHub glyph before touching disk: a half-updated set is worse
  // than no update. Vendored families own their file and are never written here.
  const lobehub = MODEL_FAMILIES.flatMap((family) =>
    'icon' in family ? [{ id: family.id, icon: family.icon }] : []
  );
  const fetched = await Promise.all(
    lobehub.map(async ({ id, icon }) => ({ id, svg: await fetchSvg(icon) }))
  );
  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const { id, svg } of fetched) {
    fs.writeFileSync(path.join(OUT_DIR, `${id}.svg`), svg);
  }
  // Drop assets for retired families; sidecars (NOTICE.txt) must survive.
  const declared = new Set(MODEL_FAMILIES.map((family) => `${family.id}.svg`));
  for (const file of fs.readdirSync(OUT_DIR)) {
    if (file.endsWith('.svg') && !declared.has(file)) fs.rmSync(path.join(OUT_DIR, file));
  }
  if (!fs.existsSync(NOTICE_FILE)) {
    throw new Error(`missing ${NOTICE_FILE} — the licence notice is checked in, not generated`);
  }
  console.log(
    `model logos: ${fetched.length} written from @lobehub/icons-static-svg@${PIN}` +
      ` (${MODEL_FAMILIES.length - fetched.length} vendored)`
  );
}

void main();
