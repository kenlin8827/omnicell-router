import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nProvider } from '../i18n/I18nContext';
import { Combobox } from './Combobox';

// jsdom has no layout engine; the panel's scroll-the-active-row effect needs it.
Element.prototype.scrollIntoView = vi.fn();

const OPTIONS = [
  { value: 'normal', label: 'normal' },
  { value: 'hard', label: 'hard' },
  { value: 'frontier', label: 'frontier' },
];

function renderCombobox(props: { allowCustom?: boolean; onChange?: (v: string) => void } = {}) {
  const onChange = props.onChange ?? vi.fn();
  const Harness = () => {
    const [value, setValue] = useState('');
    return (
      <Combobox
        value={value}
        options={OPTIONS}
        allowCustom={props.allowCustom}
        placeholder="pick"
        onChange={(v) => {
          setValue(v);
          onChange(v);
        }}
      />
    );
  };
  render(
    <I18nProvider>
      <Harness />
    </I18nProvider>
  );
  return { onChange: onChange as ReturnType<typeof vi.fn> };
}

describe('Combobox allowCustom', () => {
  it('commits a typed value that is not in the option list', async () => {
    const user = userEvent.setup();
    const { onChange } = renderCombobox({ allowCustom: true });

    await user.click(screen.getByRole('combobox'));
    const filter = screen.getByRole('textbox');
    await user.type(filter, 'gpt-6.1-terra');

    // The typed value is offered as the first row; the listed tiers are
    // filtered out by the same query.
    expect(screen.getByRole('option', { name: /gpt-6\.1-terra/ })).toBeTruthy();

    await user.click(screen.getByRole('option', { name: /gpt-6\.1-terra/ }));
    expect(onChange).toHaveBeenCalledWith('gpt-6.1-terra');
    // The trigger shows the committed custom value, not the placeholder.
    expect(screen.getByRole('combobox').textContent).toContain('gpt-6.1-terra');
  });

  it('commits the typed value with Enter', async () => {
    const user = userEvent.setup();
    const { onChange } = renderCombobox({ allowCustom: true });

    await user.click(screen.getByRole('combobox'));
    await user.type(screen.getByRole('textbox'), 'normal*');
    await user.keyboard('{Enter}');

    expect(onChange).toHaveBeenCalledWith('normal*');
  });

  it('still picks a listed option', async () => {
    const user = userEvent.setup();
    const { onChange } = renderCombobox({ allowCustom: true });

    await user.click(screen.getByRole('combobox'));
    await user.click(screen.getByRole('option', { name: /frontier/ }));

    expect(onChange).toHaveBeenCalledWith('frontier');
  });

  it('shows no custom row when the typed text already is an option', async () => {
    const user = userEvent.setup();
    renderCombobox({ allowCustom: true });

    await user.click(screen.getByRole('combobox'));
    await user.type(screen.getByRole('textbox'), 'hard');

    expect(screen.getAllByRole('option', { name: /hard/ })).toHaveLength(1);
  });

  it('offers no typed row without allowCustom', async () => {
    const user = userEvent.setup();
    renderCombobox();

    await user.click(screen.getByRole('combobox'));
    // Three options stay under the filter threshold, so there is no text input.
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getAllByRole('option')).toHaveLength(3);
  });
});
