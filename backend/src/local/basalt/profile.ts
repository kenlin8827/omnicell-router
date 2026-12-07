import type { EngineFieldSpec, EngineProfileSpec } from '../engine-runtime.js';
import { basaltConfigPath } from './config.js';
import { basaltModelName, asBasaltProfile, normalizeBasaltProfile } from './helpers.js';

const FIELDS: EngineFieldSpec[] = [
  {
    key: 'gpu',
    label: 'localModels.basaltGpu',
    hint: 'localModels.basaltGpuHint',
    kind: 'text',
    placeholder: '0',
  },
  {
    key: 'gpuMode',
    label: 'localModels.basaltGpuMode',
    hint: 'localModels.basaltGpuModeHint',
    kind: 'select',
    options: [
      { value: 'peer', label: 'peer' },
      { value: 'split', label: 'split' },
    ],
    placeholderKey: 'localModels.basaltEngineDefault',
  },
  {
    key: 'kv',
    label: 'localModels.basaltKv',
    hint: 'localModels.basaltKvHint',
    kind: 'select',
    options: [
      { value: 'int8', label: 'int8' },
      { value: 'fp16', label: 'fp16' },
      { value: 'nvfp4', label: 'nvfp4' },
      { value: 'q4_0', label: 'q4_0' },
      { value: 'k8v4', label: 'k8v4' },
      { value: 'k8v5', label: 'k8v5' },
      { value: 'fp8', label: 'fp8' },
    ],
    placeholderKey: 'localModels.basaltEngineDefault',
  },
  {
    key: 'maxRunning',
    label: 'localModels.basaltMaxRunning',
    hint: 'localModels.basaltMaxRunningHint',
    kind: 'number',
    min: 1,
    max: 64,
    step: 1,
    placeholderKey: 'localModels.basaltEngineDefault',
  },
  {
    key: 'vision',
    label: 'localModels.basaltVision',
    hint: 'localModels.basaltVisionHint',
    kind: 'select',
    options: [
      { value: 'off', label: 'off', labelKey: 'localModels.basaltVisionOff' },
      { value: 'dynamic', label: 'dynamic' },
      { value: 'cpu', label: 'cpu' },
    ],
    placeholderKey: 'localModels.basaltEngineDefault',
  },
];

export const BASALT_PROFILE: EngineProfileSpec = {
  intro: 'localModels.basaltProfileIntro',
  groups: [
    {
      id: 'core',
      label: 'localModels.basaltSectionCore',
      fields: FIELDS,
    },
  ],
  normalize: normalizeBasaltProfile,
  // A pack is self-contained: the launch reads no path beyond the weights.
  paths: () => [],
  describe: (profile, ctx, _kvCacheQ8, where) => {
    const p = asBasaltProfile(profile);
    const configPath = basaltConfigPath(where?.modelPath ? basaltModelName(where.modelPath) : 'model', ctx);
    const features: Array<{ label: string; on: boolean }> = [
      { label: `KV ${p.kv ?? 'int8'}`, on: true },
    ];
    if (p.maxRunning) features.push({ label: `Concurrent ${p.maxRunning}`, on: true });
    if (p.vision && p.vision !== 'off') features.push({ label: `Vision ${p.vision}`, on: true });
    return { argv: [`--config ${configPath}`], features };
  },
};
