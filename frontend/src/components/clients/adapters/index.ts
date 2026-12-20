import './claude';
import './hermes';
import './browserkitten';
import './vscode';
import './opencode';
import './pi';
import './omp';
import './workbuddy';
import './codex';
import './grok';
import './grok-build';
import './zcode';
import './modelList';

export {
  registerClientUiAdapter,
  getClientUiAdapter,
  supportsExtraModels,
  virtualDefaultFor,
} from './registry';
export type * from './types';
