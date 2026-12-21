/** Manual-node form draft model and wire projection. */
import type { MihomoManualNode, MihomoManualNodeType } from '../../../lib/api';

/** Catalog projection: every wire whitelist comes from GET /nodes/catalog. */
export const optionList = (values: string[] = []) => values.map(value => ({ value, label: value }));

/**
 * Form state for the manual-node dialog. Every protocol's modeled fields live
 * here; only the ones the selected type owns are rendered and submitted. A
 * YAML-authored row is projected into the same fields by the backend, so it
 * edits through this form too; the YAML tab remains for unmodeled keys.
 */
export interface NodeDraft {
  id?: string;
  mode: 'form' | 'yaml';
  name: string;
  type: MihomoManualNodeType;
  server: string;
  port: string;
  cipher: string;
  password: string;
  uuid: string;
  alterId: string;
  vmessCipher: string;
  network: 'tcp' | 'ws' | 'grpc' | 'h2';
  yaml: string;
  /** Mapping keys the form cannot edit; shown so "N more keys" is explicit. */
  unmodeled: string[];
  tls: boolean;
  sni: string;
  flow: string;
  wsPath: string;
  wsHost: string;
  grpcServiceName: string;
  h2Host: string;
  h2Path: string;
  realityPublicKey: string;
  realityShortId: string;
  alpn: string;
  clientFingerprint: string;
  udp: boolean;
  tfo: boolean;
  ipVersion: string;
  plugin: string;
  pluginMode: string;
  pluginHost: string;
  pluginPath: string;
  pluginTls: boolean;
  obfs: string;
  obfsPassword: string;
  up: string;
  down: string;
  ports: string;
  skipCertVerify: boolean;
  username: string;
}

export const emptyNodeDraft = (): NodeDraft => ({
  mode: 'form', yaml: '', unmodeled: [],
  name: '', type: 'ss', server: '', port: '443',
  cipher: 'chacha20-ietf-poly1305', password: '', uuid: '', alterId: '0',
  vmessCipher: 'auto', network: 'tcp', tls: true, sni: '', flow: '',
  wsPath: '/', wsHost: '', grpcServiceName: '', h2Host: '', h2Path: '/',
  realityPublicKey: '', realityShortId: '', alpn: '', clientFingerprint: 'chrome',
  udp: false, tfo: false, ipVersion: '',
  plugin: '', pluginMode: '', pluginHost: '', pluginPath: '', pluginTls: false,
  obfs: '', obfsPassword: '', up: '', down: '', ports: '',
  skipCertVerify: false, username: '',
});

export const nodeToDraft = (node: MihomoManualNode): NodeDraft => {
  // A YAML-authored row has no typed columns; the backend projects its mapping
  // into `fields` so the form shows the same values the YAML tab holds.
  const source = { ...node, ...(node.fields ?? {}) };
  return {
    id: node.id,
    mode: 'form',
    yaml: node.yaml ?? '',
    unmodeled: node.unmodeled ?? [],
    name: source.name,
    // Unknown protocols still open the dialog; only identity is editable and
    // the component decides that from the catalog's protocol list.
    type: source.type as MihomoManualNodeType,
    server: source.server,
    port: String(source.port),
    cipher: source.cipher ?? 'chacha20-ietf-poly1305',
    password: source.password ?? '',
    uuid: source.uuid ?? '',
    alterId: String(source.alterId ?? 0),
    vmessCipher: source.vmessCipher ?? 'auto',
    network: source.network ?? 'tcp',
    tls: source.tls === true,
    sni: source.sni ?? '',
    flow: source.flow ?? '',
    wsPath: source.wsPath ?? '/',
    wsHost: source.wsHost ?? '',
    grpcServiceName: source.grpcServiceName ?? '',
    h2Host: source.h2Host ?? '',
    h2Path: source.h2Path ?? '/',
    realityPublicKey: source.realityPublicKey ?? '',
    realityShortId: source.realityShortId ?? '',
    alpn: (source.alpn ?? []).join(', '),
    clientFingerprint: source.clientFingerprint ?? 'chrome',
    udp: source.udp === true,
    tfo: source.tfo === true,
    ipVersion: source.ipVersion ?? '',
    plugin: source.plugin ?? '',
    pluginMode: source.pluginMode ?? '',
    pluginHost: source.pluginHost ?? '',
    pluginPath: source.pluginPath ?? '',
    pluginTls: source.pluginTls === true,
    obfs: source.obfs ?? '',
    obfsPassword: source.obfsPassword ?? '',
    up: source.up ?? '',
    down: source.down ?? '',
    ports: source.ports ?? '',
    skipCertVerify: source.skipCertVerify === true,
    username: source.username ?? '',
  };
};

/** Comma-separated ALPN input → the string list the API stores. */
export const parseAlpn = (raw: string): string[] =>
  raw.split(',').map(item => item.trim()).filter(Boolean).slice(0, 8);

export const alpnExtras = (draft: NodeDraft): Partial<MihomoManualNode> =>
  parseAlpn(draft.alpn).length ? { alpn: parseAlpn(draft.alpn) } : {};

export const transportExtras = (draft: NodeDraft): Partial<MihomoManualNode> => ({
  ...(draft.network === 'ws'
    ? { wsPath: draft.wsPath.trim() || '/', ...(draft.wsHost.trim() ? { wsHost: draft.wsHost.trim() } : {}) }
    : {}),
  ...(draft.network === 'grpc' && draft.grpcServiceName.trim()
    ? { grpcServiceName: draft.grpcServiceName.trim() }
    : {}),
  ...(draft.network === 'h2'
    ? {
      h2Path: draft.h2Path.trim() || '/',
      ...(draft.h2Host.trim() ? { h2Host: draft.h2Host.trim() } : {}),
    }
    : {}),
});

export const networkExtras = (draft: NodeDraft): Partial<MihomoManualNode> => ({
  ...(draft.tfo ? { tfo: true } : {}),
  ...(draft.ipVersion ? { ipVersion: draft.ipVersion } : {}),
});

/** The wire row for one draft: fields the selected protocol does not own are
 *  omitted, so switching type cannot silently carry a stale credential. */
export function nodePayload(draft: NodeDraft): Omit<MihomoManualNode, 'id'> {
  const base = {
    name: draft.name.trim(),
    type: draft.type,
    server: draft.server.trim(),
    port: Number(draft.port),
  };
  if (draft.type === 'ss') {
    return {
      ...base,
      cipher: draft.cipher,
      password: draft.password,
      ...(draft.udp ? { udp: true } : {}),
      ...(draft.plugin ? {
        plugin: draft.plugin,
        ...(draft.pluginMode ? { pluginMode: draft.pluginMode } : {}),
        ...(draft.pluginHost.trim() ? { pluginHost: draft.pluginHost.trim() } : {}),
        ...(draft.pluginPath.trim() ? { pluginPath: draft.pluginPath.trim() } : {}),
        ...(draft.pluginTls ? { pluginTls: true } : {}),
      } : {}),
      ...networkExtras(draft),
    };
  }
  if (draft.type === 'vmess' || draft.type === 'vless') {
    return {
      ...base,
      uuid: draft.uuid.trim(),
      ...(draft.type === 'vmess' ? { alterId: Number(draft.alterId) || 0, vmessCipher: draft.vmessCipher } : {}),
      network: draft.network,
      tls: draft.tls,
      ...(draft.sni.trim() ? { sni: draft.sni.trim() } : {}),
      ...(draft.type === 'vless' && draft.flow.trim() ? { flow: draft.flow.trim() } : {}),
      ...(draft.type === 'vless' && draft.realityPublicKey.trim()
        ? {
          realityPublicKey: draft.realityPublicKey.trim(),
          ...(draft.realityShortId.trim() ? { realityShortId: draft.realityShortId.trim() } : {}),
        }
        : {}),
      ...transportExtras(draft),
      ...alpnExtras(draft),
      ...(draft.clientFingerprint ? { clientFingerprint: draft.clientFingerprint } : {}),
      ...(draft.skipCertVerify ? { skipCertVerify: true } : {}),
      ...(draft.udp ? { udp: true } : {}),
      ...networkExtras(draft),
    };
  }
  if (draft.type === 'trojan') {
    return {
      ...base,
      password: draft.password,
      network: draft.network,
      ...(draft.sni.trim() ? { sni: draft.sni.trim() } : {}),
      ...transportExtras(draft),
      skipCertVerify: draft.skipCertVerify,
      ...alpnExtras(draft),
      ...(draft.clientFingerprint ? { clientFingerprint: draft.clientFingerprint } : {}),
      ...(draft.udp ? { udp: true } : {}),
      ...networkExtras(draft),
    };
  }
  if (draft.type === 'hysteria2') {
    return {
      ...base,
      password: draft.password,
      ...(draft.sni.trim() ? { sni: draft.sni.trim() } : {}),
      skipCertVerify: draft.skipCertVerify,
      ...(draft.obfs === 'salamander'
        ? { obfs: 'salamander', ...(draft.obfsPassword.trim() ? { obfsPassword: draft.obfsPassword.trim() } : {}) }
        : {}),
      ...(draft.up.trim() ? { up: draft.up.trim() } : {}),
      ...(draft.down.trim() ? { down: draft.down.trim() } : {}),
      ...(draft.ports.trim() ? { ports: draft.ports.trim() } : {}),
      ...(draft.ipVersion ? { ipVersion: draft.ipVersion } : {}),
      ...alpnExtras(draft),
    };
  }
  return {
    ...base,
    ...(draft.username.trim() ? { username: draft.username.trim() } : {}),
    ...(draft.password ? { password: draft.password } : {}),
    tls: draft.tls,
    skipCertVerify: draft.skipCertVerify,
    ...(draft.udp ? { udp: true } : {}),
    ...networkExtras(draft),
  };
}

/** Identity fields every node needs, form or YAML. */
export function nodeIdentityValid(draft: NodeDraft): boolean {
  const port = Number(draft.port);
  return Boolean(draft.name.trim()) && Boolean(draft.server.trim()) && Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** Required fields per protocol: the backend drops the row silently otherwise,
 *  so the dialog refuses to submit an incomplete one. */
export function nodeDraftValid(draft: NodeDraft): boolean {
  if (!nodeIdentityValid(draft)) return false;
  if (draft.type === 'ss') return Boolean(draft.cipher && draft.password);
  if (draft.type === 'vmess' || draft.type === 'vless') return Boolean(draft.uuid.trim());
  if (draft.type === 'trojan' || draft.type === 'hysteria2') return Boolean(draft.password);
  return true;
}
