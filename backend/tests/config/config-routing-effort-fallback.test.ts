import '../helpers/sandbox-home.js';
import { describe, it, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfigPath, loadConfig, saveConfig } from '../../src/config/index.js';
import type { RouterConfig } from '../../src/config/types.js';
import { currentYaml } from '../helpers/current-config.js';

/**
 * `routing.effortFallback` (schema v17, ADR-0011): the capability-matching
 * policy when a model does not declare the requested thinking level. The knob
 * exists only if the layout table carries a row for it — the disk↔runtime
 * expanders iterate ONLY whitelisted paths.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-effort-fallback-'));

afterAll(() => {
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(sandbox, { recursive: true, force: true });
      return;
    } catch {
      /* Windows busy temp — retry */
    }
  }
});

function load(yaml: string): RouterConfig {
  const p = path.join(sandbox, `cfg-${Math.random().toString(36).slice(2)}.yaml`);
  fs.writeFileSync(p, currentYaml(yaml), 'utf8');
  return loadConfig(p);
}

describe('routing.effortFallback — schema v17', () => {
  it('defaults to down when the key is absent', () => {
    const c = load('routing:\n  strategy: smart\n');
    expect(c.routing?.effortFallback ?? 'down').toBe('down');
  });

  it('honours the explicit policies and normalizes junk to down', () => {
    expect(load('routing:\n  effortFallback: up\n').routing?.effortFallback).toBe('up');
    expect(load('routing:\n  effortFallback: nearest\n').routing?.effortFallback).toBe('nearest');
    expect(load('routing:\n  effortFallback: sideways\n').routing?.effortFallback).toBe('down');
  });

  it('persists through saveConfig and reloads from disk', () => {
    const before = loadConfig().routing;
    saveConfig({ routing: { mode: 'smart', effortFallback: 'up' } });
    try {
      const c = loadConfig();
      expect(c.routing?.effortFallback).toBe('up');
    } finally {
      saveConfig({ routing: before });
    }
  });

  it('normalizes an out-of-ladder value at the write boundary', () => {
    const before = loadConfig().routing;
    saveConfig({ routing: { ...before, effortFallback: 'sideways' as never } });
    try {
      expect(loadConfig().routing?.effortFallback).toBe('down');
      expect(fs.readFileSync(getConfigPath(), 'utf8')).toContain('effortFallback: down');
    } finally {
      saveConfig({ routing: before });
    }
  });
});
