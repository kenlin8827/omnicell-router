import '../helpers/sandbox-home.js';
import { describe, it, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfigPath, loadConfig, saveConfig } from '../../src/config/index.js';
import {
  DEFAULT_FAILOVER_WINDOW_MS,
  DEFAULT_INPLACE_RETRY_BACKOFF_MS,
  DEFAULT_INPLACE_RETRY_MAX_ATTEMPTS,
  FAILOVER_WINDOW_MAX_MS,
  FAILOVER_WINDOW_MIN_MS,
  INPLACE_RETRY_BACKOFF_MAX_MS,
  INPLACE_RETRY_MAX_ATTEMPTS_MAX,
} from '../../src/config/defaults.js';
import type { RouterConfig } from '../../src/config/types.js';
import { currentYaml } from '../helpers/current-config.js';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-retry-window-'));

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

describe('resilience.retry — window, retry count and backoff bounds (schema v26)', () => {
  it('materialises the shipped defaults when the retry section is absent', () => {
    const c = load('client:\n  port: 3999\n');
    expect(c.retry?.inplace?.maxAttempts).toBe(DEFAULT_INPLACE_RETRY_MAX_ATTEMPTS);
    expect(c.retry?.inplace?.backoffMs).toBe(DEFAULT_INPLACE_RETRY_BACKOFF_MS);
    expect(c.retry?.failover?.windowMs).toBe(DEFAULT_FAILOVER_WINDOW_MS);
    expect(c.retry?.inplace?.maxAttempts).toBe(2);
    expect(c.retry?.inplace?.backoffMs).toBe(200);
    expect(c.retry?.failover?.windowMs).toBe(180000);
    expect('maxAttempts' in (c.retry?.failover ?? {})).toBe(false);
  });

  it('clamps out-of-range values into the shipped bounds', () => {
    const low = load(
      'resilience:\n  retry:\n    inplace:\n      maxAttempts: -4\n      backoffMs: -1\n    failover:\n      windowMs: 5\n'
    );
    expect(low.retry?.inplace?.maxAttempts).toBe(0);
    expect(low.retry?.inplace?.backoffMs).toBe(0);
    expect(low.retry?.failover?.windowMs).toBe(FAILOVER_WINDOW_MIN_MS);

    const high = load(
      'resilience:\n  retry:\n    inplace:\n      maxAttempts: 99\n      backoffMs: 999999\n    failover:\n      windowMs: 9999999\n'
    );
    expect(high.retry?.inplace?.maxAttempts).toBe(INPLACE_RETRY_MAX_ATTEMPTS_MAX);
    expect(high.retry?.inplace?.backoffMs).toBe(INPLACE_RETRY_BACKOFF_MAX_MS);
    expect(high.retry?.failover?.windowMs).toBe(FAILOVER_WINDOW_MAX_MS);
  });

  it('drops the retired failover.maxAttempts on load and on save', () => {
    const loaded = load(
      'resilience:\n  retry:\n    failover:\n      windowMs: 45000\n      maxAttempts: 7\n'
    );
    expect(loaded.retry?.failover?.windowMs).toBe(45000);
    expect('maxAttempts' in (loaded.retry?.failover ?? {})).toBe(false);

    const cfgFile = getConfigPath();
    fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
    fs.writeFileSync(cfgFile, currentYaml('client:\n  port: 3999\n'), 'utf8');
    const saved = saveConfig({
      retry: {
        enabled: true,
        inplace: { enabled: true, maxAttempts: 99, backoffMs: 999999 },
        failover: { enabled: false, windowMs: 45000, maxAttempts: 7 },
      },
    } as unknown as Partial<RouterConfig>);
    expect(saved.success).toBe(true);
    const raw = fs.readFileSync(cfgFile, 'utf8');
    expect(raw).not.toMatch(/maxAttempts:\s*7/);

    const reloaded = loadConfig(cfgFile);
    expect(reloaded.retry?.failover?.enabled).toBe(false);
    expect(reloaded.retry?.failover?.windowMs).toBe(45000);
    expect('maxAttempts' in (reloaded.retry?.failover ?? {})).toBe(false);
    expect(reloaded.retry?.inplace?.maxAttempts).toBe(INPLACE_RETRY_MAX_ATTEMPTS_MAX);
    expect(reloaded.retry?.inplace?.backoffMs).toBe(INPLACE_RETRY_BACKOFF_MAX_MS);
  });
});
