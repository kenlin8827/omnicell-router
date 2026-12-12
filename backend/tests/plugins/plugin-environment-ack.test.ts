import { afterEach, describe, expect, it } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import {
  acknowledgePluginEnvironment,
  clearPluginEnvironmentAcks,
  installPluginPackage,
  listPluginEnvironmentAcks,
  loadInstalledPlugins,
  pluginsRoot,
  refreshPluginEnvironment,
} from '../../src/plugins/host.js';
import { SUPPORTED_PLUGIN_API } from '../../src/plugins/manifest.js';

/**
 * The escape hatch a SOFT advisory needs (ADR-0042).
 *
 * An environment verdict is the PACKAGE's judgement, and a package can be wrong:
 * a client installed somewhere its path table does not look, a version string it
 * cannot parse, a region it never considered. Without a way to silence it, a
 * wrong verdict is a badge the operator can never clear by doing the right thing
 * — the misjudgment failure the whole mechanism exists to avoid.
 *
 * Three properties are pinned here, because each is invisible when broken:
 *  - acknowledging changes NO lifecycle state (the package stays loaded);
 *  - acknowledging is scoped to the installed VERSION, so an upgrade re-triggers it;
 *  - the report is still DELIVERED (flagged `acknowledged`), not dropped, so the
 *    panel can show what was ignored.
 */

const ID = 'env-ack';

function install(version: string, codes: string[] = ['cli_missing']): void {
  const reports = codes.map((code) => ({ code, status: 'missing' })).map((r) => JSON.stringify(r)).join(',');
  installPluginPackage(
    zipSync({
      'plugin.json': strToU8(
        JSON.stringify({ id: ID, name: ID, version, apiVersion: SUPPORTED_PLUGIN_API, type: 'model-service', wires: [ID] })
      ),
      'index.js': strToU8(
        [
          'export function createPlugin() {',
          '  return {',
          '    createProvider() { return {}; },',
          `    environment() { return Promise.resolve([${reports}]); },`,
          '  };',
          '}',
        ].join('\n')
      ),
    })
  );
}

function cleanup(): void {
  rmSync(join(pluginsRoot(), `${ID}.zip`), { force: true });
  rmSync(join(pluginsRoot(), 'unpacked', ID), { recursive: true, force: true });
  rmSync(join(pluginsRoot(), 'environment-ack.json'), { force: true });
}

afterEach(cleanup);

describe('environment advisory acknowledgement', () => {
  it('marking a code acknowledged keeps the report but the row stays loaded', async () => {
    install('1.0.0');
    const views = await loadInstalledPlugins();
    expect(views.find((v) => v.id === ID)?.loaded).toBe(true);

    const result = acknowledgePluginEnvironment(ID, ['cli_missing']);
    expect(result.acknowledged).toEqual(['cli_missing']);
    // The lifecycle is untouched — this is a badge decision, not a switch.
    expect(views.find((v) => v.id === ID)?.loaded).toBe(true);
    expect(views.find((v) => v.id === ID)?.disabled).toBeUndefined();
    expect(views.find((v) => v.id === ID)?.incompatible).toBeUndefined();
  });

  it('the acknowledged report is still delivered, flagged — not dropped', async () => {
    install('1.0.0');
    await loadInstalledPlugins();
    await refreshPluginEnvironment({ ids: [ID], fresh: true });
    acknowledgePluginEnvironment(ID, ['cli_missing']);
    const env = await refreshPluginEnvironment({ ids: [ID] });
    expect(env[ID].reports).toHaveLength(1);
    expect(env[ID].reports[0]).toMatchObject({ code: 'cli_missing', acknowledged: true });
  });

  it('an upgrade re-triggers the advisory; reinstalling the same version restores the dismissal', async () => {
    install('1.0.0');
    await loadInstalledPlugins();
    acknowledgePluginEnvironment(ID, ['cli_missing']);

    // Same version: still acknowledged.
    install('1.0.0');
    await loadInstalledPlugins();
    const same = await refreshPluginEnvironment({ ids: [ID], fresh: true });
    expect(same[ID].reports[0]?.acknowledged).toBe(true);

    // New version: the record described another build, so it no longer applies.
    install('1.1.0');
    await loadInstalledPlugins();
    const upgraded = await refreshPluginEnvironment({ ids: [ID], fresh: true });
    expect(upgraded[ID].reports[0]?.acknowledged).toBeUndefined();
  });

  it('clearing the record re-triggers every advisory for that package', async () => {
    install('1.0.0', ['cli_missing', 'auth_missing']);
    await loadInstalledPlugins();
    acknowledgePluginEnvironment(ID, ['cli_missing', 'auth_missing']);
    expect(listPluginEnvironmentAcks()[ID]?.codes).toEqual(['cli_missing', 'auth_missing']);

    clearPluginEnvironmentAcks(ID);
    expect(listPluginEnvironmentAcks()[ID]).toBeUndefined();
    const env = await refreshPluginEnvironment({ ids: [ID], fresh: true });
    expect(env[ID].reports.every((r) => !r.acknowledged)).toBe(true);
  });

  it('acknowledging an unknown plugin refuses instead of writing a dead record', () => {
    expect(() => acknowledgePluginEnvironment('does-not-exist', ['x'])).toThrow();
    expect(listPluginEnvironmentAcks()['does-not-exist']).toBeUndefined();
  });
});
