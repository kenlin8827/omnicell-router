/**
 * The committed Strata table (`strata-index.ts`, ADR-0045).
 *
 * Browsing is a memory read, so the table's own integrity is the only thing
 * standing between the console and a wrong install: a missing SHA-256 installs
 * unverified bytes, an anchor outside the file list hands the engine a file the
 * download never fetched, and a download size that disagrees with its files
 * makes the disk check refuse a transfer that would have fit.
 */
import './sandbox-home.js';
import { describe, expect, test } from 'bun:test';
import { STRATA_INDEX } from '../src/strata-index.js';
import { strataCatalog } from '../src/index.js';

const HEX64 = /^[0-9a-f]{64}$/;
const REPO = /^[^/\s]+\/[^/\s]+$/;
const COMMIT = /^[0-9a-f]{40}$/;

describe('the static Strata table', () => {
  test('every published family from the vendor docs is present', () => {
    // The dedicated-pack families only: the generic GGUF routes (`gguf-pack` /
    // `gguf-inplace`) were retired to the PolyStrata engine, so their families
    // are deliberately absent — a Strata card means "download the engine's own
    // pack".
    const ids = new Set(STRATA_INDEX.families.map((family) => family.id));
    for (const id of [
      'nvfp4',
      'qwen4-35b-a3b',
      'hy4-flash',
      'inkling-2-mini',
      'ling-3.2-air',
    ]) {
      expect(ids.has(id)).toBe(true);
    }
    expect(ids.size).toBe(5);
  });

  test('family and model ids are unique', () => {
    const familyIds = STRATA_INDEX.families.map((family) => family.id);
    expect(new Set(familyIds).size).toBe(familyIds.length);
    for (const family of STRATA_INDEX.families) {
      const ids = family.models.map((model) => model.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  test('every model pins its repository, commit, files, sizes and digests', () => {
    for (const family of STRATA_INDEX.families) {
      expect(family.models.length).toBeGreaterThan(0);
      for (const model of family.models) {
        const where = `${family.id}/${model.id}`;
        expect(model.repo).toMatch(REPO);
        expect(model.revision ?? '').toMatch(COMMIT);
        expect(model.files.length).toBeGreaterThan(0);
        for (const file of model.files) {
          expect(file.path, where).not.toContain('..');
          expect(file.sha256, `${where}: ${file.path}`).toMatch(HEX64);
          expect(file.size, `${where}: ${file.path}`).toBeGreaterThan(0);
        }
        if (model.mmproj) {
          expect(model.mmproj.sha256, `${where}: mmproj`).toMatch(HEX64);
        }
        // The anchor is the launch argument, so it must be a file this install
        // actually fetches.
        expect(model.files.map((file) => file.path)).toContain(model.anchor);
        const files = model.files.reduce((sum, file) => sum + file.size, 0);
        expect(model.downloadBytes, where).toBe(files + (model.mmproj?.size ?? 0));
      }
    }
  });

  test('pack-style families declare the roles their launch reads', () => {
    for (const family of STRATA_INDEX.families) {
      if (family.layout.kind === 'ready-pack' || family.layout.kind === 'shape-pack') {
        const declared = new Set(family.layout.roles);
        for (const model of family.models) {
          for (const file of model.files) {
            if (!file.role) continue;
            expect(declared.has(file.role), `${family.id}/${model.id}: role ${file.role}`).toBe(true);
          }
        }
      }
      if (family.layout.kind === 'shape-pack') {
        expect(family.layout.component).toMatch(/^strata-/);
      }
    }
  });

  test('a family that drafts from a sidecar names the depth beside it', () => {
    // Drafting is a launch flag here, so the declaration has three parts that
    // must agree: the file is fetched (role `mtp`), the engine takes the flags,
    // and the depth is stated. Any one alone is a failed start, not a no-op.
    for (const family of STRATA_INDEX.families) {
      if (family.layout.kind !== 'shape-pack') continue;
      const flagless = !family.layout.flags?.mtp;
      const sided = family.models.some((model) => model.files.some((file) => file.role === 'mtp'));
      expect(sided && flagless, `${family.id}: an MTP sidecar with no --mtp flag`).toBe(false);
      if (sided) expect(family.layout.flags?.spec, `${family.id}: --mtp with no --spec`).toBeTruthy();
      if (sided) expect(family.layout.mtpSpec, `${family.id}: --spec with no depth`).toBeGreaterThan(1);
    }
  });

  test('a family that reads pictures itself declares the flag that carries the projector', () => {
    // A shape engine takes the projector as `--vision <file>` in its OWN argv
    // (its release ships no `strata-vision` helper). The adapter writes that
    // argument only from `flags.vision`, so a family with the role but no flag
    // would render a vision switch that leaves the launch text-only — the
    // exact dead control the run form is not allowed to offer.
    for (const family of STRATA_INDEX.families) {
      if (family.layout.kind !== 'shape-pack') continue;
      if (!family.layout.roles.includes('vision')) continue;
      expect(family.layout.flags?.vision, `${family.id}: a vision role with no --vision flag`).toBe('--vision');
    }
  });

  test('a family whose copy promises pictures ships the projector', () => {
    // The console derives a `vision` badge from the artefacts, but the copy is
    // what sells it: a family whose `about` says it reads pictures must carry a
    // projector in some size's download set (a pinned `mmproj`, or the family's
    // `vision` role file). Both directions were real bugs — Q4-lite's rows
    // listed no `Qwen4-35B-A3B-Vision.strata`, and Ling declared the role while
    // its row listed no file — so this stays a test, not a comment.
    const PROMISE = /reads? pictures|images kept|multimodal/i;
    for (const family of STRATA_INDEX.families) {
      if (!PROMISE.test(family.about)) continue;
      const carries = family.models.some((model) =>
        model.mmproj != null || model.files.some((file) => file.role === 'vision'));
      expect(carries, `${family.id}: the copy promises pictures, the download set has no projector`).toBe(true);
    }
  });

  test('the engine answers the table itself, with no network read', () => {
    expect(strataCatalog()).toBe(STRATA_INDEX);
  });
});
