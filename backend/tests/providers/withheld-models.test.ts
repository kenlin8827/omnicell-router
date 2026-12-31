import { describe, it, expect } from 'bun:test';
import {
  buildWithheldModelView,
  EMPTY_WITHHELD_MODEL_VIEW,
  withheldMessage,
  type WithheldModel,
} from '../../src/providers/withheld-models.js';

/**
 * The withheld index is the addressing ladder's memory of ids the pool builder
 * KNOWS but kept out of the pool. Its whole value is exact keying (every form a
 * client can address the id by must be attributed, and no other name may be)
 * and honest attribution (a reason the operator can act on, never their
 * free-text takedown note).
 */

describe('buildWithheldModelView', () => {
  it('keys the exact id, both variant sibling forms, and the bare upstream name', () => {
    const view = buildWithheldModelView([
      {
        id: 'acme/sonnet',
        provider: 'acme',
        upstreamModel: 'claude-sonnet',
        reasonCode: 'model_disabled',
        variantIds: ['high'],
      },
    ]);
    for (const key of ['acme/sonnet', 'acme/sonnet-high', 'acme/sonnet#high', 'claude-sonnet']) {
      expect(view.lookup(key)?.id).toBe('acme/sonnet');
    }
    // A name the index never saw stays unresolved (the documented `auto` fallback).
    expect(view.lookup('acme/other')).toBeUndefined();
    expect(view.lookup('')).toBeUndefined();
  });

  it('without variants or upstream alias only the exact id is keyed', () => {
    const view = buildWithheldModelView([{ id: 'acme/plain', provider: 'acme', reasonCode: 'no_credential' }]);
    expect(view.lookup('acme/plain')?.reasonCode).toBe('no_credential');
    expect(view.lookup('plain')).toBeUndefined();
  });

  it('a bare-name collision is deterministic first-wins by id, not exclusion order', () => {
    const entries: WithheldModel[] = [
      { id: 'zeta/clone', provider: 'zeta', upstreamModel: 'clone', reasonCode: 'no_credential' },
      { id: 'alpha/clone', provider: 'alpha', upstreamModel: 'clone', reasonCode: 'model_disabled' },
    ];
    const first = buildWithheldModelView(entries).lookup('clone');
    const second = buildWithheldModelView([...entries].reverse()).lookup('clone');
    expect(first?.id).toBe('alpha/clone');
    expect(second?.id).toBe('alpha/clone');
  });

  it('a bare name containing a slash is never keyed (it is already a full id form)', () => {
    const view = buildWithheldModelView([
      { id: 'acme/x', provider: 'acme', upstreamModel: 'other/y', reasonCode: 'self_loop' },
    ]);
    expect(view.lookup('other/y')).toBeUndefined();
    expect(view.lookup('acme/x')?.reasonCode).toBe('self_loop');
  });

  it('the empty view answers nothing', () => {
    expect(EMPTY_WITHHELD_MODEL_VIEW.size).toBe(0);
    expect(EMPTY_WITHHELD_MODEL_VIEW.lookup('acme/any')).toBeUndefined();
  });
});

describe('withheldMessage', () => {
  it('names the requested id and the actionable reason per code', () => {
    const say = (reasonCode: WithheldModel['reasonCode']) =>
      withheldMessage('acme/sonnet', { id: 'acme/sonnet', provider: 'acme', reasonCode });
    expect(say('operator_disabled')).toMatch(/provider 'acme' is disabled by the operator/);
    expect(say('model_disabled')).toMatch(/disabled in the model catalog/);
    expect(say('no_credential')).toMatch(/no usable credential/);
    expect(say('base_url_undetermined')).toMatch(/no resolvable endpoint/);
    expect(say('legacy_shaped_node')).toMatch(/retired configuration shape/);
    expect(say('self_loop')).toMatch(/points back at this gateway/);
    expect(say('invalid_upstream_url')).toMatch(/invalid upstream URL/);
    expect(say('model_not_routable')).toMatch(/cannot route it/);
    for (const line of [
      say('operator_disabled'),
      say('model_disabled'),
      say('no_credential'),
      say('base_url_undetermined'),
      say('legacy_shaped_node'),
      say('self_loop'),
      say('invalid_upstream_url'),
      say('model_not_routable'),
    ]) {
      expect(line).toContain("'acme/sonnet'");
    }
  });
});
