/**
 * Operator-facing text for an engine's refusal verdict (ADR-0045 §7).
 *
 * `EngineServeVerdict.reason` is English prose minted for logs, and rendering it
 * verbatim puts English inside a zh-CN console — the leak `local-run-error.ts`
 * closes for run errors. The backend therefore pairs an ACTIONABLE refusal with
 * a `code` and the `part` that clears it, and this module localizes the class.
 *
 * The two fields do two different jobs, which is what lets a new engine ship
 * without a console change: the CODE only picks the words (one this build has no
 * copy for reads as the generic part sentence), and the PART decides the jump
 * (its `asset` is an id from the engine's own asset table, so the link always
 * lands on a row that exists). A refusal carrying neither is prose only: no page
 * can clear it.
 */
type T = (key: string, vars?: Record<string, string | number>) => string;

/** Coded refusal → i18n key (the `localModels` table both local pages read). */
const VERDICT_KEYS: Record<string, string> = {
  'front-end-required': 'localModels.engineVerdictFrontEnd',
  'shape-engine-required': 'localModels.engineVerdictShape',
  'cuda-runtime-required': 'localModels.engineVerdictCudaRuntime',
};

export interface EngineRefusalPart {
  /** `EngineAsset.id` on the engines page — what the install route takes back. */
  asset: string;
  /** The literal identifier (`strata-q4-lite`, `serve/server.py`), never a
   *  translated string: it is what the operator must install. */
  name: string;
}

export interface EngineRefusal {
  /** Localized sentence; the backend's raw text when nothing better exists. */
  message: string;
  /** Engines page, at that part's install button. Null = nothing to install. */
  jump: { to: string; label: string; hint: string } | null;
}

/** Anything carrying a verdict's refusal fields — the raw verdict or a row the
 *  console already flattened for its own list. */
export interface EngineVerdictLike {
  serves?: boolean;
  code?: string;
  part?: EngineRefusalPart;
  reason?: string;
}

/**
 * One engine's refusal as the console shows it. Returns null when there is no
 * verdict, it serves, or it says nothing — callers render refusals only.
 */
export function engineRefusal(
  verdict: EngineVerdictLike | undefined,
  engineId: string,
  t: T,
): EngineRefusal | null {
  if (!verdict || verdict.serves === true) return null;
  if (!verdict.code && !verdict.reason) return null;
  const key = verdict.code ? VERDICT_KEYS[verdict.code] : undefined;
  // A shape sentence names its component; without a part that sentence would
  // read "The — shape engine", so the raw backend text is the honest fallback
  // there. An unknown CODE is not a hole: the part sentence says what to install
  // in the console's own words, and the jump below still lands on it.
  const message = !verdict.code
    ? (verdict.reason ?? '')
    : !key
      ? (verdict.part ? t('localModels.engineVerdictPart', { part: verdict.part.name }) : (verdict.reason ?? ''))
      : verdict.code === 'shape-engine-required'
        ? (verdict.part ? t(key, { component: verdict.part.name }) : (verdict.reason ?? ''))
        : t(key);
  const asset = verdict.part?.asset ?? null;
  return {
    message,
    jump: asset
      ? {
          to: `/local-engines?asset=${encodeURIComponent(asset)}#engine-assets-${encodeURIComponent(engineId)}`,
          label: t('localModels.catalogInstallDependency'),
          hint: t('localModels.catalogInstallDependencyHint'),
        }
      : null,
  };
}
