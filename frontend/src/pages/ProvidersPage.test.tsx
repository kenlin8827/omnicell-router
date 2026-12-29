import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const listProviders = vi.fn();
const createProvider = vi.fn();
const getCredentialStore = vi.fn();
const catalog = vi.fn();
const protocolVocabulary = vi.fn();
const detectProtocols = vi.fn();
const detectFor = vi.fn();

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getAuthSession: vi.fn().mockResolvedValue({ webAuth: { active: false } }),
    },
    opencodeApi: {
      ...actual.opencodeApi,
      listProviders: () => listProviders(),
      createProvider: (payload: unknown) => createProvider(payload),
      getCredentialStore: () => getCredentialStore(),
      catalog: () => catalog(),
      getProtocolVocabulary: () => protocolVocabulary(),
      detectProviderProtocols: (payload: unknown, signal?: AbortSignal) => detectProtocols(payload, signal),
      detectProviderProtocolsFor: (id: string, signal?: AbortSignal) => detectFor(id, signal),
    },
  };
});

import { ProvidersPage } from './ProvidersPage';
import { I18nProvider } from '../i18n/testing';
import { ToastProvider } from '../components/ToastProvider';
import { ConfirmProvider } from '../components/ConfirmProvider';
import type { CredentialHealth, OpenCodeProviderView } from '../lib/api';

const provider = (id: string, connected: boolean): OpenCodeProviderView => ({
  id,
  models: [],
  custom: true,
  defNode: true,
  auth: { connected },
});

/** A def-node row the edit dialog can open — the pencil only renders for `defNode`. */
const defProvider = (id: string, baseURL: string, protocols: string[] = []): OpenCodeProviderView => ({
  id,
  models: [],
  custom: true,
  defNode: true,
  auth: { connected: true },
  baseURL,
  protocols,
});

/** The dialog is portalled, and it carries no role: its overlay marker is the scope. */
const editDialog = () => within(document.querySelector('[data-ocr-dialog]') as HTMLElement);

const renderPage = () =>
  render(
    <MemoryRouter>
      <I18nProvider>
        <ToastProvider>
          <ConfirmProvider>
            <ProvidersPage />
          </ConfirmProvider>
        </ToastProvider>
      </I18nProvider>
    </MemoryRouter>
  );

const fillCustomForm = async () => {
  fireEvent.click(await screen.findByRole('tab', { name: /New custom/ }));
  fireEvent.change(screen.getByPlaceholderText('my-gateway'), { target: { value: 'my-gateway' } });
  fireEvent.change(screen.getByPlaceholderText('https://gateway.example.com/v1'), {
    target: { value: 'https://gw.example.com/v1' },
  });
};

beforeEach(() => {
  localStorage.setItem('ocr_lang', 'en-US');
  // jsdom has no layout: the landing effect scrolls the card into view.
  Element.prototype.scrollIntoView = vi.fn();
  listProviders.mockReset();
  createProvider.mockReset();
  getCredentialStore.mockReset().mockRejectedValue(new Error('store offline'));
  catalog.mockReset().mockResolvedValue({ status: 'ok', source: 'none', providers: [] });
  // Empty vocabulary = the offline default: every protocol takes a credential.
  protocolVocabulary.mockReset().mockResolvedValue([]);
  // Filling a key triggers an async probe; the benign default is a host that refused
  // every mount, so no test sees an unexpected suggestion row.
  detectProtocols.mockReset().mockResolvedValue({
    status: 'ok',
    success: true,
    protocols: { 'openai-chat': 'absent', 'openai-responses': 'absent', 'anthropic-messages': 'absent', 'google-gemini': 'absent', systemone: 'absent' },
  });
  // The edit dialog's probe is a CLICK, so no test may see it fire on its own; the
  // benign default is a host that refused every mount.
  detectFor.mockReset().mockResolvedValue({
    status: 'ok',
    success: true,
    protocols: { 'openai-chat': 'absent', 'openai-responses': 'absent', 'anthropic-messages': 'absent', 'google-gemini': 'absent', systemone: 'absent' },
  });
});

describe('custom provider create landing', () => {
  it('lands on the Connected card when the create carries a key', async () => {
    listProviders.mockResolvedValue({ status: 'ok', configPath: '', providers: [] });
    createProvider.mockResolvedValue({ status: 'ok', success: true });
    renderPage();
    await fillCustomForm();
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });
    // The roster the create's refresh pulls back holds the connected row.
    listProviders.mockResolvedValue({ status: 'ok', configPath: '', providers: [provider('my-gateway', true)] });
    fireEvent.click(screen.getByRole('button', { name: /Create Provider/ }));

    await waitFor(() => expect(createProvider).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: /Connected/ }).getAttribute('aria-selected')).toBe('true')
    );
    await waitFor(() => expect(document.getElementById('provider-card-my-gateway')).not.toBeNull());
  });

  // The probe needs the typed key: an unauthenticated knock answers every mount alike, so
  // it cannot name a protocol. Ordering of the fields is that dependency.
  it('probes only once a key is entered, and hands that key to the probe', async () => {
    listProviders.mockResolvedValue({ status: 'ok', configPath: '', providers: [] });
    renderPage();
    await fillCustomForm();
    // Past the debounce window with an empty key field: a URL alone is not asked. An
    // unauthenticated knock answers every mount alike, so it could only name the host's
    // family — the row would look like a verdict and act like a guess.
    const keyInput = screen.getByPlaceholderText('sk-…');
    // Wait past the debounce window as plain time, not as a DOM claim: which cell sits
    // above which is layout, while the contract is that no key means no dial.
    await new Promise((r) => setTimeout(r, 1200));
    expect(detectProtocols).not.toHaveBeenCalled();

    fireEvent.change(keyInput, { target: { value: 'sk-test' } });
    await waitFor(
      () => expect(detectProtocols).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'sk-test' }), expect.anything()),
      { timeout: 4000 }
    );
  }, 20000);

  it('fills an empty protocol declaration from the verdicts', async () => {
    listProviders.mockResolvedValue({ status: 'ok', configPath: '', providers: [] });
    detectProtocols.mockResolvedValue({
      status: 'ok',
      success: true,
      protocols: {
        'openai-chat': 'absent',
        'openai-responses': 'absent',
        'anthropic-messages': 'present',
        'google-gemini': 'absent',
        systemone: 'absent',
      },
    });
    renderPage();
    await fillCustomForm();
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });

    await waitFor(
      () =>
        expect(detectProtocols).toHaveBeenCalledWith(
          expect.objectContaining({ baseURL: 'https://gw.example.com/v1' }),
          expect.anything()
        ),
      { timeout: 4000 }
    );
    const trigger = screen.getByRole('combobox', { name: /^Protocols/ });
    // An empty declaration is the one the verdict may write: left alone it would mean
    // openai-chat for a host that answered Anthropic, and there is no ordering to break.
    await waitFor(() => expect(within(trigger).getByText('anthropic-messages')).not.toBeNull(), { timeout: 4000 });
    // As the primary wire it is a confirmation, not a clickable chip.
    expect(screen.queryByRole('button', { name: 'anthropic-messages' })).toBeNull();
  }, 20000);

  // An empty field is the one a verdict may write, so a hand-clear is an invitation to
  // re-decide, not a lock: asking again must fill it exactly as the first probe did.
  it('refills a cleared declaration on the next check', async () => {
    listProviders.mockResolvedValue({ status: 'ok', configPath: '', providers: [] });
    detectProtocols.mockResolvedValue({
      status: 'ok',
      success: true,
      protocols: {
        'openai-chat': 'absent',
        'openai-responses': 'absent',
        'anthropic-messages': 'present',
        'google-gemini': 'absent',
        systemone: 'absent',
      },
    });
    renderPage();
    await fillCustomForm();
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });
    const trigger = () => screen.getByRole('combobox', { name: /^Protocols/ });
    await waitFor(() => expect(trigger().textContent).toContain('anthropic-messages'), { timeout: 4000 });

    // Whole-field clear (the per-tag ✕ carries the same title, so it is filtered out).
    const clearField = within(trigger())
      .getAllByTitle('Clear')
      .find((el) => !el.classList.contains('combobox-tag-remove'));
    fireEvent.click(clearField as HTMLElement);
    expect(trigger().querySelectorAll('.combobox-tag').length).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: 'Re-check' }));
    await waitFor(() => expect(detectProtocols).toHaveBeenCalledTimes(2), { timeout: 4000 });
    await waitFor(() => expect(trigger().textContent).toContain('anthropic-messages'), { timeout: 4000 });
  }, 20000);

  // The other half of the rule: a declaration the operator made is never overwritten —
  // `protocols[0]` is the wire the executor dials, so that edit belongs to a click.
  it('leaves a declared protocol list alone when the verdict disagrees', async () => {
    listProviders.mockResolvedValue({ status: 'ok', configPath: '', providers: [] });
    detectProtocols.mockResolvedValue({
      status: 'ok',
      success: true,
      protocols: {
        'openai-chat': 'absent',
        'openai-responses': 'absent',
        'anthropic-messages': 'present',
        'google-gemini': 'absent',
        systemone: 'absent',
      },
    });
    renderPage();
    await fillCustomForm();
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });
    // Declared inside the debounce window, so the verdict arrives over a full list.
    fireEvent.change(screen.getByPlaceholderText('Add custom protocol id (Enter or +)'), { target: { value: 'qoder' } });
    fireEvent.keyDown(screen.getByPlaceholderText('Add custom protocol id (Enter or +)'), { key: 'Enter' });

    await waitFor(
      () => expect(detectProtocols).toHaveBeenCalledWith(expect.objectContaining({ baseURL: 'https://gw.example.com/v1' }), expect.anything()),
      { timeout: 4000 }
    );
    const trigger = screen.getByRole('combobox', { name: /^Protocols/ });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'anthropic-messages' })).not.toBeNull(), { timeout: 4000 });
    expect(within(trigger).getByText('qoder')).not.toBeNull();
    expect(within(trigger).queryByText('anthropic-messages')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'anthropic-messages' }));
    expect(within(trigger).getByText('anthropic-messages')).not.toBeNull();
    expect(within(trigger).getByText('qoder')).not.toBeNull();
  }, 20000);

  // An empty declaration is filled by EVERY verdict, not by the first one: clearing the
  // tags means "decide again", so the row has to be able to answer that on its own terms.
  it('refills a cleared declaration on a re-check', async () => {
    listProviders.mockResolvedValue({ status: 'ok', configPath: '', providers: [] });
    detectProtocols.mockResolvedValue({
      status: 'ok',
      success: true,
      protocols: {
        'openai-chat': 'absent',
        'openai-responses': 'absent',
        'anthropic-messages': 'present',
        'google-gemini': 'absent',
        systemone: 'absent',
      },
    });
    renderPage();
    await fillCustomForm();
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });

    const trigger = () => screen.getByRole('combobox', { name: /^Protocols/ });
    await waitFor(() => expect(trigger().textContent).toContain('anthropic-messages'), { timeout: 4000 });
    await waitFor(() => expect(detectProtocols).toHaveBeenCalledTimes(1));

    // Two Clear affordances exist once a tag is shown (per-tag ✕ and the whole-field ✕).
    const clearField = within(trigger())
      .getAllByTitle('Clear')
      .find((el) => !el.classList.contains('combobox-tag-remove'));
    fireEvent.click(clearField as HTMLElement);
    expect(trigger().querySelectorAll('.combobox-tag')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: /Re-check/ }));
    await waitFor(() => expect(detectProtocols).toHaveBeenCalledTimes(2), { timeout: 4000 });
    await waitFor(() => expect(trigger().textContent).toContain('anthropic-messages'), { timeout: 4000 });
  }, 20000);

  // The form's key field is required on a credential-carrying protocol (the
  // backend refuses such a create: a keyless def cannot route and has no row),
  // so the click must be stopped HERE — never a request the server rejects.
  it('refuses a keyless create before sending it', async () => {
    listProviders.mockResolvedValue({ status: 'ok', configPath: '', providers: [] });
    createProvider.mockResolvedValue({ status: 'ok', success: true });
    renderPage();
    await fillCustomForm();
    fireEvent.click(screen.getByRole('button', { name: /Create Provider/ }));

    // The toast the refusal raises (findByText throws while it is absent).
    await screen.findByText(/API Key is required/);
    expect(createProvider).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: /New custom/ }).getAttribute('aria-selected')).toBe('true')
    );
  });

  // The exemption is backend data: a protocol whose vocabulary row says the wire
  // owns a login-less mode takes no key, so the same keyless click must go out.
  it('sends a keyless create for a login-less protocol', async () => {
    // An empty declaration resolves to openai-chat, so the flag on THAT row is what the
    // gate reads — a credentialless vocabulary row must lift the requirement.
    protocolVocabulary.mockResolvedValue([
      { alias: 'openai-chat', package: 'openai-chat', wire: 'openai-chat', order: 10, credentialless: true },
    ]);
    listProviders.mockResolvedValue({ status: 'ok', configPath: '', providers: [] });
    createProvider.mockResolvedValue({ status: 'ok', success: true });
    renderPage();
    await fillCustomForm();
    fireEvent.click(screen.getByRole('button', { name: /Create Provider/ }));

    await waitFor(() => expect(createProvider).toHaveBeenCalledTimes(1));
    expect(createProvider.mock.calls[0][0]).toMatchObject({ id: 'my-gateway', apiKey: undefined });
  });

  // The gate's SECOND axis is the server's: a credential outlives a def deleted without
  // `purgeAuth`, so an id that is still keyed needs no body key. Refusing that create in
  // the form would block what POST /api/admin/providers accepts — and the hint has to say
  // WHY the field is optional, not borrow the login-less wording.
  it('sends a keyless create when the id already holds a credential', async () => {
    listProviders.mockResolvedValue({ status: 'ok', configPath: '', providers: [provider('my-gateway', true)] });
    createProvider.mockResolvedValue({ status: 'ok', success: true });
    renderPage();
    await fillCustomForm();
    // The key field's hint is an InfoTip (its text is the trigger's aria-label): the
    // gate lifted because a credential is bound, NOT because the wire is login-less.
    await screen.findByRole('button', { name: /already bound to this id/ });
    fireEvent.click(screen.getByRole('button', { name: /Create Provider/ }));

    await waitFor(() => expect(createProvider).toHaveBeenCalledTimes(1));
    expect(createProvider.mock.calls[0][0]).toMatchObject({ id: 'my-gateway', apiKey: undefined });
  });

  // The reset control is the form's only way back from a half-typed def. It must stay
  // hidden while nothing differs from the initial state (two buttons on an empty form
  // is noise), and it must land on the EMPTY declaration — the pristine create form
  // declares no protocol, because that is what "undeclared" means downstream.
  it('resets a dirtied create form back to the empty declaration', async () => {
    listProviders.mockResolvedValue({ status: 'ok', configPath: '', providers: [] });
    createProvider.mockResolvedValue({ status: 'ok', success: true });
    renderPage();
    fireEvent.click(await screen.findByRole('tab', { name: /New custom/ }));
    const protocols = () => screen.getByRole('combobox', { name: /^Protocols/ });
    // The empty trigger shows the placeholder, which names openai-chat, so emptiness is
    // the tag count, never the text.
    const tags = () => protocols().querySelectorAll('.combobox-tag').length;
    expect(screen.queryByRole('button', { name: /Reset form/ })).toBeNull();
    expect(tags()).toBe(0);

    await fillCustomForm();
    const lane = screen.getByPlaceholderText('Add custom protocol id (Enter or +)');
    fireEvent.change(lane, { target: { value: 'qoder' } });
    fireEvent.keyDown(lane, { key: 'Enter' });
    await waitFor(() => expect(protocols().textContent).toContain('qoder'));

    fireEvent.click(screen.getByRole('button', { name: /Reset form/ }));

    expect((screen.getByPlaceholderText('my-gateway') as HTMLInputElement).value).toBe('');
    expect((screen.getByPlaceholderText('https://gateway.example.com/v1') as HTMLInputElement).value).toBe('');
    expect(tags()).toBe(0);
    expect((screen.getByPlaceholderText('sk-…') as HTMLInputElement).value).toBe('');
    expect(createProvider).not.toHaveBeenCalled();
  });
});

describe('def edit dialog protocol detection', () => {
  const openEdit = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Edit provider' }));
    return editDialog();
  };

  // Five upstream knocks per edit would be a surprise, and a probe that ran on open
  // would describe a URL the operator may be about to change.
  it('asks nothing until the trigger beside the field is clicked', async () => {
    listProviders.mockResolvedValue({
      status: 'ok',
      configPath: '',
      providers: [defProvider('my-gateway', 'https://gw.example.com/v1', ['openai-chat'])],
    });
    renderPage();
    const dlg = await openEdit();
    await new Promise((r) => setTimeout(r, 300));
    expect(detectFor).not.toHaveBeenCalled();

    fireEvent.click(dlg.getByRole('button', { name: 'Detect protocols' }));
    // Only the id travels: the route pairs the SAVED url with the bound credential.
    await waitFor(() => expect(detectFor).toHaveBeenCalledWith('my-gateway', expect.anything()));
  }, 20000);

  // `protocols[0]` is the wire a LIVE provider dials, so an edit-time verdict is a
  // chip — never a write into a list the operator already declared.
  it('leaves a declared list alone and offers the verdict as a chip', async () => {
    listProviders.mockResolvedValue({
      status: 'ok',
      configPath: '',
      providers: [defProvider('my-gateway', 'https://gw.example.com/v1', ['openai-chat'])],
    });
    detectFor.mockResolvedValue({
      status: 'ok',
      success: true,
      protocols: {
        'openai-chat': 'present',
        'openai-responses': 'absent',
        'anthropic-messages': 'present',
        'google-gemini': 'absent',
        systemone: 'absent',
      },
    });
    renderPage();
    const dlg = await openEdit();
    fireEvent.click(dlg.getByRole('button', { name: 'Detect protocols' }));

    const trigger = () => editDialog().getByRole('combobox', { name: /^Protocols/ });
    await waitFor(
      () => expect(editDialog().queryByRole('button', { name: 'anthropic-messages' })).not.toBeNull(),
      { timeout: 4000 }
    );
    expect(within(trigger()).getByText('openai-chat')).not.toBeNull();
    expect(within(trigger()).queryByText('anthropic-messages')).toBeNull();

    fireEvent.click(editDialog().getByRole('button', { name: 'anthropic-messages' }));
    expect(within(trigger()).getByText('anthropic-messages')).not.toBeNull();
    expect(within(trigger()).getByText('openai-chat')).not.toBeNull();
  }, 20000);

  // The probe pairs the SAVED url with the bound credential, so a field that has
  // drifted from it must neither be asked nor described.
  it('disables the trigger while the base URL differs from the saved one', async () => {
    listProviders.mockResolvedValue({
      status: 'ok',
      configPath: '',
      providers: [defProvider('my-gateway', 'https://gw.example.com/v1', ['openai-chat'])],
    });
    detectFor.mockResolvedValue({
      status: 'ok',
      success: true,
      protocols: { 'anthropic-messages': 'present' },
    });
    renderPage();
    const dlg = await openEdit();
    fireEvent.click(dlg.getByRole('button', { name: 'Detect protocols' }));
    await waitFor(
      () => expect(editDialog().queryByRole('button', { name: 'anthropic-messages' })).not.toBeNull(),
      { timeout: 4000 }
    );

    fireEvent.change(editDialog().getByDisplayValue('https://gw.example.com/v1'), {
      target: { value: 'https://other.example.com/v1' },
    });
    // A finished verdict renames the one trigger to its re-ask label.
    expect((editDialog().getByRole('button', { name: 'Re-check' }) as HTMLButtonElement).disabled).toBe(true);
    expect(editDialog().queryByRole('button', { name: 'anthropic-messages' })).toBeNull();
    expect(detectFor).toHaveBeenCalledTimes(1);
  }, 20000);

  // A probe that could not run must say WHY: "nothing answered" would be a statement
  // about the host, and a missing credential is not one.
  it('says a missing credential instead of claiming the host is silent', async () => {
    listProviders.mockResolvedValue({
      status: 'ok',
      configPath: '',
      providers: [defProvider('my-gateway', 'https://gw.example.com/v1', [])],
    });
    detectFor.mockRejectedValue(Object.assign(new Error('no key'), { reasonCode: 'no_key' }));
    renderPage();
    await openEdit();
    fireEvent.click(editDialog().getByRole('button', { name: 'Detect protocols' }));

    await editDialog().findByText(/No credential is bound/);
    expect(screen.queryByText(/Inconclusive/)).toBeNull();
  }, 20000);
});

// The credential badge speaks the same vocabulary as the quota page and the peek
// panel: a usable pool leads over an exhausted one (8%, not 0%), and the tooltip
// uses the translated window labels plus the localized balance unit.
describe('credential quota badge', () => {
  // jsdom ships no ResizeObserver; ScrollTable (the credentials dialog) measures columns.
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

  // The 1:1 wire shape of `getCredentialStore`: the envelope carries `store`
  // (CredentialStoreStatus) and inside it `credentials` is the per-provider
  // list, each entry holding the joined `CredentialHealth` rows.
  const quotaStore = (quota: NonNullable<CredentialHealth['quota']>) => ({
    status: 'ok',
    store: {
      kind: 'ocr',
      capabilities: { multiCredential: true, activate: true, reorder: true, weight: true },
      degradedCode: null,
      evidence: { cli: null, file: null, used: 'db-present', lastKnownGood: null },
      excluded: [],
      credentials: [
        {
          providerId: 'workbuddy',
          total: 1,
          routable: 1,
          activeCredentialId: 'c1',
          credentials: [
            {
              id: 'c1',
              providerId: 'workbuddy',
              label: 'main',
              type: 'api',
              active: true,
              routable: true,
              suspect: false,
              disabled: false,
              openModelBreakers: 0,
              quota,
            },
          ],
        },
      ],
      probeResult: null,
      credentialFile: '',
      boundAt: 0,
    },
    reconcile: null,
  });

  // The real workbuddy-cn shape: base and bonus allowances are spent to 0%
  // while the reward pool still holds 505.05 of 5968 (~8.46% → 8%), and
  // TotalCredits (the cash-balance row) mirrors that same 505.05. The badge
  // must show the usable pool (8% left), never the exhausted base pool (0%).
  const workbuddyCredentialQuota: NonNullable<CredentialHealth['quota']> = {
    badge: 'probed',
    windows: [
      { name: '套餐基础积分', nameCode: 'planBase', used: 4000, total: 4000, remainingPct: 0, resetAt: null, unlimited: false },
      { name: '套餐赠送积分', nameCode: 'planBonus', used: 5000, total: 5000, remainingPct: 0, resetAt: null, unlimited: false },
      { name: '平台奖励积分', nameCode: 'benefitCredits', used: 5462.95, total: 5968, remainingPct: (505.05 / 5968) * 100, resetAt: null, unlimited: false },
      { name: '余额（credits）', nameCode: 'balance', nameArg: 'credits', used: 0, total: 505.05, remainingPct: 100, resetAt: null, unlimited: false },
    ],
  };

  // The page's default test locale is en-US; the translated label vocabulary
  // (余额（积分）, 平台奖励积分, …) is covered by quota-window-label.test.ts.
  it('shows the usable pool on the badge and leads the tooltip with it', { timeout: 15000 }, async () => {
    listProviders.mockResolvedValue({ status: 'ok', configPath: '', providers: [provider('workbuddy', true)] });
    getCredentialStore.mockResolvedValue(quotaStore(workbuddyCredentialQuota));
    renderPage();

    // The quota badge rides the credential rows of the Manage credentials dialog.
    const manage = await waitFor(
      () => {
        const btn = document.querySelector('button[title="Manage credentials"]') as HTMLButtonElement | null;
        if (!btn) throw new Error('manage credentials button not rendered');
        return btn;
      },
      { timeout: 5000 }
    );
    await waitFor(() => expect(manage.disabled).toBe(false));
    fireEvent.click(manage);

    // Target the badge by its own gauge text — the tooltip of every quota
    // badge on the page mentions "Platform rewards", so the tooltip alone is
    // not a unique handle; the rendered gauge label is.
    const badge = await waitFor(() => {
      // The dialog inside the overlay is portaled, so the badge can sit outside
      // the overlay's subtree in the DOM; match by the gauge's own text
      // ("8% left" — the labeled remaining plane, never "18%" or a bare "8%")
      // and require the full tooltip shape.
      const el = [...document.querySelectorAll('[title*="Platform rewards"]')].find(
        (n) => n.textContent?.trim() === '8% left' && (n.getAttribute('title') ?? '').includes('Balance (credits)')
      ) as HTMLElement | undefined;
      if (!el) {
        const seen = [...document.querySelectorAll('[title*="Platform rewards"]')].map(
          (n) => [n.tagName, n.getAttribute('data-ocr-dialog') !== null, n.textContent, n.getAttribute('title')]
        );
        throw new Error('quota badge not rendered: ' + JSON.stringify(seen));
      }
      return el;
    });
    const tip = badge.getAttribute('title') ?? '';
    const lines = tip.split('\n');
    // No plan / verified / entry lines are set here: the headline pool leads,
    // then the rest in class order (credit pools first, balance last). The
    // headline appears ONCE — the earlier identity filter (`w !== tightest`)
    // never matched (headlineWindow returns a copy) and printed it twice.
    expect(lines).toEqual([
      'Platform rewards: 8% left · 505 left of 5968',
      'Plan base: 0% left · 0 left of 4000',
      'Plan bonus: 0% left · 0 left of 5000',
      'Balance (credits): 505 credits left',
    ]);
  });
});
