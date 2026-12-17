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
 * publishes, plus the vendor's NVFP4 pack section. Only DEDICATED engine packs
 * are listed — a ready-made pack and shape-engine packs, the vendor's own
 * finished artefacts. Generic GGUF rows (`gguf-pack` sources and
 * `gguf-inplace` checkpoints) were retired: the in-place route pins every
 * expert in host RAM, both routes duplicate the PolyStrata engine's GGUF
 * mission, and a Strata card must mean "download the engine's own pack".
 * Every pinned file was verified against the Hugging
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
          "vision": "--vision",
          "reserve": "--vram-reserve"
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
          "vision": "--vision",
          "reserve": "--vram-reserve-mib"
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
