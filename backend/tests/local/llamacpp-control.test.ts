/**
 * A control vector steers the activations and is loaded by the SAME binary that
 * serves the weights (`--control-vector`, one flag per file). Unlike a LoRA it
 * is not fatal when it does not fit: llama-server logs a warning and serves
 * unsteered, so the launch has to be right the first time — and the file has to
 * reach the argv at all.
 */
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

describe('llama.cpp control vectors', () => {
  test('each vector becomes its own --control-vector, in selection order', () => {
    const args = argv({ controls: ['D:/models/a.gguf', 'D:/models/b.gguf'] });
    expect(args.filter((arg) => arg === '--control-vector')).toHaveLength(2);
    expect(args.join(' ')).toContain('--control-vector D:/models/a.gguf --control-vector D:/models/b.gguf');
  });

  test('no vectors, no flag', () => {
    expect(argv({}).includes('--control-vector')).toBe(false);
    expect(argv({ controls: [] }).includes('--control-vector')).toBe(false);
  });

  test('vectors load after the weights, projector and adapters', () => {
    const args = argv({ mmproj: 'D:/models/mmproj.gguf', loras: ['D:/models/a.gguf'], controls: ['D:/models/cvec.gguf'] });
    expect(args.indexOf('--control-vector')).toBeGreaterThan(args.indexOf('-m'));
    expect(args.indexOf('--control-vector')).toBeGreaterThan(args.indexOf('--mmproj'));
    expect(args.indexOf('--control-vector')).toBeGreaterThan(args.indexOf('--lora'));
  });

  test('operator extra args stay last so a scale can override', () => {
    const args = argv({
      controls: ['D:/models/cvec.gguf'],
      options: { kvCacheQ8: false, extraArgs: ['--control-vector-scaled', 'D:/models/cvec.gguf:0.6'] },
    });
    expect(args.slice(-2)).toEqual(['--control-vector-scaled', 'D:/models/cvec.gguf:0.6']);
  });
});
