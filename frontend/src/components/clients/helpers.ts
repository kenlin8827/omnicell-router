import type React from 'react';
import type { ClientStatus, PluginViewInfo } from '../../lib/api';
import { pluginClientText } from '../../lib/warnings';

/**
 * Slots to render for a client. An explicit `[]` means the client is
 * slot-less by design (proxy hooks route traffic transparently and keep the
 * client's native models — no model picker).
 */
export const clientSlots = (
  c: ClientStatus | undefined
): { key: string; value?: string; default?: string; description?: string; label?: string }[] =>
  c?.modelSlots ?? [];

/** House small-table styles (mirrors the RateLimitPage TH/TD pair). */
export const SLOT_TH: React.CSSProperties = {
  padding: '6px 10px',
  textAlign: 'left',
  fontSize: 'var(--text-xs)',
  color: 'var(--text-dim)',
  textTransform: 'uppercase',
  letterSpacing: 'var(--tracking-label)',
  borderBottom: '1px solid var(--divider)',
  whiteSpace: 'nowrap',
};

export const SLOT_TD: React.CSSProperties = {
  padding: '6px 10px',
  borderBottom: '1px solid var(--divider)',
  verticalAlign: 'middle',
};

/**
 * Secondary line of a FAMILY card: the products this machine actually has.
 */
export const familyProductLine = (c: ClientStatus): string =>
  (c.products ?? [])
    .filter((p) => p.available !== false)
    .map((p) => p.displayName)
    .join(' · ');

/** Core reasonCodes whose copy stays console-owned (shared by every adapter). */
export const CLIENT_REASON_KEY: Record<string, string> = {
  not_active: 'clients.clientErrNotActive',
  takeover_lost: 'clients.clientErrTakeoverLost',
};

export type ClientTranslateFn = (key: string, params?: Record<string, string | number>) => string;

/** Localize a client setup/teardown failure. Adapter-specific reasonCodes
 *  arrive through the owning UI adapter's `reasonText` map. */
export const clientActionErrorText = (
  err: unknown,
  t: ClientTranslateFn,
  errors: Record<string, string | Record<string, string>> | undefined,
  lang: string,
  reasonText?: Record<string, string>
): string => {
  const e = err as { reasonCode?: string; params?: Record<string, string>; message?: string };
  const declared = e?.reasonCode
    ? pluginClientText(errors?.[e.reasonCode], lang, e.params)
    : undefined;
  if (declared) return declared;
  const key = e?.reasonCode ? (reasonText?.[e.reasonCode] ?? CLIENT_REASON_KEY[e.reasonCode]) : undefined;
  if (key) return t(key, e.params ?? {});
  return t('common.failed') + (e?.message ?? String(err));
};

/** Model-chip lists longer than this render truncated behind a "+N more" chip toggle. */
export const MODEL_CHIP_LIMIT = 12;

/** The gateway's virtual tier namespace (bare alias + tier aliases), canonical order. */
export const VIRTUAL_MODEL_IDS = ['auto', 'lite', 'plus', 'pro', 'ultra'];

/** Same model ids, order-insensitive: the chip wall is an unordered set. */
export function sameModelSelection(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id));
}

/**
 * The `ocr <verb>` launch commands a hook publishes (`ClientHookStatus.launch`).
 */
export const launchCommandsOf = (c: ClientStatus): { primary: string; alt?: string } | null => {
  const verbs = (c.launch ?? []).filter((v) => !(c.launchAliases ?? []).includes(v));
  return verbs.length
    ? { primary: `ocr ${verbs[0]}`, ...(verbs[1] ? { alt: `ocr ${verbs[1]}` } : {}) }
    : null;
};

export interface GatewayPluginState {
  installed: boolean;
  loaded: boolean;
  disabled: boolean;
  /** Full plugin view for the in-place settings drawer (name/version). */
  view: PluginViewInfo | null;
}
