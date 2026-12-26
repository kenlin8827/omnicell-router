/**
 * Leak-safe Clash DNS defaults on disk (ADR-0022 + ADR-0016).
 *
 * A fresh install template ships `proxy.mihomo.dns`; a v19 file upgraded at
 * boot materialises the shipped DNS block; an operator's existing DNS block
 * survives the upgrade untouched. The runtime sanitiser remains the fallback
 * for hand-edited files that omit or corrupt the key.
 */
import '../helpers/sandbox-home.js';
import { beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { defaultConfigYaml, ensureDefaultConfigFile, getConfigPath, mergeProxyConfig, upgradeConfigFile } from '../../src/config/index.js';
import { SCHEMA_VERSION } from '../../src/config/schema.js';

const cfgPath = getConfigPath();
const DNS = {
  viaProxy: true,
  nameservers: ['https://1.1.1.1/dns-query', 'https://8.8.8.8/dns-query'],
};

function reset(): void {
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  for (const entry of fs.readdirSync(path.dirname(cfgPath))) {
    if (entry.startsWith('config.yaml')) fs.rmSync(path.join(path.dirname(cfgPath), entry), { force: true });
  }
}

function writeConfig(body: string): void {
  fs.writeFileSync(cfgPath, body, 'utf8');
}

function readDisk(): Record<string, any> {
  return parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, any>;
}

function dnsOnDisk(): unknown {
  return readDisk().upstream?.proxy?.mihomo?.dns;
}

beforeEach(reset);

describe('Clash DNS defaults are materialised on disk', () => {
  it('the default template carries the leak-safe DNS block', () => {
    const tpl = parse(defaultConfigYaml()) as Record<string, any>;
    expect(tpl.schemaVersion).toBe(SCHEMA_VERSION);
    expect(tpl.upstream.proxy.mihomo.dns).toEqual(DNS);
  });

  it('ensureDefaultConfigFile writes a file that already has the DNS block', () => {
    const { created } = ensureDefaultConfigFile();
    expect(created).toBe(true);
    expect(dnsOnDisk()).toEqual(DNS);
  });

  it('upgrades a v19 file by materialising DNS defaults', () => {
    writeConfig('schemaVersion: 19\nclient:\n  port: 4000\nupstream:\n  proxy:\n    enabled: true\n');
    const result = upgradeConfigFile();

    expect(result.migrated).toBe(true);
    expect(result.fromVersion).toBe(19);
    expect(readDisk().schemaVersion).toBe(SCHEMA_VERSION);
    expect(readDisk().upstream.proxy.enabled).toBe(true);
    expect(dnsOnDisk()).toEqual(DNS);
  });

  it('never overwrites an existing DNS block on upgrade', () => {
    writeConfig(
      `schemaVersion: 19\nclient:\n  port: 4000\nupstream:\n  proxy:\n    mihomo:\n      dns:\n        viaProxy: false\n        nameservers:\n          - 223.5.5.5\n`
    );

    upgradeConfigFile();

    expect(dnsOnDisk()).toEqual({ viaProxy: false, nameservers: ['223.5.5.5'] });
  });

  it('clears a previously stored directCountry when incoming dns sets it to empty string', () => {
    const merged = mergeProxyConfig(
      {
        mode: 'mihomo',
        mihomo: {
          dns: {
            viaProxy: true,
            nameservers: ['https://1.1.1.1/dns-query'],
            splitMode: 'rules',
            directCountry: 'CN',
          },
        },
      },
      {
        mihomo: {
          dns: {
            viaProxy: true,
            nameservers: ['https://1.1.1.1/dns-query'],
            splitMode: 'rules',
            directCountry: '',
          },
        },
      },
    );

    expect(merged.mihomo?.dns?.splitMode).toBe('rules');
    expect(merged.mihomo?.dns?.directCountry).toBeUndefined();
  });
});
