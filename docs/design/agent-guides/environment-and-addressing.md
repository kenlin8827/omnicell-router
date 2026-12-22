# Environments, model addressing and directives

## Environments, bootstrap, credentials and provider definitions

Before touching environments/bootstrap, credentials, or provider definitions, query the current ADRs (`docs/adr/`): ADR-0007 (environment book-sets, bootstrap, controlled-restart switching, export/import), ADR-0006 (the OCR file as the single credential truth, credential sync clients, key-hash identity), ADR-0005 (direct execution, execution topology, credential chains), and ADR-0010 (provider-def ownership — `<ocrHome>/providers.json` is the single def truth; `opencode.jsonc` is a sync-client materialization target). 

## Model addressing and tier vocabulary

Before touching model-addressing vocabulary — the `modelRef` wording (gateway-visible id namespace, four kinds: auto alias / combo id / registered id / variant sibling id — tagged `kind` by the console catalog), `ModelRegistration` as the resolved physical record, tier-membership or combo types, or the request `model` field resolution — query ADR-0003 (model addressing and tier membership). The historical `ModelRef`/`ModelIdentity` TYPE NAMES never shipped in code — do not reintroduce them. The model-profile mechanism (`modelProfiles`, `ModelProfileConfig`, `ModelProfileBinding`, `slot:` link tags, `refreshProfileBindings`, the `/model-profiles` page) was REMOVED in ADR-0031 — client agent assignment is the clients-page rows (`agentModels`) + smart-assign only; do not reintroduce any profile vocabulary. 

## Tier/effort escalation and `@ocr-*` directives

Before touching tier/effort escalation, the `@ocr-*` directive surface, or the route-entry experience table, query ADR-0011 (scrub-everywhere / apply-last-user-message, per-turn overlays that never touch the ratchet, automatic machinery never steps down, directives never write back) and the syntax reference in `docs/design/directives.md`. 
