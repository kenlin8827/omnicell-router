import fs from 'node:fs';
import path from 'node:path';
import { basaltConfigDir, basaltConfigStem, basaltModelName, type BasaltProfile } from './helpers.js';

export interface BasaltConfigInput {
  modelPath: string;
  /** The registered name, served back as the model id. */
  servedName?: string;
  ctx: number;
  profile: BasaltProfile;
  host: string;
  port: number;
}

/** One model entry of `basalt_config.json` v2. */
export interface BasaltConfig {
  version: 2;
  models: Array<Record<string, unknown>>;
  engine: Record<string, unknown>;
  server: Record<string, unknown>;
}

export function buildBasaltConfig(input: BasaltConfigInput): BasaltConfig {
  const profile = input.profile;
  const entry: Record<string, unknown> = {
    model: path.resolve(input.modelPath),
    alias: input.servedName?.trim() || basaltModelName(input.modelPath),
    'max-context': input.ctx,
    kv: profile.kv ?? 'int8',
    vision: profile.vision ?? 'off',
  };
  if (profile.gpu) entry.gpu = profile.gpu;
  if (profile.gpuMode) entry['gpu-mode'] = profile.gpuMode;
  if (profile.maxRunning) entry['max-running'] = profile.maxRunning;
  return {
    version: 2,
    models: [entry],
    engine: { 'resident-experts': true },
    server: {
      host: input.host,
      port: input.port,
    },
  };
}

export function serializeBasaltConfig(config: BasaltConfig): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

/** `<configs>/<model>-ctx<ctx>.json` — one file per model + context. */
export function basaltConfigPath(modelName: string, ctx: number): string {
  return path.join(basaltConfigDir(), `${basaltConfigStem(modelName)}-ctx${ctx}.json`);
}

export function writeBasaltConfig(input: BasaltConfigInput): { ok: true; path: string } | { ok: false; error: string } {
  const configPath = basaltConfigPath(input.servedName?.trim() || basaltModelName(input.modelPath), input.ctx);
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, serializeBasaltConfig(buildBasaltConfig(input)), 'utf8');
    return { ok: true, path: configPath };
  } catch (err) {
    return { ok: false, error: `could not write the Basalt config: ${err instanceof Error ? err.message : 'write failed'}` };
  }
}
