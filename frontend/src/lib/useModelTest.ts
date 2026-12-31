import { useState } from 'react';
import { opencodeApi, OcApiError, type ProbeHintCode, type TestProviderResult } from './api';
import { runPool } from './runPool';
import { useI18n } from '../i18n/I18nContext';
import { useConfirm } from '../components/ConfirmProvider';
import { useToast } from '../components/ToastProvider';
import { fmtLatency } from './format';
import { credentialDisplayName, credentialFallbackName } from './credential-name';

type TFn = (key: string, params?: Record<string, string | number>) => string;

/** Probe hint codes → i18n keys (mirrors backend ProbeHintCode, api.ts). */
const PROBE_HINT_KEY: Record<ProbeHintCode, string> = {
  regionBlocked: 'op.probeHintRegion',
  authFailed: 'op.probeHintAuth',
  protocolMismatch: 'op.probeHintProtocol',
  urlModelMismatch: 'op.probeHintUrlModel',
  rateLimited: 'op.probeHintRate',
  upstreamError: 'op.probeHintUpstream',
  businessRejected: 'op.probeHintBusiness',
  endpointNotFound: 'op.probeHintNotFound',
  egressRefused: 'op.probeHintEgressRefused',
};

/** Test-route 400 precondition reasonCodes → i18n keys (console.ts). */
const TEST_REASON_KEY: Record<string, string> = {
  no_testable_model: 'op.reasonNoTestableModel',
  no_base_url: 'op.reasonNoBaseUrl',
  credential_not_testable: 'op.reasonCredentialNotTestable',
  no_enabled_credential: 'op.reasonNoEnabledCredential',
  protocol_invalid: 'op.reasonProtocolInvalid',
  protocol_not_declared: 'op.reasonProtocolNotDeclared',
};

/**
 * Short classification branch of a failed probe: `HTTP <status> —— <category>`.
 * This is what the compact card row shows; the provider's own error body and
 * the rotation trail stay in composeProbeError (hover detail). The label is a
 * CLASSIFICATION only (product rule 2026-10-14: classify, never speculate or
 * instruct). Transport/unroutable failures are single localized branches. Unknown
 * codes stay raw + loud (gap #8 rule).
 */
export const composeProbeErrorShort = (r: TestProviderResult, t: TFn): string => {
  if (r.transportCode === 'timeout') return t('op.probeTimeout', { n: fmtLatency(r.timeoutMs ?? NaN) });
  if (r.transportCode === 'unreachable')
    return t('op.probeUnreachable', { url: r.transportUrl ?? '?', cause: r.transportCause ?? '?' });
  if (r.unroutableCode)
    return t(
      r.unroutableCode === 'unknownPackage' ? 'op.probeUnroutableUnknownPkg' : 'op.probeUnroutableDedicated',
      { npm: r.unroutableNpm || '—' }
    );
  let s = r.httpStatus !== undefined ? `HTTP ${r.httpStatus}` : t('op.testFailMsg');
  if (r.hintCode) s += ` —— ${t(PROBE_HINT_KEY[r.hintCode] ?? r.hintCode)}`;
  return s;
};

/**
 * Full display string: the short classification plus the upstream body and
 * the rotation trail. Surfaces with room (dialogs, tooltips) use this; compact
 * rows use composeProbeErrorShort so a long provider payload cannot turn the
 * card into a red wall.
 */
export const composeProbeError = (r: TestProviderResult, t: TFn): string => {
  const short = composeProbeErrorShort(r, t);
  if (r.transportCode === 'timeout' || r.transportCode === 'unreachable' || r.unroutableCode) return short;
  let s = short;
  if (r.upstreamBody) s += ` | ${r.upstreamBody}`;
  if (r.triedModels && r.triedModels.length > 1) {
    // Catalog rotation can walk many candidates — name a few, count the rest.
    const shown = r.triedModels.slice(0, 5).join(', ');
    const more = r.triedModels.length > 5 ? `, …+${r.triedModels.length - 5}` : '';
    s += ` (${t('op.testRotated', { n: r.triedModels.length, models: shown + more })})`;
  }
  if (r.triedCredentials && r.triedCredentials.length > 1)
    s += ` (${t('op.testRotatedCredentials', {
      n: r.triedCredentials.length,
      credentials: r.triedCredentials
        .map((c) => credentialDisplayName(c, {
          unnamed: credentialFallbackName(c, t('op.credentialUnnamed')),
          machineLogin: t('op.credentialMachineLogin'),
        }))
        .join(', '),
    })})`;
  return s;
};

/** Compose the localized message for a thrown pull/test OcApiError. Unknown
 * reasonCodes fall through to the raw server message. */
export const apiErrorText = (err: unknown, providerId: string, t: TFn): string => {
  const e = err as OcApiError;
  const code = e?.reasonCode;
  if (code && TEST_REASON_KEY[code])
    return t(TEST_REASON_KEY[code], {
      provider: providerId,
      credential: (e.body as any)?.credentialId ?? '',
      protocol: (e.body as any)?.protocol ?? '',
    });
  if (code === 'pull_unreachable') {
    const b = (e.body ?? {}) as { url?: string; cause?: string };
    if (b.url && b.cause) return t('op.probeUnreachable', { url: b.url, cause: b.cause });
    // Older/partial producers may omit url or cause — surface the real server
    // text instead of an unhelpful `Cannot reach ?: ?`.
    return b.cause || e.message || String(err);
  }
  if (code === 'pull_non_json') return t('op.pullNonJson', { url: (e.body as any)?.url ?? '?' });
  if (code === 'pull_http') {
    const b = (e.body ?? {}) as { url?: string; httpStatus?: number; upstreamBody?: string };
    let s = t('op.pullHttp', { url: b.url ?? '?', status: b.httpStatus ?? 0 });
    if (b.upstreamBody) s += ` | ${b.upstreamBody}`;
    return s;
  }
  return e?.message ?? String(err);
};

/**
 * One probe target: provider + optional concrete model. `key` identifies the
 * UI row in the shared state (provider id on /providers, model id inside
 * ProviderModelsDialog, `providerId/modelId` on /models).
 */
export interface ModelTestTarget {
  key: string;
  providerId: string;
  modelId?: string;
  /** Pin the probe to ONE credential row (ProvidersPage credential list); default = let the provider-level probe rotate the enabled chain. */
  credentialId?: string;
  /** Pin the probe wire (provider protocols[] entry); default = primaryProtocol / prefer-native primary. */
  protocol?: string;
}

/** Probe outcome — the ok:false shape also covers HTTP-level failures. */
export interface ModelTestOutcome {
  ok: boolean;
  model?: string;
  /** Wire id the probe actually spoke (api.ts TestProviderResult.kind). */
  kind?: string;
  latencyMs?: number;
  error?: string;
  /** Card-row classification only — keeps long upstream bodies out of the grid. */
  errorShort?: string;
  /** Masked echo of the credential that produced the verdict: the pinned row
   *  (addressed probe) or the chain entry that answered (provider-level probe,
   *  which rotates the enabled chain until one key works). The backend echoes
   *  the full masked CredentialMeta (label, maskedKey, keyHashPrefix, machineLogin)
   *  so every outcome surface can label an unlabeled row identically. */
  credential?: TestProviderResult['credential'];
  /** Egress the probe actually used (backend vocabulary, api.ts). Absent =
   *  unknown: nothing reported an egress (a plugin that owns its socket, e.g. a
   *  spawned vendor daemon, cannot be observed by the core). */
  egress?: 'direct' | 'proxy';
  /** Redacted outbound-proxy origin; only with `egress: 'proxy'`. */
  egressProxy?: string;
}

/**
 * Localized egress branch of a probe verdict lives in `components/EgressIcon.tsx`:
 * one glyph on screen, the redacted endpoint in its hover tip.
 */

const CONCURRENCY = 4;
/** Batch tests above this count fire real inference calls — confirm first. */
const CONFIRM_ABOVE = 20;

/**
 * Shared upstream-connectivity probe state behind every console "Test" button
 * (ProvidersPage providers, ProviderModelsDialog rows, ModelsPage rows). Owns the
 * testing/results/batch state, the toasts and the >N batch confirmation so the
 * three call sites cannot drift apart.
 */
export const useModelTest = () => {
  const { t } = useI18n();
  const confirmDialog = useConfirm();
  const toast = useToast();

  const [testingIds, setTestingIds] = useState<Set<string>>(new Set());
  const [testResults, setTestResults] = useState<Record<string, ModelTestOutcome>>({});
  const [testAll, setTestAll] = useState<{ running: boolean; done: number; total: number }>({
    running: false,
    done: 0,
    total: 0,
  });

  /** True while any probe (single or batch) is in flight. */
  const isBusy = testAll.running || testingIds.size > 0;

  /** Single probe without toasts — shared by the row button and the batch run. */
  const runTest = async (target: ModelTestTarget): Promise<ModelTestOutcome> => {
    setTestingIds((prev) => new Set(prev).add(target.key));
    try {
      const payload: { modelId?: string; credentialId?: string; protocol?: string } = {};
      if (target.modelId) payload.modelId = target.modelId;
      if (target.credentialId) payload.credentialId = target.credentialId;
      if (target.protocol) payload.protocol = target.protocol;
      const r = await opencodeApi.testProvider(target.providerId, Object.keys(payload).length ? payload : undefined);
      // The wire carries machine fields only — compose the localized display
      // ONCE here so every outcome surface (card/badge/toast/title) stays raw.
      const outcome: ModelTestOutcome = r.ok
        ? { ...r }
        : { ...r, error: composeProbeError(r, t), errorShort: composeProbeErrorShort(r, t) };
      setTestResults((prev) => ({ ...prev, [target.key]: outcome }));
      return outcome;
    } catch (err: any) {
      const failed: ModelTestOutcome = { ok: false, error: apiErrorText(err, target.providerId, t) };
      setTestResults((prev) => ({ ...prev, [target.key]: failed }));
      return failed;
    } finally {
      setTestingIds((prev) => {
        const n = new Set(prev);
        n.delete(target.key);
        return n;
      });
    }
  };

  /** One probe + toast. Label: requested model → resolved probe model → key. */
  const testOne = async (target: ModelTestTarget) => {
    const r = await runTest(target);
    if (r.ok) toast.success(t('op.testOkMsg', { model: target.modelId || r.model || target.key, n: fmtLatency(r.latencyMs ?? NaN) }));
    else toast.error(r.error || t('op.testFailMsg'));
  };

  /** Batch probe with bounded concurrency; confirms above `confirmAbove` targets. */
  const testAllTargets = async (targets: ModelTestTarget[], opts?: { confirmAbove?: number }) => {
    if (isBusy || targets.length === 0) return;
    const confirmAbove = opts?.confirmAbove ?? CONFIRM_ABOVE;
    if (targets.length > confirmAbove) {
      const ok = await confirmDialog({
        title: t('op.testAllConfirmTitle', { n: targets.length }),
        description: t('op.testAllConfirmDesc'),
      });
      if (!ok) return;
    }
    setTestAll({ running: true, done: 0, total: targets.length });
    let okCount = 0;
    await runPool(targets, CONCURRENCY, async (x) => {
      const r = await runTest(x);
      if (r.ok) okCount++;
      setTestAll((prev) => ({ ...prev, done: prev.done + 1 }));
    });
    setTestAll((prev) => ({ ...prev, running: false }));
    toast[okCount === targets.length ? 'success' : 'error'](
      t('op.testAllDone', { ok: okCount, n: targets.length })
    );
  };

  return { testingIds, testResults, testAll, isBusy, runTest, testOne, testAllTargets };
};
