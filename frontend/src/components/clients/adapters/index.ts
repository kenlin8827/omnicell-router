import './claude';
import './hermes';
import './vscode';
import './opencode';
import './pi';
import './omp';
import './workbuddy';
import './codex';
import './grok';
import './modelList';

export {
  registerClientUiAdapter,
  getClientUiAdapter,
  supportsExtraModels,
  virtualDefaultFor,
} from './registry';
export type * from './types';
