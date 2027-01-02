# Naming and vocabulary

Conventions for identifiers, renames, proxy planes, protocol ids and plugin ids. Read
this before naming or renaming any module, console surface, API route, plugin id or
protocol id.

## Naming — `For` suffix, and three planes that must not be confused

**A function that needs a discriminant to know WHAT to answer takes `For`; a
getter that names the value itself does not.** The host SDK already follows this
and new methods must too:

- `egressProxyFor(target, match, egress)` — which proxy comes back depends on the
  arguments. (`egressProxy` alone would collide with the `egressProxy: string`
  report field.)
- `ingressProxy()`, `ocrHome()`, `pluginDir()`, `config()`, `caCertPath()` — no
  arguments, no `For`. Object inputs that merely parameterize a lookup keep the
  bare name when the name already says everything (`gatewayBaseUrl(apiKey?)`).

**Three proxy names live on three planes and are NOT an inbound/outbound pair:**

| Name | Plane |
|---|---|
| `ClientAdapterHost.ingressProxy()` / `ingressProxy.*` config section | the INBOUND listener this gateway opens |
| `ModelServicePluginHost.egressProxyFor(...)` | the OUTBOUND egress of ONE dial a package makes |
| `ClientGatewayPlugin.egressFor({ host })` | the egress for a host a gateway CLAIMS |

The real `ingress` / `egress` pair is the ingress proxy's **rule-row fields**
(ADR-0018) and describes one transit connection.

**No body-part or weapon metaphors — use the domain noun.** Metaphors drift: one
retired three-letter egress-path token spread over six unrelated axes (transport,
exchange, build step, spawned process, egress route, transfer key), and `arm`
covered a bandit choice, a breaker tuple and an HTTP timer at once. The vocabulary
is fixed:

| Retired | Use |
|---|---|
| bandit `arm` / `arms(bucket)` / learned arm | `choice` / `choices(bucket)` / learned choice |
| an armed gate, tuple, window or sentinel | `active` (state) or `due` (the tuple awaiting its trial) |
| arming a timer, watchdog or latch | `set` / `start` / `schedule`; a latch is `register`ed |
| the retired egress-path token in prose, identifiers and compounds | `route` / `egress` (`egressFor`, "Outbound route") |
| the same token in quota pool names | `pool` / `PoolTotals` |
| the CJK mirrors of both metaphors (U+81C2 / U+817F) | U+9009 U+9879 ("choice") / U+7EBF U+8DEF ("route") |

`arm` survives ONLY as CPU-architecture fact (`process.arch`, `arm64`, `armv7`,
`aarch64`, release asset names) and as the frozen upstream proto field `arm` under
`plugins/cursor-gateway/protos/`; never as prose or a local identifier.
`bun run verify:vocabulary` enforces the banned egress-path token and its CJK
mirror on every file, ignored dev-tree plugins and local caches included.

**Nothing carries the old spellings.** The rename is total on every contract
surface, not a partial sweep:

| Retired | Now |
|---|---|
| `forwardProxy` config section (disk + runtime) | `ingressProxy` (v10 migration moves it) |
| `ClientAdapterHost.forwardProxy()` / `forwardProxyStatus()` | `ingressProxy()` / `ingressProxyStatus()` |
| `ModelServicePluginHost.outboundProxy()` | `egressProxyFor()` |
| `outboundProxyUrl()` (core) | `egressEndpointUrl()` |
| `isOutboundProxyEnabled()` | `isEgressProxyEnabled()` |
| `ForwardProxy*` types / `DEFAULT_FORWARD_PROXY_*` / `FORWARD_PROXY_*` | `IngressProxy*` / `DEFAULT_INGRESS_PROXY_*` / `INGRESS_PROXY_*` |
| `liveForwardProxy` / `setLiveForwardProxy` | `liveIngressProxy` / `setLiveIngressProxy` |
| `/api/admin/forward-proxy/*`, `/api/admin/system-proxy/*`, `/api/admin/ingress-proxy-log/*` | `/api/admin/proxy/ingress/*`, `/api/admin/proxy/global/*`, `/api/admin/proxy/ingress/log/*` |
| pages `/proxy-access`, `/proxy-log`, `/proxy-upstream`, `/proxy-patterns`, `/proxy-mihomo` | `/proxy/ingress`, `/proxy/ingress/log`, `/proxy/egress`, `/proxy/model-egress-rules`, `/proxy/egress` (old paths redirect) |
| components `ProxyAccessPage`, `ProxyLogPage`, `ProxyPatternsPage`, `ProxyPage`, `MihomoPage`, `SystemProxyPage` | `pages/proxy/{GlobalProxyPage, IngressPage, IngressLogPage, ModelEgressRulesPage, EgressPage}` plus the embedded `pages/proxy/MihomoPanel.tsx` (mounted by `EgressPage` when mode is `mihomo`) |
| the rules page's intermediate spellings: `/proxy/egress-patterns`, `EgressPatternsPage`, CSS block `egress-patterns`, i18n namespace `proxyPatterns.*` | `/proxy/model-egress-rules`, `ModelEgressRulesPage`, `model-egress-rules`, `modelEgressRules.*` (the old URL keeps its `<Navigate replace />` row) |
| i18n namespace `forwardProxy.*` | `ingressProxy.*` |
| plugin reason codes `forwardProxyDisabled` / `forwardProxyCaMissing` | `ingressProxyDisabled` / `ingressProxyCaMissing` |

**Prose uses the same words.** There is no "industry term" exception: a comment
or UI string that describes THIS product's listener says **ingress proxy**, and
one that describes the outbound direction says **egress proxy**. Leaving
`Forward-proxy listen port` in `defaults.ts` while the config key is
`ingressProxy.port` is the same drift as leaving the key itself.

**No `arm*` prefix and no `legacy` / `LEGACY` spelling in new names, anywhere —
identifier, comment or ADR.**
`armQuarantine`, `arm<Thing>`, `*_LEGACY`, `legacyFoo`, `LEGACY_*` are banned in
anything new: the `arm*` prefix hides what the call actually does, and the other
spelling is a label for a code path that should not exist. Name the concrete
action instead (`quarantine`, `preserveCorrupt`, `preRenameFile`, `oldName`), or
better, delete the branch.

**Old on-disk state is not carried forward by the store layer.** A state file's
payload shape and filename either stay what they are (so every install reads
in place, no migration code) or the old file is simply not read — an install
still holding it starts from an empty state. Never a dual-file read, never a
deferred unlink of the old name, and never an escape hatch in a shared store
whose only caller is that migration. If a one-shot compatibility path is
genuinely unavoidable, keep it inside the owning store, name it for what it is
(`preRenameFile`), and delete it when support for those installs is dropped.

**A published IDENTIFIER is renamed by keeping a compatibility path, never by
freezing the old spelling forever.** Two cases, and the rule for each:

- `CA_CN` — a value used only when MINTING. Renaming it is safe because
  `ensureCa` returns an existing bundle verbatim (never re-signs) and every trust
  probe matches the certificate by FINGERPRINT, not by subject. So it reads
  `OmniCellRouter Proxy CA`; an install created under the old name keeps working
  with the CN it already has. Anything that must *name* the live certificate —
  the console's macOS removal command — reads `CaMeta.subject` at render time
  instead of hardcoding a constant.
- `JETBRAINS_CA_ALIAS` — a key a THIRD PARTY stores. A new install writes
  `ocr-ingress-proxy`; teardown deletes BOTH that and
  `JETBRAINS_CA_ALIAS_LEGACY` (`ocr-forward-proxy`), because `keytool -delete` is
  alias-exact and a store hooked by an older release still holds the old alias.
  Setup never writes the legacy name; only cleanup reads it.

A legacy identifier therefore carries a comment saying why it exists and who
still reads it, so the next reader deletes it only when support for those
installs is dropped.

`ForwardProxyConfig` is NOT kept as an alias — the frozen `v0-to-v1` step types
its old disk key with `IngressProxyConfig`, because what is frozen is the
transform, not a type spelling.

**When a rename touches i18n, run the verifier.** `tsc` does NOT catch a
namespace rename: `t()` takes a loose key, so 111 keys went dangling while
typecheck stayed green. `bun --no-env-file scripts/verify-frontend-i18n.ts`
reports `dangling` and `declared-but-unreferenced` — both must be
`[]`/expected-only after any locale or namespace change.

## Console and module naming — one axis name, end to end

**Module directories carry the same axis word as the console and the config.**
The backend has exactly two proxy modules, and their names now say which
direction each faces (they used to be `forward-proxy/` and `proxy/`, i.e. two
"proxy" directories meaning opposite things):

| Directory | Plane | Imported as |
|---|---|---|
| `backend/src/ingress-proxy/` | the listener this gateway OPENS (rules, CA, access log, OS-proxy snapshot) | `../ingress-proxy/*.js` |
| `backend/src/egress-proxy/` | the proxy core (mihomo) behind the outbound endpoint (binary, subscriptions, nodes, PAC) | `../egress-proxy/*.js` |

That is the same word pair as `config.yaml` (`ingressProxy` / `proxy`), the
console (`/proxy/ingress` / `/proxy/egress`) and the admin API
(`/api/admin/proxy/ingress` / `/api/admin/proxy/mihomo`).

**A console surface has FOUR names (URL, page file, exported component, admin
API prefix) and they are derived from each other**, never chosen separately:

**`/<seg>` → `pages/<PascalSegment>Page.tsx` → `<PascalSegment>Page` →
`/api/admin/<seg>`. A page whose URL has a parent segment lives in a DIRECTORY
named after that parent, and then the component drops the parent from its own
name** — the directory carries it:

```
/proxy/ingress             pages/proxy/IngressPage.tsx           IngressPage
/proxy/ingress/log         pages/proxy/IngressLogPage.tsx        IngressLogPage
/proxy/egress              pages/proxy/EgressPage.tsx            EgressPage
/proxy/model-egress-rules  pages/proxy/ModelEgressRulesPage.tsx  ModelEgressRulesPage
/proxy/host-egress-rules   pages/proxy/HostEgressRulesPage.tsx   HostEgressRulesPage
/proxy/global              pages/proxy/GlobalProxyPage.tsx       GlobalProxyPage
```

`/proxy/clash` is retired: it redirects to `/proxy/egress/mihomo/dashboard`, where
the top mode selector picks the panel — `MihomoPanel` renders below it while the
draft mode is `mihomo`, and its sections live at `/proxy/egress/mihomo/<section>`
(the old `/proxy/egress/clash/<section>` spelling canonicalises there; ADR-0022
rename amendment).

- Families are NESTED under one parent, not flattened into sibling top-level
  segments — both for pages (`/proxy/*`) and for admin APIs
  (`/api/admin/proxy/{ingress,ingress/log,ingress/ca,global,mihomo}`). The
  `mihomo` family already lived under `/api/admin/proxy`, so a flat
  `/ingress-proxy` prefix would have been a SECOND spelling for one feature set.
- Only a family gets a directory. A flat page (`/sessions`) stays
  `pages/SessionsPage.tsx` — creating `pages/sessions/` for a single file buys
  nothing.
- The direction words are fixed: `ingress` = the listener this gateway opens;
  `egress` = where outbound calls leave. Prose follows them too — see the frozen
  external identifiers listed above, which are the only exceptions.
- A renamed URL keeps a `<Navigate replace />` row in `App.tsx`, one hop per
  historical rename, so a bookmark from any era resolves in a single redirect.
  Never delete those rows when a page is renamed again.

Reference implementation: `frontend/src/App.tsx` (the `/proxy` block) and
`frontend/src/components/Layout.tsx` (same order, same paths).

## Protocol ids vs SDK packages — two axes, never mixed

OCR stores and serves PROTOCOL ids; it does not know client SDK package names. One vocabulary:

- **Protocol id = wire id** — what provider/model defs, the console dropdown, the plugin
  manifest's `protocol` key, `wireFor()` and the executor keys all use: `openai-chat`,
  `openai-responses`, `anthropic-messages`, `google-gemini`, `systemone`, plus plugin-owned
  ids (`qoder`, `workbuddy`, …). Never `@ai-sdk/*`, never a path. There is NO second "short
  wire" spelling (ADR-0033, amended 2026-11-19 / 2026-11-20); `providers/wire.ts` resolves a def's npm/type
  to one of these ids, it does not translate between two vocabularies.
- **Legacy input aliases** (`openai-compatible`, `openai`, `responses`, `anthropic`, `google`) and inbound surface names
  (`chat`, `responses`, `anthropic`) are READ-ONLY input aliases — normalized by
  `providers/protocol.ts` (`canonicalProtocol`) at every read boundary so old defs/traces still
  route. No write path emits them. The console renders full canonical ids everywhere (badges,
  tooltips, and forms) with no short badge alias table.

Client SDK spellings (`@opencode/ai/providers/<segment>`) are owned by the client integration's
bidirectional map (`opencode/provider-package.ts`, import and export directions). Retired OCR
spellings (`@ai-sdk/*`, `/qoder`) are translated by `providers/protocol.ts` on read — no write path
emits them again. Never add an SDK alias to `wireFor`; normalize at the owning boundary.

## Plugin ids — the suffix names the HALF, never the vendor

A plugin id is a path component (`<pluginsRoot>/<id>.zip`, `unpacked/<id>/`, `plugins/<id>/`) and the
packager REFUSES a manifest whose id differs from its directory name, so the two always move together.
Two plugins of the same vendor are two different halves of the same product, and the id says which:

- `-gateway` — the INBOUND half: claims the vendor's SNI hosts on the ingress proxy (ADR-0017).
- `-models` — the OUTBOUND half: a model-service executor giving OCR the vendor's models
  (transport, credential chain, catalog, quota).

A bare vendor name is therefore never a correct id: `qoder` says nothing about which half it is and
reads as the canonical plugin with the other one derived from it, while the two are peers. Suffixes
name direction, not capability — `-provider` / `-direct` / `-native` / `-wire` were all rejected
because they name a credential mode, a core-internal namespace, or one method of the SDK. The WIRE id
inside `wires: []` is not the plugin id and is never renamed with it (`wires: ["qoder"]` on plugin
`qoder-models`): wire ids are core protocol vocabulary, and a plugin is only how one gets executed.
Artifacts that hold operator state keep their vendor-name spelling across a plugin rename
(`<ocrHome>/plugins/workbuddy-auth.json`) — renaming one would silently orphan a live login.
