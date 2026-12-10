/**
 * `modelOption` — the ONE display rule for a model row in a picker.
 *
 * Motivation: every model dropdown used to render `label: m.id`, so an operator
 * picking a model read the provider's internal handle (`gmodel`, `qmodel_latest`)
 * instead of its name (`GLM-5.4`, `Qwen4-Max`) even though the def carried one.
 * The fix is a single, CONDITIONAL pairing — two lines when the def has a real
 * name, one line when it does not — and these tests pin that condition, because
 * getting it wrong either pads every nameless row into two-line height or hides
 * the id on exactly the rows where a name exists and the id is least guessable.
 */
import { describe, expect, it } from 'vitest';
import { modelOption, sortModelOptions } from './model-options';

describe('modelOption', () => {
  it('shows name over id when the def carries a real name', () => {
    expect(modelOption('qoder/gmodel', 'GLM-5.4')).toEqual({
      value: 'qoder/gmodel',
      label: 'GLM-5.4',
      sublabel: 'qoder/gmodel',
      tip: 'qoder/gmodel',
    });
  });

  it('keeps ONE line when the def has no name', () => {
    // No second line to draw: the id is the only fact, and an empty sublabel
    // would render as a two-line row with a blank second line. Tip still
    // carries the id so a truncated one-liner stays verifiable on hover.
    expect(modelOption('qoder/gmodel')).toEqual({ value: 'qoder/gmodel', label: 'qoder/gmodel', tip: 'qoder/gmodel' });
    expect(modelOption('qoder/gmodel', '')).toEqual({ value: 'qoder/gmodel', label: 'qoder/gmodel', tip: 'qoder/gmodel' });
    expect(modelOption('qoder/gmodel', '   ')).toEqual({ value: 'qoder/gmodel', label: 'qoder/gmodel', tip: 'qoder/gmodel' });
  });

  it('treats an id-shaped "name" as no name (catalog pull fallback)', () => {
    // `catalogModelToDef` stamps the id tail as the name for bare /v1/models
    // rows; repeating it on a second line says nothing.
    expect(modelOption('deepseek/deepseek-v4-pro', 'deepseek/deepseek-v4-pro').sublabel).toBeUndefined();
    expect(modelOption('deepseek/deepseek-v4-pro', 'deepseek-v4-pro').sublabel).toBeUndefined();
    // Catalog pulls title-case the id — still the same string, not a new fact.
    expect(modelOption('workbuddy/deepseek-v4.1-flash', 'Deepseek-V4.1-Flash').sublabel).toBeUndefined();
  });

  it('marks config-bound options: both facts on the row, id in the trigger, no tip', () => {
    // A slot pin / agent row / combo member is written VERBATIM into a client
    // config: the id is the contract, so it must be readable when the panel
    // closes (triggerLabel) AND while it is open — no `tip` flips Combobox to
    // its two-line row (name over id). No tip either because the row already
    // shows both facts: a hover tooltip that restates them is noise, and
    // Combobox does not fall back to a displayed sublabel. Keyboard and touch
    // users get no hover tooltip at all, hence the inline id.
    expect(modelOption('qoder/gmodel', 'GLM-5.4', { configBound: true })).toEqual({
      value: 'qoder/gmodel',
      label: 'GLM-5.4',
      sublabel: 'qoder/gmodel',
      triggerLabel: 'qoder/gmodel',
    });
    // Nothing to disambiguate → no trigger override at all (one line, the id).
    const bare = modelOption('qoder/gmodel', undefined, { configBound: true });
    expect(bare.triggerLabel).toBeUndefined();
    expect(bare.sublabel).toBeUndefined();
    // The id IS the whole row here — a hover tooltip would restate it.
    expect(bare.tip).toBeUndefined();
  });
});

describe('sortModelOptions', () => {
  it('orders by id, not by the display name', () => {
    // Name-first rows must not scatter one provider's models across the
    // alphabet: ids are provider-prefixed, so id order keeps them clustered.
    const sorted = sortModelOptions([
      { value: 'b/zzz', label: 'Alpha' },
      { value: 'a/mmm', label: 'zulu' },
    ]);
    expect(sorted.map((o) => o.value)).toEqual(['a/mmm', 'b/zzz']);
  });

  it('keeps virtual entries ahead of concrete ids', () => {
    const sorted = sortModelOptions([
      { value: 'zhipu/glm-5', kind: 'model' },
      { value: 'my-combo', kind: 'combo' },
      { value: 'auto', kind: 'auto' },
      { value: 'lite', kind: 'tier' },
    ]);
    expect(sorted.map((o) => o.value)).toEqual(['auto', 'lite', 'my-combo', 'zhipu/glm-5']);
  });
});
