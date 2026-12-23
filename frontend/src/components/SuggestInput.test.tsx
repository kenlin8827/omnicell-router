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
    // Silence IS the empty state — the placeholder and (in the mapping
    // editor) the catalog-empty line carry the explanation. A panel
    // that opens to say "no matches" would be noise.
    expect(screen.queryByRole('option')).toBeNull();
    expect(document.querySelector('[data-suggest-panel]')).toBeNull();
    await user.type(input, 'anything');
    expect(input.value).toBe('anything');
    expect(screen.queryByRole('option')).toBeNull();
  });

  it('opens at the head of a long list even when the current value is at its end', async () => {
    const user = userEvent.setup();
    // A real client catalog: hundreds of observed ids lead, a few shipped
    // presets are appended at the tail, and the current value is one of those
    // tail presets. Jumping to the active row used to hide the whole catalog.
    const observed = Array.from({ length: 293 }, (_, i) => `observed/${i}`);
    const suggestions = [...observed, 'gemini-*-neon', 'gemini-*-carbon'];
    const scrollIntoView = vi.fn(function (this: Element) {
      const list = document.querySelector('[role="listbox"]') as HTMLElement;
      const idx = [...list.children].indexOf(this);
      if (idx >= 0) list.scrollTop = idx * 40;
    });
    Element.prototype.scrollIntoView = scrollIntoView;
    const Harness = () => {
      const [value, setValue] = useState('gemini-*-neon');
      return <SuggestInput value={value} onChange={setValue} suggestions={suggestions} />;
    };
    render(<Harness />);
    const input = screen.getByRole('combobox') as HTMLInputElement;

    await user.click(input);
    const list = document.querySelector('[role="listbox"]') as HTMLElement;
    expect(list.children.length).toBe(suggestions.length);
    expect(list.scrollTop).toBe(0);
    expect(list.children[0]!.textContent).toContain('observed/0');
    expect(scrollIntoView).not.toHaveBeenCalled();

    // Keyboard navigation still scrolls the active row into view.
    await user.keyboard('{ArrowDown}');
    expect(scrollIntoView).toHaveBeenCalled();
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
