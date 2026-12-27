/**
 * Uninstalling the Wintun adapters earlier proxy clients left behind
 * (ADR-0018 Revision 12).
 *
 * A Wintun adapter is a PnP device, and removing one needs the administrator.
 * This gateway stays unprivileged (ADR-0065), so the removal is ONE elevated
 * Windows PowerShell — one consent for the whole set — running
 * `pnputil /remove-device` per device. Three rules keep it safe:
 *
 *  - Nothing is removed unless it was ticked, and the tick only NARROWS: the
 *    console sends interface names, the candidates come from a FRESH listing
 *    inside the call, and the two are intersected. An adapter that came up
 *    between the console's listing and the click is no candidate any more —
 *    never attempted, reported under `skipped` (only a disconnected, unrouted
 *    Wintun adapter is ever a candidate — `isRemovableWinTunAdapter`).
 *  - The only values that cross the consent are device instance ids, each
 *    checked against the strict Wintun spelling before it is put on a command
 *    line, and the script is one line of single quotes only so it survives as a
 *    single argument.
 *  - The result is read back from the machine, never from the exit code: the
 *    adapters are listed again afterwards and each candidate is reported by
 *    whether it is gone.
 */
import { ELEVATION_DEADLINE_MS, canRequestElevation, elevationOutcomeFor, runCapturedCommand, winArgumentList } from '../egress-proxy/core-elevation.js';
import { osCommandEnv } from '../utils/run-command.js';
import {
  gatewayHasTunPrivilege,
  isWinTunInstanceId,
  listAddressableTunAdapters,
  type AddressableTunAdapter,
  type TunAdapterCommand,
  type TunAdapterList,
} from './global-tun.js';

export type TunAdapterRemovalErrorCode =
  | 'unsupported-platform'
  | 'nothing-to-remove'
  | 'elevation-unavailable'
  | 'elevation-declined'
  | 'removal-failed';

export class TunAdapterRemovalError extends Error {
  readonly code: TunAdapterRemovalErrorCode;

  constructor(code: TunAdapterRemovalErrorCode, message: string) {
    super(message);
    this.name = 'TunAdapterRemovalError';
    this.code = code;
  }
}

export interface TunAdapterRemovalResult {
  /** Interface names that are gone from a listing taken after the removal. */
  removed: string[];
  /** Candidates still present afterwards. */
  failed: string[];
  /** Ticked names that were not candidates at the moment of the call —
   *  connected, carrying traffic or already gone. Never attempted. */
  skipped: string[];
}

/** No machine holds more TUN adapters than this, and no interface name is
 *  longer: the console's selection is bounded before it is looked up. */
const MAX_REMOVAL_DEVICES = 64;
const MAX_DEVICE_NAME_CHARS = 256;

/** The console's selection: interface names (`device` in its listing), no
 *  duplicates. `null` when the body is not a selection at all. A name that
 *  matches nothing is NOT malformed — it is simply reported as `skipped`. */
export function parseRemovalRequest(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_REMOVAL_DEVICES) return null;
  const names: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0 || item.length > MAX_DEVICE_NAME_CHARS) return null;
    if (!names.includes(item)) names.push(item);
  }
  return names;
}

export interface RemovalRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Mirrors the shared captured runner; the elevation classifier reads it to
   *  tell "the launcher is missing" from "the operator declined". */
  notFound: boolean;
}

export interface TunAdapterRemovalDeps {
  platform?: NodeJS.Platform;
  /** Whether this gateway already holds the administrator, so no consent is
   *  needed. Default: the TUN privilege probe. */
  elevated?: () => Promise<boolean>;
  /** A fresh listing. Default: the platform probe. */
  list?: () => Promise<TunAdapterList<AddressableTunAdapter>>;
  /** Whether this session can show the consent at all. Default: `canRequestElevation`. */
  canAsk?: () => boolean;
  /** Default: spawns the launcher and collects both streams. */
  run?: (command: TunAdapterCommand) => Promise<RemovalRunResult>;
}

/** The script the administrator runs: one `pnputil /remove-device` per id. One
 *  line and single quotes only — it rides as a single argument, and the ids are
 *  already validated. `pnputil` keeps going after a failure and the count is
 *  the exit code, but nothing here trusts it: the result is read back. */
export function winTunRemovalScript(instanceIds: readonly string[]): string {
  const ids = instanceIds.map((id) => `'${id}'`).join(',');
  return `$ErrorActionPreference = 'Continue'; $failed = 0; foreach ($id in @(${ids})) { pnputil.exe /remove-device $id *> $null; if ($LASTEXITCODE -ne 0) { $failed++ } }; exit $failed`;
}

function directRemovalCommand(instanceIds: readonly string[]): TunAdapterCommand {
  return {
    command: 'powershell',
    args: ['-NoProfile', '-NonInteractive', '-Command', winTunRemovalScript(instanceIds)],
    env: osCommandEnv(),
  };
}

/**
 * The launcher this (unprivileged) gateway runs: asks for the consent and
 * waits for the administrator to finish. On a refusal it prints the same
 * `ERR=…|NATIVE=…` line the core-elevation launcher does, so the one classifier
 * tells the operator's "no" from a session that cannot even ask.
 */
export function winElevatedRemovalCommand(instanceIds: readonly string[]): TunAdapterCommand {
  const argumentList = winArgumentList(['-NoProfile', '-NonInteractive', '-Command', winTunRemovalScript(instanceIds)]);
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    `  $p = Start-Process -FilePath 'powershell.exe' -ArgumentList ${argumentList} -Verb RunAs -WindowStyle Hidden -Wait -PassThru`,
    '  "EXIT=" + $p.ExitCode',
    '} catch {',
    '  $i = $_.Exception.InnerException',
    '  $hr = if ($i) { $i.HResult } else { $_.Exception.HResult }',
    '  $native = if ($i -and $i.NativeErrorCode) { $i.NativeErrorCode } else { 0 }',
    '  $type = if ($i) { $i.GetType().FullName } else { $_.Exception.GetType().FullName }',
    '  "ERR=" + $hr + "|NATIVE=" + $native + "|TYPE=" + $type + "|" + $_.Exception.Message',
    '  exit 1',
    '}',
  ].join('\n');
  return { command: 'powershell', args: ['-NoProfile', '-NonInteractive', '-Command', ps], env: osCommandEnv() };
}

/** The default launcher: the shared captured runner (core-elevation). */
function runRemovalCommand(command: TunAdapterCommand): Promise<RemovalRunResult> {
  return runCapturedCommand(command, ELEVATION_DEADLINE_MS);
}

/** The candidates of one listing: removable, and addressed by a well-formed id. */
export function removableCandidates(adapters: readonly AddressableTunAdapter[]): AddressableTunAdapter[] {
  return adapters.filter((adapter) => adapter.removable && !!adapter.instanceId && isWinTunInstanceId(adapter.instanceId));
}

let removalDepsOverride: TunAdapterRemovalDeps | null = null;

/** Tests only: answer the listing, the privilege and the launcher without
 *  touching a machine. */
export function setTunAdapterRemovalDepsForTests(deps: TunAdapterRemovalDeps | null): void {
  removalDepsOverride = deps;
}

/**
 * Uninstall the disconnected Wintun adapters the console ticked and report,
 * from a fresh listing, which ones are gone. `requested` holds interface names,
 * and it can only narrow: each is looked up in a candidate set recomputed at
 * the moment of the call, so a name that is no candidate now is reported under
 * `skipped` and nothing is asked or attempted for it.
 */
export async function removeDisconnectedWintunAdapters(requested: readonly string[]): Promise<TunAdapterRemovalResult> {
  const deps = removalDepsOverride ?? {};
  const platform = deps.platform ?? process.platform;
  // macOS `utun` and Linux tun devices exist only while a process holds them:
  // there is nothing left behind to remove anywhere else.
  if (platform !== 'win32') {
    throw new TunAdapterRemovalError('unsupported-platform', 'leftover Wintun adapters exist only on Windows');
  }
  const list = deps.list ?? listAddressableTunAdapters;
  const candidates = removableCandidates((await list()).adapters);
  const targets = candidates.filter((adapter) => requested.includes(adapter.device));
  const skipped = [...new Set(requested)].filter((name) => !targets.some((adapter) => adapter.device === name));
  if (targets.length === 0) {
    throw new TunAdapterRemovalError(
      'nothing-to-remove',
      skipped.length > 0 ? `not a disconnected Wintun adapter any more: ${skipped.join(', ')}` : 'no disconnected Wintun adapter is present',
    );
  }
  const instanceIds = [...new Set(targets.map((adapter) => adapter.instanceId as string))];
  const elevated = await (deps.elevated ?? gatewayHasTunPrivilege)();
  let command: TunAdapterCommand;
  if (elevated) {
    command = directRemovalCommand(instanceIds);
  } else {
    if (!(deps.canAsk ?? canRequestElevation)()) {
      throw new TunAdapterRemovalError('elevation-unavailable', 'this session cannot show the administrator prompt');
    }
    command = winElevatedRemovalCommand(instanceIds);
  }
  let run: RemovalRunResult;
  try {
    run = await (deps.run ?? runRemovalCommand)(command);
  } catch (err) {
    throw new TunAdapterRemovalError('elevation-unavailable', `could not start the removal launcher (${err instanceof Error ? err.message : String(err)})`);
  }
  if (!elevated) {
    const verdict = elevationOutcomeFor('win32', run);
    if (verdict.outcome === 'declined') throw new TunAdapterRemovalError('elevation-declined', verdict.detail);
    if (verdict.outcome === 'unavailable') throw new TunAdapterRemovalError('elevation-unavailable', verdict.detail);
  }
  const present = new Set((await list()).adapters.map((adapter) => adapter.instanceId).filter((id): id is string => !!id));
  const removed = targets.filter((adapter) => !present.has(adapter.instanceId as string)).map((adapter) => adapter.device);
  const failed = targets.filter((adapter) => present.has(adapter.instanceId as string)).map((adapter) => adapter.device);
  return { removed, failed, skipped };
}
