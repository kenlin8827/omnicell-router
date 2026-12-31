import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ModelRegistration } from '../../src/config/types.js';
import {
  resolveModel,
  type ModelRegistryView,
} from '../../src/providers/model-resolution.js';

function model(id: string, extra: Partial<ModelRegistration> = {}): ModelRegistration {
  return { id, provider: 'test-provider', upstreamModel: id, ...extra } as ModelRegistration;
}

const sonnet = model('claude-sonnet', {
  variants: [{ id: 'high', reasoningEffort: 'high' }],
});
const qwen = model('qwen3.8-flash');

function fakeRegistry(overrides: Partial<ModelRegistryView> = {}): ModelRegistryView {
  return {
    getModel: (id) => (id === sonnet.id ? sonnet : undefined),
    resolveVariantRef: (id) => {
      if (id === 'claude-sonnet-high' || id === 'claude-sonnet#high') {
        return { base: sonnet, variant: { id: 'high', reasoningEffort: 'high' } };
      }
      return null;
    },
    getModelsByUpstreamName: (name) => (name === qwen.upstreamModel ? [qwen] : []),
    isCombo: () => false,
    isComboDisabled: () => false,
    resolveCombo: () => [],
    ...overrides,
  };
}

describe('resolveModel', () => {
  it('maps a bare tier alias to its tier', () => {
    assert.deepEqual(resolveModel(' plus ', fakeRegistry()), { kind: 'tier', tier: 'plus' });
  });

  it('maps a registered id', () => {
    const r = resolveModel('claude-sonnet', fakeRegistry());
    assert.equal(r.kind, 'registered');
    if (r.kind === 'registered') assert.equal(r.model.id, 'claude-sonnet');
  });

  it('maps a variant sibling to its base and pins the variant effort', () => {
    const r = resolveModel('claude-sonnet-high', fakeRegistry());
    assert.equal(r.kind, 'variant');
    if (r.kind === 'variant') {
      assert.equal(r.model.id, 'claude-sonnet');
      assert.equal(r.variantId, 'high');
      assert.equal(r.effort, 'high');
    }
  });

  it('maps the explicit #variant form', () => {
    const r = resolveModel('claude-sonnet#high', fakeRegistry());
    assert.equal(r.kind, 'variant');
  });

  it('fails loud on a #variant typo instead of auto-routing', () => {
    const r = resolveModel('claude-sonnet#nope', fakeRegistry());
    assert.equal(r.kind, 'error');
    if (r.kind === 'error') {
      assert.equal(r.statusCode, 404);
      assert.match(r.message, /Variant 'nope' not found/);
    }
  });

  it('maps a bare upstream name to its registered model', () => {
    const r = resolveModel('qwen3.8-flash', fakeRegistry());
    assert.equal(r.kind, 'legacy');
    if (r.kind === 'legacy') assert.equal(r.model.id, 'qwen3.8-flash');
  });

  it('lets a live combo claim its name even when a member shares the upstream name', () => {
    const r = resolveModel(
      'qwen3.8-flash',
      fakeRegistry({
        isCombo: (id) => id === 'qwen3.8-flash',
        resolveCombo: () => [qwen],
      })
    );
    assert.deepEqual(r, { kind: 'combo', comboId: 'qwen3.8-flash' });
  });

  it('reports a disabled combo', () => {
    const r = resolveModel(
      'my-combo',
      fakeRegistry({ isCombo: (id) => id === 'my-combo', isComboDisabled: () => true })
    );
    assert.equal(r.kind, 'error');
    if (r.kind === 'error') assert.match(r.message, /is disabled/);
  });

  it('reports a combo with no registered members', () => {
    const r = resolveModel(
      'my-combo',
      fakeRegistry({ isCombo: (id) => id === 'my-combo', resolveCombo: () => [] })
    );
    assert.equal(r.kind, 'error');
    if (r.kind === 'error') assert.match(r.message, /no registered member models/);
  });

  it('distinguishes auto from an unresolved name', () => {
    assert.deepEqual(resolveModel('auto', fakeRegistry()), { kind: 'auto' });
    assert.deepEqual(resolveModel('', fakeRegistry()), { kind: 'unresolved' });
    assert.deepEqual(resolveModel('nobody-knows-me', fakeRegistry()), { kind: 'unresolved' });
  });

  it('refuses a withheld id loudly with its attribution, never falling through to auto', () => {
    const withheld = fakeRegistry({
      withheldModel: (id) =>
        id === 'acme/sonnet' || id === 'acme/sonnet-high' || id === 'ghost-sonnet'
          ? { id: 'acme/sonnet', provider: 'acme', reasonCode: 'model_disabled' }
          : undefined,
    });
    const r = resolveModel('acme/sonnet', withheld);
    assert.equal(r.kind, 'error');
    if (r.kind === 'error') {
      assert.equal(r.statusCode, 404);
      assert.match(r.message, /Model 'acme\/sonnet' is not available — it is disabled in the model catalog/);
    }
    // The variant sibling and the bare upstream form carry the same verdict.
    assert.equal(resolveModel('acme/sonnet-high', withheld).kind, 'error');
    assert.equal(resolveModel('ghost-sonnet', withheld).kind, 'error');
  });

  it('a live registration always wins over a withheld record', () => {
    // The pool rebuilt and re-listed the id — the withheld step sits AFTER the
    // live id and variant steps, so it can never shadow a servable model.
    const r = resolveModel(
      'claude-sonnet',
      fakeRegistry({
        withheldModel: () => ({ id: 'claude-sonnet', provider: 'acme', reasonCode: 'no_credential' }),
      })
    );
    assert.equal(r.kind, 'registered');
  });

  it('a name the index never recorded keeps the documented auto fallback', () => {
    const r = resolveModel('brand-new-model', fakeRegistry({ withheldModel: () => undefined }));
    assert.deepEqual(r, { kind: 'unresolved' });
  });
});
