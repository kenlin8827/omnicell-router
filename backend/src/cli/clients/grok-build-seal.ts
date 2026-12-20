/**
 * Decrypts the `{ sealed: "<base64>" }` form Grok Build's desktop engine writes
 * into `~/.grok/build-desktop/byok.json` (plaintext `molten-engine:{...}`).
 * The blob is Chromium OSCrypt: v10 AES-256-GCM with a DPAPI-protected key
 * from `Local State` on Windows, AES-128-CBC with a keychain/keyring password
 * on macOS/Linux. Read-only: the hook writes plaintext, which the engine
 * accepts and re-seals itself.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const SALT = 'saltysalt';
const MAC_ITERATIONS = 1003;
const LINUX_ITERATIONS = 1;
const KEY_LEN = 16;
const IV = Buffer.alloc(16, 0x20);
const LINUX_BASIC_PASSWORD = 'peanuts';
const WIN_NONCE_LEN = 12;
const WIN_TAG_LEN = 16;
const WIN_KEY_LEN = 32;
const DPAPI_PREFIX = 'DPAPI';

const windowsKeyCache = new Map<string, { mtimeMs: number; key: Buffer }>();

function runPowerShell(script: string): string {
  for (const command of ['powershell', 'pwsh']) {
    const result = spawnSync(command, ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 8000,
    });
    if (result.status === 0) return (result.stdout || '').replace(/\r?\n/g, '').trim();
  }
  return '';
}

function windowsOsCryptKey(localStatePath: string): Buffer {
  const { mtimeMs } = fs.statSync(localStatePath);
  const cached = windowsKeyCache.get(localStatePath);
  if (cached && cached.mtimeMs === mtimeMs) return cached.key;

  const parsed = JSON.parse(fs.readFileSync(localStatePath, 'utf8')) as { os_crypt?: { encrypted_key?: string } };
  const encKeyB64 = parsed?.os_crypt?.encrypted_key;
  if (typeof encKeyB64 !== 'string' || !encKeyB64) throw new Error('Local State has no os_crypt.encrypted_key');
  const encKey = Buffer.from(encKeyB64, 'base64');
  const dpapi = encKey.subarray(0, DPAPI_PREFIX.length).toString('latin1') === DPAPI_PREFIX ? encKey.subarray(DPAPI_PREFIX.length) : encKey;
  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Security',
    `$bytes=[Convert]::FromBase64String('${dpapi.toString('base64')}')`,
    '$dec=[System.Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Convert]::ToBase64String($dec)',
  ].join(';');
  const out = runPowerShell(script);
  const key = out ? Buffer.from(out, 'base64') : Buffer.alloc(0);
  if (key.length !== WIN_KEY_LEN) throw new Error(`DPAPI-unprotected key is ${key.length} bytes, expected ${WIN_KEY_LEN}`);
  windowsKeyCache.set(localStatePath, { mtimeMs, key });
  return key;
}

function aesCbcDecrypt(blob: Buffer, password: string, iterations: number): string {
  const key = crypto.pbkdf2Sync(password, SALT, iterations, KEY_LEN, 'sha1');
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, IV);
  return Buffer.concat([decipher.update(blob.subarray(3)), decipher.final()]).toString('utf8');
}

function aesCbcTry(blob: Buffer, iterations: number, passwords: string[]): string | null {
  for (const password of [...new Set(passwords.filter(Boolean))]) {
    try {
      return aesCbcDecrypt(blob, password, iterations);
    } catch {
      /* wrong key from a different profile/app name: try the next */
    }
  }
  return null;
}

function readPassword(cmd: string, args: string[]): string {
  const result = spawnSync(cmd, args, { encoding: 'utf8', timeout: 8000 });
  return result.status === 0 ? (result.stdout || '').replace(/\r?\n$/, '') : '';
}

function macPassword(appName: string): string[] {
  const found: string[] = [];
  for (const name of [...new Set([appName, 'Cursor', 'Grok Build', 'Molten Glass'])]) {
    const password = readPassword('security', ['find-generic-password', '-s', `${name} Safe Storage`, '-w']);
    if (password) found.push(password);
  }
  return found;
}

function linuxPassword(appName: string): string[] {
  const found: string[] = [];
  for (const name of [...new Set([appName, 'Grok Build', 'Cursor'])]) {
    const application = name.toLowerCase();
    for (const args of [
      ['lookup', 'xdg:schema', 'chrome_libsecret_os_crypt_password_v2', 'application', application],
      ['lookup', 'service', `${name} Safe Storage`, 'account', name],
    ]) {
      const password = readPassword('secret-tool', args);
      if (password) found.push(password);
    }
  }
  return found;
}

function windowsLocalStatePaths(opts: GrokSealedOptions): string[] {
  return [...new Set([opts.localStatePath, ...(opts.localStatePaths ?? [])].filter((p): p is string => !!p))];
}

export interface GrokSealedOptions {
  /** Keychain / libsecret application name. Grok Build still ships as Cursor. */
  appName?: string;
  /** Electron `Local State` path (Windows only). */
  localStatePath?: string;
  /** Additional candidate `Local State` paths, newest-name migrations included. */
  localStatePaths?: string[];
}

/** Open a base64 `safeStorage` blob; null when the platform or key cannot decrypt it. */
export function decryptByokSealed(sealedBase64: string, opts: GrokSealedOptions = {}): string | null {
  if (!sealedBase64) return null;
  try {
    const blob = Buffer.from(sealedBase64, 'base64');
    if (blob.length < 4) return null;
    if (process.platform === 'win32') {
      const paths = windowsLocalStatePaths(opts);
      if (paths.length === 0 || !/^v1[01]$/.test(blob.subarray(0, 3).toString('latin1'))) return null;
      const nonce = blob.subarray(3, 3 + WIN_NONCE_LEN);
      const tag = blob.subarray(blob.length - WIN_TAG_LEN);
      const ciphertext = blob.subarray(3 + WIN_NONCE_LEN, blob.length - WIN_TAG_LEN);
      for (const localStatePath of paths) {
        let key: Buffer;
        try {
          key = windowsOsCryptKey(localStatePath);
        } catch {
          continue;
        }
        try {
          const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
          decipher.setAuthTag(tag);
          return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
        } catch {
          /* a different profile's key: try the next Local State */
        }
      }
      return null;
    }
    const appName = opts.appName ?? 'Cursor';
    if (process.platform === 'darwin') {
      return aesCbcTry(blob, MAC_ITERATIONS, macPassword(appName));
    }
    if (/^v1[01]$/.test(blob.subarray(0, 3).toString('latin1'))) {
      const passwords = [...linuxPassword(appName), LINUX_BASIC_PASSWORD];
      return aesCbcTry(blob, LINUX_ITERATIONS, passwords);
    }
    return aesCbcTry(blob, LINUX_ITERATIONS, [LINUX_BASIC_PASSWORD]);
  } catch {
    return null;
  }
}
