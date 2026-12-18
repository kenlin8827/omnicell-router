import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nProvider } from '../i18n/I18nContext';
import { ToastProvider } from './ToastProvider';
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
      <ToastProvider>
        <Harness />
      </ToastProvider>
    </I18nProvider>,
  );
  return { onChange };
}

describe('ModelMappingsEditor', () => {
  it('shows empty catalog hint and allows adding/removing rows when clientModels is empty', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderEditor({ onChange, clientModels: [] });

    expect(screen.getByText(/No mappings yet|还没有映射行/)).toBeTruthy();
    expect(screen.getByText(/No client models observed yet|还没观察到客户端的模型/)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: /Add mapping|添加映射/ }));
    expect(onChange).toHaveBeenLastCalledWith([{ clientId: '', target: '', effort: '', label: '', enabled: true }]);

    await user.click(screen.getByRole('button', { name: /Remove row|删除该行/ }));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('displays client model label alongside id in the picker and supports batch add by wildcard', async () => {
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

    // Open left-side client combobox on the first row and verify both label and id render.
    const triggers = screen.getAllByRole('combobox');
    await user.click(triggers[0]);
    expect(screen.getByText('Hard')).toBeTruthy();
    expect(screen.getByText('hard')).toBeTruthy();

    // Batch pattern input (4th combobox: row clientId, row target, row effort, batch pattern).
    const patternTrigger = triggers[3];
    await user.click(patternTrigger);
    const searchInputs = document.querySelectorAll('input');
    const patternSearch = searchInputs[searchInputs.length - 1] as HTMLInputElement;
    await user.type(patternSearch, '*ar*{Enter}');

    // Select batch target OCR model (5th combobox).
    await user.click(triggers[4]);
    await user.click(screen.getByText('DeepSeek V4'));

    await user.click(screen.getByRole('button', { name: /Add by pattern|按模式添加/ }));
    expect(onChange).toHaveBeenLastCalledWith([
      { clientId: 'normal', target: 'auto', effort: '', label: '', enabled: true },
      { clientId: 'hard', target: 'deepseek/deepseek-v4', effort: '', label: '', enabled: true },
    ]);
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
});
