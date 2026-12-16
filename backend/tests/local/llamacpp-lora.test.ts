/** An adapter the operator downloaded WITH the model is a launch input, not a
 *  decoration: llama-server takes `--lora` once per adapter and applies them in
 *  list order, so the download dialog's selection has to reach the command
 *  line. The flag is only emitted for adapters llama.cpp actually ships. */
import { describe, expect, test } from 'bun:test';
import { llamaServerArgs, type LlamaLaunchFacts } from '../../src/local/llamacpp.js';

const MODEL = 'D:/models/model.gguf';

const run: LlamaLaunchFacts = {
  port: 8080,
  host: '127.0.0.1',
  ctx: 4096,
  ngl: 99,
  profile: {},
  options: { kvCacheQ8: false, extraArgs: [] },
};

function argv(overrides: Partial<LlamaLaunchFacts>): string[] {
  return llamaServerArgs({ ...run, ...overrides }, MODEL);
}

describe('llama.cpp LoRA adapters', () => {
  test('each adapter becomes its own --lora, in selection order', () => {
    const args = argv({ loras: ['D:/models/a.gguf', 'D:/models/b.gguf'] });
    expect(args.filter((arg) => arg === '--lora')).toHaveLength(2);
    expect(args.join(' ')).toContain('--lora D:/models/a.gguf --lora D:/models/b.gguf');
  });

  test('no adapters, no flag', () => {
    expect(argv({}).includes('--lora')).toBe(false);
    expect(argv({ loras: [] }).includes('--lora')).toBe(false);
  });

  test('adapters load after the weights and the projector', () => {
    const args = argv({ mmproj: 'D:/models/mmproj.gguf', loras: ['D:/models/a.gguf'] });
    expect(args.indexOf('--lora')).toBeGreaterThan(args.indexOf('--mmproj'));
    expect(args.indexOf('--lora')).toBeGreaterThan(args.indexOf('-m'));
  });

  test('operator extra args stay last so they can override', () => {
    const args = argv({ loras: ['D:/models/a.gguf'], options: { kvCacheQ8: false, extraArgs: ['--lora-scaled', 'D:/models/a.gguf:0.5'] } });
    expect(args.slice(-2)).toEqual(['--lora-scaled', 'D:/models/a.gguf:0.5']);
  });
});
