import React from 'react';

/**
 * Client brand logos, auto-discovered from SVG files on disk.
 *
 * TWO asset shapes, both keyed by file basename (which maps 1:1 to backend
 * client adapter names):
 *
 * - `<clientName>.svg` — monochrome mark, 24x24 viewBox, no fills. Rendered
 *   inline, `fill="currentColor"` (theme-safe: colors come from CSS variables).
 * - `<clientName>.color.svg` — the vendor's own app icon/tile, colors and its
 *   own viewBox intact. Rendered as an `<img>` of the built asset URL, so the
 *   brand colors survive and the SVG is never mutated.
 *
 * Loaded at BUILD time (eager globs): Vite inlines the monochrome content and
 * emits the color assets — zero runtime HTTP requests beyond the cached asset,
 * offline/intranet safe.
 *
 * Sources: simple-icons (https://simpleicons.org, CC0-1.0). Note: the OpenAI
 * blossom was removed from upstream simple-icons (v15+) at OpenAI's request,
 * so the official blossom geometry is kept from the earlier entry;
 * codex.svg is that blossom ALONE — no tile — for the unified Codex / ChatGPT
 * client card (same ~/.codex home). ChatGPT's mark is black-and-white by
 * brand, so it joins the theme-colored glyphs: the earlier green tile, the
 * black app tile and the hand-drawn chat bubble are all gone.
 * pi.svg is derived from the official Pi press-kit mark (pi.dev/press-kit,
 * three tile paths on an 800x800 grid), rescaled to 24x24 and flattened to
 * monochrome — the colored tiles become untagged subpaths so the wrapper's
 * fill="currentColor" themes it with the rest of the row.
 * qoder.color.svg is the Qoder app icon shipped in `plugins/qoder-models/logo.svg`.
 * workbuddy.color.svg is the WorkBuddy app icon shipped in `plugins/workbuddy-models/logo.svg`
 *   (the core WorkBuddyClientAdapter defaults its brand key to `workbuddy`).
 * idea.color.svg / goland.color.svg are JetBrains' official product icons
 *   (resources.jetbrains.com/storage/products/company/brand/logos/IntelliJ_IDEA_icon.svg
 *   and GoLand_icon.svg), vendored because simple-icons carries no JetBrains
 *   product marks — and the Go language mark would label a product instead of
 *   the language it is for. The earlier `idea.svg` was byte-identical to the
 *   FAMILY mark, so it is gone: the console drew "IntelliJ IDEA" beside the
 *   JetBrains logo and no reader could tell the two apart.
 * pycharm/phpstorm/webstorm/clion/rider/rubymine/rustrover/datagrip .color.svg
 *   come from the same JetBrains brand-logos URL pattern (`<Product>_icon.svg`)
 *   — same family, same licensing, same reason for vendoring.
 * androidstudio.color.svg is Google's distribution, so JetBrains hosts no mark:
 *   the simple-icons Android Studio path (CC0) with an explicit Android brand
 *   green fill, because a color asset renders black without one.
 * jetbrains.color.svg is JetBrains' own family mark in its official colourway
 *   (gradient #FF9419 → #FF021D → #E600FF, black square, white bar) from
 *   resources.jetbrains.com/storage/products/company/brand/logos/jetbrains.svg —
 *   the family card uses it, its product rows use the product icons above. The
 *   earlier monochrome 24x24 `jetbrains.svg` was a simple-icons outline, not the
 *   vendor artwork, so it is gone.
 * google.color.svg is Google's official multicolor "G" mark (Wikimedia Commons,
 *   file `Google_"G"_logo.svg`), vendored because the provider glyph for Google
 *   AI is the Gemini sparkle, not the Google brand mark.
 * vscode.color.svg is the unmodified Visual Studio Code stable SVG from
 * code.visualstudio.com/assets/branding/visual-studio-code-icons.zip.
 * github / youtube / x / telegram / discord / wikipedia / steam `.color.svg`
 *   are simple-icons paths (CC0) filled with their brand hex — used by the
 *   endpoint-test preset cards, where a currentColor monochrome mark would
 *   paint white-on-white inside the light logo plate in dark themes.
 *
 * Client marks with official COLOR are `.color.svg`, so the roster draws the
 * vendor's own artwork instead of a theme-tinted silhouette:
 *   claude.color.svg — Claude starburst in Anthropic's #D97757.
 *   dsh.color.svg — DeepSeek whale in the vendor's #4D6BFE.
 *   omp / openclaw / antigravity / gemini-cli `.color.svg` — the vendors'
 *   own favicon/app-icon artwork (omp.sh's gradient tile, openclaw.ai's lobster,
 *   antigravity.google's mark, Google Gemini's multicolor sparkle).
 *   kimi.color.svg — Kimi's own favicon: black tile, white K, brand-blue
 *   (#1783FF) dot; the earlier generic crescent moon was not the vendor mark.
 *   zcode.color.svg — ZCode's favicon (zcode.z.ai/favicon-192x192.png,
 *   transparent build): dark rounded tile with the white Z mark.
 *   browserkitten.color.svg — BrowserKitten's official app icon (`icons/icon.svg`,
 *   the vector source of icon-128.png): dark rounded tile, cream mark, orange ear.
 *     The earlier monochrome cat-ear mark was only the in-app brand glyph, not
 *     the extension's app icon.
 *   qwen-code.color.svg — LobeHub's Qwen monogram filled with Qwen's brand blue
 *   #082DFF (qwen.ai / qwen-code-docs official favicon); the monochrome
 *   currentColor version was the wrong palette.
 *   free-code.color.svg — the Freecode brand mark
 *   (https://freecode.sh/brand/chromatic/mark.svg, "Freecode upright shell on
 *   Crisp plates"). The earlier green "F" was Free.ai's favicon — a different
 *   product.
 * The remaining client marks ARE monochrome in the vendor's own identity
 * (ChatGPT/Codex, Cursor, Grok/xAI, OpenCode, Pi, Cline, Windsurf, Factory,
 * Zed), so they stay `<name>.svg` and follow currentColor — inventing a color
 * would stop matching the official mark.
 * kilocode / goose / roocode / xiaomimimo marks (kilo-code.svg, goose.svg,
 * roo-code.svg, mimocode.svg) are LobeHub's icon paths
 * (https://github.com/lobehub/lobe-icons, MIT). crush.color.svg is the heart
 * from Crush's official docs logo (https://crush.charm.land/logo_dark.svg).
 * minimax-code.color.svg is LobeHub's MiniMax color mark
 * (https://cdn.jsdelivr.net/npm/@lobehub/icons-static-svg@latest/icons/minimax-color.svg,
 * MIT), used for MiniMax Code.
 */
const BRAND_SVGS: Record<string, string> = {};
for (const [file, raw] of Object.entries(
  import.meta.glob('../assets/brands/*.svg', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
)) {
  if (file.endsWith('.color.svg')) continue;
  const name = file.split('/').pop()!.replace(/\.svg$/, '');
  BRAND_SVGS[name] = raw;
}

const COLOR_SVGS: Record<string, string> = {};
for (const [file, url] of Object.entries(
  import.meta.glob('../assets/brands/*.color.svg', { query: '?url', import: 'default', eager: true }) as Record<string, string>
)) {
  const name = file.split('/').pop()!.replace(/\.color\.svg$/, '');
  COLOR_SVGS[name] = url;
}

/** Strip the file's own <svg> wrapper; we re-host the inner content in a sized, currentColor svg. */
const toInner = (raw: string): string =>
  raw.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');

/**
 * How much of its square canvas each mark's ARTWORK fills, as a percentage of the longer side.
 *
 * Every vendored file is a square viewBox (24, 40, 64, 120, 206…), so a row of brands does not go
 * uneven because of aspect ratio — it goes uneven because vendors leave different amounts of air
 * inside that square. simple-icons draws on the 24 grid with a 2-unit margin (20/24 ≈ 83%), while an
 * app tile fills all 24 (100%). Rendering both in one box therefore ships an 18px mark beside a
 * 22px one; the fix is to size the INK, not the box (`BrandIcon`'s `optical`).
 *
 * Absent = 100 (full bleed). Values measured from the assets themselves — re-measure when a file is
 * replaced:
 *   fetch the SVG, mount it, `svg.getBBox()` and divide the longer side by the viewBox side.
 */
const SIMPLE_ICONS_INK = 83;
const BRAND_INK: Record<string, number> = {
  // simple-icons marks (and the JetBrains-family monogram) — 2 of 24 units of padding
  claude: SIMPLE_ICONS_INK,
  cline: SIMPLE_ICONS_INK,
  codex: SIMPLE_ICONS_INK,
  cursor: SIMPLE_ICONS_INK,
  pi: SIMPLE_ICONS_INK,
  zed: SIMPLE_ICONS_INK,
  // vendor marks drawn on a 24 grid with their own margin
  dsh: 83,
  opencode: 83,
  // measured one-offs (wide or unusually inset artwork)
  factory: 88,
  google: 92,
  grok: 86,
  openclaw: 95,
  windsurf: 96,
};

interface BrandIconProps {
  /** Client name from ClientStatus (opencode / claude / codex …) */
  name: string;
  /** Layout slot the mark is drawn in. */
  size?: number;
  /**
   * OPTICAL size: scale the mark so its artwork's LONGER side measures this many px, centred in
   * `size`. Without it the canvas is sized, so two brands with different internal padding land at
   * different visual sizes. Leave unset where the mark sits alone (a card header); set it wherever
   * marks are read in a list beside each other.
   */
  optical?: number;
  /** Rendered instead when the client has no brand SVG on disk */
  fallback?: React.ReactNode;
}

export const BrandIcon: React.FC<BrandIconProps> = ({ name, size = 18, optical, fallback = null }) => {
  const key = name.toLowerCase().trim();
  const ink = (BRAND_INK[key] ?? 100) / 100;
  const colored = COLOR_SVGS[key];
  if (colored) {
    if (!optical) {
      return (
        <img
          src={colored}
          width={size}
          height={size}
          alt=""
          aria-hidden="true"
          style={{ flexShrink: 0 }}
        />
      );
    }
    /* An <img> cannot be cropped, so the square is rendered LARGER than the slot by `1/ink` and
       centred in it — the extra area is transparent padding the vendor drew itself. */
    const rendered = optical / ink;
    return (
      <span
        aria-hidden="true"
        style={{
          width: size,
          height: size,
          flexShrink: 0,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <img
          src={colored}
          width={rendered}
          height={rendered}
          alt=""
          style={{ flexShrink: 0, maxWidth: 'none', maxHeight: 'none' }}
        />
      </span>
    );
  }
  const raw = BRAND_SVGS[key];
  if (!raw) return <>{fallback}</>;
  /* The inline svg owns its viewBox, so the ink is normalised by zooming the window around the
     canvas centre (12,12 — every vendored mark is centred): a span of `24·ink·size/optical` maps the
     artwork's longer side onto `optical` px. Tiles (ink 1) zoom OUT, inset glyphs zoom IN. */
  const span = optical ? 24 * ink * (size / optical) : 24;
  const origin = 12 - span / 2;
  return (
    <svg
      role="img"
      viewBox={`${origin} ${origin} ${span} ${span}`}
      width={size}
      height={size}
      fill="currentColor"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
      dangerouslySetInnerHTML={{ __html: toInner(raw) }}
    />
  );
};
