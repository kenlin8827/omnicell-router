/**
 * The strata-engine package left this repository. Suites that still cover it
 * load the package only when a checkout places it back under plugins/.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../plugins/strata-engine');

export function strataPluginAvailable(): boolean {
  return fs.existsSync(path.join(pluginRoot, 'test-boot.ts')) || fs.existsSync(path.join(pluginRoot, 'test-boot.js'));
}

export async function loadStrataTestBoot(): Promise<{
  installStrataForTests: () => void;
  uninstallStrataForTests: () => void;
} | null> {
  if (!strataPluginAvailable()) return null;
  return import('../../../plugins/strata-engine/test-boot.js');
}
