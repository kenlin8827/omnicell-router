import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

/**
 * The "tighten to allowlist" affordance is a ONE-SHOT migration entry
 * (ADR-0018 Revision 4), and this file pins both halves of that sentence:
 *
 *   1. it renders while the `catch-all-intercepts` finding is present,
 *   2. it is GONE once the finding is gone — no permanently greyed button
 *      sitting under a table that has nothing left to tighten.
 *
 * The finding itself is the backend's (the resolver the live proxy routes call);
 * the page only decides whether to draw the action, which is why the mock here
 * feeds `warnings` straight through.
 */
const getConfig = vi.fn();
const resolveIngressProxyRules = vi.fn();
const getProxyCaMeta = vi.fn();
const getProxyCaInstalled = vi.fn();
const getProxyCaTrust = vi.fn(async (..._args: unknown[]) => ({}));
const copyToClipboard = vi.fn();
const getGlobalProxy = vi.fn();
const exitGlobalProxy = vi.fn();
const getStatus = vi.fn();
const getPluginConfig = vi.fn();
const putPluginConfig = vi.fn();

vi.mock('../../lib/api', () => ({
  api: {
    getConfig: (...a: unknown[]) => getConfig(...a),
    resolveIngressProxyRules: (...a: unknown[]) => resolveIngressProxyRules(...a),
    getStatus: (...a: unknown[]) => getStatus(...a),
    getProxyCaMeta: (...a: unknown[]) => getProxyCaMeta(...a),
    getProxyCaInstalled: (...a: unknown[]) => getProxyCaInstalled(...a),
    getProxyCaTrust: (...a: unknown[]) => getProxyCaTrust(...a),
    getGlobalProxy: (...a: unknown[]) => getGlobalProxy(...a),
    getProxyTimeline: vi.fn(async () => ({ events: [], total: 0 })),
    listGatewayModels: vi.fn(async () => []),
    saveConfig: vi.fn(async () => ({ status: 'ok' })),
    tightenIngressProxyRules: vi.fn(async () => ({ status: 'ok', rules: [], intercept: 'claims', warnings: [] })),
    clearLiveTraffic: vi.fn(async () => ({})),
    enableGlobalProxy: vi.fn(async () => ({})),
    exitGlobalProxy: (...a: unknown[]) => exitGlobalProxy(...a),
  },
  // The claims dialog renders each package's own mark through the shared
  // `/logo` route (the mock never resolves an image, so ProviderLogo's
  // jsdom <img> stays pending — harmless, nothing asserts on pixels).
  opencodeApi: {
    pluginLogoUrl: (id: string) => `/api/admin/plugins/${id}/logo`,
    // `ProviderLogo` recognizes an operator-uploaded mark through this predicate
    // (the backend versions the URL, so equality would miss it). A card that renders
    // one dials it; a mock without the method throws inside the render.
    providerLogoUrl: (id: string) => `/api/admin/opencode/providers/${encodeURIComponent(id)}/logo`,
    isProviderLogoPath: (v: string | undefined, id: string) =>
      !!v && v.startsWith(`/api/admin/opencode/providers/${encodeURIComponent(id)}/logo`),
    getPluginConfig: (...a: unknown[]) => getPluginConfig(...a),
    putPluginConfig: (...a: unknown[]) => putPluginConfig(...a),
  },
}));

vi.mock('../../lib/clipboard', () => ({
  copyToClipboard: (...a: unknown[]) => copyToClipboard(...a),
}));

import { IngressPage } from './IngressPage';
import { I18nProvider } from '../../i18n/I18nContext';
import { ToastProvider } from '../../components/ToastProvider';
import { ConfirmProvider } from '../../components/ConfirmProvider';

// jsdom ships no ResizeObserver; ScrollTable (the claims dialog) measures columns.
if (!('ResizeObserver' in globalThis)) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
}
// jsdom ships no scrollIntoView either; the claims-filter Combobox scrolls its
// active option into view on open (same stub the Combobox tests install).
Element.prototype.scrollIntoView = vi.fn();

const CONFIG = {
  ingressProxy: {
    enabled: true,
    port: 4556,
    host: '127.0.0.1',
    intercept: 'claims',
    rules: [{ match: '*', ingress: 'intercept', egress: 'proxy' }],
    // A key this page does not render: a save must carry it through (the
    // whole section is written, so a dropped key would silently delete it).
    accessLog: { enabled: true, persist: false },
  },
};

const resolveWith = (warnings: { code: string; ruleIndex?: number; detail?: string }[], claimed: string[] = []) =>
  async () => ({
    status: 'ok',
    rules: CONFIG.ingressProxy.rules,
    warnings,
    proxyEnabled: true,
    intercept: 'claims',
    claimed,
    claimSources: [],
    decision: { action: 'direct', tunnel: true, reason: 'fallback' },
  });

const renderPage = () =>
  // The page carries one router <Link> (the pointer to the Model Fallback
  // page), so it needs a router in the tree like every other console page.
  render(
    <MemoryRouter initialEntries={['/proxy/ingress']}>
      <I18nProvider>
        <ToastProvider>
          <ConfirmProvider>
            <IngressPage />
          </ConfirmProvider>
        </ToastProvider>
      </I18nProvider>
    </MemoryRouter>,
  );

describe('IngressPage — tighten is a one-shot migration entry', () => {
  beforeEach(() => {
    getConfig.mockReset().mockResolvedValue(CONFIG);
    resolveIngressProxyRules.mockReset();
    // No CA meta: the wizard stays on its loading label, which is all these
    // tests need (they exercise the rule table, not the trust steps).
    getProxyCaMeta.mockReset().mockResolvedValue(undefined);
    getGlobalProxy.mockReset().mockResolvedValue({ state: 'off', proxyEnabled: true });
    exitGlobalProxy.mockReset().mockResolvedValue({ state: 'off', proxyEnabled: false });
    getStatus.mockReset().mockResolvedValue({ ingressProxy: { running: true } });
    copyToClipboard.mockReset();
    getPluginConfig.mockReset().mockResolvedValue({
      status: 'ok',
      schema: [],
      values: { model: 'auto', egress: 'inherit' },
    });
    putPluginConfig.mockReset().mockResolvedValue({ status: 'ok', values: {}, warnings: [] });
  });

  it('draws the button while `catch-all-intercepts` is reported', async () => {
    resolveIngressProxyRules.mockImplementation(resolveWith([{ code: 'catch-all-intercepts', ruleIndex: 0, detail: '*' }]));
    renderPage();

    expect(await screen.findByRole('button', { name: /tighten to allowlist/i }, { timeout: 3000 })).toBeTruthy();
  });

  it('does not draw it once the table is tight (no finding, no button)', async () => {
    resolveIngressProxyRules.mockImplementation(resolveWith([], ['a.test']));
    renderPage();

    // Wait on a positive artifact of the resolver round-trip (the OTHER button,
    // which is always drawn when claims exist), then assert this one stayed
    // absent — a `queryBy` right after `render` would pass for the wrong reason.
    await screen.findByRole('button', { name: /1 host name\(s\) declared by gateway plugins/i });
    expect(screen.queryByRole('button', { name: /tighten to allowlist/i })).toBeNull();
  });

  it('keeps the claimed-host list behind its own button, not an inline sentence', async () => {
    resolveIngressProxyRules.mockImplementation(resolveWith([], ['api.ai.jetbrains.com.cn', 'api2.cursor.sh']));
    renderPage();

    expect(await screen.findByRole('button', { name: /2 host name\(s\) declared by gateway plugins/i })).toBeTruthy();
  });

  it('shows resolved ingress/egress per claimed host and flags an unhooked client', async () => {
    resolveIngressProxyRules.mockImplementation(async () => ({
      ...(await resolveWith([], ['api2.cursor.sh', 'api.jetbrains.ai', 'api.blocked.test'])()),
      claimSources: [
        {
          pluginId: 'cursor-gateway',
          hosts: ['api2.cursor.sh', 'api.jetbrains.ai', 'api.no-mapping.test'],
          egress: ['proxy', 'direct'],
          clients: [{ name: 'cursor-proxy', displayName: 'Cursor (Proxy Mode)', hooked: true }],
          outcomes: [
            { host: 'api2.cursor.sh', action: 'proxy', tunnel: false, reason: 'claim', egressClaim: 'manifest' },
            { host: 'api.jetbrains.ai', action: 'direct', tunnel: true, reason: 'rule', ruleIndex: 1 },
            // Claimed host the plugin itself declared passthrough (no model
            // mapping / intercept switch off) — a normal state, not a blinded row.
            { host: 'api.no-mapping.test', action: 'proxy', tunnel: true, reason: 'claim', egressClaim: 'manifest' },
          ],
        },
        {
          pluginId: 'qoder-gateway',
          hosts: ['api.blocked.test'],
          egress: [],
          clients: [{ name: 'qoder-proxy', displayName: 'Qoder (Proxy Mode)', hooked: false }],
          outcomes: [
            { host: 'api.blocked.test', action: 'reject', tunnel: false, reason: 'rule', ruleIndex: 2 },
          ],
        },
      ],
    }));
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /3 host name\(s\) declared by gateway plugins/i }));
    expect(await screen.findByText('Ingress')).toBeTruthy();
    expect(screen.getByText('Egress')).toBeTruthy();
    // No standalone claim-status column any more: attachment is an amber
    // InfoTip inside the ingress cell, and only for the gateway whose client
    // is off — the sentence lives in the icon's bubble, not inline.
    expect(screen.queryByText('Claim status')).toBeNull();
    expect(screen.getAllByText('Intercept').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Passthrough').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Reject').length).toBeGreaterThan(0);
    const notes = screen.getAllByRole('button', { name: /not hooked up/i });
    expect(notes).toHaveLength(1);
    expect(notes[0].getAttribute('aria-label')).toContain('Qoder (Proxy Mode)');
    // Both passthrough cells say "Passthrough", but only the rule-blinded one
    // carries the blinded warning; the claim-declared one says the plugin has
    // nothing to decrypt under its config.
    const tips = [...document.querySelectorAll('[data-tip]')].map(el => el.getAttribute('data-tip') ?? '');
    expect(tips.some(t => t.includes('blinded by a passthrough row'))).toBe(true);
    expect(tips.some(t => t.includes('nothing to decrypt'))).toBe(true);
  });

  it('groups the rows per plugin and folds a group without losing the others', async () => {
    resolveIngressProxyRules.mockImplementation(async () => ({
      ...(await resolveWith([], ['api2.cursor.sh', 'api.jetbrains.ai', 'api.blocked.test'])()),
      claimSources: [
        {
          pluginId: 'cursor-gateway',
          hosts: ['api2.cursor.sh', 'api.jetbrains.ai'],
          egress: ['proxy'],
          clients: [],
          outcomes: [
            { host: 'api2.cursor.sh', action: 'proxy', tunnel: false, reason: 'claim', egressClaim: 'manifest' },
            { host: 'api.jetbrains.ai', action: 'direct', tunnel: true, reason: 'rule', ruleIndex: 1 },
          ],
        },
        {
          pluginId: 'qoder-gateway',
          hosts: ['api.blocked.test'],
          egress: [],
          clients: [],
          outcomes: [
            { host: 'api.blocked.test', action: 'reject', tunnel: false, reason: 'rule', ruleIndex: 2 },
          ],
        },
      ],
    }));
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /3 host name\(s\) declared by gateway plugins/i }));
    // One band per plugin, each carrying the plugin id and its host count.
    expect(await screen.findByText('2 host(s)')).toBeTruthy();
    expect(screen.getByText('1 host(s)')).toBeTruthy();
    expect(screen.getByText('api.blocked.test')).toBeTruthy();

    // Folding the one-host band hides only that band's rows: cursor's hosts
    // stay on screen and nothing else disappears.
    fireEvent.click(screen.getByText('1 host(s)'));
    await waitFor(() => expect(screen.queryByText('api.blocked.test')).toBeNull());
    expect(screen.getByText('api2.cursor.sh')).toBeTruthy();
    expect(screen.getByText('api.jetbrains.ai')).toBeTruthy();

    // Unfolding brings the rows back verbatim.
    fireEvent.click(screen.getByText('1 host(s)'));
    expect(await screen.findByText('api.blocked.test')).toBeTruthy();

    // Every band numbers its rows from #1 — a per-group index, never a
    // table-wide counter. (Scoped to the claims table: the rule grid behind
    // the dialog numbers ITS rows the same way.)
    const claimsTable = screen.getByText('api2.cursor.sh').closest('table')!;
    expect(within(claimsTable).getAllByText('#1')).toHaveLength(2);
    expect(within(claimsTable).getAllByText('#2')).toHaveLength(1);

    // Folding again, then picking the plugin in the filter: the pick is a
    // navigation act and must answer with ROWS — never a single closed band
    // that reads as the filter being broken. (The trigger carries no author
    // name — role="combobox" takes none — so it is reached by its visible
    // placeholder text.)
    fireEvent.click(screen.getByText('1 host(s)'));
    await waitFor(() => expect(screen.queryByText('api.blocked.test')).toBeNull());
    fireEvent.click(screen.getByText('All plugins').closest('button')!);
    fireEvent.click(await screen.findByRole('option', { name: /qoder-gateway/ }));
    await waitFor(() => expect(screen.getByText('api.blocked.test')).toBeTruthy());

    // The filter control carries NO hover bubbles at all (hideTips): the
    // selected id is the trigger's own text, and a panel row's meta is a bare
    // count shown inline — bubbling either restates the row.
    const trigger = screen.getAllByText('qoder-gateway')
      .map(el => el.closest('button'))
      .find(b => b?.classList.contains('input'));
    expect(trigger?.getAttribute('data-tip')).toBeNull();
    fireEvent.click(trigger!);
    const opt = await screen.findByRole('option', { name: /qoder-gateway/ });
    expect(opt.getAttribute('data-tip')).toBeNull();
    fireEvent.click(opt);

    // One button sweeps every band on screen, then brings them all back; the
    // bands themselves stay visible while folded (they carry the counts).
    fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }));
    await waitFor(() => expect(screen.queryByText('api.blocked.test')).toBeNull());
    expect(screen.getByText('1 host(s)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Expand all' }));
    expect(await screen.findByText('api.blocked.test')).toBeTruthy();
  });

  it('changes a plugin’s egress from its claim band without folding it', async () => {
    resolveIngressProxyRules.mockImplementation(async () => ({
      ...(await resolveWith([], ['api2.cursor.sh', 'api.no-switch.test'])()),
      claimSources: [
        {
          pluginId: 'cursor-gateway',
          hosts: ['api2.cursor.sh'],
          egress: ['proxy'],
          operatorEgress: 'inherit',
          clients: [],
          outcomes: [
            { host: 'api2.cursor.sh', action: 'proxy', tunnel: false, reason: 'claim', egressClaim: 'manifest' },
          ],
        },
        {
          pluginId: 'no-switch-gateway',
          hosts: ['api.no-switch.test'],
          egress: [],
          clients: [],
          outcomes: [
            { host: 'api.no-switch.test', action: 'direct', tunnel: true, reason: 'claim' },
          ],
        },
      ],
    }));
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /2 host name\(s\) declared by gateway plugins/i }));
    const claimsTable = (await screen.findByText('api2.cursor.sh')).closest('table')!;
    // Only the plugin whose package declares the core egress switch gets the
    // control; the other band has nothing to edit. The band shows only its
    // current value until opened — no standing 3-segment switch in the header.
    const egressPicker = within(claimsTable).getAllByRole('combobox');
    expect(egressPicker).toHaveLength(1);
    expect(egressPicker[0].textContent).toContain('follow');
    expect(within(claimsTable).queryByRole('button', { name: 'direct' })).toBeNull();

    // Picking an egress writes the SAME plugin config field the drawer edits
    // through a full-values PUT, and the click must not toggle the band fold.
    fireEvent.click(egressPicker[0]);
    fireEvent.click(await screen.findByRole('option', { name: 'direct' }));
    await waitFor(() =>
      expect(putPluginConfig).toHaveBeenCalledWith('cursor-gateway', { model: 'auto', egress: 'direct' }),
    );
    expect(getPluginConfig).toHaveBeenCalledWith('cursor-gateway');
    expect(within(claimsTable).getByText('api2.cursor.sh')).toBeTruthy();
    expect(within(claimsTable).getByText('api.no-switch.test')).toBeTruthy();
  });

  it('says nothing is available when the backend rejects a proxy override', async () => {
    resolveIngressProxyRules.mockImplementation(async () => ({
      ...(await resolveWith([], ['api2.cursor.sh'])()),
      claimSources: [
        {
          pluginId: 'cursor-gateway',
          hosts: ['api2.cursor.sh'],
          egress: ['proxy'],
          operatorEgress: 'inherit',
          clients: [],
          outcomes: [
            { host: 'api2.cursor.sh', action: 'proxy', tunnel: false, reason: 'claim', egressClaim: 'manifest' },
          ],
        },
      ],
    }));
    putPluginConfig.mockRejectedValueOnce(new Error('no outbound proxy is configured'));
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /1 host name\(s\) declared by gateway plugins/i }));
    const claimsTable = (await screen.findByText('api2.cursor.sh')).closest('table')!;
    fireEvent.click(within(claimsTable).getByRole('combobox'));
    fireEvent.click(await screen.findByRole('option', { name: 'proxy' }));
    await waitFor(() => expect(putPluginConfig).toHaveBeenCalledWith('cursor-gateway', {
      model: 'auto',
      egress: 'proxy',
    }));
    // The control is driven by the preview response, not local optimism: a
    // refused save leaves the old choice on screen and the refusal surfaces.
    expect(await screen.findByText(/no outbound proxy is configured/)).toBeTruthy();
  });

  it('carries unrendered ingressProxy keys through a save instead of deleting them', async () => {
    resolveIngressProxyRules.mockImplementation(resolveWith([], ['a.test']));
    renderPage();

    await screen.findByRole('button', { name: /Save Ingress Proxy/i });
    fireEvent.click(screen.getByRole('button', { name: /Save Ingress Proxy/i }));

    const saveConfig = (await import('../../lib/api')).api.saveConfig as unknown as {
      mock: { calls: [{ ingressProxy: Record<string, unknown> }][] };
    };
    await waitFor(() => expect(saveConfig.mock.calls.length).toBeGreaterThan(0));
    const payload = saveConfig.mock.calls[0][0];
    expect(payload.ingressProxy.accessLog).toEqual({ enabled: true, persist: false });
    expect(payload.ingressProxy.rules).toEqual([{ match: '*', ingress: 'intercept', egress: 'proxy' }]);
  });

  it('offers direct / proxy / auto for a row’s egress and saves the chosen auto', async () => {
    resolveIngressProxyRules.mockImplementation(resolveWith([]));
    renderPage();

    const pickers = await screen.findAllByRole('combobox');
    const egressPicker = pickers.find((el) => el.textContent?.trim() === 'proxy');
    expect(egressPicker).toBeTruthy();
    fireEvent.click(egressPicker!);
    expect(await screen.findByRole('option', { name: 'auto' })).toBeTruthy();
    fireEvent.click(screen.getByRole('option', { name: 'auto' }));

    fireEvent.click(screen.getByRole('button', { name: /Save Ingress Proxy/i }));
    const saveConfig = (await import('../../lib/api')).api.saveConfig as unknown as {
      mock: { calls: [{ ingressProxy: { rules: unknown } }][] };
    };
    await waitFor(() => expect(saveConfig.mock.calls.length).toBeGreaterThan(0));
    expect(saveConfig.mock.calls[0][0].ingressProxy.rules).toEqual([{ match: '*', ingress: 'intercept', egress: 'auto' }]);
  });
});

/**
 * The setup wizard's whole job is to hand the operator commands to type —
 * env-var snippets, per-OS trust imports. Each one is one click from the
 * clipboard: the well has an overlay glyph, every OS row has one beside the
 * command, and what lands on the clipboard is the command WITH this
 * install's real CA path interpolated (not the `<appData>` placeholder and
 * not the loading label).
 */
describe('IngressPage — setup wizard commands are copyable', () => {
  const CA_PATH = 'D:/ocr-home/ingress-proxy/ca.pem';

  beforeEach(() => {
    getConfig.mockReset().mockResolvedValue(CONFIG);
    resolveIngressProxyRules.mockReset();
    getProxyCaMeta.mockReset().mockResolvedValue({
      path: CA_PATH,
      fingerprintSha256: 'AA:BB:CC',
      subject: 'CN=OmniCellRouter Root CA',
      notBefore: '2026-01-01T00:00:00Z',
      notAfter: '2036-01-01T00:00:00Z',
    });
    copyToClipboard.mockReset().mockResolvedValue(true);
  });

  it('puts the snippet and every OS trust command one click from the clipboard', async () => {
    resolveIngressProxyRules.mockImplementation(resolveWith([]));
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Setup Wizard' }));

    // Shell side is the default: every OS install command is drawn and
    // copyable before any tab is touched.
    const glyphs = await screen.findAllByTitle('Copy');
    for (const g of glyphs) fireEvent.click(g);

    // Code side: one sub-tab click, then the env snippet is copyable too.
    fireEvent.click(screen.getByRole('button', { name: 'Code clients' }));
    const codeGlyphs = await screen.findAllByTitle('Copy');
    for (const g of codeGlyphs) fireEvent.click(g);

    const copied = copyToClipboard.mock.calls.map(c => c[0] as string);
    expect(copied.some(text => text.includes('NODE_EXTRA_CA_CERTS') && text.includes(CA_PATH))).toBe(true);
    expect(copied.some(text => text.includes('certutil') && text.includes(CA_PATH))).toBe(true);
  });

  it('keeps the shell and code trust routes on separate sub-tabs', async () => {
    resolveIngressProxyRules.mockImplementation(resolveWith([]));
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Setup Wizard' }));

    // Default = shell: store commands visible, the code snippet is NOT.
    expect((await screen.findAllByText(/certutil/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/NODE_EXTRA_CA_CERTS/)).toBeNull();

    // Switch to code: env snippet in, store commands (and the uninstall
    // fold, a store operation) out.
    fireEvent.click(screen.getByRole('button', { name: 'Code clients' }));
    expect(await screen.findByText(/NODE_EXTRA_CA_CERTS/)).toBeTruthy();
    expect(screen.queryByText(/certutil/)).toBeNull();
  });

  it('decorates with shell prompts but never copies them into the payload', async () => {
    resolveIngressProxyRules.mockImplementation(resolveWith([]));
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Setup Wizard' }));

    const glyphs = await screen.findAllByTitle('Copy');
    for (const g of glyphs) fireEvent.click(g);

    // The `PS>` / `$` glyphs mark typed commands on screen; the clipboard
    // must receive the command ALONE — pasting a prompt glyph into a real
    // shell is a syntax error waiting for the operator's first paste.
    for (const [text] of copyToClipboard.mock.calls as [string][]) {
      expect(text.startsWith('PS>')).toBe(false);
      expect(text.startsWith('$ ')).toBe(false);
    }

    // The verify step splits its platform-mixed block in two: each half is
    // its own copyable command, prompts per platform.
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    expect(await screen.findByText('Verify & Test')).toBeTruthy();
    copyToClipboard.mockClear();
    const verifyGlyphs = await screen.findAllByTitle('Copy');
    expect(verifyGlyphs.length).toBe(2);
    for (const g of verifyGlyphs) fireEvent.click(g);

    const verifyCopied = copyToClipboard.mock.calls.map(c => c[0] as string);
    expect(verifyCopied.filter(text => text.includes('curl')).length).toBe(2);
    for (const text of verifyCopied) {
      expect(text.startsWith('PS>')).toBe(false);
      expect(text.startsWith('$ ')).toBe(false);
    }
  });

  it('renders verify commands as OS-tagged rows and copies pure commands', async () => {
    resolveIngressProxyRules.mockImplementation(resolveWith([]));
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Setup Wizard' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByText('Verify & Test')).toBeTruthy();

    // Platform attribution is a badge (same row shape as the CA trust step),
    // and the Windows rationale survives as prose OUTSIDE the command well.
    expect(screen.getAllByText('macOS / Linux').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Windows').length).toBeGreaterThan(0);
    expect(await screen.findByText(/local CA carries no revocation info/)).toBeTruthy();

    copyToClipboard.mockClear();
    const glyphs = await screen.findAllByTitle('Copy');
    expect(glyphs.length).toBe(2);
    for (const g of glyphs) fireEvent.click(g);

    // The `#` comment used to ride along in the payload; it is now hint
    // prose, so every copied line is a command that can be pasted as-is.
    const copied = copyToClipboard.mock.calls.map(c => c[0] as string);
    expect(copied).toHaveLength(2);
    for (const text of copied) {
      expect(text.startsWith('curl')).toBe(true);
      expect(text.startsWith('#')).toBe(false);
      expect(text.includes('\n')).toBe(false);
    }
  });

  it('never offers to copy the loading placeholder', async () => {
    getProxyCaMeta.mockReset().mockResolvedValue(undefined); // meta never arrives → step stays on Loading…
    resolveIngressProxyRules.mockImplementation(resolveWith([]));
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Setup Wizard' }));

    // A glyph over "Loading…" would copy a dead string; the well must stay a
    // plain pre until the real CA path is in hand.
    const copiedBeforeClick = copyToClipboard.mock.calls.length;
    expect(copiedBeforeClick).toBe(0);
    expect(screen.queryByTitle('Copy')).toBeNull();
  });
});

describe('IngressPage — OS proxy recovery survives a disabled ingress proxy', () => {
  beforeEach(() => {
    getConfig.mockReset().mockResolvedValue({ ingressProxy: { ...CONFIG.ingressProxy, enabled: false } });
    resolveIngressProxyRules.mockReset().mockImplementation(resolveWith([]));
    getProxyCaMeta.mockReset().mockResolvedValue(undefined);
    getGlobalProxy.mockReset().mockResolvedValue({ state: 'on', proxyEnabled: false, supported: true, caPath: '' });
    exitGlobalProxy.mockReset().mockResolvedValue({ state: 'off', proxyEnabled: false, supported: true, caPath: '' });
    copyToClipboard.mockReset();
  });

  it('offers a direct clear on the default config tab', async () => {
    renderPage();

    // Recovery must not depend on finding the wizard's client-routing sub-route.
    fireEvent.click(await screen.findByRole('button', { name: 'Clear now' }));
    await waitFor(() => expect(exitGlobalProxy).toHaveBeenCalledTimes(1));
  });

  it('keeps the wizard clear panel read-only when it has no steps', async () => {
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Setup Wizard' }));
    expect(await screen.findByRole('button', { name: 'Clear proxy' })).toBeTruthy();
    // Pointing the OS at a port nobody listens on must never be one click away.
    expect(screen.queryByRole('button', { name: 'Enable Global Proxy' })).toBeNull();
  });

  it('says a listener whose saved switch is off is pending stop, not plain running', async () => {
    getConfig.mockResolvedValue({ ingressProxy: { ...CONFIG.ingressProxy, enabled: false } });
    getStatus.mockResolvedValue({
      ingressProxy: { running: true, enabled: false, host: '127.0.0.1', port: 4556, startedAt: Date.now() },
    });
    renderPage();

    expect(await screen.findByText(/disabled — stops after a gateway restart/i)).toBeTruthy();
  });
});

/**
 * The CA inventory panel is a DETECTION surface: one button, one pass, no timer.
 * These tests pin what the operator is allowed to conclude from it —
 *
 *   - an orphan row offers the command that removes it, the active row offers
 *     NOTHING (deleting the signing root breaks every issued certificate),
 *   - "the CA I sign with is in no store" is said OUT LOUD, because that state
 *     makes every intercepted TLS handshake fail,
 *   - a pass that could read nothing says so instead of rendering an empty,
 *     reassuring table.
 */
describe('IngressPage — installed CA detection', () => {
  const ORPHAN_COMMAND = 'certutil -user -delstore Root 1234abcd1234abcd1234abcd1234abcd1234abcd';
  const ACTIVE_SHA1 = 'aaaa1111bbbb2222cccc3333dddd4444eeee5555';
  const REPORT = {
    state: 'ok' as const,
    activeThumbprintSha1: ACTIVE_SHA1,
    checkedAt: 1_800_000_000_000,
    truncated: false,
    stores: [{ store: 'win-user-root' as const, location: 'HKCU\Software\Microsoft\SystemCertificates\Root', status: 'ok' as const, matched: 2 }],
    certs: [
      {
        store: 'win-user-root' as const,
        location: 'HKCU\Software\Microsoft\SystemCertificates\Root',
        thumbprintSha1: ACTIVE_SHA1,
        subject: 'CN=OmniCellRouter Proxy CA, OU=CA 2b6f2b44',
        commonName: 'OmniCellRouter Proxy CA',
        isActive: true,
      },
      {
        store: 'win-user-root' as const,
        location: 'HKCU\Software\Microsoft\SystemCertificates\Root',
        thumbprintSha1: '1234abcd1234abcd1234abcd1234abcd1234abcd',
        subject: 'CN=OmniCellRouter Forward Proxy CA',
        commonName: 'OmniCellRouter Forward Proxy CA',
        isActive: false,
        removeCommand: ORPHAN_COMMAND,
        removeHint: 'elevation' as const,
      },
    ],
  };

  beforeEach(() => {
    getConfig.mockReset().mockResolvedValue(CONFIG);
    resolveIngressProxyRules.mockReset().mockImplementation(resolveWith([]));
    getProxyCaMeta.mockReset().mockResolvedValue(undefined);
    getGlobalProxy.mockReset().mockResolvedValue({ state: 'off', proxyEnabled: true });
    exitGlobalProxy.mockReset().mockResolvedValue({ state: 'off', proxyEnabled: false });
    // `copyToClipboard` is a promise of "did it land"; the page distinguishes the
    // two answers, so the mock must answer one.
    copyToClipboard.mockReset().mockResolvedValue(true);
    getProxyCaInstalled.mockReset();
  });

  it('lists the roots on demand, never before the button is pressed', async () => {
    getProxyCaInstalled.mockResolvedValue(REPORT);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Setup Wizard' }));
    expect(getProxyCaInstalled).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: /Detect installed certs/i }));

    // The ACTIVE row is labelled and carries no removal affordance at all.
    expect(await screen.findByText('Active')).toBeTruthy();
    expect(screen.getByText('Orphan')).toBeTruthy();
    // The action cell is titled with the COMMAND it copies, so a hover shows
    // the destructive text before anyone clicks.
    expect(screen.getAllByTitle(ORPHAN_COMMAND)).toHaveLength(1);
    expect(screen.getByText('In use — not removable')).toBeTruthy();
  });

  it('hands out the orphan command on copy, and never one for the active root', async () => {
    getProxyCaInstalled.mockResolvedValue(REPORT);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Setup Wizard' }));
    fireEvent.click(await screen.findByRole('button', { name: /Detect installed certs/i }));
    fireEvent.click(await screen.findByTitle(ORPHAN_COMMAND));

    await waitFor(() => expect(copyToClipboard).toHaveBeenCalledTimes(1));
    expect(copyToClipboard.mock.calls[0]?.[0]).toBe(ORPHAN_COMMAND);
  });

  it('says the signing CA is missing when no store holds it', async () => {
    getProxyCaInstalled.mockResolvedValue({
      ...REPORT,
      certs: [REPORT.certs[1]!],
    });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Setup Wizard' }));
    fireEvent.click(await screen.findByRole('button', { name: /Detect installed certs/i }));
    expect(await screen.findByText(/no readable trust store has it installed/i)).toBeTruthy();
    // ...and the orphan line stays quiet: two contradictory sentences is a bug.
    expect(screen.queryByText(/are NOT the CA this gateway signs with/i)).toBeNull();
  });

  it('a pass that read nothing warns instead of showing a clean table', async () => {
    getProxyCaInstalled.mockResolvedValue({ state: 'unknown', activeThumbprintSha1: null, checkedAt: 0, truncated: false, certs: [], stores: [] });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Setup Wizard' }));
    fireEvent.click(await screen.findByRole('button', { name: /Detect installed certs/i }));
    expect(await screen.findByText(/NOT proof that nothing is installed/i)).toBeTruthy();
  });

  it('surfaces a failed request instead of an empty result', async () => {
    getProxyCaInstalled.mockRejectedValue(new Error('HTTP 500'));
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Setup Wizard' }));
    fireEvent.click(await screen.findByRole('button', { name: /Detect installed certs/i }));
    expect(await screen.findByText(/Detection failed: HTTP 500/i)).toBeTruthy();
  });
});

/**
 * The CA trust card carries a quiet entry into the SAME inventory panel the
 * wizard renders inline: the table is too large for the rail card, so it opens
 * in a Dialog. Opening the dialog is the ask — the first open runs the pass —
 * while a second open replays the stored result and the panel's own button is
 * the explicit re-run.
 */
describe('IngressPage — CA trust card opens the installed-root inventory', () => {
  const ACTIVE_SHA1 = 'aaaa1111bbbb2222cccc3333dddd4444eeee5555';
  const REPORT = {
    state: 'ok' as const,
    activeThumbprintSha1: ACTIVE_SHA1,
    checkedAt: 1_800_000_000_000,
    truncated: false,
    stores: [{ store: 'win-user-root' as const, location: 'HKCU\\Software\\Microsoft\\SystemCertificates\\Root', status: 'ok' as const, matched: 1 }],
    certs: [
      {
        store: 'win-user-root' as const,
        location: 'HKCU\\Software\\Microsoft\\SystemCertificates\\Root',
        thumbprintSha1: ACTIVE_SHA1,
        subject: 'CN=OmniCellRouter Proxy CA, OU=CA 2b6f2b44',
        commonName: 'OmniCellRouter Proxy CA',
        isActive: true,
      },
    ],
  };

  beforeEach(() => {
    getConfig.mockReset().mockResolvedValue(CONFIG);
    resolveIngressProxyRules.mockReset().mockImplementation(resolveWith([]));
    getProxyCaMeta.mockReset().mockResolvedValue(undefined);
    getGlobalProxy.mockReset().mockResolvedValue({ state: 'off', proxyEnabled: true });
    exitGlobalProxy.mockReset().mockResolvedValue({ state: 'off', proxyEnabled: false });
    copyToClipboard.mockReset().mockResolvedValue(true);
    getProxyCaTrust.mockReset().mockResolvedValue({});
    getProxyCaInstalled.mockReset();
  });

  it('opens the dialog from the trust card without the wizard, running the pass on the first open', async () => {
    getProxyCaInstalled.mockResolvedValue(REPORT);
    renderPage();

    const entry = await screen.findByRole('button', { name: /Check installed certs/i });
    expect(getProxyCaInstalled).not.toHaveBeenCalled();

    fireEvent.click(entry);
    expect(await screen.findByText('Installed CA certificates')).toBeTruthy();
    expect(await screen.findByText('Active')).toBeTruthy();
    expect(getProxyCaInstalled).toHaveBeenCalledTimes(1);
    // The wizard dialog stayed closed: its trust-step copy is not in the tree.
    expect(screen.queryByText(/proxied clients must trust it/)).toBeNull();
  });

  it('keeps the stored result on reopen; the panel button is the explicit re-run', async () => {
    getProxyCaInstalled.mockResolvedValue(REPORT);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: /Check installed certs/i }));
    await screen.findByText('Active');
    fireEvent.click(screen.getByRole('button', { name: /Detect installed certs/i }));
    await waitFor(() => expect(getProxyCaInstalled).toHaveBeenCalledTimes(2));
  });

  it('the trust card entry stays reachable when the trust probe itself failed', async () => {
    // A rejected trust probe clears `caTrust` to null; the inventory entry is
    // independent of that probe and must still be drawn (no chip, no recheck).
    getProxyCaTrust.mockRejectedValue(new Error('probe failed'));
    getProxyCaInstalled.mockResolvedValue(REPORT);
    renderPage();

    expect(await screen.findByRole('button', { name: /Check installed certs/i })).toBeTruthy();
  });
});

describe('IngressPage — claim-ingress-blinded renders on the offending row', () => {
  beforeEach(() => {
    getConfig.mockReset().mockResolvedValue(CONFIG);
    resolveIngressProxyRules.mockReset();
    getProxyCaMeta.mockReset().mockResolvedValue(undefined);
    getGlobalProxy.mockReset().mockResolvedValue({ state: 'off', proxyEnabled: true });
    exitGlobalProxy.mockReset().mockResolvedValue({ state: 'off', proxyEnabled: false });
    getStatus.mockReset().mockResolvedValue({ ingressProxy: { running: true } });
    copyToClipboard.mockReset();
  });

  it('prints the blinding sentence for the specific row that blinds a claimed host', async () => {
    resolveIngressProxyRules.mockImplementation(resolveWith([
      { code: 'claim-ingress-blinded', ruleIndex: 0, detail: 'api2.cursor.sh' },
    ]));
    renderPage();
    expect(await screen.findByText(/Passthrough blinds it/i)).toBeTruthy();
  });
});
