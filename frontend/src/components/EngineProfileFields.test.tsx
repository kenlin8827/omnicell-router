import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nProvider } from '../i18n/I18nContext';
import { ToastProvider } from './ToastProvider';
import { EngineProfileFields } from './EngineProfileFields';
import { api, type LocalEngineProfileGroup, type LocalInstalledModel } from '../lib/api';

// jsdom has no layout engine; Combobox scrolls active options on open.
Element.prototype.scrollIntoView = vi.fn();

function makeModel(
  id = 'model-1',
  profiles?: Record<string, Record<string, unknown>>,
): LocalInstalledModel {
  return {
    id,
    name: id,
    repo: 'local-import',
    filename: `${id}.gguf`,
    filePath: `/models/${id}.gguf`,
    size: 1024,
    downloadedAt: 1_700_000_000_000,
    ...(profiles ? { profiles } : {}),
  };
}

function visionGroups(includeKv = false): LocalEngineProfileGroup[] {
  const groups: LocalEngineProfileGroup[] = [
    {
      id: 'vision',
      label: 'Vision',
      fields: [
        {
          key: 'visionDevice',
          label: 'Vision device',
          kind: 'select',
          defaultValue: 'auto',
          options: [
            { value: 'auto', label: 'Auto' },
            { value: 'gpu', label: 'GPU (Fast)' },
            { value: 'cpu', label: 'CPU (Keep VRAM free)' },
          ],
        },
      ],
    },
  ];
  if (includeKv) {
    groups.push({
      id: 'kv',
      label: 'KV cache',
      fields: [
        {
          key: 'kv',
          label: 'KV format',
          kind: 'select',
          defaultValue: 'fp16',
          options: [
            { value: 'fp16', label: 'fp16' },
            { value: 'q8_0', label: 'q8_0' },
          ],
        },
      ],
    });
  }
  return groups;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('EngineProfileFields', () => {
  it('preserves unsaved select edits across parent poll rerenders with fresh groups and cloned model', async () => {
    const user = userEvent.setup();
    const initialModel = makeModel('model-1', { 'poly-strata-engine': {} });

    const view = render(
      <I18nProvider>
        <ToastProvider>
          <EngineProfileFields
            model={initialModel}
            engine="poly-strata-engine"
            engineName="PolyStrata"
            intro="Launch options"
            groups={visionGroups()}
            onSaved={vi.fn()}
          />
        </ToastProvider>
      </I18nProvider>,
    );

    const trigger = () => screen.getByRole('combobox');
    expect(trigger().textContent).toContain('Auto');

    await user.click(trigger());
    await user.click(screen.getByRole('option', { name: 'CPU (Keep VRAM free)' }));
    expect(trigger().textContent).toContain('CPU (Keep VRAM free)');

    // Simulate the 2-second poll updating unrelated parent state and handing
    // down fresh array/model clones with unchanged profile content.
    view.rerender(
      <I18nProvider>
        <ToastProvider>
          <EngineProfileFields
            model={makeModel('model-1', { 'poly-strata-engine': {} })}
            engine="poly-strata-engine"
            engineName="PolyStrata"
            intro="Launch options"
            groups={visionGroups()}
            onSaved={vi.fn()}
          />
        </ToastProvider>
      </I18nProvider>,
    );
    expect(trigger().textContent).toContain('CPU (Keep VRAM free)');

    await user.click(trigger());
    await user.click(screen.getByRole('option', { name: 'GPU (Fast)' }));
    expect(trigger().textContent).toContain('GPU (Fast)');

    view.rerender(
      <I18nProvider>
        <ToastProvider>
          <EngineProfileFields
            model={makeModel('model-1', { 'poly-strata-engine': {} })}
            engine="poly-strata-engine"
            engineName="PolyStrata"
            intro="Launch options"
            groups={visionGroups()}
            onSaved={vi.fn()}
          />
        </ToastProvider>
      </I18nProvider>,
    );
    expect(trigger().textContent).toContain('GPU (Fast)');
  });

  it('initializes newly added schema fields while keeping unsaved edits', async () => {
    const user = userEvent.setup();

    const view = render(
      <I18nProvider>
        <ToastProvider>
          <EngineProfileFields
            model={makeModel('model-1')}
            engine="poly-strata-engine"
            engineName="PolyStrata"
            intro="Launch options"
            groups={visionGroups(false)}
            onSaved={vi.fn()}
          />
        </ToastProvider>
      </I18nProvider>,
    );

    await user.click(screen.getByRole('combobox'));
    await user.click(screen.getByRole('option', { name: 'CPU (Keep VRAM free)' }));
    expect(screen.getByRole('combobox').textContent).toContain('CPU (Keep VRAM free)');

    // Narrowed plan.fields arrives and introduces KV cache group.
    view.rerender(
      <I18nProvider>
        <ToastProvider>
          <EngineProfileFields
            model={makeModel('model-1')}
            engine="poly-strata-engine"
            engineName="PolyStrata"
            intro="Launch options"
            groups={visionGroups(true)}
            onSaved={vi.fn()}
          />
        </ToastProvider>
      </I18nProvider>,
    );

    const comboboxes = screen.getAllByRole('combobox');
    expect(comboboxes).toHaveLength(2);
    expect(comboboxes[0].textContent).toContain('CPU (Keep VRAM free)');
    expect(comboboxes[1].textContent).toContain('fp16');
  });

  it('resets form values when switching model or engine', async () => {
    const user = userEvent.setup();

    const view = render(
      <I18nProvider>
        <ToastProvider>
          <EngineProfileFields
            model={makeModel('model-1')}
            engine="poly-strata-engine"
            engineName="PolyStrata"
            intro="Launch options"
            groups={visionGroups()}
            onSaved={vi.fn()}
          />
        </ToastProvider>
      </I18nProvider>,
    );

    await user.click(screen.getByRole('combobox'));
    await user.click(screen.getByRole('option', { name: 'CPU (Keep VRAM free)' }));
    expect(screen.getByRole('combobox').textContent).toContain('CPU (Keep VRAM free)');

    // Switch to another model that has `gpu` stored.
    view.rerender(
      <I18nProvider>
        <ToastProvider>
          <EngineProfileFields
            model={makeModel('model-2', { 'poly-strata-engine': { visionDevice: 'gpu' } })}
            engine="poly-strata-engine"
            engineName="PolyStrata"
            intro="Launch options"
            groups={visionGroups()}
            onSaved={vi.fn()}
          />
        </ToastProvider>
      </I18nProvider>,
    );
    expect(screen.getByRole('combobox').textContent).toContain('GPU (Fast)');

    // Switch engine where nothing is stored yet: falls back to field default ('Auto').
    view.rerender(
      <I18nProvider>
        <ToastProvider>
          <EngineProfileFields
            model={makeModel('model-2', { 'poly-strata-engine': { visionDevice: 'gpu' } })}
            engine="other-engine"
            engineName="OtherEngine"
            intro="Launch options"
            groups={visionGroups()}
            onSaved={vi.fn()}
          />
        </ToastProvider>
      </I18nProvider>,
    );
    expect(screen.getByRole('combobox').textContent).toContain('Auto');
  });

  it('saves visionDevice cpu and keeps it selected after onSaved updates the model', async () => {
    const user = userEvent.setup();
    const updatedModel = makeModel('model-1', { 'poly-strata-engine': { visionDevice: 'cpu' } });
    const spy = vi.spyOn(api, 'setLocalEngineProfile').mockResolvedValue({
      status: 'ok',
      model: updatedModel,
    });
    const onSavedSpy = vi.fn();

    const Harness = () => {
      const [model, setModel] = useState<LocalInstalledModel>(() => makeModel('model-1'));
      const [groups] = useState<LocalEngineProfileGroup[]>(() => visionGroups());
      return (
        <EngineProfileFields
          model={model}
          engine="poly-strata-engine"
          engineName="PolyStrata"
          intro="Launch options"
          groups={groups}
          onSaved={(saved) => {
            onSavedSpy(saved);
            setModel(saved);
          }}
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

    await user.click(screen.getByRole('combobox'));
    await user.click(screen.getByRole('option', { name: 'CPU (Keep VRAM free)' }));

    const buttons = screen.getAllByRole('button');
    const saveButton = buttons[buttons.length - 1];
    await user.click(saveButton);

    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith('model-1', 'poly-strata-engine', { visionDevice: 'cpu' });
      expect(onSavedSpy).toHaveBeenCalledWith(updatedModel);
    });
    expect(screen.getByRole('combobox').textContent).toContain('CPU (Keep VRAM free)');
  });

  it('omits synthetic empty option when select defaultValue is already in options', async () => {
    const user = userEvent.setup();
    const groups: LocalEngineProfileGroup[] = [
      ...visionGroups(),
      {
        id: 'serving',
        label: 'Serving',
        fields: [
          {
            key: 'conversationCacheMib',
            label: 'Conversation cache',
            kind: 'select',
            customizable: true,
            placeholder: '4096',
            defaultValue: 'auto',
            options: [
              { value: 'auto', label: 'auto' },
              { value: '0', label: 'off' },
            ],
          },
        ],
      },
    ];

    render(
      <I18nProvider>
        <ToastProvider>
          <EngineProfileFields
            model={makeModel('model-1')}
            engine="poly-strata-engine"
            engineName="PolyStrata"
            intro="Launch options"
            groups={groups}
            onSaved={vi.fn()}
          />
        </ToastProvider>
      </I18nProvider>,
    );

    const comboboxes = screen.getAllByRole('combobox');
    await user.click(comboboxes[0]);
    const visionLabels = screen.getAllByRole('option').map((opt) => opt.textContent?.trim());
    expect(visionLabels).toEqual(['Auto', 'GPU (Fast)', 'CPU (Keep VRAM free)']);

    await user.keyboard('{Escape}');
    await user.click(comboboxes[1]);
    const cacheLabels = screen.getAllByRole('option').map((opt) => opt.textContent?.trim());
    expect(cacheLabels).toHaveLength(3);
    expect(cacheLabels[0]).toBe('auto');
    expect(cacheLabels[1]).toBe('off');
    expect(cacheLabels).not.toContain('4096');
    expect(cacheLabels).not.toContain('—');
  });

  it('keeps synthetic empty option for optional select without defaultValue', async () => {
    const user = userEvent.setup();
    const groups: LocalEngineProfileGroup[] = [
      {
        id: 'kv',
        label: 'KV',
        fields: [
          {
            key: 'kv',
            label: 'KV cache precision',
            kind: 'select',
            options: [
              { value: 'fp16', label: 'FP16' },
              { value: 'fp32', label: 'FP32' },
            ],
          },
        ],
      },
    ];

    render(
      <I18nProvider>
        <ToastProvider>
          <EngineProfileFields
            model={makeModel('model-1')}
            engine="llm-asm"
            engineName="llm.asm"
            intro="Launch options"
            groups={groups}
            onSaved={vi.fn()}
          />
        </ToastProvider>
      </I18nProvider>,
    );

    await user.click(screen.getByRole('combobox'));
    const labels = screen.getAllByRole('option').map((opt) => opt.textContent?.trim());
    expect(labels).toEqual(['—', 'FP16', 'FP32']);
  });

  it('preserves unsaved edits when an unrelated profile key (e.g. runPageOwned) updates', async () => {
    const user = userEvent.setup();
    const initialModel = makeModel('model-1', { 'poly-strata-engine': { kv: 'fp16' } });

    const view = render(
      <I18nProvider>
        <ToastProvider>
          <EngineProfileFields
            model={initialModel}
            engine="poly-strata-engine"
            engineName="PolyStrata"
            intro="Launch options"
            groups={visionGroups(true)}
            onSaved={vi.fn()}
          />
        </ToastProvider>
      </I18nProvider>,
    );

    const comboboxes = () => screen.getAllByRole('combobox');
    await user.click(comboboxes()[0]);
    await user.click(screen.getByRole('option', { name: 'CPU (Keep VRAM free)' }));
    expect(comboboxes()[0].textContent).toContain('CPU (Keep VRAM free)');

    // Parent saves a run-page capability (mmproj / specType) into the same
    // engine profile without touching visionDevice or kv.
    view.rerender(
      <I18nProvider>
        <ToastProvider>
          <EngineProfileFields
            model={makeModel('model-1', { 'poly-strata-engine': { kv: 'fp16', mmproj: 'off' } })}
            engine="poly-strata-engine"
            engineName="PolyStrata"
            intro="Launch options"
            groups={visionGroups(true)}
            onSaved={vi.fn()}
          />
        </ToastProvider>
      </I18nProvider>,
    );
    expect(comboboxes()[0].textContent).toContain('CPU (Keep VRAM free)');
    expect(comboboxes()[1].textContent).toContain('fp16');

    // If another stored field in the profile actually changes, only that field updates.
    view.rerender(
      <I18nProvider>
        <ToastProvider>
          <EngineProfileFields
            model={makeModel('model-1', { 'poly-strata-engine': { kv: 'q8_0', mmproj: 'off' } })}
            engine="poly-strata-engine"
            engineName="PolyStrata"
            intro="Launch options"
            groups={visionGroups(true)}
            onSaved={vi.fn()}
          />
        </ToastProvider>
      </I18nProvider>,
    );
    expect(comboboxes()[0].textContent).toContain('CPU (Keep VRAM free)');
    expect(comboboxes()[1].textContent).toContain('q8_0');
  });

  it('opens the file picker filtered to the field pickerRole and stores the picked file', async () => {
    localStorage.setItem('ocr_lang', 'en');
    try {
      const user = userEvent.setup();
      const listSpy = vi.spyOn(api, 'listFsDirectory').mockResolvedValue({
        status: 'ok',
        path: '/models',
        parent: null,
        home: '/home',
        places: [],
        entries: [
          { name: 'Qwen4-00001-of-00002.gguf', path: '/models/Qwen4-00001-of-00002.gguf', type: 'file', role: 'model' },
          { name: 'Qwen4-00002-of-00002.gguf', path: '/models/Qwen4-00002-of-00002.gguf', type: 'file', role: 'ple' },
        ],
      });
      const groups: LocalEngineProfileGroup[] = [{
        id: 'gpu',
        label: 'GPU',
        fields: [{
          key: 'ple',
          label: 'Qwen4 PLE GGUF',
          kind: 'text',
          mono: true,
          picker: 'file',
          pickerRole: 'ple',
        }],
      }];

      render(
        <I18nProvider>
          <ToastProvider>
            <EngineProfileFields
              model={makeModel('model-1')}
              engine="llm-asm"
              engineName="llm.asm"
              intro="Launch options"
              groups={groups}
              onSaved={vi.fn()}
            />
          </ToastProvider>
        </I18nProvider>,
      );

      await user.click(screen.getByTitle('Browse…'));
      await screen.findByText('Qwen4-00002-of-00002.gguf');
      expect(listSpy).toHaveBeenCalledWith('/models/model-1.gguf', expect.objectContaining({ files: true, models: true }));
      expect(screen.queryByText('Qwen4-00001-of-00002.gguf')).toBeNull();

      await user.dblClick(screen.getByText('Qwen4-00002-of-00002.gguf'));
      await waitFor(() => expect(screen.getByDisplayValue('/models/Qwen4-00002-of-00002.gguf')).toBeTruthy());
    } finally {
      localStorage.removeItem('ocr_lang');
    }
  });
});
