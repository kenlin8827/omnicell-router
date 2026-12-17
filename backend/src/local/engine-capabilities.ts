/**
 * What an INSTALLED engine build actually advertises (ADR-0045 §12).
 *
 * A static table can name every `--spec-type` this codebase has heard of; it
 * cannot say whether the binary on this disk was built with the flag. The run
 * console must offer only what the build answers, so the table is a fallback
 * for "no build installed", never the answer when one is.
 *
 * The probe is synchronous because the pairing scan that needs it is
 * synchronous (imports, downloads and Detect call it from sync paths). It is
 * cached per binary mtime/size, so a launch pays for one `--help` at most.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

interface ProbeCache {
  mtimeMs: number;
  size: number;
  types: string[] | null;
}

const probes = new Map<string, ProbeCache>();

/** `--spec-type` help line → the values the build accepts, minus `none`.
 *  `null` means the build printed no such line (older build / different flag). */
export function parseSpecTypeHelp(help: string): string[] | null {
  const match = /--spec-type\s+([^\s]+)/.exec(help);
  if (!match) return null;
  const values = match[1]
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0 && value !== 'none');
  return values.length > 0 ? [...new Set(values)] : null;
}

/** The values one binary advertises, cached until the file changes. */
export function specTypesForBinary(binary: string): string[] | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(binary);
  } catch {
    return null;
  }
  const cached = probes.get(binary);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.types;
  const result = spawnSync(binary, ['--help'], {
    cwd: path.dirname(binary),
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  const help = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const types = parseSpecTypeHelp(help);
  probes.set(binary, { mtimeMs: stat.mtimeMs, size: stat.size, types });
  return types;
}

/** Tests that swap the engine home or the binary. */
export function resetSpecTypeProbeCache(): void {
  probes.clear();
}
