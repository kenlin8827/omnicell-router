import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { caCertPath, ensureCa } from '../../src/ingress-proxy/ca.js';
import { listInstalledOcrCas } from '../../src/ingress-proxy/ca-inventory.js';

/**
 * Installed-root detection is a DIAGNOSTIC: it only earns its place if it can
 * never report a clean machine when it actually could not see. So these tests
 * pin the three honesty rules (an unreadable store is `unknown`, identity is a
 * fingerprint and not a CN, detection never mints the CA it reports on) and the
 * per-platform removal paths, with the platform tools replaced by fixtures.
 *
 * Isolation: `OCR_CA_DIR` is pinned into this file's own temp tree before
 * anything resolves the default CA root, so no probe can adopt or mint the
 * operator's machine-wide CA.
 */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-ca-inventory-'));
const pinnedEnv = { OCR_CA_DIR: process.env.OCR_CA_DIR };
process.env.OCR_CA_DIR = path.join(sandbox, 'pinned');

after(() => {
  if (pinnedEnv.OCR_CA_DIR === undefined) delete process.env.OCR_CA_DIR;
  else process.env.OCR_CA_DIR = pinnedEnv.OCR_CA_DIR;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const caDir = path.join(sandbox, 'ca');
const activeCa = ensureCa(caDir);
const activeSha1 = new crypto.X509Certificate(activeCa.caCertPem).fingerprint.replace(/:/g, '').toLowerCase();
const activePem = activeCa.caCertPem;

/** A second, unrelated root — the case that must NOT be reported. */
const foreignCa = ensureCa(path.join(sandbox, 'foreign'), 'Not An OCR CA');
const foreignPem = foreignCa.caCertPem;

/**
 * A THIRD root under the SAME CN: a rotated CA from an older install. It is the
 * removal case (an orphan), so it must outlive every "is the active root" rule.
 */
const staleCa = ensureCa(path.join(sandbox, 'stale'));
const stalePem = staleCa.caCertPem;
const staleSha1 = new crypto.X509Certificate(stalePem).fingerprint.replace(/:/g, '').toLowerCase();

const sha1Of = (pem: string): string =>
  new crypto.X509Certificate(pem).fingerprint.replace(/:/g, '').toLowerCase();

/**
 * One `certutil -store Root` block. The labels are deliberately MOJIBAKE: a
 * CJK Windows answers in GBK, and the bytes reach us un-decodable. The parser
 * therefore matches only `(sha1)` and `CN=`; if a future edit starts matching a
 * localized label, this fixture stops parsing and the test fails.
 */
function certutilBlock(index: number, sha1: string, dn: string): string {
  return [
    `================ 证书 ${index} ================`,
    '序列号: 01',
    `颁发者: ${dn}`,
    ' NotBefore: 2026/11/5 15:14',
    ' NotAfter: 2036/11/3 15:14',
    `使用者: ${dn}`,
    '签名与公钥匹配',
    '证书: 使用者与颁发者匹配',
    `证书哈希(sha1): ${sha1}`,
    '没有密钥提供程序信息',
    '',
  ].join('\r\n');
}

const FOREIGN_DN = 'CN=Not An OCR CA, OU=CA 00000000';

describe('installed OCR root detection — Windows', () => {
  it('parses a localized listing, marks the active root by fingerprint and skips foreign roots', async () => {
    const userRoot = [
      certutilBlock(0, activeSha1.toUpperCase(), 'OU=CA 75cef3e5, CN=OmniCellRouter Proxy CA'),
      certutilBlock(1, 'a293816b8b628d0db2b62d77cb8c366211b4c5a7', 'OU=CA 5c9433ba, CN=OmniCellRouter Forward Proxy CA'),
      certutilBlock(2, sha1Of(foreignPem), FOREIGN_DN),
    ].join('');
    const machineRoot = [
      certutilBlock(0, activeSha1, 'CN=OmniCellRouter Proxy CA'),
      certutilBlock(1, staleSha1, 'OU=CA stale001, CN=OmniCellRouter Proxy CA'),
    ].join('');

    const report = await listInstalledOcrCas({
      caDir,
      platform: 'win32',
      run: async (_cmd, args) => ({
        ok: true,
        stdout: args[0] === '-user' ? userRoot : machineRoot,
        stderr: '',
      }),
    });

    assert.equal(report.state, 'ok');
    assert.equal(report.certs.length, 4, `one row per store occurrence: ${JSON.stringify(report.certs)}`);
    assert.equal(report.activeThumbprintSha1, activeSha1);
    assert.equal(report.certs[0]?.isActive, true, 'the CA we sign with sorts first');

    const userActive = report.certs.find((c) => c.store === 'win-user-root' && c.isActive);
    assert.ok(userActive, `an active row in the user store: ${JSON.stringify(report.certs)}`);
    assert.equal(userActive.commonName, 'OmniCellRouter Proxy CA');
    assert.equal(userActive.thumbprintSha1, activeSha1, 'uppercase store output is normalized');
    // The live root is NEVER a removal target: deleting it breaks every client
    // that holds a certificate it issued.
    assert.equal(userActive.removeCommand, undefined, 'the live CA offers no removal path');
    assert.equal(userActive.removeHint, undefined);

    const orphan = report.certs.find((c) => c.store === 'win-user-root' && !c.isActive);
    assert.ok(orphan, `the rotated root is reported as an orphan: ${JSON.stringify(report.certs)}`);
    assert.equal(
      orphan.commonName,
      'OmniCellRouter Forward Proxy CA',
      'the pre-rename CN is an OCR root: a live install may still carry it',
    );
    assert.equal(orphan.removeCommand, `certutil -user -delstore Root ${orphan.thumbprintSha1}`);
    assert.equal(orphan.removeHint, undefined, 'a user-store delete needs no elevation');

    const machineActive = report.certs.find((c) => c.store === 'win-machine-root' && c.isActive);
    const machineOrphan = report.certs.find((c) => c.store === 'win-machine-root' && !c.isActive);
    assert.ok(machineActive && machineOrphan);
    assert.equal(machineActive.isActive, true, 'the same root in two stores is two rows');
    assert.equal(machineActive.removeCommand, undefined);
    assert.equal(
      machineOrphan.removeHint,
      'elevation',
      'the machine store needs an elevated shell, and the command omits -user',
    );
    assert.equal(machineOrphan.removeCommand, `certutil -delstore Root ${staleSha1}`);

    assert.ok(
      !report.certs.some((c) => c.commonName === 'Not An OCR CA'),
      'a foreign root is never reported',
    );
    assert.deepEqual(
      report.stores.map((s) => [s.store, s.status, s.matched]),
      [
        ['win-user-root', 'ok', 2],
        ['win-machine-root', 'ok', 2],
      ],
    );
  });

  it('an EMPTY store stays ok — an unmarked listing is not automatically a parse failure', async () => {
    const report = await listInstalledOcrCas({
      caDir,
      platform: 'win32',
      // `certutil` on a store with nothing in it prints its footer and no
      // `====` rule. There is no hash line to miss, so nothing was misread.
      run: async () => ({
        ok: true,
        stdout: 'Root Certificates\r\nCertUtil: -store command completed successfully.\r\n',
        stderr: '',
      }),
    });

    assert.equal(report.state, 'ok', 'the store WAS read; it simply holds nothing');
    assert.deepEqual(report.certs, []);
    assert.deepEqual(report.stores.map((s) => [s.status, s.matched]), [
      ['ok', 0],
      ['ok', 0],
    ]);
  });

  it('a listing whose shape changed is unknown, never an empty (clean-looking) result', async () => {
    const report = await listInstalledOcrCas({
      caDir,
      platform: 'win32',
      // The store DOES hold certificates (the `====` rules are there) but the
      // hash line no longer carries the `(sha1)` anchor we parse — a new
      // certutil, a new locale. Zero matches here is a parse failure, not an
      // empty store, and reporting it as clean is the false green this module
      // exists to remove.
      run: async () => ({
        ok: true,
        stdout:
          'Certificate Store: new shape\r\n' +
          '====\r\n' +
          'Cert Hash: deadbeef\r\n' +
          'Issuer: CN=OmniCellRouter Proxy CA\r\n' +
          'Subject: CN=OmniCellRouter Proxy CA\r\n' +
          '====\r\n' +
          'Cert Hash: feedface\r\n' +
          'Subject: CN=Other CA\r\n',
        stderr: '',
      }),
    });

    assert.equal(report.state, 'unknown', 'no store was actually read');
    assert.deepEqual(report.certs, []);
    assert.deepEqual(
      report.stores.map((s) => s.reason),
      ['unparsed', 'unparsed'],
    );
  });

  it('a missing certutil is unknown with a machine reason, not a failure of the pass', async () => {
    const report = await listInstalledOcrCas({
      caDir,
      platform: 'win32',
      run: async () => ({ ok: false, stdout: '', stderr: 'certutil: not found' }),
    });

    assert.equal(report.state, 'unknown');
    assert.deepEqual(
      report.stores.map((s) => [s.status, s.reason]),
      [
        ['unreadable', 'toolMissing'],
        ['unreadable', 'toolMissing'],
      ],
    );
  });

  it('an EMPTY store listing is a successful read with zero rows', async () => {
    const report = await listInstalledOcrCas({
      caDir,
      platform: 'win32',
      run: async () => ({ ok: true, stdout: '', stderr: '' }),
    });

    assert.equal(report.state, 'ok', 'an empty store is evidence, not a parse failure');
    assert.deepEqual(report.certs, []);
    assert.deepEqual(
      report.stores.map((s) => s.status),
      ['ok', 'ok'],
    );
  });
});

describe('installed OCR root detection — macOS', () => {
  it('reads PEM keychains and points each row at its own keychain command', async () => {
    const home = path.join(sandbox, 'mac');
    const login = path.join(home, 'Library', 'Keychains', 'login.keychain-db');
    const system = path.join(home, 'Library', 'Keychains', 'System.keychain');
    fs.mkdirSync(path.dirname(login), { recursive: true });
    fs.writeFileSync(login, '');
    fs.writeFileSync(system, '');

    // `security find-certificate -a -p <keychain>` returns every certificate in
    // the keychain as PEM: the login keychain holds the active root, a foreign
    // one and a rotated OCR root, the System one the active root plus the
    // rotated one, and Apple's own store is absent on a plain box.
    const report = await listInstalledOcrCas({
      caDir,
      platform: 'darwin',
      keychains: [
        { store: 'darwin-login', location: login },
        { store: 'darwin-system', location: system },
        { store: 'darwin-system-roots', location: path.join(home, 'absent.keychain') },
      ],
      run: async (_cmd, args) => {
        const pem = (args[3] ?? '').endsWith('login.keychain-db')
          ? activePem + foreignPem + stalePem
          : activePem + stalePem;
        return { ok: true, stdout: pem, stderr: '' };
      },
    });

    assert.equal(report.state, 'ok');
    assert.equal(report.certs.length, 4, `one row per keychain occurrence: ${JSON.stringify(report.certs)}`);
    const loginActive = report.certs.find((c) => c.store === 'darwin-login' && c.isActive);
    const systemActive = report.certs.find((c) => c.store === 'darwin-system' && c.isActive);
    const loginOrphan = report.certs.find((c) => c.store === 'darwin-login' && !c.isActive);
    const systemOrphan = report.certs.find((c) => c.store === 'darwin-system' && !c.isActive);
    assert.ok(loginActive && systemActive && loginOrphan && systemOrphan, JSON.stringify(report.certs));
    assert.ok(
      !report.certs.some((c) => c.commonName === 'Not An OCR CA'),
      'a foreign root in the same keychain is never reported',
    );
    // An installed root that IS the CA we sign with never offers a delete.
    assert.equal(loginActive.removeCommand, undefined, 'the live CA is not removable');
    assert.equal(systemActive.removeCommand, undefined, 'not even from the system keychain');
    // The path is shell-quoted when it carries characters outside the safe set
    // (a Windows temp home does), so assert on the shape, not on one spelling.
    assert.ok(
      loginOrphan.removeCommand?.startsWith(`security delete-certificate -Z ${staleSha1} `) &&
        loginOrphan.removeCommand.includes('login.keychain-db'),
      `login keychain command: ${loginOrphan.removeCommand}`,
    );
    assert.equal(loginOrphan.removeHint, undefined, 'the login keychain needs no sudo');
    assert.ok(
      systemOrphan.removeCommand?.startsWith(`sudo security delete-certificate -Z ${staleSha1} `) &&
        systemOrphan.removeCommand.includes('System.keychain'),
      `system keychain command: ${systemOrphan.removeCommand}`,
    );
    assert.equal(systemOrphan.removeHint, 'elevation');
    assert.deepEqual(
      report.stores.map((s) => [s.store, s.status]),
      [
        ['darwin-login', 'ok'],
        ['darwin-system', 'ok'],
        ['darwin-system-roots', 'skipped'],
      ],
    );
    assert.ok(
      !report.certs.some((c) => c.commonName === 'Not An OCR CA'),
      'a foreign root in the same keychain is never reported',
    );
  });
});

describe('installed OCR root detection — Linux', () => {
  it('reports an anchor file and its merged bundle as two occurrences with distinct removal paths', async () => {
    const anchorDir = path.join(sandbox, 'anchors');
    fs.mkdirSync(anchorDir, { recursive: true });
    const anchorFile = path.join(anchorDir, 'ocr-proxy-ca.crt');
    // The anchor holds a ROTATED root, which is the case an operator actually
    // cleans up: the active CA's own row is never removable.
    fs.writeFileSync(anchorFile, stalePem);
    const bundle = path.join(sandbox, 'ca-certificates.crt');
    fs.writeFileSync(bundle, `${stalePem}\n${activePem}\n${foreignPem}\n`);
    const missingDb = path.join(sandbox, 'nssdb');

    const report = await listInstalledOcrCas({
      caDir,
      platform: 'linux',
      linuxStores: { dirs: [anchorDir, path.join(sandbox, 'absent-dir')], bundles: [bundle], nssDbs: [missingDb] },
      // No `certutil` on a headless box is the normal case.
      run: async () => ({ ok: false, stdout: '', stderr: 'certutil: not found' }),
    });

    assert.equal(report.state, 'ok');
    const anchor = report.certs.find((c) => c.store === 'linux-anchor');
    // The bundle carries BOTH the rotated root and the live one, so the orphan
    // is the row whose removal path matters: the active row must offer none.
    const merged = report.certs.find((c) => c.store === 'linux-bundle' && !c.isActive);
    const mergedActive = report.certs.find((c) => c.store === 'linux-bundle' && c.isActive);
    assert.ok(anchor && merged && mergedActive, `every occurrence reported: ${JSON.stringify(report.certs)}`);
    assert.equal(anchor.thumbprintSha1, merged.thumbprintSha1, 'same certificate, two locations');
    assert.equal(mergedActive.removeCommand, undefined, 'the live root is not removable from a bundle');
    assert.equal(mergedActive.removeHint, undefined);
    assert.equal(anchor.location, anchorFile);
    assert.ok(anchor.removeCommand?.startsWith('sudo rm '), 'the anchor file is the removable artifact');
    assert.ok(anchor.removeCommand?.includes('update-ca-certificates'));
    assert.equal(merged.removeCommand, undefined, 'a merged bundle is regenerated, never edited');
    assert.equal(merged.removeHint, 'sourceAnchor');

    const statuses = report.stores.map((s) => [s.store, s.status]);
    assert.deepEqual(statuses, [
      ['linux-anchor', 'ok'],
      ['linux-anchor', 'skipped'],
      ['linux-bundle', 'ok'],
      ['linux-nss', 'skipped'],
    ]);
  });

  it('every store absent or unusable means the pass could not run', async () => {
    const report = await listInstalledOcrCas({
      caDir,
      platform: 'linux',
      linuxStores: {
        dirs: [path.join(sandbox, 'nope-1')],
        bundles: [path.join(sandbox, 'nope-2')],
        nssDbs: [path.join(sandbox, 'nope-3')],
      },
      run: async () => ({ ok: false, stdout: '', stderr: 'certutil: not found' }),
    });

    assert.equal(report.state, 'unknown');
    assert.deepEqual(report.certs, []);
  });
});

describe('installed OCR root detection — the CA on disk', () => {
  it('never mints the CA it reports on', async () => {
    const empty = path.join(sandbox, 'no-ca-yet');
    fs.mkdirSync(empty, { recursive: true });

    const report = await listInstalledOcrCas({
      caDir: empty,
      platform: 'win32',
      run: async () => ({
        ok: true,
        stdout: certutilBlock(0, 'a293816b8b628d0db2b62d77cb8c366211b4c5a7', 'CN=OmniCellRouter Proxy CA'),
        stderr: '',
      }),
    });

    assert.equal(report.activeThumbprintSha1, null, 'there is no CA to compare against');
    assert.equal(report.certs[0]?.isActive, false, 'without a CA on disk nothing can be the active root');
    assert.equal(
      fs.existsSync(caCertPath(empty)),
      false,
      'detection must not generate the artifact it is reporting on',
    );
  });
});

describe('installed OCR root detection — store shapes that hide an anchor', () => {
  it('finds an anchor in a VENDOR SUBDIRECTORY, not only at the top level', async () => {
    // `update-ca-certificates` walks recursively: vendors drop
    // `<anchor-dir>/<org>/<name>.crt`, so a flat readdir reports a clean store
    // while an OCR root sits one level down.
    const anchorDir = path.join(sandbox, 'nested-anchors');
    const vendorDir = path.join(anchorDir, 'omnicell');
    fs.mkdirSync(vendorDir, { recursive: true });
    const nested = path.join(vendorDir, 'ocr-proxy-ca.crt');
    fs.writeFileSync(nested, stalePem);

    const report = await listInstalledOcrCas({
      caDir,
      platform: 'linux',
      linuxStores: { dirs: [anchorDir], bundles: [], nssDbs: [] },
      run: async () => ({ ok: false, stdout: '', stderr: 'certutil: not found' }),
    });

    const row = report.certs.find((c) => c.store === 'linux-anchor');
    assert.ok(row, `the nested anchor is reported: ${JSON.stringify(report.certs)}`);
    assert.equal(row.location, nested, 'the row names the file that actually holds the root');
    assert.equal(row.thumbprintSha1, staleSha1);
    assert.ok(row.removeCommand?.startsWith('sudo rm '), 'the nested file is still the removable artifact');
    assert.equal(report.stores.find((s) => s.store === 'linux-anchor')?.matched, 1);
  });

  it('reports an oversized file as `tooLarge` instead of reading it', async () => {
    // The block cap only fires AFTER the whole file is in memory, so a size gate
    // has to run first — a truncated download can be gigabytes.
    const anchorDir = path.join(sandbox, 'huge-anchors');
    fs.mkdirSync(anchorDir, { recursive: true });
    const huge = path.join(anchorDir, 'huge.crt');
    fs.writeFileSync(huge, Buffer.alloc(9 * 1024 * 1024, 0x41));
    const good = path.join(anchorDir, 'ocr.crt');
    fs.writeFileSync(good, stalePem);

    const report = await listInstalledOcrCas({
      caDir,
      platform: 'linux',
      linuxStores: { dirs: [anchorDir], bundles: [], nssDbs: [] },
      run: async () => ({ ok: false, stdout: '', stderr: 'certutil: not found' }),
    });

    const oversized = report.stores.find((s) => s.location === huge);
    assert.deepEqual(
      oversized && [oversized.status, oversized.reason],
      ['unreadable', 'tooLarge'],
      `the skipped file is named: ${JSON.stringify(report.stores)}`,
    );
    assert.equal(
      report.certs.some((c) => c.location === good),
      true,
      'one oversized neighbour does not void the anchors next to it',
    );
    assert.equal(report.state, 'ok');
  });
});

describe('installed OCR root detection — an answer that is not the whole truth', () => {
  it('a tool that dies AFTER printing part of the listing is unreadable, rows kept', async () => {
    // `certutil` can list ten roots and then fail on an eleventh. The rows it
    // did print are real (an orphan we can see is actionable), but the store is
    // NOT `ok` — the root it never reached would be invisible.
    let call = 0;
    const report = await listInstalledOcrCas({
      caDir,
      platform: 'win32',
      run: async () => {
        call += 1;
        return call === 1
          ? { ok: false, stdout: certutilBlock(0, staleSha1, 'CN=OmniCellRouter Proxy CA'), stderr: 'CertUtil: -store failed: 0x80070005' }
          : { ok: true, stdout: '', stderr: '' };
      },
    });

    assert.equal(report.certs.length, 1, 'the row that WAS printed is reported');
    assert.equal(report.certs[0]?.thumbprintSha1, staleSha1);
    const user = report.stores.find((s) => s.store === 'win-user-root');
    assert.equal(user?.status, 'unreadable');
    assert.equal(user?.reason, 'notReadable');
    assert.equal(user?.matched, 1, 'matched counts what it did read, so nothing looks empty');
    assert.match(String(user?.detail), /0x80070005/, 'the tool carries its own error to the operator');
  });

  it('a block WITHOUT the (sha1) anchor makes the store unreadable', async () => {
    // `(sha1)` is the ASCII anchor that survives a CJK Windows' mojibake, so a
    // block without one is a listing whose shape changed under us: the store was
    // not read, and saying `ok: 1 root` would present a half-read store as whole.
    const drifted =
      certutilBlock(0, staleSha1, 'CN=OmniCellRouter Proxy CA') +
      '================ 证书 1 ================\r\n使用者: CN=OmniCellRouter Proxy CA\r\n';
    const report = await listInstalledOcrCas({
      caDir,
      platform: 'win32',
      run: async () => ({ ok: true, stdout: drifted, stderr: '' }),
    });

    const user = report.stores.find((s) => s.store === 'win-user-root');
    assert.equal(user?.status, 'unreadable');
    assert.equal(user?.reason, 'unparsed');
    assert.equal(user?.matched, 1, 'the block that DID parse is still reported');
  });

  it('a root whose subject carries NO CN is recognized by its OU marker', async () => {
    // Older OCR releases minted a subject we can only recognize as ours by that
    // per-key OU. Without it, the very roots this feature exists to clean up
    // would be invisible — but a CN we DID read still wins, so a certificate
    // minted here under a custom name is never reported.
    const mixed =
      certutilBlock(0, staleSha1, 'OU=CA deadbeef') +
      certutilBlock(1, activeSha1, 'CN=Not An OCR CA, OU=CA deadbeef');
    const report = await listInstalledOcrCas({
      caDir,
      platform: 'win32',
      run: async () => ({ ok: true, stdout: mixed, stderr: '' }),
    });

    const user = report.stores.find((s) => s.store === 'win-user-root');
    assert.equal(user?.status, 'ok');
    assert.equal(user?.matched, 1, 'only the CN-less one is ours; the custom CN is not');
    assert.equal(report.certs[0]?.thumbprintSha1, staleSha1);
    assert.equal(report.certs[0]?.commonName, '');
  });

  it('with no CA on disk NO row gets a delete command — nothing can be proven not-active', async () => {
    // The dangerous case: a fresh home, five inherited roots, and no identity to
    // compare against. A delete command per row could destroy the one root this
    // gateway is about to sign with.
    const empty = path.join(sandbox, 'no-ca-identity');
    fs.mkdirSync(empty, { recursive: true });

    const report = await listInstalledOcrCas({
      caDir: empty,
      platform: 'win32',
      run: async () => ({
        ok: true,
        stdout: certutilBlock(0, staleSha1, 'CN=OmniCellRouter Proxy CA'),
        stderr: '',
      }),
    });

    assert.equal(report.activeThumbprintSha1, null);
    assert.equal(report.certs.length, 2, 'both stores report the same root');
    for (const row of report.certs) {
      assert.equal(row.removeCommand, undefined, 'no command without an identity to compare against');
      assert.equal(row.removeHint, 'noIdentity', 'and the console says why');
    }
  });
});
