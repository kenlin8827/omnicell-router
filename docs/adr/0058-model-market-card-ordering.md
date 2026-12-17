# ADR-0058 — Model Market Ordering: Advanced Model Cards First, Quant Sizes Ascending

- Status: Accepted (implemented)
- Date: 2026-12-16
- Supersedes: nothing. Extends ADR-0056 (the engine catalog is a curated,
  persisted seed table) and records the ordering contract the model market
  previously carried only as a source comment.

## Context

The model market's catalog tab presents rows as one card per model repository
(`repo`), Hugging Face style: a card is a model, and the rows inside it are
that model's quantization sizes. The catalog seed families are already declared
newest / most advanced generation first (`qwen4`, `qwen35`, `qwen3moe`, …),
and each family's rows are declared flagship-first.

A previous request to order "all model lists by size ascending" was applied
globally to flat catalog rows and then to model cards themselves. That made
the smallest model (a 2 GB Llama 3.2 3B) lead the catalog and pushed the
official flagship Qwen4 to the bottom. "Advanced models first" existed only in
a comment on the seed, not in an ADR, so the global size sort replaced it
without a written conflict. The two rules are not alternatives — they apply
to different axes:

- models (cards) are ranked by advancement;
- quantization sizes inside one model are ranked by download size.

## Decision

### 1. Family order is declaration order

Families keep the order the engine catalog seed declares (newest / most
advanced generation first), with the existing `leadingFamilies` stable rule
that an engine's native `shape-pack` families lead before third-party GGUF
families. No list sorts families by byte size.

### 2. Model cards are advanced-first within a family

Each repository is one card (`repo = huggingface model repo`). Within one
family, cards are ordered by:

1. parameter scale descending, parsed from the model id (`35B-A3B` → 35,
   `0.8B` → 0.8, `32B` → 32);
2. `createdAt` descending when the scale ties (a newer release of the same
   scale leads);
3. `repo` id ascending as the deterministic tie-break.

This reproduces the intended seed priority: Qwen4 first; Qwen3.5
35B-A3B → 9B → 4B → 2B → 0.8B; Qwen3 32B → 14B → 8B → 4B → 1.7B → 0.6B;
Qwen3 MoE newest 30B-A3B variants before the original.

### 3. Quant sizes are ascending inside a card

Rows within one card hold only that repository's quantizations and are ordered
by `downloadBytes` ascending, then model id ascending for a stable tie-break.
"That size list is ascending" is a within-card rule, never a rule for card
order.

### 4. Both producer and consumer enforce the same order

- Plugin: `plugins/llm-asm-engine/catalog.ts` exports `sortCatalogModels`
  (group by repo → cards advanced-first → rows size-ascending), used when
  building the exported `CATALOG` and again by `catalog-refresh.ts` after
  revalidation. A family's served `models[]` is therefore card-contiguous in
  display order with card-internal sizes ascending.
- Console: `frontend/src/pages/model-market/shared.tsx` computes the same
  order independently (`orderCatalogModels` / `compareCatalogModelCards` /
  `groupCatalogByModel`), so a payload with arbitrary row order still renders
  flagship cards first; `compareCatalogModelsBySize` applies only inside a
  card, and `firstCatalogModelRepo` auto-opens the first (flagship) card.

### 5. Tests pin both axes

Plugin tests assert seed and refreshed row/card order (Qwen4 first, Qwen3.5
card sequence, contiguous repo cards, ascending sizes inside each repo).
Frontend tests assert family order before parameter size, newer `createdAt`
before older at equal scale, and size-ascending rows inside every card.

### 6. Recommended tab: editorial picks first, then Hub heat

The Recommended tab has two producers and one explicit order:

1. **Live rows** carry the Hub's `trendingScore` (persisted on the snapshot
   item) and are ranked by heat descending — `trendingScore` desc, then
   `downloads` desc, `likes` desc, `repo` id asc. `recommendedFromSummaries`
   (`backend/src/local/hf-recommended.ts`) and `mergeRecommended`
   (`frontend/src/pages/model-market/shared.tsx`) both enforce this comparator,
   so the order does not depend on the upstream array happening to be sorted.
   Legacy snapshots without a score keep their stored trending order.
2. **Pinned curated picks** (`.pinned === true`) lead the live rows in the
   curated table's declaration order. A pinned card is force-included even when
   the Hub snapshot omits it, and carries the editorial pick badge.
3. **Static fallback** (Hub unavailable) is the curated table in declaration
   order. Like the catalog seed, declaration order is advanced-first: newer
   generation / flagship models first, lightweight or older models after.
4. Rows retained one read past a trending miss stay at the end of the snapshot
   (they are on their way out and must not push currently hot models down).

## Consequences

- The official flagship and each family's largest/newest models are the first
  cards an operator sees; Qwen4's 9 quant sizes remain ascending inside its
  single card.
- Adding or promoting a model family is a seed edit (and a catalog version
  bump to invalidate persisted snapshots under ADR-0056), not a frontend sort
  change.
- No new configuration, toggle or vocabulary: two visible orderings, two
  documented axes.
- Rejected alternative: global `downloadBytes` ordering for cards, because
  byte size measures quantization recipe, not model advancement, and it put
  small old models above the flagship.
- Recommended tab order is deterministic and documented: pinned editorial picks
  first, then Hub heat; the offline seed is advanced-first. Filters never
  reorder, so a narrowed list reads in the same order as the full one.
