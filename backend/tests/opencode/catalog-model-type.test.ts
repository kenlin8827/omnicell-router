import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CATALOG_MODEL_TYPES,
  TEXT_MODEL_TYPES,
  isTextModelType,
  type CatalogModelType,
} from '../../src/opencode/catalog/types.js';
import { normalizeModelsDev } from '../../src/opencode/catalog/sources/models-dev.js';

/**
 * ADR-0035 §3d — a model's kind is models.dev's SINGLE-VALUE `type` enum, stored
 * under the SAME name the upstream uses (`type`), and NOT inferred from
 * `modalities.output` (an embedding or ASR row declares `output: ['text']`).
 * Only `chat` — or the field's documented default, an ABSENT value — is a text
 * model. Anything else, INCLUDING a value outside the enum, is excluded.
 */
describe('ADR-0035 §3d — catalog model `type` is an enum, and only chat is text', () => {
  it('the enum matches the models.dev schema verbatim', () => {
    // Copied from models.dev `ModelTypeV2Values`; a new upstream type must be
    // added here deliberately, never discovered by accident.
    assert.deepEqual([...CATALOG_MODEL_TYPES], [
      'chat', 'image', 'video', 'embedding', 'reranking', 'decision',
      'transcription', 'speech', 'realtime', 'extraction', 'audio',
    ]);
  });

  it('absent means chat (the documented default); chat is text', () => {
    assert.equal(isTextModelType(undefined), true);
    assert.equal(isTextModelType('chat'), true);
  });

  it('every non-chat type is excluded', () => {
    for (const t of CATALOG_MODEL_TYPES) {
      if (t === 'chat') continue;
      assert.equal(isTextModelType(t), false, `${t} must be excluded`);
    }
  });

  it('an UNKNOWN type is excluded, never silently admitted (drift guard)', () => {
    assert.equal(isTextModelType('hologram'), false);
    assert.equal(isTextModelType('image-v2'), false);
  });

  it('the normalizer stores models.dev `type` under `type`', () => {
    const [p] = normalizeModelsDev({
      prov: {
        name: 'P',
        models: {
          chatty: { reasoning: true },
          embed: { type: 'embedding' },
          talk: { type: 'speech' },
        },
      },
    });
    const byId = (id: string) => p.models.find((m) => m.id === id)!;
    assert.equal(byId('chatty').type, undefined);
    assert.equal(byId('embed').type, 'embedding');
    assert.equal(byId('talk').type, 'speech');
  });
});
