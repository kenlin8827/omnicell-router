/**
 * `ModelEditDialog` delete flow: the confirm lists the model's config
 * references before removing the defs entry; the reference read is advisory
 * (a failed read still lets the delete proceed in a plain confirm).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const listProviderModels = vi.fn();
const modelReferences = vi.fn();
const deleteProviderModel = vi.fn();

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return {
    ...actual,
    opencodeApi: {
      ...actual.opencodeApi,
      listProviderModels: (...args: unknown[]) => listProviderModels(...args),
      modelReferences: (...args: unknown[]) => modelReferences(...args),
      deleteProviderModel: (...args: unknown[]) => deleteProviderModel(...args),
    },
  };
});

import { ModelEditDialog } from './ModelEditDialog';
import { I18nProvider } from '../i18n/testing';
import { ToastProvider } from './ToastProvider';
import { ConfirmProvider } from './ConfirmProvider';

function renderDialog() {
  const onClose = vi.fn();
  const onSaved = vi.fn();
  render(
    <I18nProvider>
      <ToastProvider>
        <ConfirmProvider>
          <ModelEditDialog providerId="acme" modelId="gpt-x" onClose={onClose} onSaved={onSaved} />
        </ConfirmProvider>
      </ToastProvider>
    </I18nProvider>,
  );
  return { onClose, onSaved };
}

/** The confirm overlay's card (the model editor's own portal renders after
 *  it in the DOM, so an unscoped role query can hit the footer button). */
function confirmCard(title: string): HTMLElement {
  const titleEl = screen.getByText(title);
  const card = titleEl.closest('.card');
  if (!card) throw new Error('confirm card not found');
  return card as HTMLElement;
}

beforeEach(() => {
  localStorage.setItem('ocr_lang', 'en-US');
  listProviderModels.mockReset().mockResolvedValue({ status: 'ok', id: 'acme', models: { 'gpt-x': { name: 'GPT X' } } });
  modelReferences.mockReset();
  deleteProviderModel.mockReset().mockResolvedValue({ status: 'ok', success: true });
});

describe('ModelEditDialog delete', () => {
  it('lists config references in the confirm and deletes on confirm', async () => {
    modelReferences.mockResolvedValue({
      status: 'ok',
      model: 'acme/gpt-x',
      references: [
        { kind: 'tier', tier: 'plus', pattern: 'acme/gpt-*' },
        { kind: 'combo', comboId: 'fast' },
      ],
    });
    const { onClose, onSaved } = renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await screen.findByText('Delete model "gpt-x"?');
    expect(screen.getByText(/Still referenced by tier plus \(acme\/gpt-\*\); combo fast\./)).toBeTruthy();

    fireEvent.click(within(confirmCard('Delete model "gpt-x"?')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(deleteProviderModel).toHaveBeenCalledWith('acme', 'gpt-x'));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the plain confirm and deletes when the reference read fails', async () => {
    modelReferences.mockRejectedValue(new Error('boom'));
    const { onClose } = renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await screen.findByText('Delete model "gpt-x"?');
    expect(screen.queryByText(/Still referenced by/)).toBeNull();

    fireEvent.click(within(confirmCard('Delete model "gpt-x"?')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(deleteProviderModel).toHaveBeenCalledWith('acme', 'gpt-x'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not delete when the confirm is cancelled', async () => {
    modelReferences.mockResolvedValue({ status: 'ok', model: 'acme/gpt-x', references: [] });
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await screen.findByText('Delete model "gpt-x"?');
    fireEvent.click(within(confirmCard('Delete model "gpt-x"?')).getByRole('button', { name: 'Cancel' }));
    expect(deleteProviderModel).not.toHaveBeenCalled();
  });
});
