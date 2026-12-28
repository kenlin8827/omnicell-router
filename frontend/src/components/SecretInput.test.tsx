import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nProvider } from '../i18n/testing';
import { SecretInput, type SecretInputProps } from './SecretInput';

function renderSecret({ value: initial = '', ...props }: Partial<SecretInputProps> = {}) {
  const Harness = () => {
    const [value, setValue] = useState(initial);
    return <SecretInput value={value} onChange={setValue} ariaLabel="secret" {...props} />;
  };
  render(
    <I18nProvider>
      <Harness />
    </I18nProvider>
  );
}

const toggle = () => screen.getByRole('button', { name: /plain text/i });

describe('SecretInput', () => {
  it('masks with CSS on a browser that supports -webkit-text-security', async () => {
    vi.stubGlobal('CSS', { supports: () => true });
    try {
      const user = userEvent.setup();
      renderSecret({ value: 'sk-ocr-1' });
      const input = screen.getByLabelText('secret') as HTMLInputElement;

      // Secret mode is never a password field on such a browser — managers
      // stay away; the mask is the `.secret-mask` class.
      expect(input.type).toBe('text');
      expect(input.classList.contains('secret-mask')).toBe(true);
      expect(input.autocomplete).toBe('off');

      await user.click(toggle());
      expect(input.classList.contains('secret-mask')).toBe(false);
      expect(input.type).toBe('text');
      expect(toggle().getAttribute('aria-pressed')).toBe('true');

      await user.click(toggle());
      expect(input.classList.contains('secret-mask')).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('falls back to a password field where masking text is unsupported, guarded from autofill until focus', async () => {
    vi.stubGlobal('CSS', { supports: () => false });
    try {
      const user = userEvent.setup();
      renderSecret({ value: 'sk-ocr-1' });
      const input = screen.getByLabelText('secret') as HTMLInputElement;

      expect(input.type).toBe('password');
      expect(input.readOnly).toBe(true);

      await user.click(toggle());
      expect(input.type).toBe('text');
      // Revealing does not unlock typing — only focusing the field does.
      expect(input.readOnly).toBe(true);

      await user.click(input);
      expect(input.readOnly).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('hides the value again when focus leaves the field', async () => {
    vi.stubGlobal('CSS', { supports: () => true });
    try {
      const user = userEvent.setup();
      renderSecret({ value: 'sk-ocr-1' });
      const input = screen.getByLabelText('secret') as HTMLInputElement;

      await user.click(input);
      await user.click(toggle());
      expect(input.classList.contains('secret-mask')).toBe(false);

      await user.tab();
      expect(input.classList.contains('secret-mask')).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps a login field a native password input that a manager may fill and save', async () => {
    vi.stubGlobal('CSS', { supports: () => true });
    try {
      const user = userEvent.setup();
      renderSecret({ mode: 'login', value: 'pw' });
      const input = screen.getByLabelText('secret') as HTMLInputElement;

      expect(input.type).toBe('password');
      expect(input.autocomplete).toBe('current-password');
      expect(input.classList.contains('secret-mask')).toBe(false);
      expect(input.readOnly).toBe(false);

      await user.click(toggle());
      expect(input.type).toBe('text');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('can hide the reveal toggle entirely', async () => {
    vi.stubGlobal('CSS', { supports: () => true });
    try {
      const user = userEvent.setup();
      renderSecret({ value: 'sk-ocr-1', revealable: false });
      const input = screen.getByLabelText('secret') as HTMLInputElement;

      expect(screen.queryByRole('button')).toBeNull();
      expect(input.classList.contains('secret-mask')).toBe(true);
      await user.type(input, 'x');
      expect(input.value).toBe('sk-ocr-1x');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
