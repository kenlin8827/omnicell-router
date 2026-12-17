/**
 * Engine-declared UI text, TWO shapes by origin (ADR-0049: a plugin carries
 * its own copy, core engines keep the console's dictionary):
 *
 * - an i18n KEY (`localModels.descLlamacpp`) — core engines; resolved by `t()`
 * - a locale MAP (`{"en-US": …, "zh-CN": …}`) — plugin engines; the package
 *   ships its copy and the console picks the active language, exactly like
 *   the manifest's `clientText` / `warningLabels` maps.
 *
 * Resolution: a key (no locale map) goes through `t` so core vocabulary keeps
 * translating; anything else goes through `pickLocaleText` (active language,
 * en-US fallback). A missing key echoes the path — never a crash.
 */
import { pickLocaleText } from './plugin-config';

/** Plain string or a locale map — the same shape the plugin manifest uses. */
export type EngineText = string | Record<string, string>;

interface I18nLike {
  t: (key: string, vars?: Record<string, string | number>) => string;
  lang: string;
}

/** Resolve one engine-declared text for the active language. */
export function engineText(text: EngineText | undefined, i18n: I18nLike): string | undefined {
  if (!text) return undefined;
  if (typeof text === 'string') return i18n.t(text);
  return pickLocaleText(text, i18n.lang);
}
