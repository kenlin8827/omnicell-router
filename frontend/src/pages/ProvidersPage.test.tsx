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
import { I18nProvider } from '../i18n/I18nContext';
import { ToastProvider } from '../components/ToastProvider';
import { ConfirmProvider } from '../components/ConfirmProvider';
import type { OpenCodeProviderView } from '../lib/api';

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
