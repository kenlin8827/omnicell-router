import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseNvidiaBanner } from '../../src/local/detect.js';

/**
 * The banner is the only place the driver version and the driver's max CUDA
 * version appear, and its field names are not stable across releases. A
 * Blackwell-only engine requires CUDA 13 (ADR-0048), so a spelling this
 * parser does not know silently refuses the install on supported hardware.
 */

const legacyBanner = [
  'Mon Dec  1 10:00:00 2025',
  '+-----------------------------------------------------------------------------------------+',
  '| NVIDIA-SMI 566.36                 Driver Version: 566.36         CUDA Version: 12.7     |',
  '+-----------------------------------------+------------------------+----------------------+',
  '| GPU  Name                  Driver-Model | Bus-Id          Disp.A | Volatile Uncorr. ECC |',
  '|=========================================+========================+======================|',
  '|   0  NVIDIA GeForce RTX 4070        WDDM  |   00000000:01:00.0  On |                  N/A |',
  '|  0%   35C    P8             20W /  170W |    1830MiB /  12288MiB |     24%      Default |',
  '+-----------------------------------------+------------------------+----------------------+',
  '| Processes:                                                                              |',
  '|    1234    C   G   python.exe                          900MiB                        |',
  '+-----------------------------------------------------------------------------------------+',
].join('\n');

// Measured on driver 621.14 (RTX 3060): the driver row names no
// `Driver Version:` field at all and spells CUDA as `CUDA UMD Version:`.
const modernBanner = [
  'Mon Dec  7 22:36:30 2026',
  '+-----------------------------------------------------------------------------------------+',
  '| NVIDIA-SMI 621.14                 KMD Version: 621.14        CUDA UMD Version: 13.5     |',
  '+-----------------------------------------+------------------------+----------------------+',
  '| GPU  Name                  Driver-Model | Bus-Id          Disp.A | Volatile Uncorr. ECC |',
  '|=========================================+========================+======================|',
  '|   0  NVIDIA GeForce RTX 3060      WDDM  |   00000000:01:00.0  On |                  N/A |',
  '|  0%   35C    P8             20W /  170W |    1830MiB /  12288MiB |     24%      Default |',
  '+-----------------------------------------+------------------------+----------------------+',
].join('\n');

describe('nvidia-smi banner parsing', () => {
  it('reads the legacy Driver Version / CUDA Version fields', () => {
    const parsed = parseNvidiaBanner(legacyBanner);
    assert.equal(parsed.driver, '566.36');
    assert.equal(parsed.cudaVersion, '12.7');
    assert.deepEqual(parsed.gpus, ['NVIDIA GeForce RTX 4070']);
  });

  it('reads the 600-series KMD / CUDA UMD spellings', () => {
    const parsed = parseNvidiaBanner(modernBanner);
    assert.equal(parsed.driver, '621.14');
    assert.equal(parsed.cudaVersion, '13.5', 'a driver that supports CUDA 13 must not report "not reported"');
    assert.deepEqual(parsed.gpus, ['NVIDIA GeForce RTX 3060'], 'the WDDM cell is not part of the product name');
  });

  it('never reads a process row as a GPU', () => {
    const parsed = parseNvidiaBanner(legacyBanner);
    assert.equal(parsed.gpus.filter((g) => /python/i.test(g)).length, 0);
  });
});
