import { registerClientUiAdapter } from './registry';

registerClientUiAdapter({
  id: 'zcode',
  supportsModelList: true,
  contextWindow: true,
  configNoteKey: 'clients.zcodeHint',
});
