import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { EngineAsset, EngineAssetResult } from '../engine-runtime.js';
import { installedEnginesFor } from '../engines.js';
import { localProxyEnv } from '../transport.js';
import { basaltRuntimeDir, basaltVenvDir, basaltVenvPython, isFile } from './helpers.js';

const ASSET_ID = 'python';
const PYTHON_MAJOR = 3;
const PYTHON_MINOR = 12;

/**
 * The Python front-end asset. Basalt's release archive carries `serve/` and
 * `requirements.txt` but no interpreter or site-packages, and the engine is
 * launched as `python -m serve.server` — so a venv is a real installation
 * artefact, not an unpacked archive. It lives beside the engine installs
 * (`<ocrHome>/basalt/runtime/.venv`) because one venv serves every build.
 */
export function basaltAssets(): EngineAsset[] {
  if (installedEnginesFor('basalt').length === 0) return [];
  const python = basaltVenvPython(basaltVenvDir());
  const asset: EngineAsset = {
    id: ASSET_ID,
    kind: 'front-end',
    label: 'localModels.assetPythonEnv',
    name: '.venv',
    offered: { version: `${PYTHON_MAJOR}.${PYTHON_MINOR}` },
    ...(python
      ? {
        installed: {
          version: `${PYTHON_MAJOR}.${PYTHON_MINOR}`,
          installDir: basaltRuntimeDir(),
          installedAt: statMtime(python),
          managed: true,
        },
      }
      : {}),
  };
  return [asset];
}

/** Install the venv and its requirements into the Basalt runtime directory. */
export async function installBasaltAsset(
  assetId: string,
  opts: { signal?: AbortSignal; onEvent?: (event: import('../install.js').InstallEvent) => void },
): Promise<EngineAssetResult> {
  if (assetId !== ASSET_ID) return { ok: false, code: 'unknown-asset', error: `Basalt has no asset named ${assetId}` };
  const installs = installedEnginesFor('basalt').sort((a, b) => (b.installedAt ?? 0) - (a.installedAt ?? 0));
  const installDir = installs[0]?.installDir;
  if (!installDir) {
    return { ok: false, code: 'engine-not-installed', error: 'install Basalt before its Python front-end' };
  }
  const requirements = path.join(installDir, 'requirements.txt');
  if (!isFile(requirements)) {
    return { ok: false, code: 'asset-unavailable', error: `${installDir} has no requirements.txt; reinstall the Basalt engine` };
  }

  opts.onEvent?.({ type: 'stage', stage: 'resolve' });
  const base = await findBasePython(opts.signal);
  if (!base) {
    return {
      ok: false,
      code: 'python-missing',
      error: `Basalt needs Python ${PYTHON_MAJOR}.${PYTHON_MINOR}+ on PATH (or set OCR_BASALT_PYTHON to its executable)`,
    };
  }

  const runtimeDir = basaltRuntimeDir();
  const venvDir = basaltVenvDir();
  try {
    fs.mkdirSync(runtimeDir, { recursive: true });
    // A half-created venv is worse than none: `python -m venv` refuses a
    // non-empty tree, so clear the directory this gateway owns first.
    fs.rmSync(venvDir, { recursive: true, force: true });
  } catch (err) {
    return { ok: false, code: 'asset-install-failed', error: `could not prepare ${runtimeDir}: ${errText(err)}` };
  }

  const created = await runCommand(base.cmd, [...base.args, '-m', 'venv', venvDir], { signal: opts.signal });
  if (!created.ok) {
    return { ok: false, code: 'asset-install-failed', error: `python -m venv failed: ${created.error}` };
  }
  const python = basaltVenvPython(venvDir);
  if (!python) {
    return { ok: false, code: 'asset-install-failed', error: `the venv at ${venvDir} has no interpreter` };
  }

  opts.onEvent?.({ type: 'stage', stage: 'download', asset: ASSET_ID, assetIndex: 0, assetTotal: 1 });
  const pip = await runCommand(python, [
    '-m',
    'pip',
    'install',
    '--disable-pip-version-check',
    '--no-input',
    '-r',
    requirements,
  ], { signal: opts.signal });
  if (!pip.ok) {
    return { ok: false, code: 'asset-install-failed', error: `pip install failed: ${pip.error}` };
  }
  opts.onEvent?.({ type: 'stage', stage: 'finalize' });
  return { ok: true, fetched: true };
}

/** Remove the venv only; the engine installs are a separate record. */
export async function removeBasaltAsset(assetId: string): Promise<EngineAssetResult> {
  if (assetId !== ASSET_ID) return { ok: false, code: 'unknown-asset', error: `Basalt has no asset named ${assetId}` };
  try {
    fs.rmSync(basaltRuntimeDir(), { recursive: true, force: true });
    return { ok: true, fetched: false };
  } catch (err) {
    return { ok: false, code: 'asset-remove-failed', error: errText(err) };
  }
}

interface PythonInterpreter {
  cmd: string;
  args: string[];
}

/**
 * Locate a Python that can build the venv. Discovery only — no package is
 * installed here, so a stale candidate answers honestly and the next one runs.
 */
async function findBasePython(signal?: AbortSignal): Promise<PythonInterpreter | null> {
  const pinned = process.env.OCR_BASALT_PYTHON?.trim() || process.env.BASALT_PYTHON?.trim();
  const candidates: PythonInterpreter[] = [];
  if (pinned) candidates.push({ cmd: pinned, args: [] });
  if (process.platform === 'win32') {
    candidates.push(
      { cmd: 'py', args: [`-${PYTHON_MAJOR}.${PYTHON_MINOR}`] },
      { cmd: 'py', args: [`-${PYTHON_MAJOR}`] },
      { cmd: 'python3.12', args: [] },
      { cmd: 'python3', args: [] },
      { cmd: 'python', args: [] },
    );
  } else {
    candidates.push(
      { cmd: `python${PYTHON_MAJOR}.${PYTHON_MINOR}`, args: [] },
      { cmd: 'python3', args: [] },
      { cmd: 'python', args: [] },
    );
  }
  for (const candidate of candidates) {
    if (signal?.aborted) return null;
    const version = await runCommand(candidate.cmd, [...candidate.args, '--version'], { signal, timeoutMs: 8_000 });
    if (!version.ok) continue;
    const match = /Python\s+(\d+)\.(\d+)/.exec(version.output);
    if (!match) continue;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    if (major === PYTHON_MAJOR && minor >= PYTHON_MINOR) return candidate;
  }
  return null;
}

function runCommand(
  cmd: string,
  args: string[],
  opts: { signal?: AbortSignal; timeoutMs?: number },
): Promise<{ ok: boolean; output: string; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let output = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: { ok: boolean; output: string; error?: string }): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const child = spawn(cmd, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...localProxyEnv(), PYTHONUNBUFFERED: '1', PYTHONUTF8: '1' },
    });
    const append = (chunk: Buffer): void => {
      output = `${output}${chunk.toString('utf8')}`.slice(-64 * 1024);
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    const onAbort = (): void => {
      try {
        child.kill();
      } catch {
        // The process may already be gone; the exit handler answers.
      }
      finish({ ok: false, output, error: 'cancelled' });
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.once('error', (err) => finish({ ok: false, output, error: err.message }));
    child.once('exit', (code) => {
      if (code === 0) finish({ ok: true, output });
      else finish({ ok: false, output, error: tail(output) || `exited with code ${code ?? 'unknown'}` });
    });
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // exit handler reports the timeout below
        }
        finish({ ok: false, output, error: `timed out after ${opts.timeoutMs} ms` });
      }, opts.timeoutMs);
    }
  });
}

function statMtime(filePath: string): number | undefined {
  try {
    return Math.round(fs.statSync(filePath).mtimeMs);
  } catch {
    return undefined;
  }
}

function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 2_000 ? trimmed.slice(-2_000) : trimmed;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : 'operation failed';
}
