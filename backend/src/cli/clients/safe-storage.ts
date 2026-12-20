/**
 * Electron `safeStorage` ciphertext, as VS Code / Grok Build store it in
 * `state.vscdb` under `secret://<id>`: `JSON.stringify(Buffer)` of the
 * Chromium OSCrypt blob. Reproduced so a client hook can write a key the
 * desktop app can decrypt. Platform schemes match Chromium:
 *
 * - Windows: `v10` + AES-256-GCM; the 32-byte key is DPAPI-protected in
 *   `Local State` → `os_crypt.encrypted_key`.
 * - macOS: `v10` + AES-128-CBC; master password from the login keychain
 *   (`"<App> Safe Storage"`).
 * - Linux: `v11` + keyring password, else `v10` + the `peanuts` basic-text
 *   backend.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const SALT = 'saltysalt';
const MAC_ITERATIONS = 1003;
const LINUX_ITERATIONS = 1;
const KEY_LEN = 16;
const IV = Buffer.alloc(16, 0x20);
const LINUX_BASIC_PASSWORD = 'peanuts';
const WIN_VERSION = 'v10';
const WIN_NONCE_LEN = 12;
const WIN_TAG_LEN = 16;
const WIN_KEY_LEN = 32;
const DPAPI_PREFIX = 'DPAPI';
const EMPTY_BUFFER_JSON = JSON.stringify({ type: 'Buffer', data: [] });

export interface SafeStorageOptions {
  /** Keychain / libsecret application name. Grok Build still ships as Cursor. */
  appName?: string;
  /** Absolute path to the Electron `Local State` file (Windows). */
  localStatePath?: string;
}

function deriveKey(masterPassword: string, iterations: number): Buffer {
  return crypto.pbkdf2Sync(masterPassword, SALT, iterations, KEY_LEN, 'sha1');
}

function aesEncrypt(plaintext: string, masterPassword: string, version: string, iterations: number): Buffer {
  const key = deriveKey(masterPassword, iterations);
  const cipher = crypto.createCipheriv('aes-128-cbc', key, IV);
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from(version, 'latin1'), body]);
}

function aesDecrypt(blob: Buffer, masterPassword: string, iterations: number): string {
  const key = deriveKey(masterPassword, iterations);
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, IV);
  return Buffer.concat([decipher.update(blob.subarray(3)), decipher.final()]).toString('utf8');
}

function runPowerShell(script: string): string {
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 8000,
  });
  if (result.status !== 0) return '';
  return (result.stdout || '').replace(/\r?\n/g, '').trim();
}

function windowsUnprotectBuffer(blob: Buffer): Buffer {
  const b64 = blob.toString('base64');
  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Security',
    `$bytes=[Convert]::FromBase64String('${b64}')`,
    '$dec=[System.Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Convert]::ToBase64String($dec)',
  ].join(';');
  const out = runPowerShell(script);
  return out ? Buffer.from(out, 'base64') : Buffer.alloc(0);
}

function loadWindowsOsCryptKey(localStatePath: string): Buffer {
  const raw = fs.readFileSync(localStatePath, 'utf8');
  const parsed = JSON.parse(raw) as { os_crypt?: { encrypted_key?: string } };
  const encKeyB64 = parsed?.os_crypt?.encrypted_key;
  if (!encKeyB64 || typeof encKeyB64 !== 'string') {
    throw new Error('Local State has no os_crypt.encrypted_key');
  }
  const encKey = Buffer.from(encKeyB64, 'base64');
  if (encKey.subarray(0, DPAPI_PREFIX.length).toString('latin1') !== DPAPI_PREFIX) {
    throw new Error('Local State OSCrypt key is not DPAPI-prefixed');
  }
  const key = windowsUnprotectBuffer(encKey.subarray(DPAPI_PREFIX.length));
  if (key.length !== WIN_KEY_LEN) {
    throw new Error(`DPAPI-unprotected OSCrypt key is ${key.length} bytes, expected ${WIN_KEY_LEN}`);
  }
  return key;
}

function windowsAesGcmEncrypt(plaintext: string, key32: Buffer): Buffer {
  const nonce = crypto.randomBytes(WIN_NONCE_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', key32, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from(WIN_VERSION, 'latin1'), nonce, ciphertext, cipher.getAuthTag()]);
}

function windowsAesGcmDecrypt(blob: Buffer, key32: Buffer): string {
  const nonce = blob.subarray(WIN_VERSION.length, WIN_VERSION.length + WIN_NONCE_LEN);
  const tag = blob.subarray(blob.length - WIN_TAG_LEN);
  const ciphertext = blob.subarray(WIN_VERSION.length + WIN_NONCE_LEN, blob.length - WIN_TAG_LEN);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key32, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function macReadMasterPassword(appName: string): string {
  const result = spawnSync('security', ['find-generic-password', '-s', `${appName} Safe Storage`, '-w'], {
    encoding: 'utf8',
    timeout: 8000,
  });
  if (result.status !== 0) return '';
  return (result.stdout || '').replace(/\n$/, '');
}

function linuxReadMasterPassword(appName: string): string {
  const application = appName.toLowerCase();
  const result = spawnSync(
    'secret-tool',
    ['lookup', 'xdg:schema', 'chrome_libsecret_os_crypt_password_v2', 'application', application],
    { encoding: 'utf8', timeout: 4000 },
  );
  if (result.status === 0 && (result.stdout || '').length > 0) {
    return result.stdout.replace(/\n$/, '');
  }
  const legacy = spawnSync('secret-tool', ['lookup', 'service', `${appName} Safe Storage`, 'account', appName], {
    encoding: 'utf8',
    timeout: 4000,
  });
  if (legacy.status === 0 && (legacy.stdout || '').length > 0) {
    return legacy.stdout.replace(/\n$/, '');
  }
  return '';
}

function macPassword(appName: string): string {
  const names = [appName, 'Cursor', 'Grok Build'];
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    const password = macReadMasterPassword(name);
    if (password) return password;
  }
  return '';
}

/** True when this process can mint a ciphertext the desktop app will decrypt. */
export function isSafeStorageAvailable(opts: SafeStorageOptions = {}): boolean {
  const platform = os.platform();
  try {
    if (platform === 'darwin') return macPassword(opts.appName ?? 'Cursor').length > 0;
    if (platform === 'win32') {
      if (!opts.localStatePath) return false;
      loadWindowsOsCryptKey(opts.localStatePath);
      return true;
    }
    return true;
  } catch {
    return false;
  }
}

/** Encrypt a secret into the JSON Buffer form stored in `state.vscdb`. */
export function encryptSafeStorage(plaintext: string, opts: SafeStorageOptions = {}): string {
  const appName = opts.appName ?? 'Cursor';
  const platform = os.platform();
  if (platform === 'darwin') {
    const password = macPassword(appName);
    if (!password) throw new Error(`Could not read ${appName} Safe Storage from the login keychain`);
    return JSON.stringify({ type: 'Buffer', data: [...aesEncrypt(plaintext, password, 'v10', MAC_ITERATIONS)] });
  }
  if (platform === 'win32') {
    if (!opts.localStatePath) throw new Error('Windows safeStorage needs the Local State path');
    const key32 = loadWindowsOsCryptKey(opts.localStatePath);
    return JSON.stringify({ type: 'Buffer', data: [...windowsAesGcmEncrypt(plaintext, key32)] });
  }
  const keyring = linuxReadMasterPassword(appName) || linuxReadMasterPassword('Cursor');
  const blob = keyring
    ? aesEncrypt(plaintext, keyring, 'v11', LINUX_ITERATIONS)
    : aesEncrypt(plaintext, LINUX_BASIC_PASSWORD, 'v10', LINUX_ITERATIONS);
  return JSON.stringify({ type: 'Buffer', data: [...blob] });
}

/** Decrypt a base64 `safeStorage` blob. Empty string means "no usable text". */
export function decryptSafeStorageBase64(stored: string, opts: SafeStorageOptions = {}): string {
  if (!stored) return '';
  try {
    const blob = Buffer.from(stored, 'base64');
    if (blob.length === 0) return '';
    return decryptSafeStorage(JSON.stringify({ type: 'Buffer', data: [...blob] }), opts);
  } catch {
    return '';
  }
}

/** Decrypt a stored secret cell. Empty string means "no usable key". */
export function decryptSafeStorage(stored: string, opts: SafeStorageOptions = {}): string {
  if (!stored || stored === EMPTY_BUFFER_JSON) return '';
  let blob: Buffer;
  try {
    const parsed = JSON.parse(stored) as { data?: unknown };
    if (!parsed || !Array.isArray(parsed.data)) return '';
    blob = Buffer.from(parsed.data as number[]);
  } catch {
    return '';
  }
  if (blob.length === 0) return '';
  try {
    const platform = os.platform();
    if (platform === 'win32') {
      if (!opts.localStatePath) return '';
      return windowsAesGcmDecrypt(blob, loadWindowsOsCryptKey(opts.localStatePath));
    }
    const version = blob.subarray(0, 3).toString('latin1');
    const appName = opts.appName ?? 'Cursor';
    if (platform === 'darwin') {
      const password = macPassword(appName);
      return password ? aesDecrypt(blob, password, MAC_ITERATIONS) : '';
    }
    if (version === 'v11') {
      const password = linuxReadMasterPassword(appName) || linuxReadMasterPassword('Cursor');
      return password ? aesDecrypt(blob, password, LINUX_ITERATIONS) : '';
    }
    return aesDecrypt(blob, LINUX_BASIC_PASSWORD, LINUX_ITERATIONS);
  } catch {
    return '';
  }
}
