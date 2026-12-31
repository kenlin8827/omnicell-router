/**
 * `credentialDisplayName` — the ONE resolver every surface that names a credential
 * must use.
 *
 * Motivation: the console had five independent render sites (Keys page, models
 * dialog, guardrails matrix, probe-failure text, quota page) that each composed
 * `label ?? mask ?? unnamed` themselves. When a new row kind appeared (the
 * machine-login marker) only the sites that were remembered got updated, so the same
 * row read "unnamed" on four surfaces and its real name on one. These tests pin the
 * resolution order so a future row kind has a single place to teach.
 */
import { describe, expect, it } from 'vitest';
import { credentialDisplayName, credentialFallbackName } from './credential-name';

const labels = { unnamed: 'unnamed', machineLogin: "This machine's login" };

describe('credentialDisplayName', () => {
  it('prefers the operator label', () => {
    expect(credentialDisplayName({ label: 'work account' }, labels)).toBe('work account');
  });

  it('trims the label, and treats a blank one as absent', () => {
    expect(credentialDisplayName({ label: '  work  ' }, labels)).toBe('work');
    expect(credentialDisplayName({ label: '   ' }, labels)).toBe('unnamed');
    expect(credentialDisplayName({}, labels)).toBe('unnamed');
  });

  it('names the machine login even when no label exists', () => {
    // This is the case that used to render as "unnamed" wherever the surface had not
    // learned about the marker.
    expect(credentialDisplayName({ machineLogin: true }, labels)).toBe("This machine's login");
  });

  it('lets the machine-login name outrank a stale label', () => {
    // The console refuses to rename this row, so a label on it can only be residue
    // (an older build, a hand-edited file). The fixed name is the single authority.
    expect(credentialDisplayName({ machineLogin: true, label: 'renamed' }, labels)).toBe(
      "This machine's login",
    );
  });

  it('falls back to `unnamed` when the caller supplies no machine-login string', () => {
    // i18n-free callers (tests, non-React code) may not pass the machine label; the
    // resolver must still answer something instead of returning undefined.
    expect(credentialDisplayName({ machineLogin: true }, { unnamed: 'unnamed' })).toBe('unnamed');
  });

  it('accepts any fallback a surface needs (the quota page passes the masked key)', () => {
    expect(credentialDisplayName({}, { unnamed: 'sk-••••abcd' })).toBe('sk-••••abcd');
  });
});

describe('credentialFallbackName', () => {
  it('prefers the masked key, then the #prefix fingerprint, then the unnamed placeholder', () => {
    expect(credentialFallbackName({ maskedKey: 'sk-••••abcd', keyHashPrefix: 'abc123def456' }, 'unnamed')).toBe(
      'sk-••••abcd',
    );
    expect(credentialFallbackName({ keyHashPrefix: 'abc123def456' }, 'unnamed')).toBe('#abc123def456');
    expect(credentialFallbackName({}, 'unnamed')).toBe('unnamed');
  });
});
