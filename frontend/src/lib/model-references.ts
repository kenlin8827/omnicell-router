import type { ModelReference } from './api';

type Translate = (path: string, params?: Record<string, string | number>) => string;

/** One config reference in the operator's language. */
export function describeModelReference(ref: ModelReference, t: Translate): string {
  switch (ref.kind) {
    case 'tier':
      return t('op.pmDeleteRefTier', { tier: ref.tier, pattern: ref.pattern });
    case 'combo':
      return t('op.pmDeleteRefCombo', { id: ref.comboId });
    case 'apiKey':
      return t(ref.mode === 'allow' ? 'op.pmDeleteRefApiKeyAllow' : 'op.pmDeleteRefApiKeyDeny', {
        name: ref.keyName || ref.keyId,
      });
    case 'judge':
      return t('op.pmDeleteRefJudge');
    case 'defaultModel':
      return t('op.pmDeleteRefDefaultModel');
    case 'systemone':
      return t('op.pmDeleteRefSystemone');
  }
}

/** The delete confirmation's warning line, or undefined when nothing
 *  references the model (the plain confirm applies). */
export function deleteModelReferenceWarning(refs: ModelReference[], t: Translate): string | undefined {
  if (refs.length === 0) return undefined;
  return t('op.pmDeleteRefsIntro', { refs: refs.map((ref) => describeModelReference(ref, t)).join('; ') });
}
