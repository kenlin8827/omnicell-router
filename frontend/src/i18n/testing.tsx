import React, { type ReactNode } from 'react';
import type { Lang, TranslationDict } from './types';
import { I18nProvider as CoreI18nProvider, resolveInitialLang } from './I18nContext';
import { zhCN } from './locales/zh-CN';
import { enUS } from './locales/en-US';
import { esES } from './locales/es-ES';
import { frFR } from './locales/fr-FR';
import { deDE } from './locales/de-DE';
import { jaJP } from './locales/ja-JP';
import { koKR } from './locales/ko-KR';
import { ptBR } from './locales/pt-BR';

/** Test wrapper for the i18n provider. Every locale is imported STATICALLY
 *  here — the shipped console loads exactly one as a dynamic chunk at boot
 *  (main.tsx → i18n/locales/index.ts), which a test cannot await before its
 *  first synchronous `render()`. Same `ocr_lang` resolution as production. */
const DICTIONARIES: Record<Lang, TranslationDict> = {
  zh: zhCN,
  en: enUS,
  es: esES,
  fr: frFR,
  de: deDE,
  ja: jaJP,
  ko: koKR,
  pt: ptBR,
};

export const I18nProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const lang = resolveInitialLang();
  return (
    <CoreI18nProvider initialLang={lang} initialDict={DICTIONARIES[lang]}>
      {children}
    </CoreI18nProvider>
  );
};

export { useI18n } from './I18nContext';
