/**
 * Basalt's committed model table.
 *
 * The vendor publishes one `.basalt` pack per size (a single-file format with a
 * `BASALTMF` header, not a GGUF), so the generic HuggingFace GGUF search cannot
 * describe it. Every row here is a pinned revision plus the Hub's own size and
 * LFS sha256; the gateway never guesses a pack name or re-derives a digest.
 *
 * `requires` carries the machine facts the packs need: NVIDIA and Blackwell
 * (sm_120 / sm_121). Basalt refuses older architectures at engine level, so a
 * machine without one must be refused before the download, not at launch.
 */
import type {
  EngineCatalog,
  EngineCatalogFamily,
  EngineCatalogModel,
} from '../engine-runtime.js';

/** Pinned Hub revision per repo (the table was read 2026-12-07). */
const REV = {
  qwen38fn: 'ba4f945556ceab750076bdbea8b1b3a7b8bf34a8',
  deepseek41: '621661e913cb76e363bf14235667d3b5c0f787d4',
  qwen3827b: '10c9a90e0bf9e0809c37ae439c735647b835b74e',
  qwen4: '8d5b27684bcfd9c4950f443ac727a8802716aa4d',
  qwen36: '6db0622af0e2027f6537c9e5d48ee537d429d63c',
  hy4: '598f2ceedba9e1e5821dcb1c83e8530707069928',
  inkling2: '9a5ef396a53796613dac88d671324d4d987e349c',
  ernie55: '6f4da56e8b04b66800708620dc9d8d2f621dd047',
  gemma4: 'aec7c37c4ed2c0066d56d8597aa064f0114c81e6',
} as const;

const PACK_REQUIRES = ['nvidia', 'nvidia-blackwell'] as const;

function pack(
  id: string,
  about: string,
  repo: string,
  revision: string,
  filename: string,
  size: number,
  sha256: string,
): EngineCatalogModel {
  return {
    id,
    about,
    repo,
    revision,
    files: [{ path: filename, size, sha256, role: 'pack' }],
    anchor: filename,
    downloadBytes: size,
    requires: [...PACK_REQUIRES],
  };
}

function family(
  id: string,
  title: string,
  by: string,
  about: string,
  license: string,
  tags: EngineCatalogFamily['tags'],
  models: EngineCatalogModel[],
): EngineCatalogFamily {
  return {
    id,
    title,
    by,
    about,
    license,
    ...(tags ? { tags } : {}),
    layout: { kind: 'ready-pack', roles: ['pack'] },
    models,
  };
}

export const BASALT_CATALOG: EngineCatalog = {
  version: 'basalt-hf-2026-12-07',
  families: [
    family(
      'qwen3.8-flash-next',
      'Qwen3.8-Flash-Next',
      'Qwen',
      'Qwen 3.8 Flash Next, converted to Basalt packs. Sizes from 70 GB to 192 GB.',
      'qwen-community-1.0',
      ['chat', 'code', 'reasoning'],
      [
        pack('NVFP4-DQ6_K', 'NVFP4 DQ6_K', 'jesdga/Qwen3.8-Flash-Next-Basalt', REV.qwen38fn, 'Qwen3.8-FN-NVFP4-DQ6_K.basalt', 131_681_979_197, '177f9b70c63ecd7efd17fc705ad85a8c8253d59e4f04dd10a001b556d15fad33'),
        pack('NVFP4-DQ8', 'NVFP4 DQ8', 'jesdga/Qwen3.8-Flash-Next-Basalt', REV.qwen38fn, 'Qwen3.8-FN-NVFP4-DQ8.basalt', 132_367_747_589, 'c96e8f301df7156d0ee7cf6158dd210bbeec4ef8a80418a427826955d0e3fe69'),
        pack('Q8_0', 'Q8_0', 'jesdga/Qwen3.8-Flash-Next-Basalt', REV.qwen38fn, 'Qwen3.8-FN-Q8_0.basalt', 192_197_543_485, '6cf670388626b714934c977a65fd3b3dff53f124f3695f3eb361e032301e51df'),
        pack('UD-IQ1_M', 'UD IQ1_M', 'jesdga/Qwen3.8-Flash-Next-Basalt', REV.qwen38fn, 'Qwen3.8-FN-UD-IQ1_M.basalt', 72_032_776_054, '0294ab379c96aa64c89b2c304e4c2069d3804976a30344d17549fdf1520debf9'),
        pack('UD-IQ1_S', 'UD IQ1_S', 'jesdga/Qwen3.8-Flash-Next-Basalt', REV.qwen38fn, 'Qwen3.8-FN-UD-IQ1_S.basalt', 70_405_386_113, '7ff1ff8aad98cb3f5a8373081ccecf06d5dea7e920e0d461b009d65fce1cdc46'),
        pack('UD-IQ2_XS', 'UD IQ2_XS', 'jesdga/Qwen3.8-Flash-Next-Basalt', REV.qwen38fn, 'Qwen3.8-FN-UD-IQ2_XS.basalt', 79_859_347_594, 'ae1b92ab1380088be37f2c0b9a436b4249fe93dce4a7978529d59da549bd8a8e'),
        pack('UD-IQ3_XXS', 'UD IQ3_XXS', 'jesdga/Qwen3.8-Flash-Next-Basalt', REV.qwen38fn, 'Qwen3.8-FN-UD-IQ3_XXS.basalt', 87_602_085_467, 'b59b35000409e7a0f1ecaaae2d6c1cbbd4a933697183cffa4724f5dcf1dd9a11'),
        pack('UD-IQ4_XS', 'UD IQ4_XS', 'jesdga/Qwen3.8-Flash-Next-Basalt', REV.qwen38fn, 'Qwen3.8-FN-UD-IQ4_XS.basalt', 97_645_345_884, 'e277c4326319f578b4095aecef2eb3c18efa58e01d7249af63570835ba8a9850'),
        pack('UD-Q4_K_XL', 'UD Q4_K_XL', 'jesdga/Qwen3.8-Flash-Next-Basalt', REV.qwen38fn, 'Qwen3.8-FN-UD-Q4_K_XL.basalt', 115_307_561_176, '1e33bd4837ec26f5771509e3f8e2ab911af4562264e6fb8e0993d6711da00c01'),
        pack('UD-Q5_K_XL', 'UD Q5_K_XL', 'jesdga/Qwen3.8-Flash-Next-Basalt', REV.qwen38fn, 'Qwen3.8-FN-UD-Q5_K_XL.basalt', 162_260_697_835, '16e353d1d1b96b8d8d9e3cef7bb6f05d890f3802d2c1b3226562cd360033f127'),
        pack('UD-Q6_K_XL', 'UD Q6_K_XL', 'jesdga/Qwen3.8-Flash-Next-Basalt', REV.qwen38fn, 'Qwen3.8-FN-UD-Q6_K_XL.basalt', 173_138_625_260, 'a5da0dbc3ecc4924ec8452e9f3b00a99271fb06c458caddf1c9fadc97d16f550'),
      ],
    ),
    family(
      'deepseek-v4.1-flash',
      'DeepSeek-V4.1-Flash',
      'DeepSeek',
      'DeepSeek V4.1 Flash, including the 428 GB NVFP4 pack.',
      'mit',
      ['chat', 'code', 'reasoning'],
      [
        pack('NVFP4', 'NVFP4', 'jesdga/DeepSeek-V4.1-Flash-1017-Basalt', REV.deepseek41, 'DeepSeek-V4.1-Flash-1017-NVFP4.basalt', 428_417_220_228, '04869f69a98848114dc1a6cc5842165df6751623845f91eb27bb2f2389b6391c'),
        pack('UD-IQ1_M', 'UD IQ1_M', 'jesdga/DeepSeek-V4.1-Flash-1017-Basalt', REV.deepseek41, 'DeepSeek-V4.1-Flash-1017-UD-IQ1_M.basalt', 259_973_824_987, '1cd706a3de0dca2623e7461c9eb2f4c916aa26a3ad9e3d90ee10e5730f8ae942'),
        pack('UD-IQ2_XXS', 'UD IQ2_XXS', 'jesdga/DeepSeek-V4.1-Flash-1017-Basalt', REV.deepseek41, 'DeepSeek-V4.1-Flash-1017-UD-IQ2_XXS.basalt', 285_468_901_981, 'eabdab67fbd95bac0880df91f463914b60d32902bbf95260f4fa0f6a252b7394'),
      ],
    ),
    family(
      'qwen3.8-27b',
      'Qwen3.8-27B',
      'Qwen',
      'Qwen 3.8 27B dense, QUASAR NVFP4.',
      'apache-2.0',
      ['chat', 'reasoning'],
      [
        pack('QUASAR-NVFP4', 'QUASAR NVFP4', 'jesdga/Qwen3.8-27B-Basalt', REV.qwen3827b, 'Qwen3.8-27B-QUASAR-NVFP4.basalt', 21_149_505_930, '5ec89e71b4bd461a5abf607825d3cd99e74d2476b8ba087fd690f09a067919ba'),
      ],
    ),
    family(
      'qwen4-35b-a3b',
      'Qwen4-35B-A3B',
      'Qwen',
      'Qwen4 35B mixture-of-experts, NVFP4.',
      'apache-2.0',
      ['chat', 'code'],
      [
        pack('NVFP4', 'NVFP4', 'jesdga/Qwen4-35B-A3B-Basalt', REV.qwen4, 'Qwen4-35B-A3B-NVFP4.basalt', 34_384_266_513, '82d6bdee6ec49ecf56ba38c55265d698d0954070ca8089c368820c14bfdd9371'),
      ],
    ),
    family(
      'qwen3.6-35b-a3b',
      'Qwen3.6-35B-A3B',
      'Qwen',
      'Qwen3.6 35B mixture-of-experts, NVFP4.',
      'apache-2.0',
      ['chat', 'code'],
      [
        pack('NVFP4', 'NVFP4', 'jesdga/Qwen3.6-35B-A3B-Basalt', REV.qwen36, 'Qwen3.6-35B-A3B-NVFP4.basalt', 22_642_604_981, '57fca1e920fce077e917c5a9d3b9e9f7052a2d94c627d67a8c26ef6472bbd536'),
      ],
    ),
    family(
      'hy4-flash',
      'Hy4-flash',
      'Tencent',
      'Tencent Hy4 Flash, NVFP4.',
      'tencent-hy-license-1.0',
      ['chat', 'reasoning'],
      [
        pack('NVFP4', 'NVFP4', 'jesdga/Hy4-flash-Basalt', REV.hy4, 'Hy4-flash-NVFP4.basalt', 158_746_168_309, 'f719c779ed92235e74c40cbb5b1555d6007cf51c073d43ca8ff4eb7e9b340178'),
      ],
    ),
    family(
      'inkling-2-mini',
      'Inkling 2 Mini',
      'Inkling',
      'Inkling 2 Mini, NVFP4 MX8.',
      'apache-2.0',
      ['chat', 'reasoning'],
      [
        pack('NVFP4-MX8', 'NVFP4 MX8', 'jesdga/Inkling-2-Mini-Basalt', REV.inkling2, 'Inkling-2-Mini-NVFP4-MX8.basalt', 19_606_374_189, '28ec70723feaa037942a02f55b9d5e898276f3e62a3b1fa083745f932a041b99'),
      ],
    ),
    family(
      'ernie-5.5-flash',
      'ERNIE-5.5-Flash',
      'Baidu',
      'ERNIE 5.5 Flash Preview, MXFP4.',
      'apache-2.0',
      ['chat', 'reasoning'],
      [
        pack('MXFP4', 'MXFP4', 'florian862-art/ERNIE-5.5-Flash-Preview-Basalt', REV.ernie55, 'ERNIE-5.5-Flash-Preview-MXFP4.basalt', 166_719_235_602, '7af8cd7a90ce86c269c4fbe5a24f0b5f40266d5f72d054ba9999a7edda088728'),
      ],
    ),
    family(
      'gemma-4',
      'Gemma 4',
      'Google',
      'Gemma 4 12B dense and 26B/31B mixture-of-experts, F8 variants.',
      'apache-2.0',
      ['chat', 'code'],
      [
        pack('12B-it-F8', '12B it F8', 'jesdga/Gemma-4-Basalt', REV.gemma4, 'Gemma-4-12B-it-F8.basalt', 14_386_134_288, 'd6d9f4bcf403670d2de631fb151ddc48d4d4dc3308c34c98248938675188d2b8'),
        pack('26B-A4B-it-NVFP4-F8', '26B A4B it NVFP4 F8', 'jesdga/Gemma-4-Basalt', REV.gemma4, 'Gemma-4-26B-A4B-it-NVFP4-F8.basalt', 18_425_226_881, '47b5c5a4fcabee663544a4a6b1f7551bfe780b4925b02b6f1cd0ff5ae8e2db9d'),
        pack('31B-it-NVFP4-F8', '31B it NVFP4 F8', 'jesdga/Gemma-4-Basalt', REV.gemma4, 'Gemma-4-31B-it-NVFP4-F8.basalt', 26_128_119_876, 'acafc6548e0ce2ca604c5940c961d114fa126100c2a74376312ced42b0040e2c'),
      ],
    ),
  ],
};
