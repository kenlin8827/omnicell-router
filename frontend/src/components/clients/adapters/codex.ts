import { registerClientUiAdapter } from './registry';

registerClientUiAdapter({
  id: 'codex',
  supportsModelList: true,
  configNoteKey: 'clients.codexHint',
});
