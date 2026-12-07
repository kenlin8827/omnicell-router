/**
 * The profile fields and shared run controls, in the base form every Strata
 * layout starts from. A layout adapter narrows them to what ITS engine binary
 * actually reads (a shape engine may take no `--kv`, a family without a drafter
 * has no drafting choice), so the run form is the adapter's answer rather than
 * one global form with dead controls (ADR-0043, ADR-0045 §6).
 */
import { CTX_LADDER } from '../plan.js';
import type { EngineFieldOption, EngineFieldSpec, EngineRunControls } from '../engine-runtime.js';

/** The drafter choices the general front-end understands (`drafting.py` MODES). */
export const DRAFTING_OPTIONS: Record<'mtp' | 'dflash2' | 'off', EngineFieldOption> = {
  mtp: { value: 'mtp', label: 'MTP' },
  dflash2: { value: 'dflash2', label: 'DFlash2' },
  off: { value: 'off', label: 'off', labelKey: 'localModels.runSpecOff' },
};

/**
 * The shared controls every Strata launch declines, because the generated
 * config owns them (`--expert-cache` placement, the pool, the KV type). What a
 * given layout DOES read is set by its adapter.
 */
export function controlsFor(opts: { kv: boolean; spec: boolean; vision: boolean }): EngineRunControls {
  return {
    ngl: false,
    threads: false,
    flashAttn: false,
    kv: opts.kv,
    reasoning: false,
    spec: opts.spec,
    vision: opts.vision,
    resources: true,
  };
}

/**
 * The operator inputs one launch reads. `drafting` is the subset of the
 * vendor's drafter modes this family can honour, `kv` says whether its binary
 * takes `--kv <word>`; an empty drafting list drops the field entirely (no
 * control that changes nothing). `vision` decides the projector PATH row, and
 * only a layout that can load a file the operator picks (a `mmproj-*.gguf`)
 * passes true — a family whose projector is a pinned catalog role file passes
 * false, because the launch would ignore the value. The vision SWITCH is a
 * separate answer (`controlsFor`), so such a family still offers on/off.
 */
export function profileFields(opts: { drafting: Array<'mtp' | 'dflash2' | 'off'>; kv: boolean; vision: boolean }): EngineFieldSpec[] {
  const fields: EngineFieldSpec[] = [];
  if (opts.drafting.length > 0) {
    fields.push({
      key: 'drafting',
      label: 'localModels.runSpec',
      hint: 'localModels.runSpecHint',
      kind: 'select',
      runPageOwned: true,
      placeholderKey: 'localModels.runSpecAuto',
      options: opts.drafting.map((mode) => DRAFTING_OPTIONS[mode]),
    });
  }
  if (opts.vision) {
    fields.push({
      key: 'mmproj',
      label: 'localModels.strataMmproj',
      hint: 'localModels.strataMmprojHint',
      kind: 'text',
      mono: true,
      picker: 'file',
      runPageOwned: true,
    });
  }
  fields.push(
    {
      key: 'maxContext',
      label: 'localModels.strataMaxContext',
      hint: 'localModels.strataMaxContextHint',
      kind: 'select',
      placeholderKey: 'localModels.runSpecAuto',
      // The same ladder the run page's ctx picker shows — one source, one climb.
      options: CTX_LADDER.map((step) => ({ value: String(step), label: step >= 1024 ? `${Math.round(step / 1024)}K` : String(step) })),
    },
  );
  if (opts.kv) {
    fields.push({
      key: 'kv',
      label: 'localModels.strataKv',
      hint: 'localModels.strataKvHint',
      kind: 'select',
      options: [
        { value: 'int8', label: 'int8' },
        { value: 'fp16', label: 'fp16' },
        { value: 'q4_0', label: 'q4_0' },
        { value: 'k8v4', label: 'k8v4' },
      ],
    });
  }
  fields.push({ key: 'parallel', label: 'localModels.strataParallel', hint: 'localModels.strataParallelHint', kind: 'number', min: 2, max: 8, step: 1, placeholder: '1' });
  return fields;
}
