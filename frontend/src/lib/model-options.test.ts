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
import { type ReactElement } from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { modelIdentityMark, modelOption, sortModelOptions, type ModelOption } from './model-options';

/** Display fields only — `icon` is pinned separately (it is a React element). */
const shape = (o: ModelOption) => ({
  value: o.value,
  label: o.label,
  sublabel: o.sublabel,
  triggerLabel: o.triggerLabel,
  tip: o.tip,
});

describe('modelOption', () => {
  it('shows name over id when the def carries a real name', () => {
    expect(shape(modelOption('qoder/gmodel', 'GLM-5.4'))).toEqual({
      value: 'qoder/gmodel',
      label: 'GLM-5.4',
      sublabel: 'qoder/gmodel',
      tip: 'qoder/gmodel',
    });
  });

  it('always carries one row mark — the family glyph, else the provider/initial', () => {
    // Unconditional: the icon is also the row gutter, so a panel never mixes
    // indented and flush rows. Asserted on the RENDERED mark, not on the element
    // type: deleting `ModelFamilyLogo`'s body to return a letter would satisfy a
    // `type` check and still break the row.
    const { container } = render(modelOption('acme/qwen3-32b').icon as ReactElement);
    const img = container.querySelector('img');
    expect(img).toBeTruthy();
    expect(img?.getAttribute('src')).toContain('model-logos/qwen.svg');
    // The plate is a fixed 16px gutter, so a nameless row can never indent deeper.
    expect((container.firstChild as HTMLElement).style.width).toBe('16px');
  });

  it('marks a hosted row by its MODEL segment, never the host token', () => {
    // `cerebras` is itself a family keyword, so an id-wide match marks every
    // nameless Cerebras row with the host glyph — qwen, llama and gpt-oss
    // included. The mark is what distinguishes rows in a long provider list.
    const src = (id: string) =>
      render(modelOption(id).icon as ReactElement).container.querySelector('img')?.getAttribute('src');
    expect(src('cerebras/qwen-3-32b')).toContain('model-logos/qwen.svg');
    expect(src('cerebras/llama-3.3-70b')).toContain('model-logos/llama.svg');
    expect(src('cerebras/gpt-oss-120b')).toContain('model-logos/gpt-oss.svg');
    // An unmatched hosted model still shows WHO serves it (the provider mark).
    expect(src('cerebras/mystery-9b')).toContain('provider-logos/cerebras.svg');
  });

  it('marks a virtual address (auto / tier) with the route glyph, never a monogram', () => {
    // `A`, `L`, `P` read as brand letters for something that has no brand: a
    // slash-less id that names no model family is a routing stage. Rendered, so a
    // fallback that prints the initial letter FAILS here instead of passing a
    // `type === 'span'` check the monogram would satisfy too.
    const { container } = render(modelOption('auto').icon as ReactElement);
    expect(container.querySelector('svg')).toBeTruthy();
    expect(container.textContent).toBe('');
  });

  it('keeps ONE line when the def has no name', () => {
    // No second line to draw: the id is the only fact, and an empty sublabel
    // would render as a two-line row with a blank second line. No tip either:
    // the id is the whole row, so a hover bubble would only restate it.
    expect(shape(modelOption('qoder/gmodel'))).toEqual({ value: 'qoder/gmodel', label: 'qoder/gmodel' });
    expect(shape(modelOption('qoder/gmodel', ''))).toEqual({ value: 'qoder/gmodel', label: 'qoder/gmodel' });
    expect(shape(modelOption('qoder/gmodel', '   '))).toEqual({ value: 'qoder/gmodel', label: 'qoder/gmodel' });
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
    expect(shape(modelOption('qoder/gmodel', 'GLM-5.4', { configBound: true }))).toEqual({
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

describe('modelIdentityMark', () => {
  const src = (node: unknown) =>
    render(node as ReactElement).container.querySelector('img')?.getAttribute('src');

  it('matches the family from the trailing model segment, never a host keyword', () => {
    // Observability ids are registered keys: a nested namespace prefix like
    // `cerebras/` is a host, not the model's bloodline.
    expect(src(modelIdentityMark('cerebras/qwen-3-32b'))).toContain('model-logos/qwen.svg');
    expect(src(modelIdentityMark('openrouter/anthropic/claude-sonnet-4'))).toContain('model-logos/claude.svg');
  });

  it('falls back from provider mark to initial, never to the virtual-route glyph', () => {
    // A bare id in an observability row is a REAL model (not `auto`/tier), so
    // an unmatched one keeps its provider mark or initial, never the Route icon.
    expect(src(modelIdentityMark('qoder/dfmodel', 'openai'))).toContain('provider-logos/openai.svg');
    const { container } = render(modelIdentityMark('Ornith-1.0-9B') as ReactElement);
    expect(container.textContent).toBe('O');
    expect(container.querySelector('svg')).toBeNull();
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
