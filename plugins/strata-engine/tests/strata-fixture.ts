/**
 * A throwaway Strata layout for tests (ADR-0045 §13).
 *
 * The runtime reads the front-end and the data directory from the gateway
 * home (`<ocrHome>/engines/strata/runtime` and `<ocrHome>/engines/strata/data`), never from a
 * checkout beside the model file. A test that wants a launchable model plants
 * that layout under the sandbox `OCR_HOME`. The files are empty markers.
 *
 * The default model is a READY-MADE pack: a repository tree whose anchor (the
 * dense GGUF) sits beside `ple-fp8.gguf` and the engine's own `pack/` folder —
 * the layout the ready-pack adapter resolves. `withPack: false` leaves the
 * role files out: the fixture's "not installed yet" case. (The retired
 * `gguf-inplace` / `gguf-pack` routes have no fixture any more.)
 */
import fs from 'node:fs';
import path from 'node:path';
import { getOcrHomeDir } from '../../../backend/src/cli/paths.js';

export interface StrataFixture {
  /** `<ocrHome>/engines/strata`. Removing it drops the runtime, the data dir and generated configs. */
  root: string;
  /** `<ocrHome>/engines/strata/runtime` — `serve/` and the interpreter. */
  workspace: string;
  entry: string;
  python: string;
  /** `<ocrHome>/engines/strata/data`. */
  dataRoot: string;
  /** The ready pack's expert folder, `data/models/<modelDir>/pack`. */
  pack: string;
  /** `data/models/<modelDir>/<file>` — the registry path a launch reads. */
  modelPath: string;
  mtp: string;
  mmproj: string;
  expertProfile: string;
}

function touch(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
}

export function makeStrataWorkspace(options?: { modelDir?: string; fileName?: string; withPack?: boolean }): StrataFixture {
  const modelDir = options?.modelDir ?? 'abl-IQ2_XS';
  const fileName = options?.fileName ?? 'Swift-MoE-abliterated-IQ2_XS-00001-of-00002.gguf';
  const root = path.join(getOcrHomeDir(), 'engines', 'strata');
  const workspace = path.join(root, 'runtime');
  const dataRoot = path.join(root, 'data');
  // One layout per gateway home. A second call in the same process must not
  // inherit the previous pack set.
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(dataRoot, { recursive: true, force: true });
  const entry = path.join(workspace, 'serve', 'server.py');
  const python = process.platform === 'win32'
    ? path.join(workspace, '.venv', 'Scripts', 'python.exe')
    : path.join(workspace, '.venv', 'bin', 'python3');
  const repoRoot = path.join(dataRoot, 'models', modelDir);
  const pack = path.join(repoRoot, 'pack');
  const modelPath = path.join(repoRoot, fileName);
  const mtp = path.join(dataRoot, 'mtp', 'rt');
  const mmproj = path.join(dataRoot, 'models', 'mmproj-Swift-MoE-BF16.gguf');
  const expertProfile = path.join(workspace, 'data', 'expert-profile.bin');

  touch(entry);
  touch(python);
  touch(expertProfile);
  // The vendor's tools live here (`strata_tokenizer.py`, the MTP chain); the
  // directory exists even when a particular bundle ships none of them.
  fs.mkdirSync(path.join(workspace, 'tools'), { recursive: true });
  // The data root is recognised by having BOTH packs/ and models/ on disk
  // (`looksLikeDataRoot`); `packs/` is also where a shape family's tokenizer
  // build writes, so it exists even when this fixture ships a ready pack.
  fs.mkdirSync(path.join(dataRoot, 'packs'), { recursive: true });
  touch(modelPath);
  if (options?.withPack !== false) {
    touch(path.join(repoRoot, 'ple-fp8.gguf'));
    // index.txt anchors the pack folder (`readyRolePaths`), dense.bin is what
    // `looksLikePack` accepts as weights, and native_experts.txt is the
    // completion marker the packer publishes LAST.
    touch(path.join(pack, 'index.txt'));
    touch(path.join(pack, 'dense.bin'));
    touch(path.join(pack, 'native_experts.txt'));
    touch(path.join(pack, 'tokenizer', 'tokenizer.json'));
  }
  touch(mmproj);
  touch(path.join(mtp, 'experts.bin'));

  return { root, workspace, entry, python, dataRoot, pack, modelPath, mtp, mmproj, expertProfile };
}
