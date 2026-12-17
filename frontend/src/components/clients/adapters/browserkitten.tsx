import { registerClientUiAdapter } from './registry';

registerClientUiAdapter({
  id: 'browserkitten',
  reasonText: {
    browserkitten_not_installed: 'clients.bkErrNotInstalled',
    browserkitten_write_failed: 'clients.bkErrWriteFailed',
  },
  /**
   * BrowserKitten writes bridge files into its unpacked extension folder; the
   * operator clicks Reload once at chrome://extensions. Tell them so in the
   * console's own language and watch the roster briefly so the row flips to
   * the acked state by itself (a bounded 2-minute watch — never a standing
   * poll).
   */
  afterAction: (ctx) => {
    const wantHooked = ctx.action === 'setup';
    ctx.host.watchRoster(
      (row) => row.name === ctx.client.name && !!row.hooked === wantHooked,
      { intervalMs: 2500, timeoutMs: 120_000 },
    );
    const extensionId = typeof ctx.client.extensionId === 'string' ? ctx.client.extensionId.trim() : '';
    return {
      notice: ctx.t(wantHooked ? 'clients.bkReloadApplyNotice' : 'clients.bkReloadRemoveNotice'),
      ttlMs: 20000,
      copy: {
        label: ctx.t('clients.bkCopyExtensionsUrl'),
        text: extensionId ? `chrome://extensions/?id=${encodeURIComponent(extensionId)}` : 'chrome://extensions',
      },
    };
  },
});
