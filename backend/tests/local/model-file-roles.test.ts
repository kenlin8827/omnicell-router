import { expect, test } from 'bun:test';
import {
  classifyModelFileRole,
  isInternalSidecarName,
  modelFileRoleMatches,
} from '../../src/local/model-file-roles.js';

test('split weights classify the anchor shard as model and continuations as shard', () => {
  expect(classifyModelFileRole('/models/Demo-7B-Q4_K_M-00001-of-00002.gguf')).toBe('model');
  expect(classifyModelFileRole('/models/Demo-7B-Q4_K_M-00002-of-00002.gguf')).toBe('shard');
  expect(classifyModelFileRole('/models/Demo-7B-Q4_K_M.gguf')).toBe('model');
});

test('names classify PLE, projector, drafter, adapter and control roles', () => {
  expect(classifyModelFileRole('/models/Qwen4-35B-A3B-IQ4_NL-PLE.gguf')).toBe('ple');
  expect(classifyModelFileRole('/models/foo-PLE.gguf')).toBe('ple');
  expect(classifyModelFileRole('/models/mmproj-F16.gguf')).toBe('projector');
  expect(classifyModelFileRole('/models/Demo-7B-draft.gguf')).toBe('drafter');
  expect(classifyModelFileRole('/models/Demo-7B-MTP-head.gguf')).toBe('drafter');
  expect(classifyModelFileRole('/models/Demo-7B-lora.gguf')).toBe('lora');
  expect(classifyModelFileRole('/models/steering_cvec.gguf')).toBe('control');
  expect(classifyModelFileRole('/models/notes.txt')).toBeNull();
  // The token must be delimited: a model named "Purple" is weights.
  expect(classifyModelFileRole('/models/Purple-8B.gguf')).toBe('model');
});

test('internal download sidecars are named and never classified as models', () => {
  expect(isInternalSidecarName('Demo-7B.gguf.sha256')).toBe(true);
  expect(isInternalSidecarName('Demo-7B.gguf.part')).toBe(true);
  expect(isInternalSidecarName('Demo-7B.gguf.part.json')).toBe(true);
  expect(isInternalSidecarName('Demo-7B.gguf.part.parallel')).toBe(true);
  expect(isInternalSidecarName('Demo-7B.gguf.part.parallel.json')).toBe(true);
  expect(isInternalSidecarName('Demo-7B.gguf')).toBe(false);
  expect(classifyModelFileRole('/models/Demo-7B.gguf.sha256')).toBeNull();
});

test('picker role matching resolves catalog aliases', () => {
  expect(modelFileRoleMatches('ple', 'ple')).toBe(true);
  expect(modelFileRoleMatches('PLE', 'ple')).toBe(true);
  expect(modelFileRoleMatches('mmproj', 'projector')).toBe(true);
  expect(modelFileRoleMatches('vision', 'projector')).toBe(true);
  expect(modelFileRoleMatches('mtp', 'drafter')).toBe(true);
  expect(modelFileRoleMatches('ple', 'projector')).toBe(false);
  expect(modelFileRoleMatches(undefined, 'ple')).toBe(false);
  expect(modelFileRoleMatches('ple', '')).toBe(false);
});
