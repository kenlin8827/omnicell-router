import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nProvider } from '../i18n/I18nContext';
import { ModelMappingsEditor } from './ModelMappingsEditor';
import type { ClientModelOption } from '../lib/api';
import type { MappingRow } from '../lib/plugin-config';

Element.prototype.scrollIntoView = vi.fn();

const OCR_MODELS = [
  { id: 'auto', name: 'Auto', kind: 'alias', efforts: ['low', 'medium', 'high'] },
  { id: 'deepseek/deepseek-v4', name: 'DeepSeek V4', kind: 'registered', efforts: ['none', 'high'] },
];

function renderEditor(props: {
  initialRows?: MappingRow[];
  clientModels?: ClientModelOption[];
  onChange?: (rows: MappingRow[]) => void;
}) {
  const onChange = props.onChange ?? vi.fn();
  const Harness = () => {
    const [rows, setRows] = useState<MappingRow[]>(props.initialRows ?? []);
    return (
      <ModelMappingsEditor
        rows={rows}
        onChange={(next) => {
          setRows(next);
          onChange(next);
        }}
        clientModels={props.clientModels ?? []}
        ocrModels={OCR_MODELS}
      />
    );
  };
  render(
    <I18nProvider>
      <Harness />
    </I18nProvider>,
  );
  return { onChange };
}

describe('ModelMappingsEditor', () => {
  it('keeps one permanent add-row; a client id commits it, removing still works', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderEditor({ onChange, clientModels: [] });

    // No saved rows: the empty-catalog hint shows and the add-row is already
    // there (no button to press first).
    expect(screen.getByText(/No client models observed yet|还没观察到客户端的模型/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Add preset rows|添加预设行/ })).toBeNull();
    const addInputs = () => screen.getAllByPlaceholderText(/Type or pick to add|输入或选择以新增/);
    expect(addInputs()).toHaveLength(1);

    // Typing a client id commits the staging row as a real row and a fresh
    // blank add-row appears beneath it.
    await user.type(addInputs()[0], 'gemini-4x');
    expect(onChange).toHaveBeenLastCalledWith([{ clientId: 'gemini-4x', target: '', effort: '', label: '', enabled: true }]);
    expect(addInputs()).toHaveLength(1);
    expect(screen.getByDisplayValue('gemini-4x')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: /Remove row|删除该行/ }));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('accumulates add-row edits without emitting them until the client id lands', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderEditor({ onChange, clientModels: [] });

    // Picking an OCR target on the blank add-row alone emits nothing — the
    // staging row is editor-local state until it has a client id. Combobox
    // order on an empty table: the client-id input, target, effort.
    const triggers = screen.getAllByRole('combobox');
    await user.click(triggers[1]);
    await user.click(screen.getByText('DeepSeek V4'));
    expect(onChange).not.toHaveBeenCalled();

    // The id landing commits the row WITH the accumulated target.
    const addInput = screen.getAllByPlaceholderText(/Type or pick to add|输入或选择以新增/)[0];
    await user.type(addInput, 'gemini-4x');
    expect(onChange).toHaveBeenLastCalledWith([
      { clientId: 'gemini-4x', target: 'deepseek/deepseek-v4', effort: '', label: '', enabled: true },
    ]);
  });

  it('takes a client id typed straight into the field, or picked from its suggestions', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderEditor({
      onChange,
      clientModels: [
        { id: 'normal', label: 'Normal' },
        { id: 'hard', label: 'Hard' },
      ],
    });

    // The id field is a text input, not a dropdown to open first: typing is
    // direct, with no "use this value" step. Nothing here matches the
    // suggestions, so no panel gets in the way.
    const addInput = screen.getByPlaceholderText(/Type or pick to add|输入或选择以新增/);
    await user.type(addInput, 'gemini-4-*');
    expect(onChange).toHaveBeenLastCalledWith([{ clientId: 'gemini-4-*', target: '', effort: '', label: '', enabled: true }]);
    expect(screen.queryByRole('option')).toBeNull();

    // A fresh blank add-row now sits under the committed row. Opening it shows
    // the suggestions; picking one commits it the same way.
    const blank = screen.getAllByPlaceholderText(/Type or pick to add|输入或选择以新增/);
    expect(blank).toHaveLength(1);
    await user.click(blank[0]);
    expect(screen.getAllByRole('option')).toHaveLength(2);
    await user.click(screen.getByText('Hard'));
    expect(onChange).toHaveBeenLastCalledWith([
      { clientId: 'gemini-4-*', target: '', effort: '', label: '', enabled: true },
      { clientId: 'hard', target: '', effort: '', label: '', enabled: true },
    ]);
  });

  it('displays client model label alongside id in the picker', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderEditor({
      onChange,
      initialRows: [{ clientId: 'normal', target: 'auto', effort: '', label: '', enabled: true }],
      clientModels: [
        { id: 'normal', label: 'Normal' },
        { id: 'hard', label: 'Hard' },
        { id: 'frontier', label: 'Frontier' },
      ],
    });

    // Open the first row's client-id field and verify both label and id render.
    const triggers = screen.getAllByRole('combobox');
    await user.click(triggers[0]);
    expect(screen.getByText('Hard')).toBeTruthy();
    expect(screen.getByText('hard')).toBeTruthy();
  });

  it('toggles individual rows and all rows without discarding or locking row fields', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderEditor({
      onChange,
      initialRows: [
        { clientId: 'normal', target: 'auto', effort: 'high', label: 'Normal OCR', enabled: true },
        { clientId: 'hard', target: 'deepseek/deepseek-v4', effort: '', label: '', enabled: true },
      ],
      clientModels: [],
    });

    const rowToggles = screen.getAllByRole('switch', { name: /Toggle mapping row|启用或禁用此映射/ });
    expect(rowToggles).toHaveLength(2);
    await user.click(rowToggles[0]);
    expect(onChange).toHaveBeenLastCalledWith([
      { clientId: 'normal', target: 'auto', effort: 'high', label: 'Normal OCR', enabled: false },
      { clientId: 'hard', target: 'deepseek/deepseek-v4', effort: '', label: '', enabled: true },
    ]);

    // Inputs on a disabled row stay editable so operators can edit while paused.
    const labelInput = screen.getByDisplayValue('Normal OCR') as HTMLInputElement;
    expect(labelInput.disabled).toBe(false);

    // Header toggle-all disables every row when any row is still enabled (not allEnabled),
    // wait: allEnabled is false when row 0 is disabled, so clicking toggle-all enables all first,
    // then clicking again disables all.
    const toggleAll = screen.getByRole('switch', { name: /Toggle all mappings|全部启用或禁用/ });
    await user.click(toggleAll);
    expect(onChange).toHaveBeenLastCalledWith([
      { clientId: 'normal', target: 'auto', effort: 'high', label: 'Normal OCR', enabled: true },
      { clientId: 'hard', target: 'deepseek/deepseek-v4', effort: '', label: '', enabled: true },
    ]);
    await user.click(toggleAll);
    expect(onChange).toHaveBeenLastCalledWith([
      { clientId: 'normal', target: 'auto', effort: 'high', label: 'Normal OCR', enabled: false },
      { clientId: 'hard', target: 'deepseek/deepseek-v4', effort: '', label: '', enabled: false },
    ]);
  });

  it('picks missing preset rows in a dialog with all checked by default', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderEditor({
      onChange,
      initialRows: [{ clientId: 'gemini-*-neon-*', target: 'auto', effort: '', label: '', enabled: true }],
      clientModels: [
        { id: 'gemini-*-neon-*', label: 'Gemini Neon', preset: true, target: 'ultra' },
        { id: 'gemini-*-carbon-*', label: 'Gemini Carbon', preset: true, target: 'pro' },
        { id: 'gemini-*-helium-*', label: 'Gemini Helium', preset: true, target: 'plus' },
        { id: 'seen', label: 'Seen' },
      ],
    });

    const button = screen.getByRole('button', { name: /Add preset rows|添加预设行/ });
    await user.click(button);
    // Only the missing presets are listed — no observed id, no preset already in the table.
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes).toHaveLength(2);
    expect(boxes.every((box) => box.checked)).toBe(true);

    // Unchecking one narrows the batch; the confirm button names the selection count.
    await user.click(boxes[1]);
    const confirm = screen.getByRole('button', { name: /Add selected preset rows \(1\)|添加所选预设行（1）/ });
    await user.click(confirm);
    // A suggested target is prefilled on the added row and stays editable.
    const expected = [
      { clientId: 'gemini-*-neon-*', target: 'auto', effort: '', label: '', enabled: true },
      { clientId: 'gemini-*-carbon-*', target: 'pro', effort: '', label: '', enabled: true },
    ];
    expect(onChange).toHaveBeenLastCalledWith(expected);
  });

  it('keeps plugin presets out of the official-id picker, and a reported twin keeps its own label', async () => {
    const user = userEvent.setup();
    renderEditor({
      clientModels: [
        { id: 'gemini-*-neon-*', label: 'Gemini Neon', preset: true },
        { id: 'preset-exact', label: 'Shipped label', preset: true },
        // The client reports the same exact id after the plugin shipped it:
        // one row, the client's own label, no mark.
        { id: 'preset-exact', label: 'Reported' },
        { id: 'seen', label: 'Seen' },
      ],
    });

    await user.click(screen.getAllByRole('combobox')[0]);
    // Only the two OFFICIAL (client-reported) ids are offered. A shipped
    // preset is not a client model, so neither its id nor its preset chip
    // appears in the picker; the twin keeps the reported label.
    expect(screen.getAllByRole('option')).toHaveLength(2);
    expect(screen.getAllByText('preset-exact')).toHaveLength(1);
    expect(screen.getByText('Reported')).toBeTruthy();
    expect(screen.queryByText('Shipped label')).toBeNull();
    expect(screen.queryByText('Gemini Neon')).toBeNull();
    expect(screen.getByText('Seen')).toBeTruthy();
    expect(screen.queryByText(/^preset$|^预设$/)).toBeNull();
    // Presets are still reachable through their own dialog.
    expect(screen.getByRole('button', { name: /Add preset rows|添加预设行/ })).toBeTruthy();
  });

  it('hints when only presets ship, and the preset button stays ready', async () => {
    const user = userEvent.setup();
    renderEditor({
      clientModels: [
        { id: 'gemini-*-neon', label: 'Gemini Neon', preset: true },
        { id: 'gemini-*-carbon', label: 'Gemini Carbon', preset: true },
      ],
    });

    // No OFFICIAL id has been reported (fresh client, or a client yet to
    // read its catalog after a plugin reload): the empty-catalog hint
    // shows even though shipped presets exist.
    expect(screen.getByText(/No client models observed yet|还没观察到客户端的模型/)).toBeTruthy();

    // The picker stays SILENT with zero candidates: the empty-catalog
    // line above is the explanation, and a panel that opens to say
    // "no matches" would be noise.
    await user.click(screen.getAllByRole('combobox')[0]);
    expect(screen.queryByRole('option')).toBeNull();
    expect(document.querySelector('[data-suggest-panel]')).toBeNull();

    // The preset dialog button is READY: none of the presets has a row.
    const button = screen.getByRole('button', { name: /Add preset rows|添加预设行/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
  });

  it('greys the preset button only when every preset already has a row', () => {    renderEditor({
      initialRows: [
        { clientId: 'gemini-*-neon', target: 'ultra', effort: '', label: '', enabled: true },
        { clientId: 'gemini-*-carbon', target: 'pro', effort: '', label: '', enabled: true },
      ],
      clientModels: [
        { id: 'gemini-*-neon', label: 'Gemini Neon', preset: true, target: 'ultra' },
        { id: 'gemini-*-carbon', label: 'Gemini Carbon', preset: true, target: 'pro' },
      ],
    });

    const button = screen.getByRole('button', { name: /Add preset rows|添加预设行/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    // The gray state explains itself on hover.
    expect(button.title).toMatch(/All preset rows are already|所有预设行都已在映射表中/);
  });

  it('smart add scaffolds family globs under one target', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderEditor({
      onChange,
      initialRows: [{ clientId: 'claude-opus-*', target: 'auto', effort: '', label: '', enabled: true }],
      clientModels: [
        { id: 'claude-opus-4-8', label: 'Opus' },
        { id: 'claude-opus-4-9', label: 'Opus 2' },
        { id: 'kimi-k3', label: 'Kimi' },
        { id: 'gpt-5.5', label: 'GPT' },
      ],
    });

    await user.click(screen.getByRole('button', { name: /Smart add rows|智能添加行/ }));
    // Two missing families, NONE checked: confirm is disabled
    // until the operator picks. The filter narrows the view;
    // the checks ACCUMULATE across filter edits.
    const boxes = () => screen.getAllByRole('checkbox');
    expect(boxes()).toHaveLength(2);
    expect(boxes().every((box) => !(box as HTMLInputElement).checked)).toBe(true);
    expect(
      (screen.getByRole('button', { name: /Add selected family rows \(0\)|添加所选家族行（0）/ }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    const filter = screen.getByPlaceholderText(/Filter families|过滤家族/);
    await user.type(filter, 'kimi');
    await user.click(boxes()[0]);
    await user.clear(filter);
    await user.click(boxes()[1]);

    await user.click(screen.getByRole('combobox', { name: /Target model|目标模型/ }));
    await user.click(screen.getByRole('option', { name: /^auto$/i }));
    await user.click(screen.getByRole('button', { name: /Add selected family rows \(2\)|添加所选家族行（2）/ }));
    expect(onChange).toHaveBeenLastCalledWith([
      { clientId: 'claude-opus-*', target: 'auto', effort: '', label: '', enabled: true },
      { clientId: 'kimi-k*', target: 'auto', effort: '', label: '', enabled: true },
      { clientId: 'gpt-*', target: 'auto', effort: '', label: '', enabled: true },
    ]);
  });

  it('clear all confirms, then empties the table', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderEditor({
      onChange,
      initialRows: [
        { clientId: 'claude-opus-*', target: 'auto', effort: '', label: '', enabled: true },
        { clientId: 'kimi-k*', target: 'auto', effort: '', label: '', enabled: true },
      ],
      clientModels: [],
    });

    await user.click(screen.getByRole('button', { name: /Clear all|清空全部/ }));
    expect(screen.getByText(/deletes all 2|将删除全部 2 行/)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: /^Clear$|^清空$/ }));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('without rows there is nothing to clear', () => {
    renderEditor({ clientModels: [] });
    expect(screen.queryByRole('button', { name: /Clear all|清空全部/ })).toBeNull();
  });

  it('no rows, no clear button — even when families exist', () => {
    // The header shows for the smart-add button, but clear
    // needs ROWS to clear: zero rows hide it.
    renderEditor({
      clientModels: [
        { id: 'claude-opus-4-8', label: 'Opus' },
        { id: 'kimi-k3', label: 'Kimi' },
      ],
    });
    expect(screen.getByRole('button', { name: /Smart add rows|智能添加行/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Clear all|清空全部/ })).toBeNull();
  });
});
