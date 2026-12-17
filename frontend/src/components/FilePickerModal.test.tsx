import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nProvider } from '../i18n/I18nContext';
import { FilePickerModal } from './FilePickerModal';
import { api, type FsEntry, type FsListingResponse } from '../lib/api';

function listing(entries: FsEntry[]): FsListingResponse {
  return {
    status: 'ok',
    path: '/models',
    parent: null,
    home: '/home',
    places: [],
    entries,
  };
}

const SPLIT_FILES: FsEntry[] = [
  { name: 'sub', path: '/models/sub', type: 'dir' },
  { name: 'Qwen4-00001-of-00002.gguf', path: '/models/Qwen4-00001-of-00002.gguf', type: 'file', role: 'model' },
  { name: 'Qwen4-00002-of-00002.gguf', path: '/models/Qwen4-00002-of-00002.gguf', type: 'file', role: 'ple' },
  { name: 'notes.txt', path: '/models/notes.txt', type: 'file' },
];

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

function renderPicker(props: Partial<ComponentProps<typeof FilePickerModal>> = {}) {
  return render(
    <I18nProvider>
      <FilePickerModal
        open
        mode="file"
        initialPath="/models"
        onPick={vi.fn()}
        onClose={vi.fn()}
        {...props}
      />
    </I18nProvider>,
  );
}

describe('FilePickerModal role awareness', () => {
  it('filters files to the requested role by default and lets the operator show all files', async () => {
    localStorage.setItem('ocr_lang', 'en');
    const user = userEvent.setup();
    const listSpy = vi.spyOn(api, 'listFsDirectory').mockResolvedValue(listing(SPLIT_FILES));

    renderPicker({ role: 'ple' });

    await screen.findByText('Qwen4-00002-of-00002.gguf');
    expect(listSpy).toHaveBeenCalledWith('/models', expect.objectContaining({ files: true, models: true }));
    expect(screen.getByText('sub')).toBeTruthy();
    expect(screen.queryByText('Qwen4-00001-of-00002.gguf')).toBeNull();
    expect(screen.queryByText('notes.txt')).toBeNull();
    expect(screen.getByText('PLE table')).toBeTruthy();

    const toggle = screen.getByRole('checkbox');
    expect((toggle as HTMLInputElement).checked).toBe(true);
    await user.click(toggle);
    expect(screen.getByText('Qwen4-00001-of-00002.gguf')).toBeTruthy();
    expect(screen.getByText('notes.txt')).toBeTruthy();
  });

  it('clears a hidden selection when the role filter is re-enabled', async () => {
    localStorage.setItem('ocr_lang', 'en');
    const user = userEvent.setup();
    const onPick = vi.fn();
    vi.spyOn(api, 'listFsDirectory').mockResolvedValue(listing(SPLIT_FILES));

    renderPicker({ role: 'ple', onPick });

    await screen.findByText('Qwen4-00002-of-00002.gguf');
    const toggle = screen.getByRole('checkbox');
    await user.click(toggle);
    await user.click(screen.getByText('Qwen4-00001-of-00002.gguf'));
    await user.click(toggle);

    expect(screen.queryByText('Qwen4-00001-of-00002.gguf')).toBeNull();
    const choose = screen.getByRole('button', { name: /Choose file/i }) as HTMLButtonElement;
    expect(choose.disabled).toBe(true);
    await user.click(choose);
    expect(onPick).not.toHaveBeenCalled();
  });

  it('explains when the folder holds no file of the requested role', async () => {
    localStorage.setItem('ocr_lang', 'en');
    vi.spyOn(api, 'listFsDirectory').mockResolvedValue(listing([
      { name: 'Qwen4-00001-of-00002.gguf', path: '/models/Qwen4-00001-of-00002.gguf', type: 'file', role: 'model' },
    ]));

    renderPicker({ role: 'ple' });

    await screen.findByText('No PLE table files in this folder');
    expect(screen.queryByText('Qwen4-00001-of-00002.gguf')).toBeNull();
  });

  it('annotates file roles in model-file mode and picks the file', async () => {
    localStorage.setItem('ocr_lang', 'en');
    const user = userEvent.setup();
    const onPick = vi.fn();
    vi.spyOn(api, 'listFsDirectory').mockResolvedValue(listing([
      { name: 'Demo-Q4_K_M.gguf', path: '/models/Demo-Q4_K_M.gguf', type: 'file', role: 'model' },
      { name: 'mmproj-Demo-F16.gguf', path: '/models/mmproj-Demo-F16.gguf', type: 'file', role: 'projector' },
    ]));

    renderPicker({ models: true, onPick });

    await screen.findByText('mmproj-Demo-F16.gguf');
    expect(screen.getByText('Weights')).toBeTruthy();
    expect(screen.getByText('Vision projector')).toBeTruthy();

    await user.dblClick(screen.getByText('mmproj-Demo-F16.gguf'));
    await waitFor(() => expect(onPick).toHaveBeenCalledWith('/models/mmproj-Demo-F16.gguf'));
  });

  it('keeps ordinary file selection raw: no model flag, filter or role badges', async () => {
    localStorage.setItem('ocr_lang', 'en');
    const listSpy = vi.spyOn(api, 'listFsDirectory').mockResolvedValue(listing([
      { name: 'python.exe', path: '/models/python.exe', type: 'file', role: 'model' },
    ]));

    renderPicker({});

    await screen.findByText('python.exe');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByText('Weights')).toBeNull();
    expect(listSpy.mock.calls[0]?.[1]).not.toHaveProperty('models');
  });
});
