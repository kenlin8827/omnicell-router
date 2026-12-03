import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { CA_CN, defaultCaDir } from './ca.js';
import {
  anchorFiles,
  caTrustCommand,
  DEFAULT_LINUX_TRUST_STORES,
  type CommandRunner,
  type LinuxTrustStores,
} from './ca-trust.js';
import type { CommandResult } from '../utils/run-command.js';

/**
 * Which OCR roots are INSTALLED in this machine's trust stores?
 *
 * `ca-trust.ts` answers "is the CA we sign with trusted"; it cannot answer "how
 * many OCR roots are trusted". Those are different questions, and the second
 * one hid a real failure: a live install carried six `OmniCellRouter*` roots in
 * the user store (five orphans left behind by CA rotations) while the trust chip
 * stayed green, because the chip only ever looks for ONE fingerprint. An
 * orphaned root keeps its public key trusted by every verifier on the box.
 *
 * Detection, NOT monitoring: this is an on-demand enumeration (the console calls
 * it from a button), it writes no state, schedules nothing and caches nothing —
 * trust is machine state (ADR-0008), so every answer is read live.
 *
 * Three invariants, each of which turns the feature into a liar when broken:
 *
 *  1. `unknown` is a first-class answer. A store we could not read (missing
 *     tool, permission, an output shape we cannot parse) is reported as such,
 *     NEVER as an empty list — an empty list reads as "no orphans here", which
 *     is the same false green this module exists to remove.
 *  2. An identifier is matched by FINGERPRINT, never by CN: two roots can share
 *     the CN (the key-derived OU in `ca.ts` exists for exactly that reason), and
 *     a CN witness is what produced the old `CERT_SIGNATURE_FAILURE` false
 *     green.
 *  3. Nothing here mints or mutates a certificate. The CA on disk is READ (never
 *     `ensureCa`, which generates on first use): a detection pass must not
 *     create the artifact it is reporting on.
 */

/**
 * The pre-rename spelling of {@link CA_CN}. Load-bearing, not cosmetic: the
 * rename is mint-time only (`ca.ts`), so a live install keeps the CN it was
 * created with — the CA this gateway signs with TODAY may carry it. Dropping it
 * from the allowlist would make the ACTIVE root read as a foreign certificate.
 */
const LEGACY_CA_CN = 'OmniCellRouter Forward Proxy CA';

/** CNs OCR mints. A future rename adds its spelling here. */
const OCR_CA_COMMON_NAMES: readonly string[] = [CA_CN, LEGACY_CA_CN];

/** The per-key marker `ca.ts` stamps into every minted subject (ADR-0017: one
 *  OU per CA key so same-subject roots stay distinguishable). */
const OCR_CA_OU_MARKER = /OU\s*=\s*CA\s+[0-9a-f]{8}/i;

/** Upper bound on reported rows; a store that somehow holds more is not a case
 *  worth a 10 MB console payload. */
const MAX_ROWS = 100;

/**
 * The row accumulator. It carries `truncated` so the ONE place that drops a row
 * records it: inferring the flag from `rows.length === MAX_ROWS` afterwards
 * cannot tell "the cap cut the list" from "the machine holds exactly the cap".
 */
type RowSink = CaInstalledRoot[] & { truncated?: boolean };

/** A merged distro bundle holds every vendor root; past this the parse is a
 *  bug or a corrupted file, so the store is skipped rather than chewed on. */
const MAX_PEM_BLOCKS = 512;

/**
 * Byte ceiling on ONE PEM file, checked BEFORE reading it. `MAX_PEM_BLOCKS`
 * bounds the parse but only after the whole file is already in memory, so a
 * 2 GB “bundle” (a truncated download, a device node) would still be slurped.
 * The largest real bundle (Ubuntu/RHEL) is ~250 KB.
 */
const MAX_PEM_FILE_BYTES = 8 * 1024 * 1024;

/** A `certutil -store` / `security find-certificate` answer past this size is
 *  refused. A trust store with more certificates than this is not a real host,
 *  and parsing it would hand a bounded report an unbounded input. */
const MAX_TOOL_STDOUT_BYTES = 4 * 1024 * 1024;
const TOOL_TIMEOUT_MS = 8000;

/** Every store this inventory can enumerate. The id is a machine token — the
 *  console renders it through its own i18n key (`ingressProxy.caInvStore*`). */
export type CaInventoryStoreId =
  | 'win-user-root'
  | 'win-machine-root'
  | 'darwin-login'
  | 'darwin-system'
  | 'darwin-system-roots'
  | 'linux-anchor'
  | 'linux-bundle'
  | 'linux-nss';

/** Why a row carries no removal command (frontend i18n key suffix). */
export type CaRemoveHint =
  /** The command needs an elevated shell. */
  | 'elevation'
  /** The occurrence is inside a regenerated bundle: remove its SOURCE anchor
   *  and let the distro tool re-merge. */
  | 'sourceAnchor'
  /** The NSS nickname is not the CN; read `certutil -L` before deleting. */
  | 'nssNickname'
  /** The tool's output gave us a DN but no fingerprint, so we cannot target a
   *  delete honestly. */
  | 'noIdentity'
  /** This platform offers no removal path we are willing to hand out. */
  | 'unsupported';

/** Why a store produced no answer (frontend i18n key suffix). */
export type CaStoreFailure = 'toolMissing' | 'notReadable' | 'unparsed' | 'tooLarge';

/** One installed OCR root, as found in ONE store. The same certificate can
 *  legitimately appear in several stores (user + machine) and is reported once
 *  per store: removal is per store, so merging them would hide a remaining
 *  copy. */
export interface CaInstalledRoot {
  store: CaInventoryStoreId;
  /** Concrete location: a file path, an NSS db path or a keychain path. */
  location: string;
  /** SHA-1 of the DER body, lowercase hex, no separators. The identity the
   *  platform tools delete by, and the value compared against the CA on disk.
   *  (SHA-256 is what the console CA card shows — that is a different field on
   *  a different contract; never feed it to a delete command.) */
  thumbprintSha1: string;
  subject: string;
  commonName: string;
  notBefore?: string;
  notAfter?: string;
  /** True for the certificate this gateway signs with right now. */
  isActive: boolean;
  /** Platform command that removes THIS occurrence, when one is honest. */
  removeCommand?: string;
  /** Why `removeCommand` is absent. */
  removeHint?: CaRemoveHint;
}

/** One consulted store. `skipped` = absent on this host (a Linux anchor dir on
 *  Windows), which is not a failure; `unreadable` = present but no answer. */
export interface CaInventoryStore {
  store: CaInventoryStoreId;
  location: string;
  status: 'ok' | 'skipped' | 'unreadable';
  reason?: CaStoreFailure;
  /** First line of the tool's own error output. Diagnostic detail only — never
   *  a label (platform tools answer in the OS locale). */
  detail?: string;
  /** Certificates this store contributed to `certs`. Only meaningful on an
   *  `ok` store: a store that could not be read contributed nothing to count. */
  matched?: number;
}

export interface CaInventoryReport {
  /** `ok` when at least one store was READ; `unknown` when none could be. */
  state: 'ok' | 'unknown';
  platform: string;
  /** Epoch ms of this detection pass. */
  checkedAt: number;
  /** SHA-1 of the CA on disk; null when there is no CA yet (nothing to compare
   *  against, so no row can be `isActive`). */
  activeThumbprintSha1: string | null;
  activeSubject: string | null;
  certs: CaInstalledRoot[];
  stores: CaInventoryStore[];
  /** True when the row cap (`MAX_ROWS`) cut the list short: the console says so
   *  instead of presenting a partial list as the whole truth. */
  truncated: boolean;
}

export interface CaInventoryOptions {
  /** Operator override + `OCR_CA_DIR` sandbox pin, same resolver as the proxy. */
  caDir?: string;
  /** Injectable for the tests only; production reads the running platform. */
  platform?: NodeJS.Platform;
  /** Injectable for the tests only; production reads the host's real stores. */
  linuxStores?: LinuxTrustStores;
  /** Injectable for the tests only; production reads this user's keychains. */
  keychains?: DarwinKeychain[];
  /** Injectable for the tests only. Defaults to the SAME seam the trust probe
   *  uses, so one `setCaTrustCommandRunner` swap covers both. */
  run?: CommandRunner;
}

/** Certificates found in a store, before store attribution. */
interface InspectedCert {
  thumbprintSha1: string;
  subject: string;
  commonName: string;
  notBefore?: string;
  notAfter?: string;
}

/**
 * Is this certificate one OCR minted?
 *
 * The CN allowlist is the primary answer, and it is the ONLY answer for a
 * certificate that carries a CN: a CA someone minted here under a custom name is
 * not an OCR root, and reporting it would hand out a delete command for a
 * stranger's certificate. The OU marker (`ca.ts` stamps every minted CA with
 * `OU=CA <keyhash8>` so same-subject roots stay distinguishable) is consulted
 * only when the subject has NO CN at all — the shape older OCR roots minted, and
 * the one case where the CN allowlist has nothing to read.
 */
function isOcrRoot(cert: { commonName: string; subject: string }): boolean {
  if (cert.commonName.length > 0) return OCR_CA_COMMON_NAMES.includes(cert.commonName);
  return OCR_CA_OU_MARKER.test(cert.subject);
}

/** CN out of a DN string (`CN=x\nOU=y` from node, or `OU=y, CN=x` from a
 *  listing). Never the whole DN: the allowlist is on the CN. */
function dnCommonName(dn: string): string {
  const match = /(?:^|[,\n])\s*CN=([^,\n]+)/.exec(dn);
  return match?.[1]?.trim() ?? '';
}

function isoOrUndefined(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
}

function pemCertificateBlocks(text: string): string[] {
  return text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
}

/** Identity of one PEM certificate; null when the body does not parse. */
function inspectPem(pem: string): InspectedCert | null {
  try {
    const x509 = new crypto.X509Certificate(pem);
    const subject = x509.subject.split('\n').join(', ');
    return {
      // SHA-1 on purpose: every platform store keys a delete on this hash
      // (Windows thumbprint, macOS `-Z`). SHA-256 stays on the CA card.
      thumbprintSha1: x509.fingerprint.replace(/:/g, '').toLowerCase(),
      subject,
      commonName: dnCommonName(subject),
      notBefore: isoOrUndefined(x509.validFrom),
      notAfter: isoOrUndefined(x509.validTo),
    };
  } catch {
    return null;
  }
}

function inspectPemText(text: string): { certs: InspectedCert[]; blocks: number } {
  const blocks = pemCertificateBlocks(text);
  const certs: InspectedCert[] = [];
  for (const block of blocks) {
    const cert = inspectPem(block);
    if (cert) certs.push(cert);
  }
  return { certs, blocks: blocks.length };
}

/**
 * Parse a `certutil -store Root` listing.
 *
 * The tool answers in the OS locale, and its labels arrive as mojibake in a
 * UTF-8 pipe on a CJK Windows (verified on a zh-CN box: `证书哈希(sha1)` comes
 * back as bytes no decoder recognizes). So NOTHING here matches a label. The
 * two anchors are locale-independent:
 *  - `(sha1)` inside the hash line — the ASCII token survives, and GBK trail
 *    bytes are >= 0x40, so `(` / `:` can never be manufactured by mojibake;
 *  - `CN=` inside the subject line.
 *
 * Blocks are separated by a `====` rule (the label between the rules is
 * localized and ignored). The SUBJECT is the LAST `CN=` line in a block — the
 * issuer prints first and a self-signed root repeats the same DN twice — and the
 * whole block must AGREE on that CN: a block with one CN line is a shape we do
 * not understand, and guessing which DN is the subject mis-attributes a
 * certificate whose name a delete command is built from.
 *
 * Dates are deliberately NOT parsed: `NotBefore` keeps its English label but the
 * date FORMAT follows the locale (`2026/11/5` vs `11/5/2026`), and a wrong date
 * is worse than an absent one.
 */
function parseCertutilStore(stdout: string): { certs: InspectedCert[]; blocks: number; parsedBlocks: number } {
  const blocks: string[][] = [];
  let current: string[] | null = null;
  for (const raw of stdout.split(/\r?\n/)) {
    // Some locales/typeset both colons; normalize so `slice(indexOf(':'))` below
    // is not off by a fullwidth character.
    const line = raw.replace(/：/g, ':');
    if (/^\s*={4,}/.test(line)) {
      current = [];
      blocks.push(current);
      continue;
    }
    current?.push(line);
  }

  const certs: InspectedCert[] = [];
  let parsedBlocks = 0;
  for (const block of blocks) {
    const text = block.join('\n');
    // `(sha1)` is the ASCII anchor: it survives the GBK mojibake a CJK Windows
    // hands us, and it is the SUBJECT's hash line. A block WITHOUT one is a
    // listing whose shape we no longer understand — that, and only that, is what
    // makes a store `unparsed`.
    const thumbprintSha1 = /\(sha1\)\s*:\s*([0-9a-f]{40})/i.exec(text)?.[1]?.toLowerCase();
    if (!thumbprintSha1) continue;
    parsedBlocks += 1;
    // `certutil` prints the ISSUER line before the SUBJECT line, so the SUBJECT
    // is the LAST line carrying an RDN. Two CN lines that DIFFER are the normal
    // shape of a non-self-signed root — every public root in the store looks like
    // that — so disagreement is expected and the last one wins. Treating
    // disagreement as "unparseable" made every Windows machine store unreadable
    // on the first real run.
    //
    // The subject is taken as a DN, not as "the last CN": a root whose subject
    // has no CN at all (`OU=CA <id>`) still has to be reported, and its issuer's
    // CN is not its name.
    const subjectLine = block.filter((line) => /(?:^|[,\s])(?:CN|OU|O|L|C|E)=/.test(line)).pop();
    if (!subjectLine) continue;
    const colon = subjectLine.indexOf(':');
    const subject = (colon >= 0 ? subjectLine.slice(colon + 1) : subjectLine).trim();
    certs.push({ thumbprintSha1, subject, commonName: dnCommonName(subject) });
  }
  return { certs, blocks: blocks.length, parsedBlocks };
}

/** First line of a tool's error output, capped — the raw string is diagnostic
 *  detail the operator may need to recognise, not something we translate. */
function firstLine(text: string): string | undefined {
  const line = text.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim();
  return line ? line.slice(0, 200) : undefined;
}

/** POSIX single-quote a path for a command we hand to the operator to paste. */
function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The command that removes ONE occurrence, and the reason when there is none. */
function removalFor(
  store: CaInventoryStoreId,
  location: string,
  cert: InspectedCert,
  anchorRoot?: string,
): { removeCommand?: string; removeHint?: CaRemoveHint } {
  const thumb = cert.thumbprintSha1;
  switch (store) {
    case 'win-user-root':
      // `-user` hits HKCU, which the desktop user owns: no elevation, so this is
      // the one platform where the console COULD act. It still hands the
      // operator a command — the parse above is best-effort and a delete is not
      // reversible by re-reading a listing.
      return { removeCommand: `certutil -user -delstore Root ${thumb}` };
    case 'win-machine-root':
      return { removeCommand: `certutil -delstore Root ${thumb}`, removeHint: 'elevation' };
    case 'darwin-login':
      // The row's own location, not a hardcoded `~/...`: the command must target
      // the keychain it was found in (a sandbox or a symlinked home would
      // otherwise delete from the wrong store).
      return { removeCommand: `security delete-certificate -Z ${thumb} ${shellQuote(location)}` };
    case 'darwin-system':
      return {
        removeCommand: `sudo security delete-certificate -Z ${thumb} ${shellQuote(location)}`,
        removeHint: 'elevation',
      };
    case 'darwin-system-roots':
      // Apple's own store: an OCR root here is evidence of a manual, privileged
      // import. Let the cert sit in the row, but do not hand out a command that
      // edits the OS vendor store.
      return { removeHint: 'unsupported' };
    case 'linux-anchor': {
      // The anchor FILE is what the distro tool reads; removing it and
      // re-merging is the supported path. The refresh tool depends on the anchor
      // DIRECTORY (its root), never on the file path: a vendored anchor lives in
      // `<dir>/<org>/x.crt`, so testing the file path would pick the Debian tool
      // for a RHEL tree.
      const refresh = /ca-trust|pki\/trust/.test(anchorRoot ?? location) ? 'update-ca-trust' : 'update-ca-certificates';
      return { removeCommand: `sudo rm ${shellQuote(location)} && sudo ${refresh}` };
    }
    case 'linux-bundle':
      return { removeHint: 'sourceAnchor' };
    case 'linux-nss':
      // `-L -a` dumps PEM without the nickname, and `-D` deletes BY NICKNAME.
      // The import default is the CN, but a mismatch is a silent no-op, so the
      // operator confirms against `-L` first.
      //
      // A SYSTEM database (`/etc/pki/nssdb`) is root-owned, so its command needs
      // the same elevation the machine store carries — handed out WITH the
      // prefix rather than left to the operator to discover from EACCES.
      return {
        removeCommand: `${location.startsWith('/etc/') ? 'sudo ' : ''}certutil -d sql:${shellQuote(location)} -D -n ${shellQuote(cert.commonName)}`,
        removeHint: 'nssNickname',
      };
  }
}

function toRow(
  store: CaInventoryStoreId,
  location: string,
  cert: InspectedCert,
  activeThumbprintSha1: string | null,
  anchorRoot?: string,
): CaInstalledRoot {
  const isActive = activeThumbprintSha1 !== null && cert.thumbprintSha1 === activeThumbprintSha1;
  // Two rows get NO removal path, not even for an API consumer that ignores
  // `isActive`:
  //  - the root this gateway signs with (deleting it breaks every client
  //    holding a certificate it issued);
  //  - every row, when there is no CA on disk. With no identity to compare
  //    against, NO row can be proven not-active, so handing out five delete
  //    commands could destroy the one that is.
  const { removeCommand, removeHint } = isActive
    ? { removeCommand: undefined, removeHint: undefined }
    : activeThumbprintSha1 === null
      ? { removeCommand: undefined, removeHint: 'noIdentity' as CaRemoveHint }
      : removalFor(store, location, cert, anchorRoot);
  return {
    store,
    location,
    thumbprintSha1: cert.thumbprintSha1,
    subject: cert.subject,
    commonName: cert.commonName,
    notBefore: cert.notBefore,
    notAfter: cert.notAfter,
    isActive,
    removeCommand,
    removeHint,
  };
}

/**
 * Read one store and append what it contributed.
 *
 * The status rules are the honesty contract: `ok` means the store was READ. A
 * PARTIAL read is never `ok` even when it produced rows — those rows are kept
 * (an orphan we can see is still actionable) and the store is still flagged, so
 * the console can say "listed, but not completely".
 */
function collect(
  stores: CaInventoryStore[],
  certs: RowSink,
  store: CaInventoryStoreId,
  location: string,
  result: {
    status: 'ok' | 'skipped' | 'unreadable';
    reason?: CaStoreFailure;
    detail?: string;
    /** Rows this store contributed, if any were read. */
    found?: InspectedCert[];
  },
  activeThumbprintSha1: string | null,
  anchorRoot?: string,
): void {
  let matched = 0;
  for (const cert of result.found ?? []) {
    if (!isOcrRoot(cert)) continue;
    if (certs.length >= MAX_ROWS) {
      certs.truncated = true;
      break;
    }
    certs.push(toRow(store, location, cert, activeThumbprintSha1, anchorRoot));
    matched += 1;
  }
  stores.push({
    store,
    location,
    status: result.status,
    ...(result.reason ? { reason: result.reason } : {}),
    detail: result.detail,
    matched,
  });
}

/** An answer past the size cap is refused, never parsed. */
function stdoutRefusal(result: CommandResult): CaStoreFailure | undefined {
  return result.stdout.length > MAX_TOOL_STDOUT_BYTES ? 'tooLarge' : undefined;
}

/**
 * `unparsed` when a parse read only PART of what the store printed — some blocks
 * carried a hash or a DN that could not be attributed.
 *
 * This is the difference between "the store was listed" and "we read all of it",
 * and it is the reason `ok` never means "0 roots" for a listing we half-read.
 */
function parseRefusal(parsed: { blocks: number; parsedBlocks: number }): CaStoreFailure | undefined {
  return parsed.blocks > 0 && parsed.parsedBlocks < parsed.blocks ? 'unparsed' : undefined;
}

async function listWindows(
  run: CommandRunner,
  stores: CaInventoryStore[],
  certs: CaInstalledRoot[],
  activeThumbprintSha1: string | null,
): Promise<void> {
  const targets: { store: CaInventoryStoreId; args: string[]; location: string }[] = [
    { store: 'win-user-root', args: ['-user', '-store', 'Root'], location: 'HKCU\Software\Microsoft\SystemCertificates\Root' },
    { store: 'win-machine-root', args: ['-store', 'Root'], location: 'HKLM\SOFTWARE\Microsoft\SystemCertificates\Root' },
  ];
  for (const target of targets) {
    const result = await run('certutil', target.args, TOOL_TIMEOUT_MS);
    const parsed = parseCertutilStore(result.stdout);
    if (!result.ok) {
      // Dying AFTER printing part of the listing is still a partial read: the
      // roots it never reached are invisible, so `ok` would be a lie. Rows the
      // parse did recover are kept.
      collect(
        stores,
        certs,
        target.store,
        target.location,
        {
          status: 'unreadable',
          reason: /not found|ENOENT/i.test(result.stderr) ? 'toolMissing' : 'notReadable',
          detail: firstLine(result.stderr),
          found: parsed.certs,
        },
        activeThumbprintSha1,
      );
      continue;
    }
    const refusal = stdoutRefusal(result) ?? parseRefusal(parsed);
    collect(
      stores,
      certs,
      target.store,
      target.location,
      refusal ? { status: 'unreadable', reason: refusal, found: parsed.certs } : { status: 'ok', found: parsed.certs },
      activeThumbprintSha1,
    );
  }
}

/**
 * macOS: `security find-certificate -a -p` dumps every certificate in a
 * keychain as PEM, so the comparison reuses the same DER→SHA-1 identity as every
 * other platform instead of parsing `security`'s text output.
 *
 * Built per call (not a module constant): the login keychain path comes from
 * `os.homedir()`, which a sandbox or a test can change between passes.
 */
export interface DarwinKeychain {
  store: CaInventoryStoreId;
  location: string;
}

function defaultDarwinKeychains(): DarwinKeychain[] {
  return [
    { store: 'darwin-login', location: path.join(os.homedir(), 'Library', 'Keychains', 'login.keychain-db') },
    { store: 'darwin-system', location: '/Library/Keychains/System.keychain' },
    { store: 'darwin-system-roots', location: '/System/Library/Keychains/SystemRootCertificates.keychain' },
  ];
}

async function listDarwin(
  run: CommandRunner,
  keychains: DarwinKeychain[],
  stores: CaInventoryStore[],
  certs: CaInstalledRoot[],
  activeThumbprintSha1: string | null,
): Promise<void> {
  for (const keychain of keychains) {
    if (!fs.existsSync(keychain.location)) {
      collect(stores, certs, keychain.store, keychain.location, { status: 'skipped' }, activeThumbprintSha1);
      continue;
    }
    const result = await run('security', ['find-certificate', '-a', '-p', keychain.location], TOOL_TIMEOUT_MS);
    const inspected = inspectPemText(result.stdout);
    if (!result.ok) {
      collect(
        stores,
        certs,
        keychain.store,
        keychain.location,
        {
          status: 'unreadable',
          reason: /command not found|ENOENT/i.test(result.stderr) ? 'toolMissing' : 'notReadable',
          detail: firstLine(result.stderr),
          found: inspected.certs,
        },
        activeThumbprintSha1,
      );
      continue;
    }
    const refusal = stdoutRefusal(result) ?? parseRefusal({ blocks: inspected.blocks, parsedBlocks: inspected.certs.length });
    collect(
      stores,
      certs,
      keychain.store,
      keychain.location,
      refusal ? { status: 'unreadable', reason: refusal, found: inspected.certs } : { status: 'ok', found: inspected.certs },
      activeThumbprintSha1,
    );
  }
}

async function listLinux(
  run: CommandRunner,
  source: LinuxTrustStores,
  stores: CaInventoryStore[],
  certs: CaInstalledRoot[],
  activeThumbprintSha1: string | null,
): Promise<void> {
  for (const dir of source.dirs) {
    if (!fs.existsSync(dir)) {
      collect(stores, certs, 'linux-anchor', dir, { status: 'skipped' }, activeThumbprintSha1);
      continue;
    }
    // ONE walk, shared with the TRUST probe (`ca-trust.ts anchorFiles`): a flat
    // readdir misses a vendored anchor (`<dir>/<org>/x.crt`) and then reports the
    // store clean, and a separate walk per caller lets the two disagree.
    const walked = anchorFiles(dir);
    for (const file of walked.files) {
      let inspected: { certs: InspectedCert[]; blocks: number };
      try {
        // Size is checked on the file we are about to read: `pemBlocks` bounds
        // the parse but only after the bytes are already in memory.
        if (fs.statSync(file).size > MAX_PEM_FILE_BYTES) {
          collect(stores, certs, 'linux-anchor', file, { status: 'unreadable', reason: 'tooLarge' }, activeThumbprintSha1, dir);
          continue;
        }
        inspected = inspectPemText(fs.readFileSync(file, 'utf8'));
      } catch (err) {
        collect(
          stores,
          certs,
          'linux-anchor',
          file,
          { status: 'unreadable', reason: 'notReadable', detail: firstLine(String((err as Error)?.message ?? err)) },
          activeThumbprintSha1,
          dir,
        );
        continue;
      }
      const refusal = parseRefusal({ blocks: inspected.blocks, parsedBlocks: inspected.certs.length });
      collect(
        stores,
        certs,
        'linux-anchor',
        file,
        refusal ? { status: 'unreadable', reason: refusal, found: inspected.certs } : { status: 'ok', found: inspected.certs },
        activeThumbprintSha1,
        dir,
      );
    }
    // Directories we could not ENTER, and directories deeper than the walk:
    // both are "nobody looked there", and both are named so the operator can.
    for (const blind of walked.blind) {
      collect(stores, certs, 'linux-anchor', blind, { status: 'unreadable', reason: 'notReadable' }, activeThumbprintSha1, dir);
    }
    for (const unswept of walked.unswept) {
      collect(stores, certs, 'linux-anchor', unswept, { status: 'unreadable', reason: 'notReadable', detail: 'not walked (depth cap)' }, activeThumbprintSha1, dir);
    }
  }

  for (const bundle of source.bundles) {
    if (!fs.existsSync(bundle)) {
      collect(stores, certs, 'linux-bundle', bundle, { status: 'skipped' }, activeThumbprintSha1);
      continue;
    }
    let text: string;
    try {
      if (fs.statSync(bundle).size > MAX_PEM_FILE_BYTES) {
        collect(stores, certs, 'linux-bundle', bundle, { status: 'unreadable', reason: 'tooLarge' }, activeThumbprintSha1);
        continue;
      }
      text = fs.readFileSync(bundle, 'utf8');
    } catch (err) {
      collect(
        stores,
        certs,
        'linux-bundle',
        bundle,
        { status: 'unreadable', reason: 'notReadable', detail: firstLine(String((err as Error)?.message ?? err)) },
        activeThumbprintSha1,
      );
      continue;
    }
    const inspected = inspectPemText(text);
    if (inspected.blocks > MAX_PEM_BLOCKS) {
      collect(stores, certs, 'linux-bundle', bundle, { status: 'unreadable', reason: 'tooLarge' }, activeThumbprintSha1);
      continue;
    }
    const refusal = parseRefusal({ blocks: inspected.blocks, parsedBlocks: inspected.certs.length });
    collect(
      stores,
      certs,
      'linux-bundle',
      bundle,
      refusal ? { status: 'unreadable', reason: refusal, found: inspected.certs } : { status: 'ok', found: inspected.certs },
      activeThumbprintSha1,
    );
  }

  // Chromium/Electron read their own NSS database; a distro bundle update never
  // reaches it, so an orphan can survive there after the bundle is clean.
  for (const db of source.nssDbs) {
    if (!fs.existsSync(db)) {
      collect(stores, certs, 'linux-nss', db, { status: 'skipped' }, activeThumbprintSha1);
      continue;
    }
    const result = await run('certutil', ['-d', `sql:${db}`, '-L', '-a'], TOOL_TIMEOUT_MS);
    const inspected = inspectPemText(result.stdout);
    if (!result.ok && inspected.blocks === 0) {
      // No `certutil` on the box is the normal case on a headless server: a
      // SKIP, not a failure — there is no NSS store to be wrong about.
      const missing = /ENOENT|not found/i.test(result.stderr);
      collect(
        stores,
        certs,
        'linux-nss',
        db,
        missing
          ? { status: 'skipped', detail: firstLine(result.stderr) }
          : { status: 'unreadable', reason: 'notReadable', detail: firstLine(result.stderr) },
        activeThumbprintSha1,
      );
      continue;
    }
    const refusal = result.ok
      ? stdoutRefusal(result) ?? parseRefusal({ blocks: inspected.blocks, parsedBlocks: inspected.certs.length })
      : 'notReadable';
    collect(
      stores,
      certs,
      'linux-nss',
      db,
      refusal
        ? { status: 'unreadable', reason: refusal, detail: firstLine(result.stderr), found: inspected.certs }
        : { status: 'ok', found: inspected.certs },
      activeThumbprintSha1,
    );
  }
}

/** Read the CA on disk WITHOUT generating it: detection must never create the
 *  artifact it reports on (`ensureCa` would mint one on a fresh home). */
  /**
 * The CA this gateway SIGNS WITH, read without resolving a directory: every
 * resolver here may adopt a legacy CA dir by COPYING files, and a read-only
 * inspection must not write. Boot has already adopted, so the path we compute
 * is the one the gateway uses.
 */
function activeCaDir(caDir?: string): string {
  return caDir?.trim() || process.env.OCR_CA_DIR?.trim() || defaultCaDir();
}

function readActiveCa(caDir?: string): { thumbprintSha1: string; subject: string } | null {
  try {
    const pem = fs.readFileSync(path.join(activeCaDir(caDir), 'ca.pem'), 'utf8');
    const x509 = new crypto.X509Certificate(pem);
    return {
      thumbprintSha1: x509.fingerprint.replace(/:/g, '').toLowerCase(),
      subject: x509.subject.split('\n').join(', '),
    };
  } catch {
    return null;
  }
}

/**
 * Enumerate every OCR root this machine's trust stores hold.
 *
 * One-shot and read-only. `state: 'unknown'` means NO store could be read —
 * the caller must render "this pass could not run", never "nothing installed".
 */
export async function listInstalledOcrCas(opts: CaInventoryOptions = {}): Promise<CaInventoryReport> {
  const platform = opts.platform ?? process.platform;
  const run = opts.run ?? caTrustCommand();
  const active = readActiveCa(opts.caDir);
  const activeThumbprintSha1 = active?.thumbprintSha1 ?? null;

  const stores: CaInventoryStore[] = [];
  const certs: RowSink = [];

  if (platform === 'win32') {
    await listWindows(run, stores, certs, activeThumbprintSha1);
  } else if (platform === 'darwin') {
    await listDarwin(run, opts.keychains ?? defaultDarwinKeychains(), stores, certs, activeThumbprintSha1);
  } else {
    await listLinux(run, opts.linuxStores ?? DEFAULT_LINUX_TRUST_STORES, stores, certs, activeThumbprintSha1);
  }

  const read = stores.some((s) => s.status === 'ok');
  return {
    state: read ? 'ok' : 'unknown',
    platform,
    checkedAt: Date.now(),
    activeThumbprintSha1,
    activeSubject: active?.subject ?? null,
    // Active first, then a stable fingerprint order: the one row an operator
    // must KEEP is the one they should not have to hunt for in a long list.
    certs: [...certs].sort((a, b) =>
      a.isActive === b.isActive ? a.thumbprintSha1.localeCompare(b.thumbprintSha1) : a.isActive ? -1 : 1,
    ),
    stores,
    // Exactly at the cap the list MAY have been cut; saying so is cheaper than
    // claiming a completeness we did not verify.
    truncated: certs.truncated === true,
  };
}
