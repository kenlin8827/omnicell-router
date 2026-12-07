/**
 * Drafter pairing on the request path (ADR-0045).
 *
 * A drafter normally arrives AFTER its target, and the pairing used to refresh
 * only on import/download/Detect: until someone pressed Rescan, an Auto launch
 * silently drafted nothing. `refreshDraftMatchFor` repeats the scan for one
 * row — the plan refresh and every launch call it — and rewrites the registry
 * only when the pairing actually changed.
 */
import '../helpers/sandbox-home.js';
import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { draftCandidateFiles } from '../../src/local/draft-match.js';
import {
  draftsDir,
  importLocalModels,
  readInstalledModels,
  refreshDraftMatchFor,
} from '../../src/local/model-store.js';
import { buildGguf } from '../helpers/gguf-builder.js';

const scratchDirs: string[] = [];

function makeScratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-draft-refresh-'));
  scratchDirs.push(dir);
  return dir;
}

function writeTarget(dir: string): string {
  const target = path.join(dir, 'Qwen3-8B-Q4_K_M.gguf');
  fs.writeFileSync(target, buildGguf([
    { key: 'general.architecture', type: 'string', value: 'qwen3' },
    { key: 'general.name', type: 'string', value: 'Qwen3-8B' },
  ]));
  return target;
}

function writeDrafter(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buildGguf([{ key: 'general.architecture', type: 'string', value: 'qwen3' }]));
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
});

describe('refreshDraftMatchFor', () => {
  test('a drafter that arrives after the import is paired by the next refresh', () => {
    const dir = makeScratch();
    const target = writeTarget(dir);
    const imported = importLocalModels(target);
    expect(imported.errors).toEqual([]);
    const row = imported.imported[0];
    expect(row.draftMatch?.files['draft-eagle3']).toBeUndefined();

    // The head lands in the shared drafts folder after the import — the launch
    // path re-pairs instead of waiting for the operator to press Rescan.
    const late = path.join(draftsDir(), 'Qwen3-8B-eagle3-Q8_0.gguf');
    writeDrafter(late);

    const refreshed = refreshDraftMatchFor(row.id);
    expect(refreshed?.draftMatch?.files['draft-eagle3']).toBe(path.resolve(late));
    expect(refreshed?.draftMatch?.choices.llamacpp).toContain('draft-eagle3');
    // The candidate is a suggestion, never an install.
    const paths = Object.values(readInstalledModels()).map((entry) => entry.filePath);
    expect(paths).toContain(path.resolve(target));
    expect(paths).not.toContain(path.resolve(late));
  });

  test('an unchanged pairing is not rewritten', async () => {
    const dir = makeScratch();
    const target = writeTarget(dir);
    const row = importLocalModels(target).imported[0];
    const first = refreshDraftMatchFor(row.id);
    expect(first?.draftMatch).toBeDefined();
    const stamp = first!.draftMatch!.at;

    // A fresh `at` is minted on every scan, so the stored stamp surviving a
    // later refresh is the proof that the registry was left alone. The plan
    // route calls this on every control change; rewriting the file there would
    // be a write per keystroke.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const again = refreshDraftMatchFor(row.id);
    expect(again?.draftMatch?.at).toBe(stamp);
    expect(readInstalledModels()[row.id].draftMatch?.at).toBe(stamp);
  });

  test('an unknown model id answers null instead of writing', () => {
    expect(refreshDraftMatchFor('nope/missing.gguf')).toBeNull();
  });

  test('a draft choice this build cannot run is pruned on the refresh', () => {
    const dir = makeScratch();
    const target = writeTarget(dir);
    const row = importLocalModels(target).imported[0];
    // A retired spec type left on disk by an older build: `draft-dspine` is not
    // in this build's vocabulary, and a needs-model type without a file can
    // never launch. A re-scan reports the pairing; it must not keep a pick that
    // would fail at spawn (ADR-0045: only a PROVABLY unusable choice goes).
    const state = readInstalledModels();
    state[row.id].profiles = { llamacpp: { specType: 'draft-dspine', draftModel: '/gone/x.gguf' } };
    const stateFile = path.join(path.dirname(draftsDir()), 'installed.json');
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
    const refreshed = refreshDraftMatchFor(row.id);
    expect((refreshed?.profiles?.llamacpp as Record<string, unknown>).specType).toBeUndefined();
  });
});

describe('drafts folder candidates', () => {
  test('the shared drafts folder is read one level deep', () => {
    const dir = makeScratch();
    const target = writeTarget(dir);
    // A scratch folder (the real `draftsDir()` is proven by the refresh test
    // above, which pairs a file that lands there after the import).
    const drafts = path.join(dir, 'drafts');
    const flat = path.join(drafts, 'Qwen3-8B-eagle3.gguf');
    writeDrafter(flat);
    // Nested folders are not walked: one head file must not cost a stat of
    // every shard under the models tree.
    writeDrafter(path.join(drafts, 'nested', 'Qwen3-8B-dflash.gguf'));
    // A non-drafter name is not even opened.
    writeDrafter(path.join(drafts, 'Qwen3-8B-Q8_0.gguf'));

    const found = draftCandidateFiles(target, new Set(), { extraDirs: [drafts] });
    expect(found.map((file) => path.resolve(file.filePath))).toEqual([path.resolve(flat)]);
  });
});
