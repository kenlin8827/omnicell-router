import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nProvider } from '../i18n/I18nContext';
import { modelOption } from '../lib/model-options';
import { Combobox } from './Combobox';

// jsdom has no layout engine; the panel's scroll-the-active-row effect needs it.
Element.prototype.scrollIntoView = vi.fn();

const OPTIONS = [
  { value: 'normal', label: 'normal' },
  { value: 'hard', label: 'hard' },
  { value: 'frontier', label: 'frontier' },
];

function renderCombobox() {
  const Harness = () => {
    const [value, setValue] = useState('');
    return <Combobox value={value} options={OPTIONS} placeholder="pick" onChange={setValue} />;
  };
  render(
    <I18nProvider>
      <Harness />
    </I18nProvider>
  );
}

describe('Combobox', () => {
  it('is a closed list: no value outside the options can be typed into it', async () => {
    const user = userEvent.setup();
    renderCombobox();

    await user.click(screen.getByRole('combobox'));
    // Three options stay under the filter threshold, so there is no text input…
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getAllByRole('option')).toHaveLength(3);
    // …and nothing typed on the trigger can become a value. Free text that
    // suggestions only help with is SuggestInput's job, not this picker's.
    await user.keyboard('gpt-6.1-terra');
    expect(screen.queryByRole('option', { name: /gpt-6\.1-terra/ })).toBeNull();

    // Picking a listed option is the one way in.
    await user.click(screen.getByRole('option', { name: /frontier/ }));
    expect(screen.getByRole('combobox').textContent).toContain('frontier');
  });

  it('paints the model mark of a picked model row in the trigger and the panel', async () => {
    const user = userEvent.setup();
    const options = [modelOption('acme/qwen3-32b', 'Qwen3 32B')];
    const Harness = () => {
      const [value, setValue] = useState('acme/qwen3-32b');
      return <Combobox value={value} options={options} onChange={setValue} />;
    };
    const { container } = render(
      <I18nProvider>
        <Harness />
      </I18nProvider>
    );
    expect(container.querySelector('img')?.getAttribute('src')).toContain('model-logos/qwen.svg');

    await user.click(screen.getByRole('combobox'));
    expect(screen.getByRole('option').querySelector('img')?.getAttribute('src')).toContain('model-logos/qwen.svg');
  });
});
