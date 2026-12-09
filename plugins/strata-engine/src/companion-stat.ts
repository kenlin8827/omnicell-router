/**
 * Missing companion check — the registry's generic stat walk, reimplemented
 * locally (ADR-0049 §4: the engine cannot import the registry it registers
 * into). Keep byte-identical semantics with `engines.ts`'s spelling: one stat
 * per companion beside the binary's directory.
 */
import fs from 'node:fs';
import path from 'node:path';

export function missingCompanionBinaries(names: string[], binary: string | undefined): string[] {
  if (!names.length || !binary) return [];
  const dir = path.dirname(binary);
  return names
    .map((name) => (process.platform === 'win32' ? `${name}.exe` : name))
    .filter((file) => {
      try {
        return !fs.statSync(path.join(dir, file)).isFile();
      } catch {
        return true;
      }
    });
}
