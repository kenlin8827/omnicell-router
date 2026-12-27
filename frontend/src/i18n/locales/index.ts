import type { Lang, TranslationDict } from '../types';

/** One lazy loader per language: every locale table becomes its own Rollup
 *  chunk, so the entry bundle ships no translation copy at all. The active
 *  language is resolved synchronously before first render (stored preference →
 *  navigator languages, see `resolveInitialLang` in ../I18nContext), so boot
 *  awaits exactly ONE chunk and `t()` stays synchronous for every consumer. */
export const LOCALE_LOADERS: Record<Lang, () => Promise<TranslationDict>> = {
  zh: () => import('./zh-CN').then((m) => m.zhCN),
  en: () => import('./en-US').then((m) => m.enUS),
  es: () => import('./es-ES').then((m) => m.esES),
  fr: () => import('./fr-FR').then((m) => m.frFR),
  de: () => import('./de-DE').then((m) => m.deDE),
  ja: () => import('./ja-JP').then((m) => m.jaJP),
  ko: () => import('./ko-KR').then((m) => m.koKR),
  pt: () => import('./pt-BR').then((m) => m.ptBR),
};

const LOADED = new Map<Lang, TranslationDict>();

/** Load one locale and cache the resolved table, so boot pays for exactly one
 *  chunk and switching back to an already-loaded language is instant. A chunk
 *  that fails to load (stale hash after an update, disk error) degrades to
 *  English instead of leaving the console untranslated or blank. */
export const loadLocale = async (lang: Lang): Promise<TranslationDict> => {
  const cached = LOADED.get(lang);
  if (cached) return cached;
  let table: TranslationDict;
  try {
    table = await LOCALE_LOADERS[lang]();
  } catch (err) {
    if (lang === 'en') throw err;
    console.warn(`[i18n] failed to load locale "${lang}", falling back to English`, err);
    table = await LOCALE_LOADERS.en();
  }
  LOADED.set(lang, table);
  return table;
};
