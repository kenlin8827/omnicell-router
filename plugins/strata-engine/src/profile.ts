/**
 * The operator-facing half of the Strata runtime: the run-form schema, the
 * setup pins and the declared summary the plan panel renders (ADR-0045 §8,
 * §10, §13).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { strataHost } from './host.js';
import { ramBudgetBytes, ramNeedFits, resourcePlan, resourceReserves } from './resources.js';
import type {
  EngineDeclaration,
  EngineFieldSpec,
  EngineProfileGroup,
  EngineProfileSpec,
  EngineProfileWhere,
  EngineRamResident,
  EngineRunControls,
  EngineSetupSpec,
} from '../../../backend/src/local/engine-runtime.js';
import { strataConfigPath } from './config.js';
import { strataProfileIntro, strataSectionAdvanced, strataSetupIntro, strataWorkspace, strataWorkspaceHint, strataDataRoot, strataDataRootHint, strataPython, strataPythonHint } from './locale.js';
import { profileFields } from './fields.js';
import {
  asProfile,
  catalogFamilyFor,
  isFile,
  normalizeStrataProfile,
  pythonCandidates,
  readPackExpertBytes,
  strataRuntimeDir,
} from './helpers.js';
import { adapterFor, layoutKindFor, resolveStrataLayout } from './registry.js';
import type { StrataLayout, StrataLayoutKind } from './types.js';

/** The base field list (the packed layout's). Per-family lists come from
 *  `fieldsFor` below, which asks the model's adapter. */
const BASE_FIELDS: EngineFieldSpec[] = profileFields({ drafting: ['mtp', 'dflash2', 'off'], kv: true, vision: true });

/** The run controls a model launches with, in the adapter table's words. */
export function acceptsFor(input: { modelPath: string; arch?: string }): EngineRunControls {
  const family = catalogFamilyFor(input.modelPath, input.arch);
  return adapterFor(layoutKindFor(family)).controls(family);
}

/**
 * The profile fields ONE model's launch reads. An engine that narrows them per
 * model answers here, and the plan response carries the answer, so the run form
 * cannot offer a control the launch ignores (ADR-0043's dead-control rule).
 */
export function fieldsFor(where: EngineProfileWhere): EngineFieldSpec[] {
  const family = where.modelPath ? catalogFamilyFor(where.modelPath, where.meta?.arch ?? undefined) : undefined;
  return adapterFor(layoutKindFor(family)).fields(family);
}

/**
 * What the engines-page card shows when nothing is pinned (ADR-0045 §13).
 * These are the gateway's own directories, whether or not the files are
 * there yet — an empty box that says "auto" hides the path the install uses.
 * Stored overrides are not consulted: the card shows those itself.
 */
function resolveSetupDiscovery(): Record<string, string> {
  const workspace = strataRuntimeDir();
  return {
    workspace,
    dataRoot: path.join(strataHost().ocrHome(), 'strata', 'data'),
    python: pythonCandidates(workspace).find(isFile) ?? pythonCandidates(workspace)[0],
  };
}

export const STRATA_SETUP: EngineSetupSpec = {
  intro: strataSetupIntro,
  fields: [
    { key: 'workspace', label: strataWorkspace, hint: strataWorkspaceHint, kind: 'text', mono: true, placeholder: 'auto', picker: 'directory' },
    { key: 'dataRoot', label: strataDataRoot, hint: strataDataRootHint, kind: 'text', mono: true, placeholder: 'auto', picker: 'directory' },
    { key: 'python', label: strataPython, hint: strataPythonHint, kind: 'text', mono: true, placeholder: 'auto', derived: true },
  ],
  resolve: () => resolveSetupDiscovery(),
  normalize: (raw) => {
    if (raw === undefined || raw === null) return { ok: true, setup: {} };
    if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'strata setup must be an object' };
    const src = raw as Record<string, unknown>;
    const setup: Record<string, string> = {};
    for (const key of ['workspace', 'dataRoot', 'python'] as const) {
      const value = typeof src[key] === 'string' ? (src[key] as string).trim() : '';
      if (value) setup[key] = value;
    }
    return { ok: true, setup };
  },
};

/**
 * The engine's own load model for the plan panel's estimate cards (ADR-0045:
 * the console renders the declaration; it never estimates an engine-owned
 * placement itself). The dense half rides the GPU at VRAM bandwidth; one
 * token pulls `expertsUsed / experts` of the expert mass through the pack
 * index — at RAM bandwidth when the arena fits, at the drive's when it does
 * not (the vendor's own assumed 1.5 GB/s, the figure its `prefill plan` line
 * quotes; a slow drive measures far below it and the panel says so).
 */
const DENSE_GB_PER_SEC = 250;
const EXPERT_STREAM_GB_PER_SEC = 50;
const EXPERT_DISK_GB_PER_SEC = 1.5;

/** Bytes a launch maps EAGERLY: the pack's dense half and its index. */
function eagerPackBytes(pack: string): number | undefined {
  const dense = path.join(pack, 'dense.bin');
  if (!isFile(dense)) return undefined;
  let total = fs.statSync(dense).size;
  const index = path.join(pack, 'index.txt');
  if (isFile(index)) total += fs.statSync(index).size;
  return total;
}

/** The estimate half of the declaration, from facts the caller resolved. */
function estimateStrataRun(
  layout: StrataLayout,
  where: EngineProfileWhere,
): Pick<EngineDeclaration, 'estTokPerSec' | 'firstLoadBytes' | 'ramResident'> {
  const eager = eagerPackBytes(layout.pack);
  if (eager == null) return {};
  const experts = where.meta?.experts ?? 0;
  const used = where.meta?.expertsUsed ?? 0;
  const total = where.sizeBytes ?? 0;
  // The pack states the arena it wants; without that header the expert mass is
  // the file minus what is mapped eagerly (an over-estimate — the GGUF also
  // carries the n-gram table — but it only ever errs toward warning).
  const resident = readPackExpertBytes(layout.pack) ?? (experts > 0 && used > 0 && total > eager ? total - eager : undefined);
  if (experts <= 0 || used <= 0) return { firstLoadBytes: eager };
  const expertMass = resident ?? Math.max(0, total - eager);
  if (expertMass <= 0) return { firstLoadBytes: eager };
  const fits = resident == null ? undefined : residentFit(resident, where);
  const expertBytesPerToken = expertMass * Math.min(1, used / experts);
  const secondsPerToken =
    eager / 1e9 / DENSE_GB_PER_SEC +
    expertBytesPerToken / 1e9 / (fits?.fits === false ? EXPERT_DISK_GB_PER_SEC : EXPERT_STREAM_GB_PER_SEC);
  return {
    estTokPerSec: Math.max(1, Math.round(1 / Math.max(1e-6, secondsPerToken))),
    firstLoadBytes: eager,
    ...(fits ? { ramResident: fits } : {}),
  };
}

/**
 * Whether this machine can hold the pack's resident set, and what the launch
 * can spend on it. Budgeted exactly as the launch budgets it: what is FREE now
 * (a browser holding half of RAM leaves the arena nowhere to land, whatever the
 * machine's total says), minus the figure "leave room" writes.
 */
function residentFit(residentBytes: number, where: EngineProfileWhere): EngineRamResident {
  const ramBytes = where.ramBytes ?? os.totalmem();
  const availableBytes = ramBudgetBytes(ramBytes, where.ramAvailableBytes ?? os.freemem());
  const keep = resourcePlan({
    headroom: where.headroom !== false,
    ...(where.vramMb != null ? { vramMb: where.vramMb } : {}),
    ramBytes,
    ramAvailableBytes: availableBytes,
    ramNeedBytes: residentBytes,
  }).ramKeepGib;
  const spendable = availableBytes - (keep ?? 0) * 1_073_741_824;
  return {
    bytes: residentBytes,
    availableBytes: Math.max(0, spendable),
    fits: ramNeedFits(spendable, residentBytes),
  };
}

/** The groups one model's launch reads; empty = the launch needs no form. */
function groupsFor(fields: EngineFieldSpec[]): EngineProfileGroup[] {
  return fields.length > 0 ? [{ id: 'advanced', label: strataSectionAdvanced, fields }] : [];
}

export const STRATA_PROFILE: EngineProfileSpec = {
  intro: strataProfileIntro,
  // No core group: there is nothing to fill in. The rows below are OVERRIDES
  // for a workspace the layout cannot infer, and an empty record is normal.
  groups: groupsFor(BASE_FIELDS),
  normalize: (raw) => normalizeStrataProfile(raw),
  fieldsFor: (where) => groupsFor(fieldsFor(where)),
  paths: (raw, modelPath) => {
    const resolved = resolveStrataLayout({ modelPath, profile: raw });
    if (!resolved.ok) return [];
    const { layout } = resolved;
    return [
      layout.workspace,
      layout.entry,
      layout.python,
      layout.pack,
      ...(layout.ready ? [layout.ready.dense, layout.ready.ple, ...(layout.ready.embd ? [layout.ready.embd] : [])] : []),
      ...(layout.shapeRoles
        ? [
            layout.shapeRoles.pack,
            ...(layout.shapeRoles.ple ? [layout.shapeRoles.ple] : []),
            ...(layout.shapeRoles.dense ? [layout.shapeRoles.dense] : []),
            ...(layout.shapeRoles.embd ? [layout.shapeRoles.embd] : []),
          ]
        : []),
      ...(layout.engineExe ? [layout.engineExe] : []),
      ...(layout.tokenizer ? [layout.tokenizer] : []),
      ...(layout.mtp ? [layout.mtp] : []),
      ...(layout.expertProfile ? [layout.expertProfile] : []),
      ...(layout.mmproj ? [layout.mmproj] : []),
    ];
  },
  describe: (raw, ctx, _kvCacheQ8, where) => {
    if (!where?.modelPath) return { argv: [], features: [] };
    const resolved = resolveStrataLayout({ modelPath: where.modelPath, profile: raw, ...(where.binary ? { binary: where.binary } : {}) });
    if (!resolved.ok) return { argv: [], features: [] };
    const { layout } = resolved;
    // ONE line: the process the gateway actually spawns. The engine argv
    // (--pack/--native/--max-context) lives INSIDE the generated config — the
    // operator never typed it and never will, so echoing it here would dress a
    // derived fact up as a knob (and duplicate what the config filename already
    // says: pack name + ctx). The curious open the JSON; the chips carry the
    // capability readout.
    const parallel = (asProfile(raw) ?? {}).parallel ?? 1;
    // The resource switch's numbers are a launch fact the operator should see
    // next to MTP/Vision — the plan panel is where a switch and its effect meet.
    const reserves = resourceReserves({ vramMb: where.vramMb });
    const reserve = where.headroom === false ? reserves.performance : reserves.work;
    const estimate = estimateStrataRun(layout, where);
    return {
      argv: [`--engine strata --config ${strataConfigPath(layout, ctx)}`],
      features: [
        { label: 'MTP', on: !!layout.mtp },
        { label: 'PLE', on: true },
        // A shape engine reads the projector itself (`--vision <file>`); only
        // the general program needs the sibling encoder beside the engine.
        { label: 'Vision', on: !!layout.mmproj && !!(layout.visionExe || layout.visionInEngine) },
        { label: `VRAM −${reserve} MiB`, on: true },
        // The arena the pack declares, and whether THIS machine holds it. Off
        // is the difference between experts in RAM and experts off the drive —
        // the one fact that decides whether a long prompt takes seconds or
        // minutes, so it sits beside the capability chips before the launch.
        ...(estimate.ramResident
          ? [{ label: `RAM ${(estimate.ramResident.bytes / 1_073_741_824).toFixed(1)} GiB`, on: estimate.ramResident.fits }]
          : []),
        // One-at-a-time is the default and says nothing; a batch the operator
        // asked for is a fact worth seeing next to MTP/Vision.
        ...(parallel >= 2 ? [{ label: `Parallel ×${parallel}`, on: true }] : []),
      ],
      // The projector the launch will actually pair with: the run form echoes
      // it so a blank override reads as "follows the model", never as an empty
      // pick. Absent when the layout resolved no projector (or vision is off).
      ...(layout.mmproj ? { resolved: { mmproj: layout.mmproj } } : {}),
      ...estimate,
    };
  },
  // The HTTP surface answers as the pack's name — the same string the generated
  // config's `model_name` carries, so a client and the console never disagree.
  servedName: (raw, where) => {
    if (!where?.modelPath) return undefined;
    const resolved = resolveStrataLayout({ modelPath: where.modelPath, profile: raw, ...(where.binary ? { binary: where.binary } : {}) });
    return resolved.ok ? resolved.layout.modelName : undefined;
  },
};

/** The kind a stored model launches through, for callers that already resolved
 *  the family (the runtime's `spawnPlan`). */
export function layoutKindForModel(modelPath: string, arch?: string): StrataLayoutKind {
  return layoutKindFor(catalogFamilyFor(modelPath, arch));
}
