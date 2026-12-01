// The machine-login marker: a credential ROW whose value means "no auth payload".
// It is a real row (visible, disableable, deletable) — that is the whole point, and
// the surfaces that would mistake it for a secret must skip it.
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveDefaultPaths } from '../../src/opencode/credentials/paths.js';
import { OcrStore } from '../../src/opencode/credentials/ocr-store.js';
import { MACHINE_LOGIN_VALUE, isMachineLoginValue } from '../../src/opencode/credentials/types.js';

function sandbox(): { store: OcrStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-machine-'));
  const paths = resolveDefaultPaths({ XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir, HOME: dir } as never, dir);
  return { store: new OcrStore({ paths }), dir };
}

describe('machine-login marker', () => {
  it('is one exact value and nothing else', () => {
    expect(MACHINE_LOGIN_VALUE).toBe('ocr:machine');
    expect(isMachineLoginValue(MACHINE_LOGIN_VALUE)).toBe(true);
    expect(isMachineLoginValue(' ocr:machine ')).toBe(true); // trimmed like every stored value
    expect(isMachineLoginValue('ocr:other')).toBe(false);
    expect(isMachineLoginValue('')).toBe(false);
    expect(isMachineLoginValue(undefined)).toBe(false);
  });

  it('is the only non-secret the store accepts, and reads back labelled', async () => {
    const { store, dir } = sandbox();
    try {
      // An empty key stays refused — this is an exemption, not a relaxation.
      await expect(store.connectKey('p', '')).rejects.toThrow(/non-empty key/);

      const meta = await store.connectKey('p', MACHINE_LOGIN_VALUE);
      // Labelled, not masked: `ocr:••••hine` would invite "copy key" on a non-secret.
      expect(meta.machineLogin).toBe(true);
      expect(meta.maskedKey).toBeUndefined();
      expect(meta.routable).toBe(true);

      // A real key beside it keeps its mask and both are chain members.
      const real = await store.connectKey('p', 'QODERCN_real_token');
      expect(real.machineLogin).toBeUndefined();
      expect(real.maskedKey).toBeTruthy();
      expect(store.resolveKeyChain('p')).toHaveLength(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is a plain store row: the store itself does not police names', async () => {
    // Policy lives in the console route (which refuses a rename with
    // `fixed_credential_name`); the store is a dumb persistence layer and stays
    // generic. What matters here is that the row is a normal member: it can be
    // activated, carries a label if one somehow exists, and disappears on disconnect.
    const { store, dir } = sandbox();
    try {
      await store.connectKey('p', 'QODERCN_real_token');
      const meta = await store.connectKey('p', MACHINE_LOGIN_VALUE);

      await store.activate(meta.id);
      expect(store.resolveKey('p')?.key).toBe(MACHINE_LOGIN_VALUE);

      await store.disconnect(meta.id);
      expect(store.listCredentials('p').map((c) => c.machineLogin)).toEqual([undefined]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
