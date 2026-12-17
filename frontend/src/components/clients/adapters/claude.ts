import { registerClientUiAdapter } from './registry';

registerClientUiAdapter({
  id: 'claude',
  // Claude's hook writes its own context-management envs and model slots: no
  // extra-model list editor, but a context-window picker, auto-fill and slots.
  contextWindow: true,
  autoFillSlots: true,
  slotsHeader: { titleKey: 'clients.slotsTitle', tipKey: 'clients.autoSetupTip' },
});
