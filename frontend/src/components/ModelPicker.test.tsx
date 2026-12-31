import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nProvider } from '../i18n/testing';
import { ModelPicker, type ModelPickerProps } from './ModelPicker';

// jsdom has no layout engine; the panel's scroll-the-active-row effect needs it.
Element.prototype.scrollIntoView = vi.fn();

const MODELS = [
  { id: 'auto', owned_by: 'omnicell-router', kind: 'auto' },
  { id: 'combo:fast', owned_by: 'omnicell-router', kind: 'combo', members: 3 },
  { id: 'acme/qwen3-32b', owned_by: 'acme', kind: 'model', name: 'Qwen3 32B' },
  { id: 'acme/qwen3-vl', owned_by: 'acme', kind: 'variant', name: 'Qwen3 VL' },
];

const renderPicker = (props: ModelPickerProps) =>
  render(
    <I18nProvider>
      <ModelPicker {...props} />
    </I18nProvider>,
  );

describe('ModelPicker', () => {
  it('defaults to config-bound rows: id on the trigger, only the requested kinds listed', async () => {
    const user = userEvent.setup();
    renderPicker({
      models: MODELS,
      kinds: ['model'],
      value: 'acme/qwen3-32b',
      onChange: () => {},
    });

    // Config-bound is the default: the closed trigger keeps the id, not the name.
    expect(screen.getByRole('combobox').textContent).toContain('acme/qwen3-32b');
    expect(screen.getByRole('combobox').textContent).not.toContain('Qwen3 32B');

    await user.click(screen.getByRole('combobox'));
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0].textContent).toContain('Qwen3 32B');
    expect(options[0].textContent).toContain('acme/qwen3-32b');
  });

  it('renders kind chips + combo member count and lets decorate override a row', async () => {
    const user = userEvent.setup();
    renderPicker({
      models: MODELS,
      value: 'auto',
      decorate: (_, row) =>
        row.id === 'auto' ? { label: 'Automatic', triggerLabel: 'Automatic' } : {},
      onChange: () => {},
    });

    expect(screen.getByRole('combobox').textContent).toContain('Automatic');

    await user.click(screen.getByRole('combobox'));
    const options = screen.getAllByRole('option');
    const combo = options.find((o) => o.textContent?.includes('combo:fast'));
    expect(combo?.textContent).toContain('3 members');
    expect(combo?.textContent?.toLowerCase()).toContain('combo');
    expect(options.find((o) => o.textContent?.includes('Automatic'))?.textContent?.toLowerCase()).toContain('automatic');
  });

  it('keeps an out-of-list current value visible instead of a blank trigger', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const models = [
      ...MODELS,
      { id: 'offline/m1', owned_by: 'offline', kind: 'model', name: 'Offline One' },
    ];
    renderPicker({
      models,
      kinds: ['model'],
      include: (row) => row.owned_by === 'acme',
      value: 'offline/m1',
      onChange,
    });

    expect(screen.getByRole('combobox').textContent).toContain('offline/m1');

    await user.click(screen.getByRole('combobox'));
    const options = screen.getAllByRole('option');
    // The stored value leads the list with its catalog name beside the id.
    expect(options[0].textContent).toContain('Offline One');
    expect(options[0].textContent).toContain('offline/m1');
    // ...and is display-only: an id the list no longer offers cannot be re-picked.
    expect(options[0].getAttribute('aria-disabled')).toBe('true');
    await user.click(options[0]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('display-only mode puts the name on the trigger and emits the picked id', async () => {
    const user = userEvent.setup();
    const picked: string[] = [];
    const Harness = () => {
      const [value, setValue] = useState('acme/qwen3-32b');
      return (
        <ModelPicker
          models={MODELS}
          configBound={false}
          value={value}
          onChange={(v) => {
            picked.push(v);
            setValue(v);
          }}
        />
      );
    };
    render(
      <I18nProvider>
        <Harness />
      </I18nProvider>,
    );

    expect(screen.getByRole('combobox').textContent).toContain('Qwen3 32B');

    await user.click(screen.getByRole('combobox'));
    await user.click(screen.getByRole('option', { name: /Qwen3 VL/ }));
    expect(picked).toEqual(['acme/qwen3-vl']);
  });
});
