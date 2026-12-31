import { registerClientUiAdapter } from './registry';

// Gemini CLI's hook writes the OCR model list into its native
// `modelConfigs.modelDefinitions` registry (the `/model` dialog); the shared
// editor is the only UI extension, plus the hint naming the semantics.
registerClientUiAdapter({
  id: 'gemini-cli',
  supportsModelList: true,
  modelListHintKey: 'clients.geminiCliHint',
});
