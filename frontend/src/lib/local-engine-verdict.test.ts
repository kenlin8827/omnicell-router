/**
 * `engineRefusal` — the console's ONE rendering rule for an engine verdict
 * (ADR-0045 §7).
 *
 * Three failure modes this pins, all silent on screen:
 *
 *  - The backend's refusal is ENGLISH prose minted for logs; rendering it in a
 *    zh-CN console is the leak the code was added to close. A coded refusal must
 *    resolve through the i18n table.
 *  - A refusal is cleared by an installation PART, and the jump comes from that
 *    part's `asset` — the id the engines page installs — never from a table of
 *    codes here. So a code this build has no copy for still renders a sentence
 *    AND a working link: that is what lets a new engine ship without a console
 *    change.
 *  - A refusal naming no part (a dense file, an unreadable header) must NOT
 *    offer a link that merely changes the subject.
 */
import { describe, expect, it } from 'vitest';
import { engineRefusal } from './local-engine-verdict';

const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}|${JSON.stringify(vars)}` : key;

describe('engineRefusal', () => {
  it('translates a missing front-end and jumps to that part on the engines page', () => {
    const refusal = engineRefusal(
      {
        serves: false,
        code: 'front-end-required',
        part: { asset: 'front-end', name: 'serve/server.py' },
        reason: 'English prose',
      },
      'strata',
      t,
    );
    expect(refusal?.message).toBe('localModels.engineVerdictFrontEnd');
    expect(refusal?.jump).toEqual({
      to: '/local-engines?asset=front-end#engine-assets-strata',
      label: 'localModels.catalogInstallDependency',
      hint: 'localModels.catalogInstallDependencyHint',
    });
  });

  it('names the shape component in the copy AND takes the jump from the part it names', () => {
    const refusal = engineRefusal(
      {
        serves: false,
        code: 'shape-engine-required',
        part: { asset: 'shape:strata-q4-lite', name: 'strata-q4-lite' },
        reason: 'English prose',
      },
      'strata',
      t,
    );
    expect(refusal?.message).toBe('localModels.engineVerdictShape|{"component":"strata-q4-lite"}');
    expect(refusal?.jump?.to).toBe(
      `/local-engines?asset=${encodeURIComponent('shape:strata-q4-lite')}#engine-assets-strata`,
    );
  });

  it('renders a code it has never seen through the part, with the same install jump', () => {
    // The machine proof that a new engine needs no console edit: the code picks
    // no copy (it is not in the table), so the generic part sentence is used and
    // the link still lands on the row the engine's own asset table declares.
    const refusal = engineRefusal(
      {
        serves: false,
        code: 'acme-npu-required',
        part: { asset: 'acme-npu', name: 'acme-npu' },
        reason: 'English prose',
      },
      'acme',
      t,
    );
    expect(refusal?.message).toBe('localModels.engineVerdictPart|{"part":"acme-npu"}');
    expect(refusal?.jump?.to).toBe('/local-engines?asset=acme-npu#engine-assets-acme');
  });

  it('keeps the raw sentence and offers no jump when no part is named', () => {
    // A dense file, an unreadable header, a coded refusal whose part is unknown:
    // none of them is cleared by installing anything, so a link would lie.
    for (const verdict of [
      { serves: false, reason: 'this checkpoint declares no routed experts' },
      { serves: false, code: 'something-new', reason: 'future refusal' },
      { serves: false, code: 'shape-engine-required', reason: 'no component named' },
    ]) {
      const refusal = engineRefusal(verdict, 'strata', t);
      expect(refusal?.message).toBe(verdict.reason);
      expect(refusal?.jump).toBeNull();
    }
  });

  it('renders nothing for a serving verdict or an empty one', () => {
    expect(engineRefusal({ serves: true }, 'strata', t)).toBeNull();
    expect(engineRefusal(undefined, 'strata', t)).toBeNull();
    expect(engineRefusal({ serves: false }, 'strata', t)).toBeNull();
  });
});
