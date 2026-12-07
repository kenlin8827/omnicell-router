/**
 * Migration v9 → v10 (ADR-0008 §3) — the inbound proxy stops authenticating.
 *
 * v9 still carried `ingressProxy.requireCredential`, the strict-mode switch that
 * demanded an OCR API key as the Basic password on EVERY connection. The
 * inbound proxy is now a loopback-only transport that authenticates nobody, so
 * the key has no meaning left and must not survive into a saved file.
 *
 * This step REMOVES it and says so. Silence would be the worst outcome: an
 * install that had the switch ON believed every connection was credential-gated,
 * and it now lands on a listener whose only boundary is the loopback bind. The
 * warning is the operator's notice that model identity moved to the
 * client-gateway plugin's own bound key (`accountKeyId`).
 *
 * Layout: nothing is added (the key is being retired, not replaced), so the v10
 * layout equals the v9 layout. The transform walks `ingressProxy` and deletes
 * the key, leaving every other value exactly where it was — a file that never
 * had it migrates as the identity (the idempotence contract the migration tests
 * pin).
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends. schema.ts binds `SECTION_MOVES_V10` as the CURRENT layout.
 */
import { SECTION_MOVES_V9, type DiskConfigV9 } from './v8-to-v9.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';
import type { IngressProxyConfig } from '../types.js';

/**
 * THE v10 layout: v9's moves, with the inbound proxy's disk section RENAMED.
 *
 * `client.forwardProxy` becomes `client.ingressProxy` on disk (and the runtime
 * flat key `forwardProxy` becomes `ingressProxy`): the name now says which
 * direction the listener faces, and it pairs with the outbound egress vocabulary
 * (`egressProxyFor` on the host SDK). The RENAME lives here, in the step that
 * ships it, because the chain only appends — v0→v1's table is frozen and still
 * describes a `client.forwardProxy` that `migrate()` below rewrites.
 */
export const SECTION_MOVES_V10: ReadonlyArray<SectionMove> = SECTION_MOVES_V9.map(
  ([disk, runtime]): SectionMove =>
    disk === 'client.forwardProxy' ? ['client.ingressProxy', 'ingressProxy'] : [disk, runtime]
);

/**
 * Disk format of schemaVersion 10 = the v9 shape with the section renamed. The
 * retired `requireCredential` key is gone from the shared `IngressProxyConfig`
 * type, so there is nothing to subtract there; the transform below both cleans
 * up a file that still carries it AND moves the section to its new name.
 */
export type DiskConfigV10 = Omit<DiskConfigV9, 'client' | 'forwardProxy'> & {
  client?: Omit<NonNullable<DiskConfigV9['client']>, 'forwardProxy'> & { ingressProxy?: IngressProxyConfig };
  ingressProxy?: IngressProxyConfig;
};

export const migrationV9ToV10: Migration = {
  from: 9,
  to: 10,
  warn: [
    'schemaVersion 10 retires forwardProxy.requireCredential: the inbound proxy authenticates NOBODY and binds loopback only (ADR-0008 §3). ' +
      'Identity for proxy-borne completions now comes solely from the client-gateway plugin\'s bound key (accountKeyId)',
    'schemaVersion 10 renames the inbound proxy section to `ingressProxy` (was `forwardProxy`): same settings, same values, a name that says which direction the listener faces',
  ],
  migrate: (raw) => {
    const disk = { ...raw } as Record<string, unknown>;

    // The retired switch may sit in either spelling: the flat pre-v1 shape or
    // the grouped one. Clean both, then move the section to its new name.
    const strip = (section: unknown): Record<string, unknown> | undefined => {
      if (!section || typeof section !== 'object' || Array.isArray(section)) return undefined;
      const { requireCredential: _retired, ...rest } = section as Record<string, unknown>;
      return rest;
    };

    const flat = strip(disk.forwardProxy);
    if (flat) {
      delete disk.forwardProxy;
      disk.ingressProxy = flat;
    }

    const client = disk.client;
    if (client && typeof client === 'object' && !Array.isArray(client)) {
      const grouped = strip((client as Record<string, unknown>).forwardProxy);
      if (grouped) {
        const nextClient = { ...(client as Record<string, unknown>) };
        delete nextClient.forwardProxy;
        nextClient.ingressProxy = grouped;
        disk.client = nextClient;
      }
    }

    return disk;
  },
};
