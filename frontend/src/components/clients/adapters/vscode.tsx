import React from 'react';
import { VscodeSecretModal } from '../VscodeSecretModal';
import { registerClientUiAdapter } from './registry';

registerClientUiAdapter({
  id: 'vscode',
  supportsModelList: true,
  afterAction: (ctx) => {
    if (ctx.action !== 'setup' || !ctx.result.secretStoragePending || !ctx.resolvedApiKey) return;
    ctx.host.openModal(
      <VscodeSecretModal
        apiKey={ctx.resolvedApiKey}
        onClose={() => ctx.host.closeModal()}
      />,
    );
  },
});
