import { registerClientUiAdapter } from './registry';

registerClientUiAdapter({
  id: 'grok-build',
  supportsModelList: true,
  configNoteKey: 'clients.grokBuildHint',
});
