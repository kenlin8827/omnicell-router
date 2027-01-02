import React, { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { AlertTriangle, ArrowRight, Loader2 } from 'lucide-react';
import type { GatewayStatusResponse } from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { ICON_SIZE } from '../lib/icon-size';

/** How long after mount the strip waits before judging the capture state: a
 *  gateway restart needs a few seconds to bring the ingress proxy up and start
 *  the TUN restore, and a successful restore must not flash a warning. A
 *  restore that is waiting on its consent dialog reports `restoring` and gets
 *  its own neutral strip — never the "did not start" warning. */
const SETTLE_MS = 6000;

const SPIN: React.CSSProperties = { animation: 'ocr-spin 0.8s linear infinite' };

/**
 * One strip when the operator's chosen capture mode is TUN but TUN is not
 * running — either the automatic restore is still in flight (typically waiting
 * on the OS consent dialog) or it ended without capture (declined consent,
 * unavailable TUN, failed start). Reads the lightweight `globalProxy.tun`
 * summary that rides on Layout's existing 3 s `/api/admin/status` poll (zero
 * extra requests, zero OS subprocess probes, respects `document.hidden`).
 * Hidden on Global Proxy because the TUN card itself is the prompt there.
 */
export const TunRestartNotice: React.FC<{
  status: Pick<GatewayStatusResponse, 'globalProxy'> | null;
  settleMs?: number;
}> = ({ status, settleMs = SETTLE_MS }) => {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const onGlobalProxyPage = pathname === '/proxy/global' || pathname.startsWith('/proxy/global/');
  const [settled, setSettled] = useState(false);

  useEffect(() => {
    setSettled(false);
    const timer = window.setTimeout(() => setSettled(true), settleMs);
    return () => window.clearTimeout(timer);
  }, [settleMs]);

  const tun = status?.globalProxy?.tun;
  if (onGlobalProxyPage || !settled || !tun) return null;
  if (tun.selected !== true || tun.active === true) return null;
  if (tun.restoring === true) {
    // The restore is still running — most likely sitting on the OS consent
    // dialog. This is not a finished failure; no action is needed but to
    // answer the dialog, so the strip carries no link.
    return (
      <div className="update-banner tun-restart-notice tun-restoring-notice" role="status">
        <Loader2 size={ICON_SIZE['sm']} aria-hidden style={SPIN} />
        <span className="update-banner-text">{t('proxyLog.gpModeTunRestoringNotice')}</span>
      </div>
    );
  }
  return (
    <div className="update-banner tun-restart-notice" role="status">
      <AlertTriangle size={ICON_SIZE['sm']} aria-hidden />
      <span className="update-banner-text">{t('proxyLog.gpModeTunRestartNotice')}</span>
      <Link className="update-banner-link" to="/proxy/global">
        {t('proxyLog.gpModeTunRestartNoticeAction')}
        <ArrowRight size={ICON_SIZE['sm']} aria-hidden />
      </Link>
    </div>
  );
};
