# Frontend conventions

- `frontend/src/lib/api.ts` mirrors backend response types 1:1 **by the backend contract name** (`CredentialMeta`, `CredentialHealth`, …). Never weld a consuming page/panel prefix onto the wire type; module prefixes are reserved for genuinely different entities (`CredentialStore*` = the key repository).
- **Dropdowns: always `Combobox`, never native `<select>`** (native popups can't be themed). Use `frontend/src/components/Combobox.tsx`: `value: string`, `onChange: (v: string) => void`, `options: { value, label, meta?, swatch? }[]`, optional `placeholder` / `clearable`; filter input only appears when `options.length > 8`. A hover bubble is added ONLY for a fact the row/trigger does not already show inline (an explicit `tip`/`badgeTip`, `meta` hidden by `hoverMetaOnly`, or a label under a different `triggerLabel`); Combobox never bubbles visible text back at the pointer.
- **A model picker never shows a bare id when the def has a name.** Every model dropdown builds its rows with `modelOption(id, name)` from `frontend/src/lib/model-options.ts` — the ONE display rule: name on the primary line (id on `sublabel` + `tip` for filter/hover), and ONE line (id only) when the def has no name or its "name" merely repeats the id (case-insensitively — catalog pulls title-case ids). Display-only pickers keep named and nameless rows the same height: the id is verified via the hover tip, not a second inline line. Never branch on `name === id` at a call site, and never hand-build `label: m.id` for a model list. Picking a value that is WRITTEN into a client/plugin config (slot pins, agent rows, combo members, allowed-model lists) passes `{ configBound: true }`: there the id is the contract with the target file and must be readable AT PICK TIME — mouse hover is not enough (keyboard navigation and touch get no tip) — so the row renders TWO lines (name over id; NO `tip`, since a hover tooltip that restates the row is noise and Combobox never falls back to a displayed `sublabel`) and the closed trigger keeps showing the id (its tooltip shows the name).
- **i18n locale tables are dynamic chunks.** `i18n/locales/index.ts` holds one lazy
  loader per language; boot (`main.tsx`) resolves the active language synchronously,
  awaits exactly ONE chunk, then mounts — `t()` and `dict` stay synchronous. A test
  that renders `<I18nProvider>` imports it from `i18n/testing.tsx` (static dictionaries,
  same `ocr_lang` resolution), never from `i18n/I18nContext.tsx` (whose provider
  requires `initialLang` / `initialDict`).
- **`en-US.ts` owns the key tree, its order and every per-key doc comment.**
  `i18n/types.ts` is GENERATED from it (`bun --no-env-file scripts/gen-i18n-types.ts`,
  `--check` fails when stale) — never hand-edit it; add a key's JSDoc next to its
  English text. The other seven locales keep keys in en-US order (verifier rule), so
  the files diff line-by-line. `Lang` and the playground preset shapes live in
  `i18n/base.ts`, re-exported by `types.ts`. One guard runs all of it:
  `bun --no-env-file scripts/verify-frontend-i18n.ts` (also in the desktop CI
  workflow) — run it after touching any locale table, key or namespace.
- **Tables that scroll: always `ScrollTable`, and never a sticky `<th>`.** The header is a normal
  row OUTSIDE the scrolling body, so the scrollbar belongs to the body and rows never slide under a
  floating head; column widths are measured from the body's first row, so the head stays aligned
  under either `auto` or `fixed` body layout (`fill` for flex parents, `maxHeight` for dialogs,
  `minWidth` for a sideways floor). Page-level tables keep a plain header row too. Reference
  consumers: `pages/HarnessPage.tsx` (MCP parameters) and `pages/ModelsPage.tsx`.

## UI copy

**User-facing UI text is never hardcoded** — it must go through `t('i18n.key')`. A hardcoded Chinese string in a `.tsx` is a bug; fix it.

**Text shown to users in the console never cites ADRs** — no `ADR-xxxx`, § references or `docs/adr` paths in product copy. This covers the i18n locale tables (`frontend/src/i18n/locales/*.ts`), the console-rendered config comment dictionaries (`backend/src/config/comments-en.ts` / `comments-zh.ts`), and every user-visible field of a plugin manifest (`plugins/*/plugin.json`: `changelog` notes in all locales, `description`, `configSchema` labels/descriptions). Explain the behavior in plain language instead; ADR citations belong in source comments, the governing ADR, and developer docs.
