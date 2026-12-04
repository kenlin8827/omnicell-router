import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { zipSync } from 'fflate';

// Same guard as jetbrains-junie.test.ts: a backend-only checkout has no
// `plugins/jetbrains-gateway`, so the suite must not fail at import time.
const pluginDir = path.resolve(import.meta.dirname, '../../../plugins/jetbrains-gateway');
const mod = fs.existsSync(path.join(pluginDir, 'junie-streaming.ts'))
  ? await import('../../../plugins/jetbrains-gateway/junie-streaming.js')
  : null;

/**
 * The gate as it appears from 4171.7 on: `...; iconst_1; goto +4; iconst_0;
 * invokevirtual #..; ireturn` — the `?:` fallback whose LAST argument decides
 * the whole turn. The 4231.3 body around it, trimmed to the tail that matters,
 * is reproduced here so the fixture stays tiny and no vendor bytecode is
 * checked into the repo.
 */
const REAL_TAIL = Buffer.from(
  // iconst_1; goto +4; iconst_0; invokevirtual #694; ireturn
  '04a7000403b60262ac',
  'hex',
);

function u2(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
}
function u4(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}
function utf8(s: string): Buffer {
  const bytes = Buffer.from(s, 'utf8');
  return Buffer.concat([Buffer.from([1]), u2(bytes.length), bytes]);
}

function buildModelParametersClass(code: Buffer = REAL_TAIL, methodName = 'isStreamingEnabled'): Buffer {
  // cp: 1 Utf8 "X", 2 Class#1, 3 Utf8 "java/lang/Object", 4 Class#3,
  //     5 Utf8 methodName, 6 Utf8 "()Z", 7 Utf8 "Code"
  const cp = Buffer.concat([
    u2(8),
    utf8('X'), Buffer.from([7]), u2(1),
    utf8('java/lang/Object'), Buffer.from([7]), u2(3),
    utf8(methodName), utf8('()Z'), utf8('Code'),
  ]);
  const codeAttr = Buffer.concat([
    u2(7),                     // attribute_name_index -> "Code"
    u4(12 + code.length),      // attribute_length: 2+2+4+code+2+2
    u2(2),                     // max_stack
    u2(1),                     // max_locals
    u4(code.length),
    code,
    u2(0),                     // exception_table_length
    u2(0),                     // attributes_count
  ]);
  const method = Buffer.concat([u2(0x0001), u2(5), u2(6), u2(1), codeAttr]);
  return Buffer.concat([
    Buffer.from('cafebabe', 'hex'), u2(0), u2(52), cp,
    u2(0x0021), u2(2), u2(4),
    u2(0),                    // interfaces
    u2(0),                    // fields
    u2(1), method,
    u2(0),                    // class attributes
  ]);
}

/** Minimal zip writer exercising both stored and deflated entries. */
function buildZip(name: string, data: Buffer, method: 0 | 8): Buffer {
  const nameBuf = Buffer.from(name, 'utf8');
  const payload = method === 0 ? data : Buffer.from(deflateRawSync(data));

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(payload.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const localPart = Buffer.concat([local, nameBuf, payload]);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(payload.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt32LE(0, 42); // local header offset
  const centralPart = Buffer.concat([central, nameBuf]);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralPart.length, 12);
  eocd.writeUInt32LE(localPart.length, 16);
  return Buffer.concat([localPart, centralPart, eocd]);
}

/**
 * A zip whose 32-bit EOCD is saturated (count 0xFFFF, sizes 0xFFFFFFFF) and
 * whose real values live in a zip64 EOCD record — the shape a real Junie jar
 * takes once it holds more than 65535 entries (4020.7 does). The entry's own
 * sizes/offset also use the zip64 extra field.
 */
function buildZip64(name: string, data: Buffer): Buffer {
  const nameBuf = Buffer.from(name, 'utf8');

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(45, 4);
  local.writeUInt16LE(0, 8); // stored
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const localPart = Buffer.concat([local, nameBuf, data]);

  const extra = Buffer.alloc(20);
  extra.writeUInt16LE(0x0001, 0);
  extra.writeUInt16LE(16, 2);
  extra.writeBigUInt64LE(BigInt(data.length), 4); // compressed size
  extra.writeBigUInt64LE(0n, 12); // local header offset

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(45, 4);
  central.writeUInt16LE(45, 6);
  central.writeUInt16LE(0, 10);
  central.writeUInt32LE(0xffffffff, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt16LE(extra.length, 30);
  central.writeUInt32LE(0xffffffff, 42);
  const centralPart = Buffer.concat([central, nameBuf, extra]);

  const zip64 = Buffer.alloc(56);
  zip64.writeUInt32LE(0x06064b50, 0);
  zip64.writeBigUInt64LE(44n, 4);
  zip64.writeUInt16LE(45, 12);
  zip64.writeUInt16LE(45, 14);
  zip64.writeBigUInt64LE(1n, 24); // entries on this disk
  zip64.writeBigUInt64LE(1n, 32); // entries total
  zip64.writeBigUInt64LE(BigInt(centralPart.length), 40);
  zip64.writeBigUInt64LE(BigInt(localPart.length), 48);

  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeBigUInt64LE(BigInt(localPart.length + centralPart.length), 8);
  locator.writeUInt32LE(1, 16);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0xffff, 8);
  eocd.writeUInt16LE(0xffff, 10);
  eocd.writeUInt32LE(0xffffffff, 12);
  eocd.writeUInt32LE(0xffffffff, 16);
  return Buffer.concat([localPart, centralPart, zip64, locator, eocd]);
}

describe('junie client-side streaming patch (opt-in)', () => {
  it('loads the plugin module (a wrong relative path would silently skip every case below)', () => {
    assert.ok(mod, `expected junie-streaming.ts under ${pluginDir}`);
  });

  it('recognises the unpatched gate and the patched gate', () => {
    if (!mod) return;
    const original = buildModelParametersClass();
    assert.equal(mod.inspectModelParameters(original), 'streaming-off');
    assert.equal(mod.inspectModelParameters(mod.patchModelParameters(original).bytes), 'streaming-on');
  });

  it('flips exactly one byte (0x03 -> 0x04) and never mutates its input', () => {
    if (!mod) return;
    const before = buildModelParametersClass();
    const beforeHex = before.toString('hex');
    const { bytes, state } = mod.patchModelParameters(before);
    assert.equal(state, 'patched');
    assert.equal(before.toString('hex'), beforeHex);
    assert.equal(bytes.length, before.length);
    const diffs: number[] = [];
    for (let i = 0; i < before.length; i++) if (before[i] !== bytes[i]) diffs.push(i);
    assert.equal(diffs.length, 1, 'only the iconst_0 byte changes');
    assert.equal(before[diffs[0]!], 0x03);
    assert.equal(bytes[diffs[0]!], 0x04);
  });

  it('is idempotent and reports an already-patched class', () => {
    if (!mod) return;
    const first = mod.patchModelParameters(buildModelParametersClass());
    assert.equal(first.state, 'patched');
    const second = mod.patchModelParameters(first.bytes);
    assert.equal(second.state, 'already');
    assert.equal(second.bytes.toString('hex'), first.bytes.toString('hex'));
  });

  it('refuses a shape it does not recognise instead of guessing', () => {
    if (!mod) return;
    // Nobody left a `?:` fallback to flip.
    assert.equal(mod.inspectModelParameters(buildModelParametersClass(Buffer.from('00', 'hex'))), 'unknown');
    assert.equal(mod.patchModelParameters(buildModelParametersClass(Buffer.from('00', 'hex'))).state, 'unsupported');
  });

  it('refuses an AMBIGUOUS anchor (two `?:` tails) rather than flipping one of them', () => {
    if (!mod) return;
    const twice = Buffer.concat([REAL_TAIL, REAL_TAIL]);
    assert.equal(mod.inspectModelParameters(buildModelParametersClass(twice)), 'unknown');
    assert.equal(mod.patchModelParameters(buildModelParametersClass(twice)).state, 'unsupported');
    assert.equal(mod.unpatchModelParameters(buildModelParametersClass(twice)).state, 'unsupported');
  });

  it('refuses a unique anchor that lies in another method', () => {
    if (!mod) return;
    // A structural tail outside `isStreamingEnabled` would flip unrelated
    // bytecode and still report success, so the method table must vouch for it.
    const elsewhere = buildModelParametersClass(REAL_TAIL, 'someOtherMethod');
    const gate = mod.locateStreamingGate(elsewhere);
    assert.equal(gate.kind, 'unknown');
    assert.match(gate.reason, /someOtherMethod/);
    assert.equal(mod.patchModelParameters(elsewhere).state, 'unsupported');
  });

  it('reverts with the same byte flip, so no rollback marker is needed', () => {
    if (!mod) return;
    const original = buildModelParametersClass();
    const patched = mod.patchModelParameters(original).bytes;
    const back = mod.unpatchModelParameters(patched);
    assert.equal(back.state, 'unpatched');
    assert.equal(back.bytes.toString('hex'), original.toString('hex'), 'the flip is self-inverse');
    assert.equal(mod.unpatchModelParameters(back.bytes).state, 'already');
    assert.equal(mod.unpatchModelParameters(original).state, 'already');
  });

  it('drops a stale marker on an already-clean jar without rewriting it', async () => {
    if (!mod) return;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-junie-revert-'));
    try {
      const cls = buildModelParametersClass();
      const jarPath = path.join(tmp, 'junie-release-test.jar');
      const zip = buildZip(mod.MODEL_PARAMETERS_CLASS, cls, 0);
      fs.writeFileSync(jarPath, zip);
      // What an `apply` that could not write leaves behind: a marker claiming a
      // patch the jar never received.
      const marker = path.join(tmp, mod.JUNIE_STREAMING_MARKER);
      fs.writeFileSync(marker, JSON.stringify({ jar: jarPath, patchedAt: '2026-01-01T00:00:00.000Z' }));
      const result = await mod.revertJunieStreamingPatch({ jars: [jarPath] });
      assert.equal(result.ok, true);
      assert.equal(result.jars[0].state, 'already');
      assert.equal(fs.existsSync(marker), false, 'the stale marker is gone');
      assert.deepEqual(fs.readFileSync(jarPath), zip, 'the jar is left untouched');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reads a deflated class out of a zip without any archiver binary', () => {
    if (!mod) return;
    const cls = buildModelParametersClass();
    const zip = buildZip(mod.MODEL_PARAMETERS_CLASS, cls, 8);
    assert.deepEqual(mod.readZipEntry(zip, mod.MODEL_PARAMETERS_CLASS), cls);
  });

  it('leaves a gate-on jar untouched when this plugin never patched it', async () => {
    if (!mod) return;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-junie-vendor-'));
    try {
      // Gate on, no marker: either the vendor fixed it or the jar predates our
      // patch. Reverting would turn streaming back OFF, so it must be kept.
      const patched = mod.patchModelParameters(buildModelParametersClass()).bytes;
      const jarPath = path.join(tmp, 'junie-release-4231.3.jar');
      const zip = buildZip(mod.MODEL_PARAMETERS_CLASS, patched, 0);
      fs.writeFileSync(jarPath, zip);
      const result = await mod.revertJunieStreamingPatch({ jars: [jarPath] });
      assert.equal(result.ok, true);
      assert.equal(result.jars[0].state, 'kept');
      assert.deepEqual(fs.readFileSync(jarPath), zip, 'the jar is left untouched');
      assert.equal(fs.existsSync(path.join(tmp, mod.JUNIE_STREAMING_MARKER)), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does not let a marker for ANOTHER jar claim this one', async () => {
    if (!mod) return;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-junie-basename-'));
    try {
      const patched = mod.patchModelParameters(buildModelParametersClass()).bytes;
      const jarPath = path.join(tmp, 'junie-release-4231.3.jar');
      const zip = buildZip(mod.MODEL_PARAMETERS_CLASS, patched, 0);
      fs.writeFileSync(jarPath, zip);
      const marker = path.join(tmp, mod.JUNIE_STREAMING_MARKER);
      fs.writeFileSync(
        marker,
        JSON.stringify({
          patches: {
            'some-other.jar': { classSha256: createHash('sha256').update(patched).digest('hex'), offset: 0, patchedAt: '' },
          },
        }),
      );
      const result = await mod.revertJunieStreamingPatch({ jars: [jarPath] });
      assert.equal(result.jars[0].state, 'kept');
      assert.deepEqual(fs.readFileSync(jarPath), zip);
      assert.ok(fs.existsSync(marker), 'the foreign marker is not dropped');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('leaves a jar alone when its recorded hash no longer matches (replaced or vendor-fixed)', async () => {
    if (!mod) return;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-junie-hash-'));
    try {
      const patched = mod.patchModelParameters(buildModelParametersClass()).bytes;
      const jarPath = path.join(tmp, 'junie-release-4231.3.jar');
      const zip = buildZip(mod.MODEL_PARAMETERS_CLASS, patched, 0);
      fs.writeFileSync(jarPath, zip);
      fs.writeFileSync(
        path.join(tmp, mod.JUNIE_STREAMING_MARKER),
        JSON.stringify({
          patches: {
            [path.basename(jarPath)]: { classSha256: 'deadbeef', offset: 4, patchedAt: '2026-01-01T00:00:00.000Z' },
          },
        }),
      );
      const result = await mod.revertJunieStreamingPatch({ jars: [jarPath] });
      assert.equal(result.jars[0].state, 'kept');
      assert.deepEqual(fs.readFileSync(jarPath), zip);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('a dry run never rewrites the jar and writes no marker', async () => {
    if (!mod) return;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-junie-dry-'));
    try {
      const jarPath = path.join(tmp, 'junie-release-4231.3.jar');
      const zip = buildZip(mod.MODEL_PARAMETERS_CLASS, buildModelParametersClass(), 0);
      fs.writeFileSync(jarPath, zip);
      const result = await mod.applyJunieStreamingPatch({ jars: [jarPath], dryRun: true });
      assert.equal(result.ok, true);
      assert.equal(result.jars[0].state, 'patched');
      assert.match(result.jars[0].detail ?? '', /would flip/);
      assert.deepEqual(fs.readFileSync(jarPath), zip, 'the jar is not touched');
      assert.equal(fs.existsSync(path.join(tmp, mod.JUNIE_STREAMING_MARKER)), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('maps (mode, gate state) to exactly one reconcile action', () => {
    if (!mod) return;
    const { streamingReconcileAction } = mod;
    for (const mode of ['off', 'auto', 'apply', 'invalid'] as const) {
      assert.equal(streamingReconcileAction('unknown', mode), 'keep');
    }
    assert.equal(streamingReconcileAction('streaming-off', 'invalid'), 'keep');
    assert.equal(streamingReconcileAction('streaming-on', 'invalid'), 'keep');
    assert.equal(streamingReconcileAction('streaming-off', 'off'), 'keep');
    assert.equal(streamingReconcileAction('streaming-on', 'off'), 'revert');
    for (const mode of ['auto', 'apply'] as const) {
      assert.equal(streamingReconcileAction('streaming-off', mode), 'patch');
      assert.equal(streamingReconcileAction('streaming-on', mode), 'keep');
    }
  });

  it('reads a stored (uncompressed) class too, and misses a name that is absent', () => {
    if (!mod) return;
    const cls = buildModelParametersClass();
    const zip = buildZip(mod.MODEL_PARAMETERS_CLASS, cls, 0);
    assert.deepEqual(mod.readZipEntry(zip, mod.MODEL_PARAMETERS_CLASS), cls);
    assert.equal(mod.readZipEntry(zip, 'missing.class'), null);
  });

  it('reads an fflate-produced zip (a real writer sets the general-purpose flags)', () => {
    if (!mod) return;
    const cls = buildModelParametersClass();
    const zip = Buffer.from(zipSync({ [mod.MODEL_PARAMETERS_CLASS]: cls }, { level: 6 }));
    assert.deepEqual(mod.readZipEntry(zip, mod.MODEL_PARAMETERS_CLASS), cls);
  });

  it('reads a zip64 archive whose 32-bit EOCD is saturated (a real jar can exceed 65535 entries)', () => {
    if (!mod) return;
    // 4020.7's jar is shaped exactly like this; treating 0xFFFF as "unsupported"
    // made every old build unreadable.
    const cls = buildModelParametersClass();
    const zip = buildZip64(mod.MODEL_PARAMETERS_CLASS, cls);
    assert.deepEqual(mod.readZipEntry(zip, mod.MODEL_PARAMETERS_CLASS), cls);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-junie-zip64-'));
    try {
      const jar = path.join(tmp, 'junie-release-4020.7.jar');
      fs.writeFileSync(jar, zip);
      assert.deepEqual(mod.readZipEntryFromFile(jar, mod.MODEL_PARAMETERS_CLASS), cls);
      const [entry] = mod.junieStreamingStatus([jar]);
      // The class reads, so the verdict is about the ANCHOR, not the archive.
      assert.notEqual(entry.state, 'unknown');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('a patched jar reports streaming-on, so `auto` mode has nothing to do after an upgrade', () => {
    if (!mod) return;
    // The verdict is derived from the CLASS, never from a stored flag: an
    // upgrade replaces the jar with an unpatched one and the same read flips
    // back to `streaming-off`, which is what makes re-applying automatic.
    const patched = mod.patchModelParameters(buildModelParametersClass()).bytes;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-junie-status-'));
    try {
      const jar = path.join(tmp, 'junie-release-4231.3.jar');
      fs.writeFileSync(jar, buildZip(mod.MODEL_PARAMETERS_CLASS, patched, 0));
      const [entry] = mod.junieStreamingStatus([jar]);
      assert.equal(entry.state, 'streaming-on');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reports a real installed Junie jar when one is present', { timeout: 30_000 }, () => {
    if (!mod) return;
    const jars = mod.findJunieJars();
    if (!jars.length) return; // no Junie on a CI box
    const status = mod.junieStreamingStatus(jars);
    assert.ok(status.length > 0);
    for (const entry of status) {
      assert.ok(['streaming-off', 'streaming-on', 'unknown'].includes(entry.state));
      assert.ok(fs.existsSync(entry.jar));
    }
  });
});
