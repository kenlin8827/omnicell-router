import { registerClientUiAdapter } from './registry';

// Hooks whose setup writes a flat model list (`models` + `extraModels`) into
// the client's own config and echoes it back via getStatus. Their only UI
// extension is the shared model-list editor.
for (const id of [
  'dsh',
  'kimi',
  'openclaw',
  'cline',
  'kilo-code',
  'mimocode',
  'crush',
  'goose',
  'qwen-code',
  'zed',
  'factory',
  'minimax-code',
  'antigravity',
]) {
  registerClientUiAdapter({ id, supportsModelList: true });
}
