/**
 * The profile fields and shared run controls, in the base form every Strata
 * layout starts from. A layout adapter narrows them to what ITS engine binary
 * actually reads (a shape engine may take no `--kv`, a family without a drafter
 * has no drafting choice), so the run form is the adapter's answer rather than
 * one global form with dead controls (ADR-0043, ADR-0045 §6).
 */
import type { EngineFieldOption, EngineFieldSpec, EngineRunControls } from '../../../backend/src/local/engine-runtime.js';
import { runSpec, runSpecAuto, runSpecHint, runSpecOff, strataMmproj, strataMmprojHint, strataKv, strataKvHint, strataParallel, strataParallelHint } from './locale.js';

/** The drafter choices the general front-end understands (`drafting.py` MODES). */
export const DRAFTING_OPTIONS: Record<'mtp' | 'dflash2' | 'off', EngineFieldOption> = {
  mtp: { value: 'mtp', label: 'MTP' },
  dflash2: { value: 'dflash2', label: 'DFlash2' },
  off: { value: 'off', label: 'off', labelKey: runSpecOff },
};

/**
 * The shared controls every Strata launch declines, because the generated
 * config owns them (`--expert-cache` placement, the pool, the KV type). The
 * shared KV-q8 boolean is one of them: the KV type comes from the profile's
 * own `kv` select, so declaring the shared switch would paint a dead control.
 * What a given layout DOES read is set by its adapter.
 */
export function controlsFor(opts: { spec: boolean; vision: boolean }): EngineRunControls {
  return {
    ngl: false,
    kv: false,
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
      label: runSpec,
      hint: runSpecHint,
      kind: 'select',
      runPageOwned: true,
      placeholderKey: runSpecAuto,
      options: opts.drafting.map((mode) => DRAFTING_OPTIONS[mode]),
    });
  }
  if (opts.vision) {
    fields.push({
      key: 'mmproj',
      label: strataMmproj,
      hint: strataMmprojHint,
      kind: 'text',
      mono: true,
      picker: 'file',
      runPageOwned: true,
    });
  }
  // The launch context is the run page's ladder, never a second row here: a
  // stored `maxContext` answers the `auto` pick (a previous launch or Tune
  // wrote it), and the picker itself is what the launch passes. Two controls
  // for one number is how the picker became a dead control before.
  if (opts.kv) {
    fields.push({
      key: 'kv',
      label: strataKv,
      hint: strataKvHint,
      kind: 'select',
      options: [
        { value: 'int8', label: 'int8' },
        { value: 'fp16', label: 'fp16' },
        { value: 'q4_0', label: 'q4_0' },
        { value: 'k8v4', label: 'k8v4' },
      ],
    });
  }
  fields.push({ key: 'parallel', label: strataParallel, hint: strataParallelHint, kind: 'number', min: 2, max: 8, step: 1, placeholder: '1' });
  return fields;
}
