import React, { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Lang, TranslationDict } from './types';
import { LANG_CODES, detectLang } from './languages';
import { loadLocale } from './locales';

interface I18nContextValue {
  lang: Lang;
  setLang: (lang: Lang) => void;
  t: (path: string, params?: Record<string, string | number>) => string;
  /** Raw dictionary of the active language. For content that is DATA-shaped
   *  (arrays / objects the UI edits, e.g. the playground's decision presets)
   *  where `t()`'s string lookup cannot help. */
  dict: TranslationDict;
}

const I18nContext = createContext<I18nContextValue | null>(null);

/** The active language at boot: the stored console preference when it names a
 *  supported language, otherwise browser/OS locale detection. Synchronous by
 *  design — boot resolves it BEFORE mounting to pick the one locale chunk to
 *  await (a locale table is no longer in the entry bundle). */
export const resolveInitialLang = (): Lang => {
  const saved = localStorage.getItem('ocr_lang');
  if (saved && (LANG_CODES as readonly string[]).includes(saved)) return saved as Lang;
  return detectLang();
};

interface I18nProviderProps {
  children: ReactNode;
  /** The language the console mounts in — after boot awaited its chunk
   *  (main.tsx) or a test wrapper passed a statically loaded table. */
  initialLang: Lang;
  /** The table for `initialLang`, already resolved before first render. */
  initialDict: TranslationDict;
}

export const I18nProvider: React.FC<I18nProviderProps> = ({ children, initialLang, initialDict }) => {
  const [state, setState] = useState<{ lang: Lang; dict: TranslationDict }>({
    lang: initialLang,
    dict: initialDict,
  });
  /** Latest requested language. A chunk that resolves after the operator picked
   *  another language must not commit — the last pick wins. */
  const wanted = useRef<Lang>(initialLang);

  const setLang = useCallback((next: Lang) => {
    if (wanted.current === next) return;
    wanted.current = next;
    void loadLocale(next)
      .then(({ lang: resolved, dict }) => {
        if (wanted.current !== next) return;
        // A chunk that failed to load resolves to English; commit THAT
        // language so the switcher and the rendered text agree, and keep the
        // stored preference untouched so the next boot retries it.
        wanted.current = resolved;
        if (resolved === next) localStorage.setItem('ocr_lang', resolved);
        setState({ lang: resolved, dict });
      })
      .catch((err) => {
        console.warn(`[i18n] failed to switch language to "${next}"`, err);
      });
  }, []);

  const t = useCallback(
    (path: string, params?: Record<string, string | number>): string => {
      const parts = path.split('.');
      // The symmetric-dictionary verifier guarantees every key exists in every
      // locale, so a missing key is a bug — surface the path itself.
      let current: any = state.dict;
      for (const part of parts) {
        if (current && typeof current === 'object' && part in current) {
          current = current[part];
        } else {
          return path;
        }
      }
      if (typeof current !== 'string') return path;

      if (params) {
        let str = current;
        for (const [k, v] of Object.entries(params)) {
          // Regex-free interpolation: param keys may originate from disk rows
          // (traces), and a metacharacter key would throw in RegExp.
          str = str.split(`{${k}}`).join(String(v));
        }
        return str;
      }

      return current;
    },
    [state.dict],
  );

  const value = useMemo<I18nContextValue>(
    () => ({ lang: state.lang, setLang, t, dict: state.dict }),
    [state.lang, state.dict, setLang, t],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export const useI18n = (): I18nContextValue => {
  const context = useContext(I18nContext);
  if (!context) {
    throw new Error('useI18n must be used within an I18nProvider');
  }
  return context;
};
