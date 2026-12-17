/**
 * Generic projector discovery for an engine that takes an operator-picked
 * `mmproj-*.gguf` (llama.cpp). The engine's own catalog pins are not this
 * module's business — an engine with a pinned `vision` role keeps its own
 * scan; Strata does.
 *
 * Scope is deliberately narrow: the companions recorded on the model's row
 * and the model's OWN folder. A projector is built for one encoder and one
 * hidden size; a `mmproj-*.gguf` that happens to sit under the same models
 * root is not evidence it can read this model. Offering another model's
 * projector ends in a load error at best. Cross-folder files reach this list
 * only when the operator downloaded them as this model's companion.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { EngineProjectorChoice } from './engine-runtime.js';

/** `mmproj-*.gguf` files in ONE folder. */
function projectorsIn(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => /^mmproj.*\.gguf$/i.test(name))
      .map((name) => path.resolve(dir, name));
  } catch {
    return [];
  }
}

export function discoverProjectorChoices(input: {
  /** Absolute path of the installed weights. */
  modelPath: string;
  /** Projector companions the model shipped with. */
  companions?: readonly string[];
}): EngineProjectorChoice[] {
  const out: EngineProjectorChoice[] = [];
  const seen = new Set<string>();
  const add = (filePath: string, source: EngineProjectorChoice['source']): void => {
    const abs = path.resolve(filePath);
    if (seen.has(abs)) return;
    seen.add(abs);
    out.push({ filePath: abs, source });
  };
  for (const companion of input.companions ?? []) add(companion, 'model');
  for (const file of projectorsIn(path.dirname(input.modelPath))) add(file, 'scan');
  return out;
}
