import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SuggestInput } from './SuggestInput';

function Harness({ suggestions = ['http', 'stdio'], onChange }: { suggestions?: string[]; onChange?: (v: string) => void }) {
  const [value, setValue] = useState('');
  return (
    <SuggestInput
      value={value}
      onChange={(v) => {
        setValue(v);
        onChange?.(v);
      }}
      suggestions={suggestions}
      placeholder="transport"
    />
  );
}

describe('SuggestInput', () => {
  it('opens the themed panel and filters suggestions as the user types', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const input = screen.getByRole('combobox') as HTMLInputElement;

    await user.click(input);
    expect(await screen.findByRole('option', { name: 'http' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'stdio' })).toBeTruthy();
    expect(document.querySelector('[data-suggest-panel]')).toBeTruthy();

    await user.type(input, 'st');
    expect(input.value).toBe('st');
    expect(screen.queryByRole('option', { name: 'http' })).toBeNull();
    expect(screen.getByRole('option', { name: 'stdio' })).toBeTruthy();

    await user.click(screen.getByRole('option', { name: 'stdio' }));
    expect(input.value).toBe('stdio');
    expect(screen.queryByRole('option')).toBeNull();
  });

  it('keeps text the suggestions do not contain', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const input = screen.getByRole('combobox') as HTMLInputElement;

    await user.click(input);
    await user.type(input, 'sse');

    expect(input.value).toBe('sse');
    expect(onChange).toHaveBeenLastCalledWith('sse');
    expect(screen.queryByRole('option')).toBeNull();
  });

  it('picks the active suggestion with the keyboard', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const input = screen.getByRole('combobox') as HTMLInputElement;

    await user.click(input);
    await user.keyboard('{ArrowDown}{Enter}');
    expect(input.value).toBe('stdio');
  });

  it('does not open a panel when there is nothing to suggest', async () => {
    const user = userEvent.setup();
    render(<Harness suggestions={[]} />);
    const input = screen.getByRole('combobox') as HTMLInputElement;

    await user.click(input);
    expect(screen.queryByRole('option')).toBeNull();
    await user.type(input, 'anything');
    expect(input.value).toBe('anything');
    expect(screen.queryByRole('option')).toBeNull();
  });

  it('renders a labelled suggestion as label over value, with its status chip', async () => {
    const user = userEvent.setup();
    const Harness = () => {
      const [value, setValue] = useState('');
      return (
        <SuggestInput
          value={value}
          onChange={setValue}
          suggestions={[
            { value: 'gemini-4-neon-medium', label: 'Gemini 4 Neon', badge: 'preset', badgeTip: 'shipped by the plugin' },
            // No label: a one-line row, exactly like a bare string.
            { value: 'plain' },
            'bare-string',
          ]}
        />
      );
    };
    render(<Harness />);
    const input = screen.getByRole('combobox') as HTMLInputElement;

    await user.click(input);
    const rows = screen.getAllByRole('option');
    expect(rows).toHaveLength(3);
    expect(rows[0]!.textContent).toContain('Gemini 4 Neon');
    expect(rows[0]!.textContent).toContain('gemini-4-neon-medium');
    expect(rows[0]!.textContent).toContain('preset');
    expect(rows[0]!.querySelector('[data-tip="shipped by the plugin"]')).toBeTruthy();
    // String suggestions keep their one-line row.
    expect(rows[1]!.textContent).toBe('plain');
    expect(rows[2]!.textContent).toBe('bare-string');

    // The typed query filters on the label as well as the value.
    await user.type(input, 'Neon');
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(input.value).toBe('Neon');
  });
});
