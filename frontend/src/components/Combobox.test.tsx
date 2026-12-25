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

  it('adds no hover bubble when the visible text already carries the fact', async () => {
    const user = userEvent.setup();
    const options = [
      { value: 'plain', label: 'Plain' },
      { value: 'counted', label: 'Counted', meta: '7' },
    ];
    const Harness = () => {
      const [value, setValue] = useState('plain');
      return <Combobox value={value} options={options} onChange={setValue} />;
    };
    render(
      <I18nProvider>
        <Harness />
      </I18nProvider>
    );
    const trigger = screen.getByRole('combobox');
    // The trigger shows "Plain" — its own value is not a hover bubble.
    expect(trigger.getAttribute('data-tip')).toBeNull();
    await user.click(trigger);
    const rows = screen.getAllByRole('option');
    // Meta renders inline on its row, so neither row carries a bubble.
    expect(rows[1]!.textContent).toContain('7');
    for (const row of rows) expect(row.getAttribute('data-tip')).toBeNull();
  });

  it('bubbles only the fact the trigger or row hides', async () => {
    const user = userEvent.setup();
    const named = modelOption('acme/qwen3-32b', 'Qwen3 32B');
    const bound = modelOption('acme/other', 'Other Model', { configBound: true });
    const Harness = () => {
      const [value, setValue] = useState('acme/qwen3-32b');
      return <Combobox value={value} options={[named, bound]} onChange={setValue} />;
    };
    render(
      <I18nProvider>
        <Harness />
      </I18nProvider>
    );
    const trigger = screen.getByRole('combobox');
    // Display-only trigger shows the name; the id rides the hover tip.
    expect(trigger.textContent).toContain('Qwen3 32B');
    expect(trigger.getAttribute('data-tip')).toBe('acme/qwen3-32b');
    await user.click(trigger);
    const rows = screen.getAllByRole('option');
    expect(rows[0]!.getAttribute('data-tip')).toBe('acme/qwen3-32b');
    // Config-bound row shows name over id inline — no bubble restates them.
    expect(rows[1]!.getAttribute('data-tip')).toBeNull();
    await user.click(rows[1]!);
    // Config-bound trigger shows the id; the hidden name is its hover tip.
    expect(trigger.textContent).toContain('acme/other');
    expect(trigger.getAttribute('data-tip')).toBe('Other Model');
  });

  it('keeps a hoverMetaOnly bubble for meta the panel hides inline', async () => {
    const user = userEvent.setup();
    const options = [
      { value: 'intercept', label: 'Intercept', meta: 'Let the gateway take it over' },
      { value: 'reject', label: 'Reject', meta: 'Refuse the connection' },
    ];
    const Harness = () => {
      const [value, setValue] = useState('intercept');
      return <Combobox value={value} options={options} hoverMetaOnly onChange={setValue} />;
    };
    render(
      <I18nProvider>
        <Harness />
      </I18nProvider>
    );
    const trigger = screen.getByRole('combobox');
    // Trigger text == label; the hidden meta does not bubble from the trigger.
    expect(trigger.getAttribute('data-tip')).toBeNull();
    await user.click(trigger);
    const row = screen.getByRole('option', { name: /Intercept/ });
    expect(row.getAttribute('data-tip')).toBe('Let the gateway take it over');
    expect(row.getAttribute('data-tip-side')).toBe('right');
  });
});
