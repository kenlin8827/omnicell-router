/** The eight supported UI languages (classic global set chosen 2026-10):
 *  Chinese, English, Spanish, French, German, Japanese, Korean, Portuguese.
 *  Wire codes stay two-letter; locale file names carry the full region
 *  (es-ES.ts, pt-BR.ts, …). Endonym labels live in i18n/languages.ts. */
export type Lang = 'zh' | 'en' | 'es' | 'fr' | 'de' | 'ja' | 'ko' | 'pt';

/** One question inside a playground decision preset. Mirrors the System One
 *  request shape the builder produces (see backend protocols/systemone/types). */
export interface PlaygroundPresetQuestion {
  id: string;
  type: 'choice' | 'noul' | 'score';
  instructions: string;
  /** choice → options (key → description); noul → empty. */
  choices: { key: string; desc: string }[];
  /** score → ordered level descriptions (index 0 = lowest); others empty. */
  levels: string[];
}

/** A ready-to-run System One use case for the playground's decision tab.
 *  Lives in the i18n tables because the operator reads AND edits it in the
 *  form — the payload is user-facing content, not an opaque fixture.
 *
 *  `live` declares which of its questions are NOT carried here at all: the
 *  gateway's routing-judge criteria own them (ADR-0001 §4a), so the table keeps
 *  no copy that could drift from what actually routes a request. The decision
 *  tab builds those questions from `GET /api/admin/decider/criteria`. */
export interface PlaygroundPreset {
  id: string;
  label: string;
  state: string;
  questions: PlaygroundPresetQuestion[];
  live?: 'tier' | 'effort' | 'tier+effort';
}
