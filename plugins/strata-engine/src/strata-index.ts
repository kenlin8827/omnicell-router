/**
 * The Strata model table, STATIC (ADR-0045).
 *
 * Browsing the market must not depend on the vendor's 63 MB control bundle, a
 * Python interpreter, a SWR cache or a socket: every one of those was a way for
 * the first visit to hang on "loading the engine catalog". What the table IS —
 * families, sizes, repositories, pinned revisions, exact file lists with sizes
 * and SHA-256 — comes from the vendor's own tables (`docs/MODELS.md` and the
 * Hugging Face repositories it links), read once and committed.
 *
 * Provenance: the control package `0.1.75.2` family dump for the families it
 * publishes, `Qwen3.8-Flash-Next`'s Coder / Swift / Unsloth /
 * Gyro / NVFP4 sections and the `qwen36` / `ornith` build lists from
 * `docs/MODELS.md#coder`. Every pinned file was verified against the Hugging
 * Face API AT ITS PINNED REVISION — a snapshot pin that predates HEAD is
 * legitimate, a missing file or a mismatch is not. Machine-specific facts
 * (whether a size fits this host's VRAM) are deliberately absent: they belong
 * to the host reading the table, not to a committed row.
 *
 * To refresh after a vendor release: declare it here (a new pinned revision, or
 * a new row), then run `bun --no-env-file plugins/strata-engine/gen-catalog.ts --write`
 * (add `--proxy <url>` behind a proxy, or set `HF_ENDPOINT` for a mirror) — it
 * re-reads every declared file at that row's revision and fills in the size and
 * SHA-256, recomputing `downloadBytes`. A dry run (no flag) only reports drift
 * and `--check` exits non-zero on it. What the script will NOT decide is the
 * vendor's own vocabulary: which files belong to a quant, which role each one
 * plays and which revision to pin stay hand-declared, because no API publishes
 * that mapping and a runtime guess would install the wrong weights. A missing
 * file, a missing LFS digest or an anchor outside the row is an error, never a
 * silent skip. The shape of `EngineCatalog` is the only contract;
 * `backend/tests/local/strata-index.test.ts` pins what a row must
 * carry.
 */
import type { EngineCatalog } from '../../../backend/src/local/engine-runtime.js';

export const STRATA_INDEX: EngineCatalog = {
  "version": "0.1.75.0",
  "families": [
    {
      "id": "qwen",
      "title": "Qwen3.8-Flash-Next",
      "by": "Qwen; GSQ-RCO quants by ISTA-DASLab",
      "about": "the original model",
      "tags": [
        "chat"
      ],
      "layout": {
        "kind": "gguf-pack"
      },
      "models": [
        {
          "id": "Q2_0",
          "about": "2-bit, the fastest",
          "repo": "ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-GGUF",
          "revision": "ed59f92082b1e93c0e96d60a8b11aab089b52f09",
          "files": [
            {
              "path": "Q2_0/Qwen3.8-Flash-Next-GSQ-RCO-Q2_0-00001-of-00002.gguf",
              "size": 37623740192,
              "sha256": "69820c02ec7d0b45ef2ebb19d6620299db749fe2aded7f39f93c6b88b199b720"
            },
            {
              "path": "Q2_0/Qwen3.8-Flash-Next-GSQ-RCO-Q2_0-00002-of-00002.gguf",
              "size": 28800138432,
              "sha256": "316b46f3a2dbd68c900f43136ab9449f9dcc3725dfd8c794847c204bc161e113"
            }
          ],
          "anchor": "Q2_0/Qwen3.8-Flash-Next-GSQ-RCO-Q2_0-00001-of-00002.gguf",
          "mmproj": {
            "path": "mmproj-Qwen3.8-Flash-Next-BF16.gguf",
            "size": 907543008,
            "sha256": "b1a82259702816a5330d7bd7607cd9676b11780e79ff7348c21103ff3ce49bd0"
          },
          "downloadBytes": 67331421632,
          "ramGb": 48
        },
        {
          "id": "IQ2_XS",
          "about": "2-bit i-quant, a little better quality, close in speed",
          "repo": "ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-GGUF",
          "revision": "ed59f92082b1e93c0e96d60a8b11aab089b52f09",
          "files": [
            {
              "path": "IQ2_XS/Qwen3.8-Flash-Next-GSQ-RCO-IQ2_XS-00001-of-00002.gguf",
              "size": 39225954592,
              "sha256": "92cee27ae5bbadcd732416a0f7a7f0acc092399dbbe8f5a5efa707c2ec0a49d7"
            },
            {
              "path": "IQ2_XS/Qwen3.8-Flash-Next-GSQ-RCO-IQ2_XS-00002-of-00002.gguf",
              "size": 28800138432,
              "sha256": "316b46f3a2dbd68c900f43136ab9449f9dcc3725dfd8c794847c204bc161e113"
            }
          ],
          "anchor": "IQ2_XS/Qwen3.8-Flash-Next-GSQ-RCO-IQ2_XS-00001-of-00002.gguf",
          "mmproj": {
            "path": "mmproj-Qwen3.8-Flash-Next-BF16.gguf",
            "size": 907543008,
            "sha256": "b1a82259702816a5330d7bd7607cd9676b11780e79ff7348c21103ff3ce49bd0"
          },
          "downloadBytes": 68933636032,
          "ramGb": 48
        },
        {
          "id": "IQ3_XXS",
          "about": "3-bit i-quant, better quality, slower (more CPU work per token)",
          "repo": "ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-GGUF",
          "revision": "ed59f92082b1e93c0e96d60a8b11aab089b52f09",
          "files": [
            {
              "path": "IQ3_XXS/Qwen3.8-Flash-Next-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf",
              "size": 47039860096,
              "sha256": "219ea929900dfa9ef091f3aa473fdba6874b65fcb36526d7d851ac9e95856d15"
            },
            {
              "path": "IQ3_XXS/Qwen3.8-Flash-Next-GSQ-RCO-IQ3_XXS-00002-of-00002.gguf",
              "size": 28800138432,
              "sha256": "316b46f3a2dbd68c900f43136ab9449f9dcc3725dfd8c794847c204bc161e113"
            }
          ],
          "anchor": "IQ3_XXS/Qwen3.8-Flash-Next-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf",
          "mmproj": {
            "path": "mmproj-Qwen3.8-Flash-Next-BF16.gguf",
            "size": 907543008,
            "sha256": "b1a82259702816a5330d7bd7607cd9676b11780e79ff7348c21103ff3ce49bd0"
          },
          "downloadBytes": 76747541536,
          "ramGb": 60
        },
        {
          "id": "IQ3_S",
          "about": "3.5-bit i-quant, the best quality (matches the full model), the slowest; needs a 64 GB PC with little else running",
          "repo": "ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-GGUF",
          "revision": "ed59f92082b1e93c0e96d60a8b11aab089b52f09",
          "files": [
            {
              "path": "IQ3_S/Qwen3.8-Flash-Next-GSQ-RCO-IQ3_S-00001-of-00002.gguf",
              "size": 54817524224,
              "sha256": "4c1eb2ceb4915e1192f4f386021897bde56a97f40a0bb78bb86465e0f7d2aca3"
            },
            {
              "path": "IQ3_S/Qwen3.8-Flash-Next-GSQ-RCO-IQ3_S-00002-of-00002.gguf",
              "size": 28800138432,
              "sha256": "316b46f3a2dbd68c900f43136ab9449f9dcc3725dfd8c794847c204bc161e113"
            }
          ],
          "anchor": "IQ3_S/Qwen3.8-Flash-Next-GSQ-RCO-IQ3_S-00001-of-00002.gguf",
          "mmproj": {
            "path": "mmproj-Qwen3.8-Flash-Next-BF16.gguf",
            "size": 907543008,
            "sha256": "b1a82259702816a5330d7bd7607cd9676b11780e79ff7348c21103ff3ce49bd0"
          },
          "downloadBytes": 84525205664,
          "ramGb": 62
        }
      ]
    },
    {
      "id": "swift",
      "title": "Swift 1.5",
      "by": "UkisAI's fine-tune of Qwen3.8-Flash-Next",
      "about": "thinks much shorter (-63% thinking tokens, 1.8x sooner answers by its authors' numbers)",
      "license": "Swift Open License 1.0: https://huggingface.co/ukisai/Swift-1.5-Qwen3.8-Flash-Next-GSQ-RCO-GGUF",
      "tags": [
        "chat",
        "reasoning"
      ],
      "layout": {
        "kind": "gguf-pack"
      },
      "models": [
        {
          "id": "IQ2_XS",
          "about": "2-bit i-quant, a little better quality, close in speed",
          "repo": "ukisai/Swift-1.5-Qwen3.8-Flash-Next-GSQ-RCO-GGUF",
          "revision": "99bb8f7f95c7aa7b24a36a7786a4f657b30f5d3d",
          "files": [
            {
              "path": "Swift-Qwen3.8-Flash-Next-GSQ-RCO-IQ2_XS-00001-of-00002.gguf",
              "size": 39788473344,
              "sha256": "ca3b302d3d1eb6eddce3ea4acc79854e6cc5fdc0583e374a6a8b6bb67327743b"
            },
            {
              "path": "Swift-Qwen3.8-Flash-Next-GSQ-RCO-IQ2_XS-00002-of-00002.gguf",
              "size": 28363693824,
              "sha256": "e4996a6de18fd49c58d9a0040fcfd73787db6407c51973f29884bee7b14c9dbb"
            }
          ],
          "anchor": "Swift-Qwen3.8-Flash-Next-GSQ-RCO-IQ2_XS-00001-of-00002.gguf",
          "mmproj": {
            "path": "mmproj-Swift-Qwen3.8-Flash-Next-BF16.gguf",
            "size": 907543520,
            "sha256": "cd1140f4abba943ce8d9fa92fed8407e389954d26907efde7b72153c75bd8a60"
          },
          "downloadBytes": 69059710688,
          "ramGb": 48
        },
        {
          "id": "IQ3_XXS",
          "about": "3-bit i-quant, better quality, slower (more CPU work per token)",
          "repo": "ukisai/Swift-1.5-Qwen3.8-Flash-Next-GSQ-RCO-GGUF",
          "revision": "99bb8f7f95c7aa7b24a36a7786a4f657b30f5d3d",
          "files": [
            {
              "path": "Swift-Qwen3.8-Flash-Next-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf",
              "size": 39785790560,
              "sha256": "3bddaa667c750f63baca766df9433e1afd35a139f401c5ca5e7ff560ceff3d23"
            },
            {
              "path": "Swift-Qwen3.8-Flash-Next-GSQ-RCO-IQ3_XXS-00002-of-00002.gguf",
              "size": 36180282560,
              "sha256": "b0b15f782af71eb471909d2f3313b2927c324962f86c084325c247cd411a0160"
            }
          ],
          "anchor": "Swift-Qwen3.8-Flash-Next-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf",
          "mmproj": {
            "path": "mmproj-Swift-Qwen3.8-Flash-Next-BF16.gguf",
            "size": 907543520,
            "sha256": "cd1140f4abba943ce8d9fa92fed8407e389954d26907efde7b72153c75bd8a60"
          },
          "downloadBytes": 76873616640,
          "ramGb": 60
        },
        {
          "id": "IQ3_S",
          "about": "3.5-bit i-quant, the best quality (matches the full model), the slowest; needs a 64 GB PC with little else running",
          "repo": "ukisai/Swift-1.5-Qwen3.8-Flash-Next-GSQ-RCO-GGUF",
          "revision": "99bb8f7f95c7aa7b24a36a7786a4f657b30f5d3d",
          "files": [
            {
              "path": "Swift-Qwen3.8-Flash-Next-GSQ-RCO-IQ3_S-00001-of-00002.gguf",
              "size": 44900816736,
              "sha256": "46cb3996cd1a17fe8bc5ae1f9bb16869480de5a03f17f868d6047a20a46edd3b"
            },
            {
              "path": "Swift-Qwen3.8-Flash-Next-GSQ-RCO-IQ3_S-00002-of-00002.gguf",
              "size": 38842920384,
              "sha256": "70ce6fb48a94fe34bd7e9a53a526be68066c64b5a5077cdc82fb31350b66b608"
            }
          ],
          "anchor": "Swift-Qwen3.8-Flash-Next-GSQ-RCO-IQ3_S-00001-of-00002.gguf",
          "mmproj": {
            "path": "mmproj-Swift-Qwen3.8-Flash-Next-BF16.gguf",
            "size": 907543520,
            "sha256": "cd1140f4abba943ce8d9fa92fed8407e389954d26907efde7b72153c75bd8a60"
          },
          "downloadBytes": 84651280640,
          "ramGb": 62
        }
      ]
    },
    {
      "id": "coder",
      "title": "Qwen3.8-Flash-Next Coder",
      "by": "ISTA-DASLab's coding version",
      "about": "half the experts (code, tools, images kept): needs ~32 GB of RAM, faster; weaker outside coding",
      "tags": [
        "code"
      ],
      "layout": {
        "kind": "gguf-pack",
        "packProfile": "expert-profile-coder.bin"
      },
      "models": [
        {
          "id": "IQ1_M",
          "about": "the Coder's only size: half the experts, stored like IQ3_S (3.5 bits)",
          "repo": "ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-Coder-GGUF",
          "revision": "bba88856f8c3c0c9e40e45f82d05e228b814ac43",
          "files": [
            {
              "path": "IQ1_M/Qwen3.8-Flash-Next-GSQ-RCO-IQ1_M-00001-of-00002.gguf",
              "size": 29608446496,
              "sha256": "bfa3644db4adfff072fc946c20994f2909d2cf89879d83f80a4c811d4016c211"
            },
            {
              "path": "IQ1_M/Qwen3.8-Flash-Next-GSQ-RCO-IQ1_M-00002-of-00002.gguf",
              "size": 28800138432,
              "sha256": "316b46f3a2dbd68c900f43136ab9449f9dcc3725dfd8c794847c204bc161e113"
            }
          ],
          "anchor": "IQ1_M/Qwen3.8-Flash-Next-GSQ-RCO-IQ1_M-00001-of-00002.gguf",
          "mmproj": {
            "path": "mmproj-Qwen3.8-Flash-Next-BF16.gguf",
            "size": 907543008,
            "sha256": "b1a82259702816a5330d7bd7607cd9676b11780e79ff7348c21103ff3ce49bd0"
          },
          "downloadBytes": 59316127936,
          "ramGb": 32
        }
      ]
    },
    {
      "id": "unsloth",
      "title": "Qwen3.8-Flash-Next (Unsloth)",
      "by": "Unsloth's 1- to 8-bit quantizations",
      "about": "UD-IQ1_M, UD-Q2_0, UD-IQ2_XS, UD-Q2_K_XL, UD-IQ3_XXS, UD-Q3_K_XL, UD-IQ4_XS, UD-IQ4_XS-v31, UD-Q4_K_XL, UD-Q5_K_XL, UD-Q6_K_XL or Q8_0 (68 to 188 GB downloads): every expert in RAM from ~50 GB (UD-IQ1_M) to ~136 GB (Q8_0) of RAM, else part of them read from the SSD",
      "tags": [
        "chat"
      ],
      "layout": {
        "kind": "gguf-pack",
        "packArgs": [
          "--compat-bf16"
        ]
      },
      "models": [
        {
          "id": "UD-IQ4_XS",
          "about": "~4-bit i-quant (Unsloth Dynamic), between IQ3_S and UD-Q4_K_XL in quality; on a PC with less than ~80 GB of RAM part of its experts are read from the SSD",
          "repo": "unsloth/Qwen3.8-Flash-Next-GGUF",
          "revision": "38bb39ee97821de2c9009abb7e93950eec396e66",
          "files": [
            {
              "path": "UD-IQ4_XS/Qwen3.8-Flash-Next-UD-IQ4_XS-00001-of-00003.gguf",
              "size": 10946624,
              "sha256": "5ce89370720f8bf90890f439361282104c1aa1482d4013bb9a50923e758e71a4"
            },
            {
              "path": "UD-IQ4_XS/Qwen3.8-Flash-Next-UD-IQ4_XS-00002-of-00003.gguf",
              "size": 49835229856,
              "sha256": "577a38a2392b40ca2193cea502e1d92f60b8cd370675d308e0ec21885d9daaa7"
            },
            {
              "path": "UD-IQ4_XS/Qwen3.8-Flash-Next-UD-IQ4_XS-00003-of-00003.gguf",
              "size": 43836407744,
              "sha256": "d4634e6d84f0ebb0940be15c90d3790bf6464e3dea3a1cddc567dc0e83ad8833"
            }
          ],
          "anchor": "UD-IQ4_XS/Qwen3.8-Flash-Next-UD-IQ4_XS-00001-of-00003.gguf",
          "mmproj": {
            "path": "mmproj-F16.gguf",
            "size": 904004000,
            "sha256": "1f7b7f0b984cf065c604360c29c8098362ed61b290db0ff12c6f360bb1a8a980"
          },
          "downloadBytes": 94586588224,
          "ramGb": 48,
          "minEngine": "0.1.38"
        },
        {
          "id": "UD-Q4_K_XL",
          "about": "4-bit (Unsloth Dynamic): K-quant experts, between UD-IQ4_XS and UD-Q5_K_XL in quality",
          "repo": "unsloth/Qwen3.8-Flash-Next-GGUF",
          "revision": "38bb39ee97821de2c9009abb7e93950eec396e66",
          "files": [
            {
              "path": "UD-Q4_K_XL/Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf",
              "size": 10946624,
              "sha256": "4448186216b3af4cc558bbce2c3213f01608f8f8b2e5267a9767971dd3ec8082"
            },
            {
              "path": "UD-Q4_K_XL/Qwen3.8-Flash-Next-UD-Q4_K_XL-00002-of-00004.gguf",
              "size": 49859583136,
              "sha256": "3f342f1c1580473f1ee94ddd5b28206e8c07a70fa1a366f59d1d6c922919a6c9"
            },
            {
              "path": "UD-Q4_K_XL/Qwen3.8-Flash-Next-UD-Q4_K_XL-00003-of-00004.gguf",
              "size": 49376141504,
              "sha256": "56758f40269cad5cd9b0d3d6fbae0f40f6d5be6de49e4ab392dbe83157d9cbd3"
            },
            {
              "path": "UD-Q4_K_XL/Qwen3.8-Flash-Next-UD-Q4_K_XL-00004-of-00004.gguf",
              "size": 12087983520,
              "sha256": "753bda48b98ba4f1636134a90a967de1b2d3908a236c026e464777342e53510a"
            }
          ],
          "anchor": "UD-Q4_K_XL/Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf",
          "mmproj": {
            "path": "mmproj-F16.gguf",
            "size": 904004000,
            "sha256": "1f7b7f0b984cf065c604360c29c8098362ed61b290db0ff12c6f360bb1a8a980"
          },
          "downloadBytes": 112238658784,
          "ramGb": 48
        },
        {
          "id": "UD-Q5_K_XL",
          "about": "5-bit (Unsloth Dynamic): Q5_K experts with Q8_0 downs, close to Q8_0 in quality",
          "repo": "unsloth/Qwen3.8-Flash-Next-GGUF",
          "revision": "38bb39ee97821de2c9009abb7e93950eec396e66",
          "files": [
            {
              "path": "UD-Q5_K_XL/Qwen3.8-Flash-Next-UD-Q5_K_XL-00001-of-00006.gguf",
              "size": 10946618,
              "sha256": "610922cdb1afe1094e95d7a3e86b12ee33317ebbf7320ac9344e21b6ae4bb69f"
            },
            {
              "path": "UD-Q5_K_XL/Qwen3.8-Flash-Next-UD-Q5_K_XL-00002-of-00006.gguf",
              "size": 682434912,
              "sha256": "494ca4ed3dbf97bc28da88af3890b8877b9032f909812d00c0526a9ca5e91d2e"
            },
            {
              "path": "UD-Q5_K_XL/Qwen3.8-Flash-Next-UD-Q5_K_XL-00003-of-00006.gguf",
              "size": 54400261312,
              "sha256": "34efd79a80a1ce540a517a5d56171924b66ce1c38b04c904f17ad6d8ef17cf20"
            },
            {
              "path": "UD-Q5_K_XL/Qwen3.8-Flash-Next-UD-Q5_K_XL-00004-of-00006.gguf",
              "size": 49990245824,
              "sha256": "9ee6bbe462e6830864382d629101490625b1c95afa15492b7ad550c7bed2dd13"
            },
            {
              "path": "UD-Q5_K_XL/Qwen3.8-Flash-Next-UD-Q5_K_XL-00005-of-00006.gguf",
              "size": 49882416192,
              "sha256": "0b2437f661f584030cb5aeb8fb1bb70f6422518a6746bfcc0304167c7b6b8beb"
            },
            {
              "path": "UD-Q5_K_XL/Qwen3.8-Flash-Next-UD-Q5_K_XL-00006-of-00006.gguf",
              "size": 3320101792,
              "sha256": "55dd96c5ad0863b06b6393151b9ad0ac727b8d58a62e02a296ca5d5ddbfee4a3"
            }
          ],
          "anchor": "UD-Q5_K_XL/Qwen3.8-Flash-Next-UD-Q5_K_XL-00001-of-00006.gguf",
          "mmproj": {
            "path": "mmproj-F16.gguf",
            "size": 904004000,
            "sha256": "1f7b7f0b984cf065c604360c29c8098362ed61b290db0ff12c6f360bb1a8a980"
          },
          "downloadBytes": 159190410650,
          "ramGb": 108,
          "minEngine": "0.1.44"
        },
        {
          "id": "UD-Q6_K_XL",
          "about": "6-bit (Unsloth Dynamic): Q6_K experts with Q8_0 downs",
          "repo": "unsloth/Qwen3.8-Flash-Next-GGUF",
          "revision": "38bb39ee97821de2c9009abb7e93950eec396e66",
          "files": [
            {
              "path": "UD-Q6_K_XL/Qwen3.8-Flash-Next-UD-Q6_K_XL-00001-of-00006.gguf",
              "size": 10946624,
              "sha256": "8bdc6bad55b6699f46f60708829932ff4018d7ac9bd309c388534fa31753bdb7"
            },
            {
              "path": "UD-Q6_K_XL/Qwen3.8-Flash-Next-UD-Q6_K_XL-00002-of-00006.gguf",
              "size": 682434912,
              "sha256": "494ca4ed3dbf97bc28da88af3890b8877b9032f909812d00c0526a9ca5e91d2e"
            },
            {
              "path": "UD-Q6_K_XL/Qwen3.8-Flash-Next-UD-Q6_K_XL-00003-of-00006.gguf",
              "size": 54400261312,
              "sha256": "34efd79a80a1ce540a517a5d56171924b66ce1c38b04c904f17ad6d8ef17cf20"
            },
            {
              "path": "UD-Q6_K_XL/Qwen3.8-Flash-Next-UD-Q6_K_XL-00004-of-00006.gguf",
              "size": 49814108512,
              "sha256": "0ea4b599880a5a52fcd9c188ba1443f646c69c96571904ddbd6a79246a01a997"
            },
            {
              "path": "UD-Q6_K_XL/Qwen3.8-Flash-Next-UD-Q6_K_XL-00005-of-00006.gguf",
              "size": 49419317344,
              "sha256": "9948e81ae8368144b135a7403d8c0f2cf9a6c2f9f692313865855b2832e696c9"
            },
            {
              "path": "UD-Q6_K_XL/Qwen3.8-Flash-Next-UD-Q6_K_XL-00006-of-00006.gguf",
              "size": 14838313984,
              "sha256": "e4ae255234f42b18012f6d6eec5bf615b57479b7e0a0233c47436a321ffeec3f"
            }
          ],
          "anchor": "UD-Q6_K_XL/Qwen3.8-Flash-Next-UD-Q6_K_XL-00001-of-00006.gguf",
          "mmproj": {
            "path": "mmproj-F16.gguf",
            "size": 904004000,
            "sha256": "1f7b7f0b984cf065c604360c29c8098362ed61b290db0ff12c6f360bb1a8a980"
          },
          "downloadBytes": 170069386688,
          "ramGb": 118,
          "minEngine": "0.1.44"
        },
        {
          "id": "Q8_0",
          "about": "8-bit, the reference quality (every expert Q8_0); for a 192 GB PC",
          "repo": "unsloth/Qwen3.8-Flash-Next-GGUF",
          "revision": "38bb39ee97821de2c9009abb7e93950eec396e66",
          "files": [
            {
              "path": "Q8_0/Qwen3.8-Flash-Next-Q8_0-00001-of-00006.gguf",
              "size": 10946624,
              "sha256": "2dabcbb53ca537a7947bc7d20414fd464eeaf4d66d43021b5b2556cc87544ad2"
            },
            {
              "path": "Q8_0/Qwen3.8-Flash-Next-Q8_0-00002-of-00006.gguf",
              "size": 682434912,
              "sha256": "494ca4ed3dbf97bc28da88af3890b8877b9032f909812d00c0526a9ca5e91d2e"
            },
            {
              "path": "Q8_0/Qwen3.8-Flash-Next-Q8_0-00003-of-00006.gguf",
              "size": 54400261312,
              "sha256": "34efd79a80a1ce540a517a5d56171924b66ce1c38b04c904f17ad6d8ef17cf20"
            },
            {
              "path": "Q8_0/Qwen3.8-Flash-Next-Q8_0-00004-of-00006.gguf",
              "size": 49446841216,
              "sha256": "bfa634025fabbd2658bf7694bc80b90e571699c768723f844c934c7ef06c691a"
            },
            {
              "path": "Q8_0/Qwen3.8-Flash-Next-Q8_0-00005-of-00006.gguf",
              "size": 49668930400,
              "sha256": "232a8f14cc0fa4262e7efe8593774b136fe40909e39c7a020342ddaa27259a97"
            },
            {
              "path": "Q8_0/Qwen3.8-Flash-Next-Q8_0-00006-of-00006.gguf",
              "size": 34015618784,
              "sha256": "538a93bca918064983409a41187ad4c68640f9aced6f29564da8f551bf86d7a5"
            }
          ],
          "anchor": "Q8_0/Qwen3.8-Flash-Next-Q8_0-00001-of-00006.gguf",
          "mmproj": {
            "path": "mmproj-F16.gguf",
            "size": 904004000,
            "sha256": "1f7b7f0b984cf065c604360c29c8098362ed61b290db0ff12c6f360bb1a8a980"
          },
          "downloadBytes": 189129037248,
          "ramGb": 136,
          "minEngine": "0.1.38"
        },
        {
          "id": "UD-IQ1_M",
          "about": "~1-bit (Unsloth Dynamic v3.1), the smallest download",
          "repo": "unsloth/Qwen3.8-Flash-Next-GGUF",
          "revision": "d96201194f103c906994f283f504209dc8d2a10c",
          "files": [
            {
              "path": "UD-IQ1_M/Qwen3.8-Flash-Next-UD-IQ1_M-00001-of-00003.gguf",
              "size": 10946618,
              "sha256": "b0d883bb9464021f31074145af74bfc2aa2d4bf0cf506f26f6f5107f4ca6ce17"
            },
            {
              "path": "UD-IQ1_M/Qwen3.8-Flash-Next-UD-IQ1_M-00002-of-00003.gguf",
              "size": 39196009888,
              "sha256": "bddcd79634ccddbb2e0951345c73c6ae8bd7b12594f55a2a529474701757391e"
            },
            {
              "path": "UD-IQ1_M/Qwen3.8-Flash-Next-UD-IQ1_M-00003-of-00003.gguf",
              "size": 28800138432,
              "sha256": "05716382c280d999b81afff92b2d527fadbfd926ac225ffdc273f2d1d13331c6"
            }
          ],
          "anchor": "UD-IQ1_M/Qwen3.8-Flash-Next-UD-IQ1_M-00001-of-00003.gguf",
          "mmproj": {
            "path": "mmproj-F16.gguf",
            "size": 904004000,
            "sha256": "1f7b7f0b984cf065c604360c29c8098362ed61b290db0ff12c6f360bb1a8a980"
          },
          "downloadBytes": 68911098938,
          "ramGb": 48,
          "minEngine": "0.1.57"
        },
        {
          "id": "UD-Q2_0",
          "about": "2-bit (Unsloth Dynamic v3.1)",
          "repo": "unsloth/Qwen3.8-Flash-Next-GGUF",
          "revision": "d96201194f103c906994f283f504209dc8d2a10c",
          "files": [
            {
              "path": "UD-Q2_0/Qwen3.8-Flash-Next-UD-Q2_0-00001-of-00003.gguf",
              "size": 10946618,
              "sha256": "38803c4e8d13077165aa9854502b3d4e7fef750e72a21d27a38ee42089f96ad6"
            },
            {
              "path": "UD-Q2_0/Qwen3.8-Flash-Next-UD-Q2_0-00002-of-00003.gguf",
              "size": 41738806688,
              "sha256": "57af20207d5f18fa72fba503806d98d65f58ba3982fe55c89c6ed6e691471acc"
            },
            {
              "path": "UD-Q2_0/Qwen3.8-Flash-Next-UD-Q2_0-00003-of-00003.gguf",
              "size": 28800138432,
              "sha256": "05716382c280d999b81afff92b2d527fadbfd926ac225ffdc273f2d1d13331c6"
            }
          ],
          "anchor": "UD-Q2_0/Qwen3.8-Flash-Next-UD-Q2_0-00001-of-00003.gguf",
          "mmproj": {
            "path": "mmproj-F16.gguf",
            "size": 904004000,
            "sha256": "1f7b7f0b984cf065c604360c29c8098362ed61b290db0ff12c6f360bb1a8a980"
          },
          "downloadBytes": 71453895738,
          "ramGb": 48,
          "minEngine": "0.1.57"
        },
        {
          "id": "UD-IQ2_XS",
          "about": "2-bit i-quant (Unsloth Dynamic v3.1)",
          "repo": "unsloth/Qwen3.8-Flash-Next-GGUF",
          "revision": "d96201194f103c906994f283f504209dc8d2a10c",
          "files": [
            {
              "path": "UD-IQ2_XS/Qwen3.8-Flash-Next-UD-IQ2_XS-00001-of-00003.gguf",
              "size": 10946618,
              "sha256": "91e8dc8f1428ce25d48fd1f711e4bf1f42215c5bac0f32eeb5608e6ec7ae91e9"
            },
            {
              "path": "UD-IQ2_XS/Qwen3.8-Flash-Next-UD-IQ2_XS-00002-of-00003.gguf",
              "size": 47021008288,
              "sha256": "11a67c82f54a9edf683d6b708062de78d803921a18a6cb2bf1dd55949b4ef9bd"
            },
            {
              "path": "UD-IQ2_XS/Qwen3.8-Flash-Next-UD-IQ2_XS-00003-of-00003.gguf",
              "size": 28800138432,
              "sha256": "05716382c280d999b81afff92b2d527fadbfd926ac225ffdc273f2d1d13331c6"
            }
          ],
          "anchor": "UD-IQ2_XS/Qwen3.8-Flash-Next-UD-IQ2_XS-00001-of-00003.gguf",
          "mmproj": {
            "path": "mmproj-F16.gguf",
            "size": 904004000,
            "sha256": "1f7b7f0b984cf065c604360c29c8098362ed61b290db0ff12c6f360bb1a8a980"
          },
          "downloadBytes": 76736097338,
          "ramGb": 48,
          "minEngine": "0.1.57"
        },
        {
          "id": "UD-Q2_K_XL",
          "about": "2-bit (Unsloth Dynamic v3.1) with some 3-bit experts",
          "repo": "unsloth/Qwen3.8-Flash-Next-GGUF",
          "revision": "d96201194f103c906994f283f504209dc8d2a10c",
          "files": [
            {
              "path": "UD-Q2_K_XL/Qwen3.8-Flash-Next-UD-Q2_K_XL-00001-of-00004.gguf",
              "size": 10946618,
              "sha256": "297e174dc185f2bf3ab1856461059cb8a05aa741bc27edf42461cde87e5420af"
            },
            {
              "path": "UD-Q2_K_XL/Qwen3.8-Flash-Next-UD-Q2_K_XL-00002-of-00004.gguf",
              "size": 49732486272,
              "sha256": "a4782511810bb61bd6b3236607a0aad05b1bfa04b90356defd202bb17e7db16d"
            },
            {
              "path": "UD-Q2_K_XL/Qwen3.8-Flash-Next-UD-Q2_K_XL-00003-of-00004.gguf",
              "size": 1037181344,
              "sha256": "4dffc4a1cea7ad484f2d5c711b747840e459b040b636cc8ddaa524d01e60662e"
            },
            {
              "path": "UD-Q2_K_XL/Qwen3.8-Flash-Next-UD-Q2_K_XL-00004-of-00004.gguf",
              "size": 28800138432,
              "sha256": "5de8b5dbf89409acc39468decafd4a4a95b13c29d88a14b0356107897829ec36"
            }
          ],
          "anchor": "UD-Q2_K_XL/Qwen3.8-Flash-Next-UD-Q2_K_XL-00001-of-00004.gguf",
          "mmproj": {
            "path": "mmproj-F16.gguf",
            "size": 904004000,
            "sha256": "1f7b7f0b984cf065c604360c29c8098362ed61b290db0ff12c6f360bb1a8a980"
          },
          "downloadBytes": 80484756666,
          "ramGb": 48,
          "minEngine": "0.1.57"
        },
        {
          "id": "UD-IQ3_XXS",
          "about": "3-bit i-quant (Unsloth Dynamic v3.1)",
          "repo": "unsloth/Qwen3.8-Flash-Next-GGUF",
          "revision": "d96201194f103c906994f283f504209dc8d2a10c",
          "files": [
            {
              "path": "UD-IQ3_XXS/Qwen3.8-Flash-Next-UD-IQ3_XXS-00001-of-00004.gguf",
              "size": 10946618,
              "sha256": "9d5644b371ffac921427c8021cc7242dab8e3ba37d7b48d1e79fe3770fbf9915"
            },
            {
              "path": "UD-IQ3_XXS/Qwen3.8-Flash-Next-UD-IQ3_XXS-00002-of-00004.gguf",
              "size": 49946027488,
              "sha256": "aacaff3bdb9032c2c3be428167930809735f65d3cfb204eba07d85e421e7ddf4"
            },
            {
              "path": "UD-IQ3_XXS/Qwen3.8-Flash-Next-UD-IQ3_XXS-00003-of-00004.gguf",
              "size": 4869325888,
              "sha256": "ef8f14e790ab471b363f146d5e8664eefbaf03e5776f317a1fb96a2bc7707b07"
            },
            {
              "path": "UD-IQ3_XXS/Qwen3.8-Flash-Next-UD-IQ3_XXS-00004-of-00004.gguf",
              "size": 28800138432,
              "sha256": "5de8b5dbf89409acc39468decafd4a4a95b13c29d88a14b0356107897829ec36"
            }
          ],
          "anchor": "UD-IQ3_XXS/Qwen3.8-Flash-Next-UD-IQ3_XXS-00001-of-00004.gguf",
          "mmproj": {
            "path": "mmproj-F16.gguf",
            "size": 904004000,
            "sha256": "1f7b7f0b984cf065c604360c29c8098362ed61b290db0ff12c6f360bb1a8a980"
          },
          "downloadBytes": 84530442426,
          "ramGb": 48,
          "minEngine": "0.1.57"
        },
        {
          "id": "UD-Q3_K_XL",
          "about": "3-bit (Unsloth Dynamic v3.1) with some 4-bit experts",
          "repo": "unsloth/Qwen3.8-Flash-Next-GGUF",
          "revision": "d96201194f103c906994f283f504209dc8d2a10c",
          "files": [
            {
              "path": "UD-Q3_K_XL/Qwen3.8-Flash-Next-UD-Q3_K_XL-00001-of-00004.gguf",
              "size": 10946618,
              "sha256": "7666000ba91eb5527f8e12e0414de36766dc82a082876337f7827c2caa859143"
            },
            {
              "path": "UD-Q3_K_XL/Qwen3.8-Flash-Next-UD-Q3_K_XL-00002-of-00004.gguf",
              "size": 49742117248,
              "sha256": "e954cb3044ae087a003ce8cc1631c9d40fe15ae64a8befcf4aa06457848c647c"
            },
            {
              "path": "UD-Q3_K_XL/Qwen3.8-Flash-Next-UD-Q3_K_XL-00003-of-00004.gguf",
              "size": 10911746208,
              "sha256": "fcce26b1e5e6e54559a7e7c2f8d6e37067ec695ff1f14bce662810bde78abe1f"
            },
            {
              "path": "UD-Q3_K_XL/Qwen3.8-Flash-Next-UD-Q3_K_XL-00004-of-00004.gguf",
              "size": 28800138432,
              "sha256": "5de8b5dbf89409acc39468decafd4a4a95b13c29d88a14b0356107897829ec36"
            }
          ],
          "anchor": "UD-Q3_K_XL/Qwen3.8-Flash-Next-UD-Q3_K_XL-00001-of-00004.gguf",
          "mmproj": {
            "path": "mmproj-F16.gguf",
            "size": 904004000,
            "sha256": "1f7b7f0b984cf065c604360c29c8098362ed61b290db0ff12c6f360bb1a8a980"
          },
          "downloadBytes": 90368952506,
          "ramGb": 48,
          "minEngine": "0.1.57"
        },
        {
          "id": "UD-IQ4_XS-v31",
          "about": "~4-bit i-quant (Unsloth Dynamic v3.1), a newer file than UD-IQ4_XS with other tensor types",
          "repo": "unsloth/Qwen3.8-Flash-Next-GGUF",
          "revision": "d96201194f103c906994f283f504209dc8d2a10c",
          "files": [
            {
              "path": "UD-IQ4_XS/Qwen3.8-Flash-Next-UD-IQ4_XS-00001-of-00004.gguf",
              "size": 10946618,
              "sha256": "93ff23a08e5cd7501f24fa16f5b415d5807d0175e04edd3ed6a7a41b601a4eef"
            },
            {
              "path": "UD-IQ4_XS/Qwen3.8-Flash-Next-UD-IQ4_XS-00002-of-00004.gguf",
              "size": 49604491008,
              "sha256": "13d5dc8b93d039e4cfade5a9af7037f10c97f7ec4e53f75bd2e9ae34aae54aeb"
            },
            {
              "path": "UD-IQ4_XS/Qwen3.8-Flash-Next-UD-IQ4_XS-00003-of-00004.gguf",
              "size": 15256783680,
              "sha256": "f6b9b5934908a2043732269dd740155d0f921d0763a1dcdd3452246311651f87"
            },
            {
              "path": "UD-IQ4_XS/Qwen3.8-Flash-Next-UD-IQ4_XS-00004-of-00004.gguf",
              "size": 28800138432,
              "sha256": "5de8b5dbf89409acc39468decafd4a4a95b13c29d88a14b0356107897829ec36"
            }
          ],
          "anchor": "UD-IQ4_XS/Qwen3.8-Flash-Next-UD-IQ4_XS-00001-of-00004.gguf",
          "mmproj": {
            "path": "mmproj-F16.gguf",
            "size": 904004000,
            "sha256": "1f7b7f0b984cf065c604360c29c8098362ed61b290db0ff12c6f360bb1a8a980"
          },
          "downloadBytes": 94576363738,
          "ramGb": 48,
          "minEngine": "0.1.57"
        }
      ]
    },
    {
      "id": "gyro",
      "title": "Qwen3.8-Flash-Next (Gyro)",
      "by": "Gyro quantizations by agentionai",
      "about": "Gyro-S (27.6 GB of memory) and Gyro-M (35 GB): the smallest sizes, for PCs with little memory; 58 and 92 GB downloads (the files include the n-gram table)",
      "license": "Qwen Community License 1.0 (Qwen3.8-Flash-Next's; the Gyro files are agentionai's quantization): https://huggingface.co/agentionai/Qwen3.8-Flash-Next-Gyro-GGUF",
      "tags": [
        "chat"
      ],
      "layout": {
        "kind": "gguf-pack",
        "packArgs": [
          "--compat-bf16"
        ]
      },
      "models": [
        {
          "id": "Gyro-S",
          "about": "the smallest option, for PCs with little memory (27.6 GB of VRAM + RAM together); lower quality than the 2-3-bit sizes, and the 2-bit Q2_0 decodes faster",
          "repo": "agentionai/Qwen3.8-Flash-Next-Gyro-GGUF",
          "revision": "1ada08422e404aca51ab9df665f089f34c419c6b",
          "files": [
            {
              "path": "Qwen3.8-Flash-Next-Gyro-S-TQ1_0.gguf",
              "size": 58487015808,
              "sha256": "c6ea1b08ca312f99095b27588ba35976b53f948268e7f91e7761926aa01d9c87"
            }
          ],
          "anchor": "Qwen3.8-Flash-Next-Gyro-S-TQ1_0.gguf",
          "mmproj": {
            "path": "mmproj-F16.gguf",
            "size": 904004128,
            "sha256": "f456cd796fdbdef0cadb22710b54e0071b6cdf22c07963365baa898267aec517"
          },
          "downloadBytes": 59391019936,
          "ramGb": 27.6,
          "minEngine": "0.1.45.1"
        },
        {
          "id": "Gyro-M",
          "about": "about IQ3_XXS quality with about 20% less GPU memory (35 GB of VRAM + RAM together); decodes about 16-21% slower than Q2_0 on 12 GB cards",
          "repo": "agentionai/Qwen3.8-Flash-Next-Gyro-GGUF",
          "revision": "1ada08422e404aca51ab9df665f089f34c419c6b",
          "files": [
            {
              "path": "Qwen3.8-Flash-Next-Gyro-M-TQ2_0.gguf",
              "size": 91965774272,
              "sha256": "7aa36d15131d255179ab6c87fa9c9f81a0b541fc9e81e959d4c3e29eb20feb5f"
            }
          ],
          "anchor": "Qwen3.8-Flash-Next-Gyro-M-TQ2_0.gguf",
          "mmproj": {
            "path": "mmproj-F16.gguf",
            "size": 904004128,
            "sha256": "f456cd796fdbdef0cadb22710b54e0071b6cdf22c07963365baa898267aec517"
          },
          "downloadBytes": 92869778400,
          "ramGb": 35,
          "minEngine": "0.1.45.1"
        }
      ]
    },
    {
      "id": "nvfp4",
      "title": "Qwen3.8-Flash-Next (NVFP4)",
      "by": "NVFP4 packs by sergqwer (strata-nvfp4)",
      "about": "4-bit NVFP4 experts, NVIDIA cards; a 128 GB download, ~80 GB of RAM to keep every expert in RAM",
      "tags": [
        "chat"
      ],
      "layout": {
        "kind": "ready-pack",
        "roles": [
          "dense",
          "embd",
          "pack",
          "ple"
        ]
      },
      "models": [
        {
          "id": "NVFP4",
          "about": "best quality of the NVFP4 versions (GPTQ, sergqwer's strata-nvfp4 pack); RTX 50 has FP4 tensor cores, other NVIDIA cards run it at 8-bit precision",
          "repo": "Maximilian228/Qwen3.8-Flash-Next-NVFP4-GPTQ-Strata",
          "revision": "640a1db97446ddd5e89d2b70ecd0297987192c93",
          "files": [
            {
              "path": "pack/dense.bin",
              "size": 1538035200,
              "sha256": "974df6dcefcae85e3fd2c19fcc12eeaacaadde8261ab732d5af5af6ce2e25a7a",
              "role": "pack"
            },
            {
              "path": "pack/experts.bin",
              "size": 67948118016,
              "sha256": "325e5e0d85c262a8d8278daf73b20696ec877d9a3ff584e57391fa69ad10bc64",
              "role": "pack"
            },
            {
              "path": "pack/index.txt",
              "size": 93663,
              "sha256": "f62dc71e1c74a72794db54d3917bc71131cc6eae6f3dcdc3fdada48ff70f93ab",
              "role": "pack"
            },
            {
              "path": "pack/native_experts.txt",
              "size": 1599,
              "sha256": "615f655fb28bf60b243664860b135710bf4177b111c6be89073e780a35de1018",
              "role": "pack"
            },
            {
              "path": "pack/tokenizer/chat_template.jinja",
              "size": 8952,
              "sha256": "c3cf9e34abf4f9e36c2d72165aa9c132d3e2a725b6c2586aaa3a8af9d7a81041",
              "role": "pack"
            },
            {
              "path": "pack/tokenizer/merges.txt",
              "size": 3600844,
              "sha256": "080cf95432173729d160346b7882bd2a644b07f7a3813a3eb73f4e66787bfde9",
              "role": "pack"
            },
            {
              "path": "pack/tokenizer/token_type.json",
              "size": 744960,
              "sha256": "5088c8c298fc06af8382ddb3b76c888703ac2634e82263b97eedcc2ad202738b",
              "role": "pack"
            },
            {
              "path": "pack/tokenizer/tokenizer.json",
              "size": 554,
              "sha256": "87be2ac47d8bc7393b7435df6ccd276740019a393941a2585d5edce59f450c54",
              "role": "pack"
            },
            {
              "path": "pack/tokenizer/vocab.json",
              "size": 5737005,
              "sha256": "4ba64f0332abcfb0b600b7df1537d1e836e68009d5fb7cdb77339738dc6365c4",
              "role": "pack"
            },
            {
              "path": "qwen-nvfp4-gptq-dense.gguf",
              "size": 5991569472,
              "sha256": "abdf74336b53d8f7ca3d99947f1eac8f19b8a544966750127cb61e561b127e3b",
              "role": "dense"
            },
            {
              "path": "ple-fp8.gguf",
              "size": 51200246176,
              "sha256": "37f89b8ce5a3425932763257c40229ec02723ad2ab14b4bbfc26a486f4725c9c",
              "role": "ple"
            },
            {
              "path": "token-embd-bf16.gguf",
              "size": 1271398656,
              "sha256": "386203af9070c7b43acb24ded8922876721d97bbad1a709b25cb49d694a7f51d",
              "role": "embd"
            }
          ],
          "anchor": "qwen-nvfp4-gptq-dense.gguf",
          "downloadBytes": 127959555097,
          "ramGb": 80,
          "minEngine": "0.1.44",
          "requires": [
            "nvidia"
          ]
        },
        {
          "id": "NVFP4-NVIDIA",
          "about": "NVIDIA's own NVFP4 checkpoint (plain rounding), converted by sergqwer; the same size and speed as NVFP4",
          "repo": "Maximilian228/Qwen3.8-Flash-Next-NVIDIA-NVFP4-Strata",
          "revision": "cca8f7fee5ce0af932097340a75e06df25c4e57d",
          "files": [
            {
              "path": "pack/dense.bin",
              "size": 1538625024,
              "sha256": "1f1c2422069de292673ae6cee7d69f7090732dec69f3f125612a0de456279714",
              "role": "pack"
            },
            {
              "path": "pack/experts.bin",
              "size": 67948118016,
              "sha256": "bb42080bb7585505b64d091d5a734c05376bbd6171406fa9688a46fbc261b957",
              "role": "pack"
            },
            {
              "path": "pack/index.txt",
              "size": 117490,
              "sha256": "17793d1c5b187a73d3c1dc1677af4d4c9b23845394dd7e88bfa53396b41b77e3",
              "role": "pack"
            },
            {
              "path": "pack/native_experts.txt",
              "size": 1590,
              "sha256": "d7f8b4372bb122f3d711030e5d522bff1c8746ac7d133a59a2cc7277283e59b6",
              "role": "pack"
            },
            {
              "path": "pack/tokenizer/chat_template.jinja",
              "size": 8952,
              "sha256": "c3cf9e34abf4f9e36c2d72165aa9c132d3e2a725b6c2586aaa3a8af9d7a81041",
              "role": "pack"
            },
            {
              "path": "pack/tokenizer/merges.txt",
              "size": 3600844,
              "sha256": "080cf95432173729d160346b7882bd2a644b07f7a3813a3eb73f4e66787bfde9",
              "role": "pack"
            },
            {
              "path": "pack/tokenizer/token_type.json",
              "size": 744960,
              "sha256": "5088c8c298fc06af8382ddb3b76c888703ac2634e82263b97eedcc2ad202738b",
              "role": "pack"
            },
            {
              "path": "pack/tokenizer/tokenizer.json",
              "size": 554,
              "sha256": "87be2ac47d8bc7393b7435df6ccd276740019a393941a2585d5edce59f450c54",
              "role": "pack"
            },
            {
              "path": "pack/tokenizer/vocab.json",
              "size": 5737005,
              "sha256": "4ba64f0332abcfb0b600b7df1537d1e836e68009d5fb7cdb77339738dc6365c4",
              "role": "pack"
            },
            {
              "path": "qwen-nvidia-nvfp4-dense.gguf",
              "size": 5992176896,
              "sha256": "0f795ca0cbb908e0cf2b894b30103e21455b5a05346a7ef79da208540cfd2be3",
              "role": "dense"
            },
            {
              "path": "ple-fp8.gguf",
              "size": 51200246176,
              "sha256": "37f89b8ce5a3425932763257c40229ec02723ad2ab14b4bbfc26a486f4725c9c",
              "role": "ple"
            },
            {
              "path": "token-embd-bf16.gguf",
              "size": 1271398656,
              "sha256": "386203af9070c7b43acb24ded8922876721d97bbad1a709b25cb49d694a7f51d",
              "role": "embd"
            }
          ],
          "anchor": "qwen-nvidia-nvfp4-dense.gguf",
          "downloadBytes": 127960776163,
          "ramGb": 80,
          "minEngine": "0.1.44",
          "requires": [
            "nvidia"
          ]
        }
      ]
    },
    {
      "id": "qwen36",
      "title": "Qwen3.6-35B-A3B",
      "by": "Qwen; GGUFs with the MTP layer by Unsloth",
      "about": "35B mixture of experts with 3B active (256 experts, top-8): a smaller cousin of Qwen3.8-Flash-Next with the same tokenizer",
      "tags": [
        "chat"
      ],
      "license": "Apache 2.0: https://huggingface.co/Qwen/Qwen3.6-35B-A3B",
      "layout": {
        "kind": "gguf-inplace",
        "arch": "qwen35moe",
        "mtp": 2
      },
      "models": [
        {
          "id": "UD-Q4_K_XL",
          "about": "4-bit (Unsloth Dynamic), the smallest",
          "repo": "unsloth/Qwen3.6-35B-A3B-MTP-GGUF",
          "revision": "5bc3e238d916f48a861bac2f8a1990a0e9b7e98d",
          "files": [
            {
              "path": "Qwen3.6-35B-A3B-UD-Q4_K_XL.gguf",
              "size": 22853663008,
              "sha256": "55983c5a75a1ab969824077b3bb3de4146e82a9234072b48ad4e8f92ad3fe9f1"
            }
          ],
          "anchor": "Qwen3.6-35B-A3B-UD-Q4_K_XL.gguf",
          "mmproj": {
            "path": "mmproj-F16.gguf",
            "size": 899283584,
            "sha256": "71f3cbc1f7cc0f30d09d41cfa924c0060827ebc33bf15ace7e86661e856f0160"
          },
          "downloadBytes": 23752946592,
          "ramGb": 32
        },
        {
          "id": "UD-Q6_K_XL",
          "about": "6-bit, closer to the full model",
          "repo": "unsloth/Qwen3.6-35B-A3B-MTP-GGUF",
          "revision": "5bc3e238d916f48a861bac2f8a1990a0e9b7e98d",
          "files": [
            {
              "path": "Qwen3.6-35B-A3B-UD-Q6_K_XL.gguf",
              "size": 32611711264,
              "sha256": "35fce994cd36104a7dc1bd8a4bdf13778145664c00fdef6773aebc9246e5019c"
            }
          ],
          "anchor": "Qwen3.6-35B-A3B-UD-Q6_K_XL.gguf",
          "downloadBytes": 33510994848,
          "mmproj": {
            "path": "mmproj-F16.gguf",
            "size": 899283584,
            "sha256": "71f3cbc1f7cc0f30d09d41cfa924c0060827ebc33bf15ace7e86661e856f0160"
          },
          "ramGb": 44
        },
        {
          "id": "Q8_0",
          "about": "8-bit, the closest to the full model",
          "repo": "unsloth/Qwen3.6-35B-A3B-MTP-GGUF",
          "revision": "5bc3e238d916f48a861bac2f8a1990a0e9b7e98d",
          "files": [
            {
              "path": "Qwen3.6-35B-A3B-Q8_0.gguf",
              "size": 37801097504,
              "sha256": "c1283d8b80c3e38b2735ddbc9766d3b3126f44d6c484be419d4e101d09a76131"
            }
          ],
          "anchor": "Qwen3.6-35B-A3B-Q8_0.gguf",
          "downloadBytes": 38700381088,
          "mmproj": {
            "path": "mmproj-F16.gguf",
            "size": 899283584,
            "sha256": "71f3cbc1f7cc0f30d09d41cfa924c0060827ebc33bf15ace7e86661e856f0160"
          },
          "ramGb": 52
        }
      ]
    },
    {
      "id": "ornith",
      "title": "Ornith-1.5-35B-A3B",
      "by": "Ornith AI; GGUFs with the MTP layer",
      "about": "35B mixture of experts with 3B active (256 experts, top-8): the same architecture and tokenizer as Qwen3.6-35B-A3B",
      "tags": [
        "chat"
      ],
      "license": "MIT: https://huggingface.co/ornith-ai/Ornith-1.5-35B-A3B/blob/main/LICENSE",
      "layout": {
        "kind": "gguf-inplace",
        "arch": "qwen35moe",
        "mtp": 2
      },
      "models": [
        {
          "id": "Q4_K_M",
          "about": "4-bit, the smallest",
          "repo": "ornith-ai/Ornith-1.5-35B-A3B-GGUF",
          "revision": "12393612fd4f730ff5aadc23e9b8f9648aa49ceb",
          "files": [
            {
              "path": "Ornith-1.5-35B-Q4_K_M.gguf",
              "size": 21713463040,
              "sha256": "42739874cc2ccfdb8523b23fbe52e29b2a7555c8176737ca9ca0b5d59859d41f"
            }
          ],
          "anchor": "Ornith-1.5-35B-Q4_K_M.gguf",
          "mmproj": {
            "path": "mmproj-Ornith-1.5-35B-BF16.gguf",
            "size": 902822240,
            "sha256": "1921a36a85aee56cd2abd27f46701802c9d85a33474792e600df6c3b282a135d"
          },
          "downloadBytes": 22616285280,
          "ramGb": 21.7
        },
        {
          "id": "Q5_K_M",
          "about": "5-bit",
          "repo": "ornith-ai/Ornith-1.5-35B-A3B-GGUF",
          "revision": "12393612fd4f730ff5aadc23e9b8f9648aa49ceb",
          "files": [
            {
              "path": "Ornith-1.5-35B-Q5_K_M.gguf",
              "size": 25347532544,
              "sha256": "91df97de5845100e850b4b5ec5ff35695382020b880fad6f7f51787b3a953bd0"
            }
          ],
          "anchor": "Ornith-1.5-35B-Q5_K_M.gguf",
          "mmproj": {
            "path": "mmproj-Ornith-1.5-35B-BF16.gguf",
            "size": 902822240,
            "sha256": "1921a36a85aee56cd2abd27f46701802c9d85a33474792e600df6c3b282a135d"
          },
          "downloadBytes": 26250354784,
          "ramGb": 25.3
        },
        {
          "id": "Q6_K",
          "about": "6-bit, closer to the full model",
          "repo": "ornith-ai/Ornith-1.5-35B-A3B-GGUF",
          "revision": "12393612fd4f730ff5aadc23e9b8f9648aa49ceb",
          "files": [
            {
              "path": "Ornith-1.5-35B-Q6_K.gguf",
              "size": 29208731392,
              "sha256": "15d4658bbfc9c6034621729c15bbb50662c82b32a7ddd9624a1e545a74bdbb4b"
            }
          ],
          "anchor": "Ornith-1.5-35B-Q6_K.gguf",
          "mmproj": {
            "path": "mmproj-Ornith-1.5-35B-BF16.gguf",
            "size": 902822240,
            "sha256": "1921a36a85aee56cd2abd27f46701802c9d85a33474792e600df6c3b282a135d"
          },
          "downloadBytes": 30111553632,
          "ramGb": 29.2
        },
        {
          "id": "Q8_0",
          "about": "8-bit, the closest to the full model",
          "repo": "ornith-ai/Ornith-1.5-35B-A3B-GGUF",
          "revision": "12393612fd4f730ff5aadc23e9b8f9648aa49ceb",
          "files": [
            {
              "path": "Ornith-1.5-35B-Q8_0.gguf",
              "size": 37802149280,
              "sha256": "de46c4baf4b4dd85ea438bb0f757f21c38841a353506579979bba114311658c3"
            }
          ],
          "anchor": "Ornith-1.5-35B-Q8_0.gguf",
          "downloadBytes": 38704971520,
          "mmproj": {
            "path": "mmproj-Ornith-1.5-35B-BF16.gguf",
            "size": 902822240,
            "sha256": "1921a36a85aee56cd2abd27f46701802c9d85a33474792e600df6c3b282a135d"
          },
          "ramGb": 37.8
        }
      ]
    },
    {
      "id": "qwen4-35b-a3b",
      "title": "Qwen Qwen4-35B-A3B",
      "by": "Strata's own quantization of Qwen's model",
      "about": "a 35B-A3B mixture-of-experts model (3B active, thinking on or off, reads pictures): three builds, Compact for a 12 to 16 GB card, Balanced for 24 GB, Ultra for 32 GB and more",
      "license": "Qwen's base model terms (the model card of Qwen/Qwen4-35B-A3B, Hugging Face revision 849378c8db0d4537b7c6731738147378729d8920)",
      "tags": [
        "chat",
        "reasoning"
      ],
      "layout": {
        "kind": "shape-pack",
        "roles": [
          "pack",
          "ple",
          "mtp",
          "vision",
          "tokenizer",
          "template"
        ],
        "component": "strata-q4-lite",
        "arch": "qwen4exp_q4_lite",
        "flags": {
          "model": "--native",
          "ple": "--ple-gguf",
          "ctx": "--max-context",
          "kv": true,
          "mtp": "--mtp",
          "spec": "--spec",
          "vision": "--vision"
        },
        "mtpSpec": 2,
        "tokenizer": {
          "tool": "strata_tokenizer.py",
          "via": "hf",
          "pre": "qwen35"
        }
      },
      "models": [
        {
          "id": "Compact",
          "about": "the smallest build: for a 12 to 16 GB graphics card, or a Mac or PC with limited memory",
          "repo": "strata-engine/Qwen4-35B-A3B-Strata",
          "files": [
            {
              "path": "Qwen4-35B-A3B-Compact.strata",
              "size": 11489329152,
              "sha256": "57bd0ebba1813cbbc0677803fe63ea35a09bb6131273da765a8a2dde979a4829",
              "role": "pack"
            },
            {
              "path": "Qwen4-35B-A3B-MTP.strata",
              "size": 375226368,
              "sha256": "a88c15d27b271bb379ff03755c49bea761d5c17ec55ddb0b3ef36e1a3eebcbc2",
              "role": "mtp"
            },
            {
              "path": "Qwen4-35B-A3B-PLE-Q4.gguf",
              "size": 11520226288,
              "sha256": "2d98fe1c307fa80497dfc5e10ac47afddee0154a210f420431fe51831cda2c60",
              "role": "ple"
            },
            {
              "path": "tokenizer/tokenizer.json",
              "size": 13305274,
              "sha256": "acfb8b5f1aefe5b6705cb33f4bd82e0525efcd6c26658f26a15397696983262e",
              "role": "tokenizer"
            },
            {
              "path": "tokenizer/chat_template.jinja",
              "size": 11897,
              "sha256": "33d8fe1cbc49b3320af4afe54b00b9cb14dbf26745e2284fa601bbf46eb958e0",
              "role": "template"
            },
            {
              "path": "Qwen4-35B-A3B-Vision.strata",
              "size": 893190144,
              "sha256": "950cf1924f70cc7022d77a8608e2530441c877c4668095571392ded39f2005b0",
              "role": "vision"
            }
          ],
          "anchor": "Qwen4-35B-A3B-Compact.strata",
          "downloadBytes": 24291289123,
          "ramGb": 24,
          "revision": "e41f3637798568c4e0f7844bf14c217bbbe0f69e"
        },
        {
          "id": "Balanced",
          "about": "the middle build: for a 24 GB graphics card",
          "repo": "strata-engine/Qwen4-35B-A3B-Strata",
          "files": [
            {
              "path": "Qwen4-35B-A3B-Balanced.strata",
              "size": 22636199936,
              "sha256": "8f2ee55fe78b42653909e2d21caa8a120e7e9cf055b4af30506b2beca1340be7",
              "role": "pack"
            },
            {
              "path": "Qwen4-35B-A3B-MTP.strata",
              "size": 375226368,
              "sha256": "a88c15d27b271bb379ff03755c49bea761d5c17ec55ddb0b3ef36e1a3eebcbc2",
              "role": "mtp"
            },
            {
              "path": "Qwen4-35B-A3B-PLE-Q4.gguf",
              "size": 11520226288,
              "sha256": "2d98fe1c307fa80497dfc5e10ac47afddee0154a210f420431fe51831cda2c60",
              "role": "ple"
            },
            {
              "path": "tokenizer/tokenizer.json",
              "size": 13305274,
              "sha256": "acfb8b5f1aefe5b6705cb33f4bd82e0525efcd6c26658f26a15397696983262e",
              "role": "tokenizer"
            },
            {
              "path": "tokenizer/chat_template.jinja",
              "size": 11897,
              "sha256": "33d8fe1cbc49b3320af4afe54b00b9cb14dbf26745e2284fa601bbf46eb958e0",
              "role": "template"
            },
            {
              "path": "Qwen4-35B-A3B-Vision.strata",
              "size": 893190144,
              "sha256": "950cf1924f70cc7022d77a8608e2530441c877c4668095571392ded39f2005b0",
              "role": "vision"
            }
          ],
          "anchor": "Qwen4-35B-A3B-Balanced.strata",
          "downloadBytes": 35438159907,
          "ramGb": 35,
          "revision": "e41f3637798568c4e0f7844bf14c217bbbe0f69e"
        },
        {
          "id": "Ultra",
          "about": "the best quality: for a card of 32 GB or more",
          "repo": "strata-engine/Qwen4-35B-A3B-Strata",
          "files": [
            {
              "path": "Qwen4-35B-A3B-Ultra.strata",
              "size": 28078309376,
              "sha256": "63c6473c4e561457590e9b209ad6b0366011a60fdec12f6d74781e2bb2205438",
              "role": "pack"
            },
            {
              "path": "Qwen4-35B-A3B-MTP.strata",
              "size": 375226368,
              "sha256": "a88c15d27b271bb379ff03755c49bea761d5c17ec55ddb0b3ef36e1a3eebcbc2",
              "role": "mtp"
            },
            {
              "path": "Qwen4-35B-A3B-PLE-Q4.gguf",
              "size": 11520226288,
              "sha256": "2d98fe1c307fa80497dfc5e10ac47afddee0154a210f420431fe51831cda2c60",
              "role": "ple"
            },
            {
              "path": "tokenizer/tokenizer.json",
              "size": 13305274,
              "sha256": "acfb8b5f1aefe5b6705cb33f4bd82e0525efcd6c26658f26a15397696983262e",
              "role": "tokenizer"
            },
            {
              "path": "tokenizer/chat_template.jinja",
              "size": 11897,
              "sha256": "33d8fe1cbc49b3320af4afe54b00b9cb14dbf26745e2284fa601bbf46eb958e0",
              "role": "template"
            },
            {
              "path": "Qwen4-35B-A3B-Vision.strata",
              "size": 893190144,
              "sha256": "950cf1924f70cc7022d77a8608e2530441c877c4668095571392ded39f2005b0",
              "role": "vision"
            }
          ],
          "anchor": "Qwen4-35B-A3B-Ultra.strata",
          "downloadBytes": 40880269347,
          "ramGb": 40,
          "revision": "e41f3637798568c4e0f7844bf14c217bbbe0f69e"
        },
        {
          "id": "UD-Q4_K_XL",
          "about": "Unsloth's UD-Q4_K_XL GGUF of the model (community-supported); prepared for the engine at install",
          "repo": "unsloth/Qwen4-35B-A3B-GGUF",
          "files": [
            {
              "path": "UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf",
              "size": 24719106144,
              "sha256": "c70ce391c1a6bb464837e52c5c5648292cb48b7ab38fb01b2238ed0676b97cb8",
              "role": "pack"
            },
            {
              "path": "UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf",
              "size": 11520258240,
              "sha256": "419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4",
              "role": "ple"
            }
          ],
          "anchor": "UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf",
          "downloadBytes": 36239364384,
          "ramGb": 37,
          "revision": "85a51187d937d87d799be9a10fa30732ee31432c"
        },
        {
          "id": "UD-IQ4_XS",
          "about": "Unsloth's UD-IQ4_XS GGUF of the model (community-supported): faster, fits fully on a 24 GB card; prepared for the engine at install",
          "repo": "unsloth/Qwen4-35B-A3B-GGUF",
          "files": [
            {
              "path": "UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf",
              "size": 20516282464,
              "sha256": "513d029c8c267ee07c9d6742dd9958629bb73d4046604524ce3a6734b813120c",
              "role": "pack"
            },
            {
              "path": "UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf",
              "size": 11520258240,
              "sha256": "419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4",
              "role": "ple"
            }
          ],
          "anchor": "UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf",
          "downloadBytes": 32036540704,
          "ramGb": 33,
          "revision": "85a51187d937d87d799be9a10fa30732ee31432c"
        },
        {
          "id": "UD-IQ3_XXS",
          "about": "Unsloth's UD-IQ3_XXS GGUF of the model (community-supported): the smallest, for 12 to 16 GB cards; prepared for the engine at install",
          "repo": "unsloth/Qwen4-35B-A3B-GGUF",
          "files": [
            {
              "path": "UD-IQ3_XXS/Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00002.gguf",
              "size": 17214963808,
              "sha256": "5dd9d1b30830d9573649aa1d2d2e5a6533e2f6c8eba27bd6e042c6a2adb50ecb",
              "role": "pack"
            },
            {
              "path": "UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf",
              "size": 11520258240,
              "sha256": "419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4",
              "role": "ple"
            }
          ],
          "anchor": "UD-IQ3_XXS/Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00002.gguf",
          "downloadBytes": 28735222048,
          "ramGb": 29,
          "revision": "85a51187d937d87d799be9a10fa30732ee31432c"
        },
        {
          "id": "UD-Q5_K_XL",
          "about": "Unsloth's UD-Q5_K_XL GGUF of the model (community-supported); prepared for the engine at install",
          "repo": "unsloth/Qwen4-35B-A3B-GGUF",
          "files": [
            {
              "path": "UD-Q5_K_XL/Qwen4-35B-A3B-UD-Q5_K_XL-00001-of-00002.gguf",
              "size": 27838636640,
              "sha256": "763bd7a23d043d632ed6b98554fd29d9dfd9d2e89634c6bb805ddf1a3a4c954a",
              "role": "pack"
            },
            {
              "path": "UD-Q5_K_XL/Qwen4-35B-A3B-UD-Q5_K_XL-00002-of-00002.gguf",
              "size": 15360344256,
              "sha256": "936673997e4764f046df6db5b59875c26b2b7cd0dfeb4e369458b02bb9c2f25e",
              "role": "ple"
            }
          ],
          "anchor": "UD-Q5_K_XL/Qwen4-35B-A3B-UD-Q5_K_XL-00001-of-00002.gguf",
          "downloadBytes": 43198980896,
          "ramGb": 44,
          "revision": "85a51187d937d87d799be9a10fa30732ee31432c"
        },
        {
          "id": "UD-Q6_K_XL",
          "about": "Unsloth's UD-Q6_K_XL GGUF of the model (community-supported); prepared for the engine at install",
          "repo": "unsloth/Qwen4-35B-A3B-GGUF",
          "files": [
            {
              "path": "UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf",
              "size": 30450999392,
              "sha256": "078773c03d4bbedf5461189204de507bb064c3b6e4cfab6b5b3a24a6d53e7b8d",
              "role": "pack"
            },
            {
              "path": "UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00002-of-00002.gguf",
              "size": 21760487616,
              "sha256": "537fac733dd303202d4d13e517fd27eb0726b4e6452a45ae6540fa5db067ba0e",
              "role": "ple"
            }
          ],
          "anchor": "UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf",
          "downloadBytes": 52211487008,
          "ramGb": 53,
          "revision": "85a51187d937d87d799be9a10fa30732ee31432c"
        },
        {
          "id": "UD-Q8_K_XL",
          "about": "Unsloth's UD-Q8_K_XL GGUF of the model (community-supported); prepared for the engine at install",
          "repo": "unsloth/Qwen4-35B-A3B-GGUF",
          "files": [
            {
              "path": "UD-Q8_K_XL/Qwen4-35B-A3B-UD-Q8_K_XL-00001-of-00002.gguf",
              "size": 40530169952,
              "sha256": "fd55f4db710a8b485d1cbc9fdf251e3e66291c23b97c7215cd97f327687fa9c7",
              "role": "pack"
            },
            {
              "path": "UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00002-of-00002.gguf",
              "size": 21760487616,
              "sha256": "537fac733dd303202d4d13e517fd27eb0726b4e6452a45ae6540fa5db067ba0e",
              "role": "ple"
            }
          ],
          "anchor": "UD-Q8_K_XL/Qwen4-35B-A3B-UD-Q8_K_XL-00001-of-00002.gguf",
          "downloadBytes": 62290657568,
          "ramGb": 63,
          "revision": "85a51187d937d87d799be9a10fa30732ee31432c"
        }
      ]
    },
    {
      "id": "hy4-flash",
      "title": "Tencent Hy4-Flash",
      "by": "Strata's own quantization of Tencent's model",
      "about": "a very large 220B-A12B mixture-of-experts model (12B active): runs from RAM and the SSD on a PC with 32 GB or more; the Engram file is read from the SSD",
      "tags": [
        "chat"
      ],
      "license": "Tencent's base model license: https://huggingface.co/tencent/Hy4-flash",
      "layout": {
        "kind": "shape-pack",
        "roles": [
          "pack",
          "ple",
          "vision"
        ],
        "component": "strata-hy4",
        "arch": "hy4flash",
        "flags": {
          "model": "--native",
          "ple": "--engram",
          "ctx": "--max-context",
          "vision": "--vision"
        }
      },
      "models": [
        {
          "id": "SQ-64",
          "about": "the smallest and the flagship: for 64 GB of RAM and a card of 8 GB or more (a PC with less memory runs it slower, reading part of it from the SSD)",
          "repo": "strata-engine/Hy4-Flash-Strata",
          "files": [
            {
              "path": "Hy4-Flash-SQ-64.strata",
              "size": 62030467072,
              "sha256": "b2cc38fe4bded35df82a701f9e868ea09c6fcd9be52c8446289e394f804417b2",
              "role": "pack"
            },
            {
              "path": "Hy4-Flash-Engram-Q8.strata",
              "size": 67584905216,
              "sha256": "ab0cf9b3f9c64bd25f6212d4508e7443ab8b9bc133fbccc7bdfb83510a20c2c1",
              "role": "ple"
            },
            {
              "path": "Hy4-Flash-Vision.strata",
              "size": 934092800,
              "sha256": "ef09bceff8f01b8d226d2dc56aef09cec719b21b45783ee9b5d64e7241b72a09",
              "role": "vision"
            }
          ],
          "anchor": "Hy4-Flash-SQ-64.strata",
          "downloadBytes": 130549465088,
          "ramGb": 62,
          "revision": "995bac227ab7e0d221772be641e2b5954a9fac06"
        },
        {
          "id": "SQ-96",
          "about": "close to the full model: for 96 GB of RAM, or a 128 GB shared-memory PC",
          "repo": "strata-engine/Hy4-Flash-Strata",
          "files": [
            {
              "path": "Hy4-Flash-SQ-96.strata",
              "size": 89577742336,
              "sha256": "3b1c5755a220c69892b3d2dbad506b8593a30be24b17a390ecbd1642c0c1e14c",
              "role": "pack"
            },
            {
              "path": "Hy4-Flash-Engram-Q8.strata",
              "size": 67584905216,
              "sha256": "ab0cf9b3f9c64bd25f6212d4508e7443ab8b9bc133fbccc7bdfb83510a20c2c1",
              "role": "ple"
            },
            {
              "path": "Hy4-Flash-Vision.strata",
              "size": 934092800,
              "sha256": "ef09bceff8f01b8d226d2dc56aef09cec719b21b45783ee9b5d64e7241b72a09",
              "role": "vision"
            }
          ],
          "anchor": "Hy4-Flash-SQ-96.strata",
          "downloadBytes": 158096740352,
          "ramGb": 90,
          "revision": "995bac227ab7e0d221772be641e2b5954a9fac06"
        },
        {
          "id": "SQ-128",
          "about": "the closest to the full model: for 128 GB of RAM, or a 128 GB shared-memory PC",
          "repo": "strata-engine/Hy4-Flash-Strata",
          "files": [
            {
              "path": "Hy4-Flash-SQ-128.strata",
              "size": 113654603776,
              "sha256": "6e8ba2729465f38ed42b5bfa7db02c92beddc25ca0413b7f0c24ab9f1e8b51f4",
              "role": "pack"
            },
            {
              "path": "Hy4-Flash-Engram-Q8.strata",
              "size": 67584905216,
              "sha256": "ab0cf9b3f9c64bd25f6212d4508e7443ab8b9bc133fbccc7bdfb83510a20c2c1",
              "role": "ple"
            },
            {
              "path": "Hy4-Flash-Vision.strata",
              "size": 934092800,
              "sha256": "ef09bceff8f01b8d226d2dc56aef09cec719b21b45783ee9b5d64e7241b72a09",
              "role": "vision"
            }
          ],
          "anchor": "Hy4-Flash-SQ-128.strata",
          "downloadBytes": 182173601792,
          "ramGb": 114,
          "revision": "995bac227ab7e0d221772be641e2b5954a9fac06"
        }
      ]
    },
    {
      "id": "inkling-2-mini",
      "title": "Inkling-2-Mini",
      "by": "Strata's native .strata v1.1 build of Thinking Machines' Inkling-2-Mini",
      "about": "a fast 26.4B-A3.4B (5.4B looped-active) multimodal reasoning & agentic MoE with the DFlash 2 drafter and 1..64 concurrent slots",
      "tags": [
        "chat",
        "reasoning"
      ],
      "license": "Thinking Machines Inkling-2-Mini: https://huggingface.co/thinkingmachines/Inkling-2-Mini",
      "layout": {
        "kind": "shape-pack",
        "roles": [
          "pack",
          "vision",
          "tokenizer"
        ],
        "component": "strata-inkling",
        "arch": "inkling2_loop",
        "flags": {
          "model": "--native",
          "ctx": "--max-context",
          "vision": "--vision"
        },
        "tokenizer": {
          "tool": "inkling_tokenizer.py",
          "via": "manifest"
        }
      },
      "models": [
        {
          "id": "SQ-20",
          "about": "bit-exact lossless native SF4+MX8 build: 100% GPU on 24 GiB cards and 32+ GiB unified memory; DFlash 2 drafter",
          "repo": "strata-engine/Inkling-2-Mini-Strata",
          "files": [
            {
              "path": "Inkling-2-Mini-SQv2-20.strata",
              "size": 19374768128,
              "sha256": "429671f8eb5b50e593856e6eb82ebb7da9d1f07e99b553438b196f72cc86a6d6",
              "role": "pack"
            },
            {
              "path": "Inkling-2-Mini-Vision-v2.strata",
              "size": 636551168,
              "sha256": "34a176505276729b58744fc9ee40a5005bbff9a590d8e1f7dbe82baf33ef07d5",
              "role": "vision"
            },
            {
              "path": "tokenizer.json",
              "size": 26178678,
              "sha256": "7f332727f9a3f093dd452a39cc978e6757627e5dad1b0673aa4e75174f236dd6",
              "role": "tokenizer"
            }
          ],
          "anchor": "Inkling-2-Mini-SQv2-20.strata",
          "downloadBytes": 20037497974,
          "ramGb": 20,
          "revision": "5623ceb47d7a01db827460ce1c23e7818a75661b"
        },
        {
          "id": "SQ-15",
          "about": "flagship quality (beats UD-Q4_K_XL): 100% GPU on 20+ GiB cards / 24 GiB Macs, or fast 3x loop-pinned hybrid on 12–16 GiB cards; DFlash 2 drafter",
          "repo": "strata-engine/Inkling-2-Mini-Strata",
          "files": [
            {
              "path": "Inkling-2-Mini-SQ-15.strata",
              "size": 14348316672,
              "sha256": "2ea32eed533afba257e2cbee7b073dc2c3da80fe55d1d2d794779b5498e30737",
              "role": "pack"
            },
            {
              "path": "Inkling-2-Mini-Vision-v2.strata",
              "size": 636551168,
              "sha256": "34a176505276729b58744fc9ee40a5005bbff9a590d8e1f7dbe82baf33ef07d5",
              "role": "vision"
            },
            {
              "path": "tokenizer.json",
              "size": 26178678,
              "sha256": "7f332727f9a3f093dd452a39cc978e6757627e5dad1b0673aa4e75174f236dd6",
              "role": "tokenizer"
            }
          ],
          "anchor": "Inkling-2-Mini-SQ-15.strata",
          "downloadBytes": 15011046518,
          "ramGb": 15,
          "revision": "5623ceb47d7a01db827460ce1c23e7818a75661b"
        },
        {
          "id": "SQ-10",
          "about": "compact high-speed build: 100% GPU on 12 GiB cards, 16 GiB Macs, 4–8 GiB hybrid cards, and Radeon 780M / Strix Point 890M iGPUs; DFlash 2 drafter",
          "repo": "strata-engine/Inkling-2-Mini-Strata",
          "files": [
            {
              "path": "Inkling-2-Mini-SQ-10.strata",
              "size": 10471526400,
              "sha256": "ac4d452ad03e4930abd9d46f9c5eec22b2f75a1da45a1e49bd24ccd58b065934",
              "role": "pack"
            },
            {
              "path": "Inkling-2-Mini-Vision-v2.strata",
              "size": 636551168,
              "sha256": "34a176505276729b58744fc9ee40a5005bbff9a590d8e1f7dbe82baf33ef07d5",
              "role": "vision"
            },
            {
              "path": "tokenizer.json",
              "size": 26178678,
              "sha256": "7f332727f9a3f093dd452a39cc978e6757627e5dad1b0673aa4e75174f236dd6",
              "role": "tokenizer"
            }
          ],
          "anchor": "Inkling-2-Mini-SQ-10.strata",
          "downloadBytes": 11134256246,
          "ramGb": 11,
          "revision": "5623ceb47d7a01db827460ce1c23e7818a75661b"
        },
        {
          "id": "GSQ-RCO-IQ3_S",
          "about": "3.5-bit GGUF (11.4 GB), keeps 99.2% of the base model's task average (model card): for 12–16 GiB GPUs or hybrid RAM; DFlash 2 drafter",
          "repo": "ISTA-DASLab/Inkling-2-Mini-GSQ-RCO-GGUF",
          "files": [
            {
              "path": "Inkling-2-Mini-GSQ-RCO-IQ3_S.gguf",
              "size": 11425259648,
              "sha256": "8a3515374c3cd9b65a1677b17e805bb1e32df8e98756e5f0d2fe1837d62aa4cb",
              "role": "pack"
            }
          ],
          "anchor": "Inkling-2-Mini-GSQ-RCO-IQ3_S.gguf",
          "downloadBytes": 11425259648,
          "ramGb": 12,
          "revision": "f0da1097633dd7c2f5733e4077cff861be122245"
        },
        {
          "id": "UD-Q4_K_XL",
          "about": "Unsloth Dynamic ~4.5-bit GGUF: high-quality GGUF for 16–24 GiB GPUs or hybrid RAM (basic support); DFlash 2 drafter",
          "repo": "unsloth/Inkling-2-Mini-GGUF",
          "files": [
            {
              "path": "Inkling-2-Mini-UD-Q4_K_XL.gguf",
              "size": 17629760736,
              "sha256": "e64276656f072e9b2197a61723667cbdb71da66a716ffd966e572c21088f3cd3",
              "role": "pack"
            }
          ],
          "anchor": "Inkling-2-Mini-UD-Q4_K_XL.gguf",
          "downloadBytes": 17629760736,
          "ramGb": 18,
          "revision": "8078d149286eec7193795413b9e0643da6d11fa1"
        }
      ]
    },
    {
      "id": "ling-3.2-air",
      "title": "inclusionAI Ling-3.2-Air",
      "by": "Strata's own quantization of inclusionAI's model",
      "about": "a 104B-A7.4B mixture-of-experts model (7.4B active, thinking on or off, tool calls, reads pictures): one file for any PC with an NVIDIA card, from 8 GB of video memory up; what does not fit the card sits in RAM or is read from the SSD (slower)",
      "license": "inclusionAI's base model terms (the model card of inclusionAI/Ling-3.2-air)",
      "tags": [
        "chat",
        "reasoning"
      ],
      "layout": {
        "kind": "shape-pack",
        "roles": [
          "pack",
          "vision"
        ],
        "component": "strata-ling32",
        "arch": "ling32",
        "flags": {
          "model": "--model",
          "ctx": "--ctx",
          "vision": "--vision"
        }
      },
      "models": [
        {
          "id": "SQ-96",
          "about": "the one build, reads pictures too: runs on any PC with an NVIDIA card; how fast depends on how much of it fits your video memory and RAM (the rest is read from the SSD)",
          "repo": "strata-engine/Ling-3.2-Air-Strata",
          "files": [
            {
              "path": "Ling-3.2-Air-SQ-96.strata.part-aa",
              "size": 45097156608,
              "sha256": "9adcdc3d2a982a9f3b06773e894c10040dde9b917c98213577d009c470686c7c",
              "role": "pack"
            },
            {
              "path": "Ling-3.2-Air-SQ-96.strata.part-ab",
              "size": 41748299776,
              "sha256": "002f4bd666538ce56e83c7f9c5b3437a7c16c89b36d458ecf523e7c0b0a5c56e"
            },
            {
              "path": "Ling-3.2-Air-Vision.strata",
              "size": 869351424,
              "sha256": "e09f3f9e259f23ef19c2f3a9a0043b19eade26eb491baebd623d02588fe02709",
              "role": "vision"
            }
          ],
          "anchor": "Ling-3.2-Air-SQ-96.strata.part-aa",
          "downloadBytes": 87714807808,
          "ramGb": 16,
          "revision": "d19a803a0d8edcc790151d26cad558a73b6dc556"
        }
      ]
    }
  ]
};
