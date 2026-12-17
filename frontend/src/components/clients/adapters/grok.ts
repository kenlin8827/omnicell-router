import { registerClientUiAdapter } from './registry';

registerClientUiAdapter({
  id: 'grok',
  supportsModelList: true,
  // Grok injects no virtual-tier block: a custom setup starts from an empty
  // virtual picker unless the operator adds tiers explicitly.
  virtualModelsDefault: [],
});
