// AUTO-GENERATED from i18n/locales/en-US.ts — do NOT edit by hand.
// Regenerate with `bun --no-env-file scripts/gen-i18n-types.ts`; the console
// i18n verifier fails when this file is stale. Per-key doc comments live next
// to the English text in en-US.ts and are copied here verbatim.
import type { PlaygroundPreset } from './base';
export type { Lang, PlaygroundPreset, PlaygroundPresetQuestion } from './base';

export interface TranslationDict {
  combobox: {
    /** Multi-select trigger aria-label: number of currently selected options. */
    selectedCount: string;
    /** Multi-select panel toggle: show only the selected options. */
    showSelectedOnly: string;
    /** Multi-select panel action: select every currently visible option. */
    selectAll: string;
    /** Multi-select panel action: deselect every currently visible option. */
    deselectAll: string;
    /** Multi-select panel header × button that closes the panel. */
    close: string;
  };
  /** Unit labels for the shared DurationInput (components/DurationInput.tsx),
   *  plus the count+unit templates every compact countdown and quota-window
   *  period is mapped through (lib/format.ts fmtDur, lib/quota-window-label.ts).
   *  The unit spelling and its separator are per-locale facts, so a period is
   *  never baked as "5h"/"7d" into label text. */
  duration: {
    ms: string;
    s: string;
    min: string;
    h: string;
    /** Count+unit for an elapsed/waiting span (countdowns, "ago" lines). */
    seconds: string;
    minutes: string;
    hours: string;
    days: string;
  };
  /** Section titles shared by the configuration dialogs (model editor, OCR
   * source editor) so both forms group their fields the same way. */
  form: {
    identity: string;
    capability: string;
    limits: string;
    cost: string;
    reasoning: string;
    variants: string;
    integration: string;
    raw: string;
  };
  /** Micro-chips tagging the kind of a gateway-addressable model ref in the
   *  pickers that mix them (lib/modelRefBadge.ts). */
  modelRef: {
    kindAuto: string;
    kindTier: string;
    kindCombo: string;
    kindVariant: string;
  };
  common: {
    edit: string;
    loading: string;
    failed: string;
    saveFailed: string;
    confirm: string;
    cancel: string;
    save: string;
    delete: string;
    noResults: string;
    clear: string;
    refresh: string;
    close: string;
    copy: string;
    copied: string;
    copyFailed: string;
    requiredFields: string;
    dismissToast: string;
    /** Reveal / hide toggle on masked secret inputs (components/SecretInput.tsx). */
    showSecret: string;
    hideSecret: string;
  };
  /** Outbound-egress glyph shared by every surface that shows where a request
   *  left the machine (components/EgressIcon.tsx). One icon per row; the
   *  endpoint and the gloss ride the hover tip. */
  egress: {
    /** PROXY glyph: through the outbound proxy (the redacted endpoint is
     *  appended on its own tip line by the component). */
    proxy: string;
    /** DIRECT glyph: the model-scoped allowlist did not select the proxy for
     *  this model. NOT a claim about the machine's own address — the runtime's
     *  `fetch` still honours HTTP_PROXY/HTTPS_PROXY from the environment. */
    direct: string;
    /** Unobserved egress — legacy row, or a transport that owns its own socket
     *  (e.g. a plugin's spawned vendor daemon) and reports no egress. Never
     *  worded as "direct". */
    unknown: string;
  };
  pagination: {
    prev: string;
    next: string;
    page: string;
    summary: string;
    /** Same figures, for a source that publishes no total: `{total}` is a LOWER BOUND (rows known to
     *  exist), never a fabricated exact count. */
    summaryAtLeast: string;
    /** Same figures with the caller's own unit word (`{unit}`), for pagers
     *  whose `total` counts something other than plain rows (capture: turns). */
    summaryUnit: string;
    perPage: string;
  };
  /** Live client-simulation chat page (/chat): one turn per gateway call,
   *  carrying the X-OCR facts the response reports back to a real client. */
  chat: {
    title: string;
    tabChat: string;
    keyLabel: string;
    keyConfigured: string;
    keyManual: string;
    keyPlaceholder: string;
    keyManualPlaceholder: string;
    keyDisabled: string;
    keyEmpty: string;
    modelLabel: string;
    modelPlaceholder: string;
    modelsLoadFailed: string;
    wireHint: string;
    decisionBlocked: string;
    streamLabel: string;
    paramsLabel: string;
    settingsLabel: string;
    settingsTip: string;
    /** Tooltip/aria-label of the setup collapse chevron (key/model/stream row). */
    setupCollapse: string;
    setupExpand: string;
    temperatureLabel: string;
    temperatureInherit: string;
    temperatureDefaultHint: string;
    effortLabel: string;
    effortPlaceholder: string;
    promptPresetLabel: string;
    promptPresetManage: string;
    promptPresetSave: string;
    promptPresetDelete: string;
    promptPresetName: string;
    promptPresetEmpty: string;
    promptPresetSaved: string;
    promptPresetDeleted: string;
    promptPresetNameRequired: string;
    systemLabel: string;
    systemPlaceholder: string;
    send: string;
    stop: string;
    clear: string;
    clearConfirm: string;
    /** Responses-only: compress the conversation via POST /v1/responses/compact. */
    compact: string;
    /** Button label while the compaction request is in flight. */
    compactBusy: string;
    /** Marker + toast: {before} input items → {after} compacted-window items. */
    compactDone: string;
    /** Toast when compaction fails; {error} carries the status/message. */
    compactFailed: string;
    /** Marker action: drop the compacted window and replay the full transcript. */
    compactRestore: string;
    /** Tooltip: what the action does and which wire supports it. */
    compactTip: string;
    copyCurl: string;
    curlCopied: string;
    curlFailed: string;
    curlPlaceholder: string;
    you: string;
    assistant: string;
    thinkingLabel: string;
    detailsLabel: string;
    reqLabel: string;
    jsonCopy: string;
    jsonCopied: string;
    jsonCopyFailed: string;
    jsonExpand: string;
    respLabel: string;
    emptyTitle: string;
    emptyHint: string;
    composerPlaceholder: string;
    attachImage: string;
    imageUrlToggle: string;
    imageUrlPlaceholder: string;
    imageUrlInvalid: string;
    imageRemove: string;
    imageAlt: string;
    imageTooLarge: string;
    imageTooMany: string;
    imageUnreadable: string;
    imageNotStored: string;
    pending: string;
    aborted: string;
    noKey: string;
    factModel: string;
    factTier: string;
    /** OUTBOUND protocol id of the served attempt (the provider protocol). */
    factProtocol: string;
    /** Tooltip: outbound protocol vs the inbound surface the page called. */
    factProtocolTip: string;
    factLatency: string;
    /** Decode-TPS chip label (the value is the formatted rate only). */
    factRate: string;
    /** Tooltip: gateway-measured decode window and why buffered turns show '—'. */
    factRateTip: string;
    factFailover: string;
    factThinking: string;
    factBreaker: string;
    factRequest: string;
    factSession: string;
    /** Tooltip: the session chip links to /sessions pre-filtered on this id. */
    factSessionTip: string;
    factTokens: string;
    factTokensUnknown: string;
    toolsLabel: string;
    toolChoiceLabel: string;
    toolChoiceAuto: string;
    toolChoiceRequired: string;
    toolChoiceNone: string;
    toolAutoRun: string;
    toolRunPending: string;
    toolClearPending: string;
    toolMaxRounds: string;
    toolMaxRoundsTip: string;
    toolSandboxReset: string;
    toolSandboxResetDone: string;
    toolSandboxHint: string;
    toolSandboxHintTip: string;
    /** Shown when the tool selection is empty — the request then carries no
     *  `tools` field at all, which is a real state, not a neutral one. */
    toolNoneHint: string;
    toolSelectAll: string;
    toolClearAll: string;
    toolRan: string;
    regenerate: string;
    toolNotRun: string;
    /** Send blocked: last assistant turn still has tool calls with no results. */
    toolPendingBlock: string;
    /** Tool card whose result is an `error: ...` string — the failed path. */
    toolFailed: string;
    /** Turn-level bulk action for a long tool loop. */
    toolsExpandAll: string;
    toolsCollapseAll: string;
    historyTitle: string;
    historyNew: string;
    historyEmpty: string;
    /** Toast after adopting another conversation from the history dialog. */
    historySwitched: string;
    historyDelete: string;
    historyUntitled: string;
    /** History row: manual rename of a conversation. */
    historyRename: string;
    /** History row: regenerate the title from a summary of the conversation. */
    historyRetitle: string;
    /** Rename dialog header. */
    titleDialogTitle: string;
    titlePlaceholder: string;
    /** Manual title regeneration failed (the old title stays). */
    titleGenFailed: string;
    cardTitle: string;
    wide: string;
    narrow: string;
    expand: string;
    collapse: string;
    expandMessage: string;
    /** Bubble action: copy this turn and everything before it into a NEW
     *  conversation (the source transcript stays untouched). */
    forkFrom: string;
    /** Toast after a fork — names the branch it switched to. */
    forkCreated: string;
    /** Appended to the copied title so the two history rows stay tellable
     *  apart once the branch has a title of its own. */
    forkTitleSuffix: string;
    /** Bubble action: keep everything up to this turn and drop the rest. */
    revertTo: string;
    revertConfirmTitle: string;
    /** `{count}` is the number of turns about to be dropped. */
    revertConfirmDesc: string;
    /** Bubble action on a USER turn: un-send this prompt — it goes back into
     *  the composer (offered even while its answer is generating). */
    revertPrompt: string;
    revertPromptConfirmTitle: string;
    /** `{count}` is the number of completed turns after the prompt about to be
     *  dropped; the prompt itself is recovered into the composer. */
    revertPromptConfirmDesc: string;
    /** Some attachments were elided before the store write, so they could not
     *  be put back into the composer with the prompt text. */
    revertPromptImageLost: string;
    /** Expanded-message header: copies the message TEXT (markdown source for an
     *  assistant reply, the typed text for a user turn). */
    copyMessageText: string;
  };
  /** Session replay sidecar (`components/SessionReplayDialog.tsx`): re-sends a
   *  stored session's user prompts through the gateway one at a time. */
  sessionReplay: {
    /** Header button that opens the dialog. */
    button: string;
    title: string;
    /** One paragraph: what is replayed, what is skipped, how turns are paced. */
    hint: string;
    sessionLabel: string;
    pickSession: string;
    keyLabel: string;
    keyEmpty: string;
    modelLabel: string;
    protocolLabel: string;
    /** No snapshot transcript exists for the session (plane off / predates it). */
    noTranscript: string;
    noPrompts: string;
    /** `noTranscript`'s sibling: the snapshot is missing later turns. */
    incomplete: string;
    /** `{n}` = number of extracted user prompts. */
    promptCount: string;
    start: string;
    /** Title of the new conversation the run opens; `{id}` = short source id. */
    runTitle: string;
    /** `{done}` / `{total}` completed turns while running. */
    progress: string;
    /** `{count}` = turns replayed. */
    statusDone: string;
    statusStopped: string;
    statusFailed: string;
  };
  /** Decision wire tab (`POST /v1/systemone`): one state evaluated against
   *  typed questions, answered with values + probabilities. */
  decision: {
    title: string;
    tabDecision: string;
    stateLabel: string;
    statePlaceholder: string;
    stateRequired: string;
    questionsLabel: string;
    questionsInvalid: string;
    typeChoice: string;
    typeNoul: string;
    typeScore: string;
    instructionsPlaceholder: string;
    criteriaLabel: string;
    optionKey: string;
    optionDesc: string;
    addOption: string;
    levelsLabel: string;
    levelPlaceholder: string;
    addLevel: string;
    noulHint: string;
    addQuestion: string;
    removeQuestion: string;
    payloadPreview: string;
    questionIdMissing: string;
    questionDuplicateId: string;
    choiceNeedsOption: string;
    scoreNeedsLevels: string;
    presetLabel: string;
    presetHint: string;
    /** Tooltip of the state field: the wire contract — what a state may be
     *  and that it is sent as-is. */
    stateHint: string;
    /** Shown when the drafts were edited, so the ladder on screen is no longer
     *  the one the routing judge reads. */
    liveCriteriaEdited: string;
    /** Shown when the criteria could not be read, so a routing preset has no
     *  questions at all. */
    liveCriteriaFailed: string;
    /** Shown while the playground renders a variant OTHER than the one this
     *  install routes with. `{variant}` = the rendered variant, `{configured}` =
     *  the configured profile's variant — both localized names. */
    liveCriteriaPreviewOther: string;
    /** Label of the preview-variant selector in the decision tab. */
    criteriaProfileLabel: string;
    /** Tooltip of that selector: what it switches, and that it is preview-only. */
    criteriaProfileHint: string;
    /** The three criteria variants, as the selector names them. */
    criteriaProfileBalanced: string;
    criteriaProfileCoding: string;
    criteriaProfileGeneral: string;
    upstreamNative: string;
    upstreamConverted: string;
    factStatus: string;
    factUpstream: string;
    emptyTitle: string;
    emptyHint: string;
    footerHint: string;
    send: string;
    historyTitle: string;
    historyNew: string;
    historyEmpty: string;
    historyDelete: string;
    historyUntitled: string;
  };
  /** Ready-to-run System One use cases for the playground (per language). */
  playgroundPresets: PlaygroundPreset[];
  nav: {
    overview: string;
    tiers: string;
    routeEntries: string;
    providers: string;
    models: string;
    apiKeys: string;
    playground: string;
    clients: string;
    proxyAccess: string;
    /** Tab label: the inbound-proxy family's settings view. */
    proxySettings: string;
    guardrails: string;
    breakerRules: string;
    sessions: string;
    usage: string;
    /** Nav label: the same usage dashboard mounted under Observability. */
    usageObservation: string;
    logs: string;
    rateLimit: string;
    failures: string;
    /** Nav / rail tooltip: unread failure rows since the operator last opened Failures. */
    failuresUnread: string;
    quota: string;
    captures: string;
    settings: string;
    pluginsManage: string;
    pluginsMarket: string;
    pluginsUpdates: string;
    environments: string;
    yaml: string;
    auto: string;
    combos: string;
    proxy: string;
    /** Nav label: the Proxy Management group's model egress rules page. */
    modelEgressRules: string;
    /** Nav label: the Proxy Management group's host egress rules page. */
    hostEgressRules: string;
    /** Nav label: the built-in proxy core panel under Proxy Management. */
    /** Nav label: the machine-wide Global Proxy page (one slot; the target is
     *  always the inbound ingress proxy). */
    globalProxy: string;
    /** Nav label: the inbound proxy's traffic log page (the observation half
     *  of the inbound capability; the settings page owns the rules). Kept to
     *  one short word pair — the card header carries the full name. */
    proxyLog: string;
    /** Nav label: the ingress proxy's per-host summary page. */
    proxyHosts: string;
    /** Nav label: the local inference engines page. */
    localEngines: string;
    /** Nav label: the local-run launch console. */
    localRun: string;
    /** Nav label: the local run monitor (live runs + gateway-side counters).
     *  "Run Monitor" — it monitors RUNS, not the machine (no GPU/VRAM sampling). */
    localMonitor: string;
    /** Nav label: the HuggingFace model marketplace page. */
    modelMarket: string;
    /** Nav label: the installed-models registry page (downloaded GGUF files). */
    installedModels: string;
    localSettings: string;
    tokenSaver: string;
    catalogSources: string;
    grpOverview: string;
    grpTraffic: string;
    grpUpstream: string;
    grpAccess: string;
    /** Heading of the Proxy Management first-level group (capability home). */
    grpProxy: string;
    grpSafety: string;
    grpObservability: string;
    grpHarness: string;
    /** Heading of the Local Models first-level group (engine management). */
    grpLocal: string;
    skills: string;
    mcp: string;
    mcpBrowser: string;
    plugins: string;
    grpSystem: string;
    shortOverview: string;
    shortAccess: string;
    shortUpstream: string;
    /** Rail caption (<= 76px) for the Proxy Management group. */
    shortProxy: string;
    shortTraffic: string;
    shortSafety: string;
    shortObservability: string;
    shortHarness: string;
    /** Rail caption (<= 76px) for the Local Models group. */
    shortLocal: string;
    shortSystem: string;
    searchPlaceholder: string;
    collapse: string;
    expand: string;
    openMenu: string;
    /** Brand header tagline suffix; interpolates the runtime gateway version. */
    version: string;
    consoleTag: string;
    /** Sidebar footer dot tooltip while the gateway status poll succeeds. */
    footerOnline: string;
    /** Sidebar footer dot tooltip / fallback line when the gateway is unreachable. */
    footerOffline: string;
    /** Sidebar footer port chip tooltip; interpolates the copyable base URL. */
    footerCopyUrl: string;
    /** Sidebar footer toast after the gateway base URL is copied. */
    footerUrlCopied: string;
    /** Quota-peek chip (sidebar footer right slot): panel title (also the
     *  chip's aria-label prefix), sync-off notice, empty-directory line, and
     *  the chip's word for a credential whose cash balance is used up. */
    quotaPeekTitle: string;
    quotaPeekOff: string;
    quotaPeekNoCredentials: string;
    quotaPeekBalanceEmpty: string;
    /** The explicit "balance left: {amount}" wording of a funded balance,
     *  carried on the chip's title/aria-label (and the hover panel's row); the
     *  chip itself is the wallet icon + amount + localized unit only. */
    quotaPeekBalanceShortTitle: string;
  };
  header: {
    restart: string;
    restarting: string;
    restartConfirm: string;
    restartFailed: string;
    restartTimeout: string;
    switchLang: string;
    /** Frameless title-bar controls (components/WindowControls.tsx). */
    minimize: string;
    maximize: string;
    restore: string;
    close: string;
    themes: {
      light: string;
      dark: string;
      system: string;
    };
  };
  overview: {
    requests: string;
    requestsSub: string;
    tokensIn: string;
    tokensInSub: string;
    tokensOut: string;
    tokensOutSub: string;
    rangeLabel: string;
    range: {
      '5h': string;
      '24h': string;
      '7d': string;
    };
    avgLatency: string;
    latencySub: string;
    /** Trend-line aria label: interpolates the metric name via {metric}. */
    trendAria: string;
    /** Rate cards row (second KPI line): cache hit rate + degraded rate. */
    cacheRate: string;
    cacheRateSub: string;
    degradedRate: string;
    /** Interpolates {n} (degraded request count) via the plural-safe sub line. */
    degradedRateSub: string;
    noData: string;
    tokenMixTitle: string;
    tokenMixDesc: string;
    tokenMixEmpty: string;
    tokenMixCached: string;
    tokenMixInput: string;
    tokenMixOutput: string;
    /** Interpolates {label} and {pct} for the per-segment native tooltip. */
    tokenMixSegmentTip: string;
    clientsCardTitle: string;
    manage: string;
    hooked: string;
    notHooked: string;
    totalBreakers: string;
    openBreakers: string;
    breakersDesc: string;
    statusOffline: string;
    timelineTitle: string;
    openFullUsage: string;
  };
  /** Dismissible "star the repository on GitHub" nudge on the Overview page
   *  (components/StarReminder.tsx). */
  starReminder: {
    title: string;
    body: string;
    cta: string;
    dismiss: string;
    /** Header repository button tooltip before the CTA was used. */
    footerStar: string;
    /** Same tooltip after the operator starred — neutral wording. */
    footerRepo: string;
  };
  /** Release update strip between the header and the page canvas
   *  (components/Layout.tsx); the async check lives on the gateway
   *  (backend/src/update/check.ts). */
  update: {
    /** Interpolates {version} (newest release) and {current} (this gateway). */
    banner: string;
    openRelease: string;
    dismiss: string;
  };
  tierPolicy: {
    title: string;
    saveTierBtn: string;
    savedTier: string;
    /** View-mode → edit-mode entry point (per tier card). */
    editBtn: string;
    /** Auto rung: opens the editor for selection only. */
    editStrategyBtn: string;
    /** Edit-mode exit without saving. */
    cancelEdit: string;
    /** Amber chip on a tier card whose draft differs from the committed policy. */
    unsavedBadge: string;
    /** Confirm discarding a dirty draft on cancel-edit. {tier} = tier label. */
    discardConfirmTitle: string;
    discardConfirmDesc: string;
    discardConfirmBtn: string;
    /** Confirm leaving the page with unsaved drafts (in-app nav guard). */
    leaveConfirmTitle: string;
    leaveConfirmDesc: string;
    leaveConfirmBtn: string;
    testBtn: string;
    testBtnHint: string;
    /** {n} slot receives a fmtLatency duration label ("3.5s"), not raw ms. */
    testOk: string;
    testOkFailover: string;
    testFailed: string;
    testUnknownTier: string;
    tierLite: string;
    tierPlus: string;
    tierPro: string;
    tierUltra: string;
    tierDescLite: string;
    tierDescPlus: string;
    tierDescPro: string;
    tierDescUltra: string;
    excludeBtn: string;
    excludeBtnHint: string;
    excludedSectionHint: string;
    excludedReasonHint: string;
    addedToExclude: string;
    removedFromExclude: string;
    reasonExclude: string;
    poolTitle: string;
    poolTitleBase: string;
    poolTabPreview: string;
    poolTabLive: string;
    poolTabPreviewHint: string;
    poolTabLiveHint: string;
    refresh: string;
    refreshedAt: string;
    refreshHint: string;
    poolEmpty: string;
    poolCount: string;
    poolFilteredCount: string;
    poolRange: string;
    excludedTitle: string;
    alreadyExcluded: string;
    poolUnhealthy: string;
    viewPool: string;
    poolUnavailable: string;
    poolLoadFailed: string;
    poolRetry: string;
    colModel: string;
    colInput: string;
    colOutput: string;
    colWeight: string;
    colShare: string;
    colActions: string;
    preferredBadge: string;
    poolHealthy: string;
    poolSearch: string;
    selection: string;
    selPriority: string;
    selWeighted: string;
    selRoundRobin: string;
    membersTitle: string;
    membersTitleView: string;
    membersHint: string;
    addMemberPlaceholder: string;
    quickAdd: string;
    quickPreview: string;
    quickNoMatch: string;
    quickExists: string;
    quickConfirm: string;
    effortMapBtn: string;
    effortMapEditTitle: string;
    effortPassthrough: string;
    effortMapHint: string;
    /** One-click floor fill in the effort-map dialog. */
    minEffortBtn: string;
    clearEffortMap: string;
    moveUp: string;
    moveDown: string;
    dragSort: string;
    removeMember: string;
    clearMembers: string;
    clearMembersHint: string;
    clearMembersConfirmTitle: string;
    clearMembersConfirmDesc: string;
    membersEmpty: string;
    saveCheckTitle: string;
    saveCheckIntro: string;
    saveCheckOrphan: string;
    saveCheckWindowBelowRung: string;
    saveCheckContinue: string;
    saveCheckBack: string;
    membersCount: string;
    memberWeightHint: string;
    pickModelBtn: string;
    pickEmptyHint: string;
    comboBadge: string;
    comboMemberCount: string;
    saveCheckDeadCombo: string;
    membershipMode: string;
    membershipAuto: string;
    membershipManual: string;
    membershipAutoHint: string;
    membershipManualHint: string;
    switchToManualTitle: string;
    switchToManualDesc: string;
    /** Switch-to-manual confirm when no saved member list exists (rung ends up empty). */
    switchToManualEmpty: string;
    switchToAutoTitle: string;
    switchToAutoDesc: string;
    switchedToManual: string;
    switchedToAuto: string;
    recomputeBtn: string;
    recomputeHint: string;
    recomputed: string;
    autoMembersTitle: string;
    autoMembersTitleView: string;
    autoMembersCount: string;
    autoMembersEmpty: string;
    autoEmptyNoModels: string;
    autoReadOnlyHint: string;
    autoRulesTitle: string;
    autoRuleLite: string;
    autoRulePlus: string;
    autoRulePro: string;
    autoRuleUltra: string;
    autoRuleOrder: string;
    autoRefreshCadence: string;
    autoExcludedTitle: string;
    autoExcluded: string;
    autoReasonLocal: string;
    autoReasonExclude: string;
    autoReasonSystemone: string;
    autoReasonConfigTierOther: string;
    autoNoteWindow: string;
    autoNoteWindowUndeclared: string;
    autoNotePriceKnown: string;
    autoNotePriceUnknown: string;
    autoNotePriceUnknownShort: string;
    autoNoteConfigTier: string;
    autoNotePriceLabel: string;
    autoNoteLabelSkip: string;
    autoNoteLabelsUnavailable: string;
    autoNoteLabelsUnavailableShort: string;
    priceLabelsBtn: string;
    priceLabelsTitle: string;
    priceLabelsHint: string;
    priceLabelFree: string;
    priceLabelUnknown: string;
    priceLabelEconomy: string;
    priceLabelStandard: string;
    priceLabelFlagship: string;
    priceLabelFreeRule: string;
    priceLabelUnknownRule: string;
    priceLabelOpenTop: string;
    priceLabelsOrderError: string;
    priceLabelName: string;
    priceLabelMaxInput: string;
    priceLabelAnd: string;
    priceLabelMaxOutput: string;
    priceLabelAdd: string;
    priceLabelRemove: string;
    priceLabelTierMapping: string;
    priceLabelTierEmpty: string;
    priceLabelAddToTier: string;
    priceLabelsRestore: string;
    priceLabelsSaved: string;
    addedToExcludeAuto: string;
    removedFromExcludeAuto: string;
    chipLocateHint: string;
    matrixTitle: string;
    matrixHint: string;
    matrixSearch: string;
    matrixEmpty: string;
    matrixFilterAll: string;
    matrixFilterAuto: string;
    matrixFilterManual: string;
    matrixFilterUnassigned: string;
    matrixColStatus: string;
    diffVsPrev: string;
    diffVsPrevSame: string;
    diffVsPrevHint: string;
    matrixDiffFocus: string;
    matrixFocusHint: string;
    matrixFocusClear: string;
    assignHint: string;
    assignLockedExclude: string;
    assignLockedRule: string;
    assignLockedCombo: string;
    assignRestore: string;
    assignRestoreHint: string;
    assignBusyEdit: string;
    assignAdded: string;
    assignRemoved: string;
    assignRestored: string;
  };
  op: {
    title: string;
    desc: string;
    badgeCustom: string;
    badgeCustomTip: string;
    badgeFileKey: string;
    badgeOauth: string;
    modelsCount: string;
    updateKey: string;
    saveKey: string;
    updateKeyPrompt: string;
    keyUpdated: string;
    addKeyCredential: string;
    addKeyCredentialTip: string;
    addKeyPrompt: string;
    keyAdded: string;
    updateKeyTip: string;
    keyAlreadyExists: string;
    deleteBtn: string;
    /** Provider-card action labels: icon + short text; tooltips keep the long verb keys. */
    actCredential: string;
    actModels: string;
    actTest: string;
    deleteConfirm: string;
    deleteConfirmCredOnly: string;
    deletePurge: string;
    deletePurgeCredOnly: string;
    deleted: string;
    deletedCredOnly: string;
    connectDesc: string;
    searchCatalog: string;
    refreshCatalog: string;
    refreshConnected: string;
    refreshDone: string;
    refreshFailed: string;
    copyFailed: string;
    connectBtn: string;
    connectMethodKey: string;
    connectMethodNone: string;
    webLoginBtn: string;
    webLoginTip: string;
    webLoginTitle: string;
    webLoginStarting: string;
    webLoginWaiting: string;
    webLoginDone: string;
    webLoginFailed: string;
    webLoginAuthUrlLabel: string;
    webLoginOpenBrowser: string;
    webLoginCopyUrl: string;
    webLoginSubmitLabel: string;
    webLoginSubmitPlaceholder: string;
    webLoginSubmitBtn: string;
    connectOk: string;
    connectLocalOk: string;
    connectLocalNoLogin: string;
    connectLocalNoLoginInDialog: string;
    connectLocalRefused: string;
    /** The retry action on a failed connect attempt (plugin connect card). */
    retryConnect: string;
    /** The action that switches a credential's auth method (key ↔ web login). */
    /** Tooltip for the method switch: what moving between doors changes. */
    switchMethodTip: string;
    switchToWebLogin: string;
    loginReady: string;
    connectModelsFilled: string;
    connectModelsFailed: string;
    testBtn: string;
    testing: string;
    /** {n} slot receives a fmtLatency duration label ("3.5s"), not raw ms. */
    testOkMsg: string;
    /** Success chip on the provider card: verdict word only — model, latency
     *  and credential ride the hover tip, so the grid stays quiet. */
    probeOkChip: string;
    testFailMsg: string;
    probeDetailTitle: string;
    probeDetailOpen: string;
    probeDetailCopied: string;
    testAllBtn: string;
    testAllRunning: string;
    /** Probe credential pin (models dialog): trigger placeholder = "gateway default". */
    pmTestCredentialDefault: string;
    /** Tooltip on the batch-test button once a credential is pinned ({credential} = masked label). */
    pmTestCredentialTip: string;
    /** Probe protocol pin (models dialog): trigger placeholder when unset. */
    pmTestProtocolDefault: string;
    /** Tooltip on the batch-test button once a protocol is pinned ({protocol} = wire id). */
    pmTestProtocolTip: string;
    testAllDone: string;
    testAllConfirmTitle: string;
    testAllConfirmDesc: string;
    /** Probe failure classification labels (short categories, from backend hintCodes). */
    probeHintRegion: string;
    probeHintAuth: string;
    probeHintProtocol: string;
    probeHintUrlModel: string;
    probeHintRate: string;
    probeHintUpstream: string;
    probeHintBusiness: string;
    probeHintNotFound: string;
    /** The provider axle REFUSED because the proxy was demanded and absent. */
    probeHintEgressRefused: string;
    /** {n} slot receives a fmtLatency duration label ("30s"), not raw ms. */
    probeTimeout: string;
    probeUnreachable: string;
    probeUnroutableUnknownPkg: string;
    probeUnroutableDedicated: string;
    testRotated: string;
    testRotatedCredentials: string;
    /** Test-route 400 precondition reasonCodes. */
    reasonNoTestableModel: string;
    reasonNoBaseUrl: string;
    reasonCredentialNotTestable: string;
    reasonNoEnabledCredential: string;
    /** Test 400: body.protocol did not canonicalize to a known wire id. */
    reasonProtocolInvalid: string;
    /** Test 400: body.protocol is not in the provider's declared protocols[]. */
    reasonProtocolNotDeclared: string;
    /** Model-pull failures (pull_* reasonCodes). */
    pullHttp: string;
    pullNonJson: string;
    catalogEmpty: string;
    catalogSource: string;
    customTitle: string;
    customDesc: string;
    createBtn: string;
    creating: string;
    formReset: string;
    fId: string;
    fName: string;
    fBaseUrl: string;
    fKey: string;
    fKeyTip: string;
    fKeyOptionalTip: string;
    fKeyBoundTip: string;
    fNpmLabel: string;
    /** Ordered outbound protocol set — prefer-native dial. */
    fNpmTip: string;
    detectProbing: string;
    detectLabel: string;
    detectTip: string;
    detectAdd: string;
    detectPromote: string;
    detectRetry: string;
    detectNone: string;
    detectUnknown: string;
    /** Edit dialog: the manual trigger beside the protocol field (never automatic). */
    detectEditAction: string;
    /** Edit dialog: protocol field hint — a click probes the SAVED url with the bound credential. */
    detectEditTip: string;
    /** Edit dialog: the trigger is disabled because baseURL has unsaved changes. */
    detectEditSaveFirst: string;
    /** Edit dialog: the probe could not run — no credential is bound to this provider. */
    detectEditNoKey: string;
    /** Edit dialog: the probe could not run — every stored credential is disabled. */
    detectEditNoCredential: string;
    /** Edit dialog: the probe could not run — the def has no saved baseURL. */
    detectEditNoBaseUrl: string;
    /** Operator-uploaded provider logo (provider-logos.ts). */
    fLogo: string;
    fLogoPick: string;
    fLogoReplace: string;
    fLogoRemove: string;
    fLogoTip: string;
    logoSaved: string;
    logoRemoved: string;
    logoTooLarge: string;
    fHeaders: string;
    fHeadersTip: string;
    headerNamePh: string;
    headerValuePh: string;
    headerAdd: string;
    headerRemove: string;
    editDefTitle: string;
    saveDef: string;
    savingDef: string;
    saveDefDone: string;
    cancelDefEdit: string;
    fNpm: string;
    fNpmCustom: string;
    fPullPattern: string;
    phPullPattern: string;
    fPullPatternTip: string;
    phId: string;
    idRule: string;
    phName: string;
    phBaseUrl: string;
    phKey: string;
    priceFrom: string;
    tabConnected: string;
    alreadyConnected: string;
    tabCatalog: string;
    copyBaseUrl: string;
    baseUrlCopied: string;
    tabCustom: string;
    filterAll: string;
    filterUnconnected: string;
    filterOrigin: string;
    filterOriginAll: string;
    filterOriginBuiltin: string;
    filterOriginCustom: string;
    filterOriginPlugin: string;
    /** Connected-tab takedown filter (all / enabled / disabled providers). */
    filterStatus: string;
    filterStatusAll: string;
    filterStatusEnabled: string;
    filterStatusDisabled: string;
    pluginTag: string;
    pluginOriginTip: string;
    addCredentialQuick: string;
    addCredentialQuickTip: string;
    searchConnected: string;
    apiKeyPlaceholder: string;
    idAndUrlRequired: string;
    keyRequired: string;
    emptyConnected: string;
    /** Connected tab empty state when a filter (status / origin / query) hides every connected provider; {n} = count hidden. */
    emptyFiltered: string;
    pmManage: string;
    /** Provider-level operator takedown (whole provider out of routing). */
    providerDisable: string;
    providerEnable: string;
    providerDisableConfirmTitle: string;
    /** {n} = number of models leaving the pool; nothing is deleted. */
    providerDisableConfirmDesc: string;
    providerDisabledBadge: string;
    providerDisabledToast: string;
    providerEnabledToast: string;
    providerPriorityBtn: string;
    providerPriorityDrag: string;
    providerPriorityRank: string;
    providerPriorityTip: string;
    providerPriorityDialogTitle: string;
    providerPriorityDialogHint: string;
    providerPriorityReset: string;
    providerPrioritySaved: string;
    /** A NEW credential lifted the provider's takedown (not a deduped reconnect). */
    providerAutoEnabled: string;
    pmNotInCatalog: string;
    pmTitle: string;
    pmEmpty: string;
    pmAddId: string;
    pmModelID: string;
    pmSettingsReasoning: string;
    /** Save-time validation: default effort is outside the declared levels. */
    pmEffortNotInLadder: string;
    pmTemperature: string;
    pmEfforts: string;
    pmHeaders: string;
    pmBody: string;
    pmReasoningField: string;
    pmVariants: string;
    pmUnset: string;
    pmEffortNone: string;
    pmEffortMinimal: string;
    pmEffortLow: string;
    pmEffortMedium: string;
    pmEffortHigh: string;
    pmEffortXhigh: string;
    pmEffortMax: string;
    pmBodyInvalid: string;
    pmModelNotFound: string;
    pmAdd: string;
    pmAddModel: string;
    pmRemoveVariant: string;
    pmModalities: string;
    pmAddTitle: string;
    pmEditTitle: string;
    pmDeleteConfirm: string;
    pmDeleteRefApiKeyAllow: string;
    pmDeleteRefApiKeyDeny: string;
    pmDeleteRefCombo: string;
    pmDeleteRefDefaultModel: string;
    pmDeleteRefJudge: string;
    pmDeleteRefSystemone: string;
    pmDeleteRefTier: string;
    pmDeleteRefsIntro: string;
    pmDeleted: string;
    pmPattern: string;
    pmPatternShort: string;
    pmPullSection: string;
    pmPullModels: string;
    pmPullSelected: string;
    pmSelectAll: string;
    pmDeselectAll: string;
    pmClearAll: string;
    pmClearPattern: string;
    pmDeleteFailed: string;
    pmDeleteFailedConfirm: string;
    pmDeleteFailedNone: string;
    pmMatched: string;
    pmPulled: string;
    pmCleared: string;
    pmClearAllConfirm: string;
    pmClearPatternConfirm: string;
    pmEdit: string;
    pmMoveUp: string;
    pmMoveDown: string;
    pmEditName: string;
    pmEditContext: string;
    pmEditOutput: string;
    pmCostInput: string;
    pmCostOutput: string;
    pmCostCacheRead: string;
    pmCostCacheWrite: string;
    pmSave: string;
    pmCancel: string;
    pmAutofill: string;
    pmAutofillTip: string;
    pmAutofillMatched: string;
    pmAutofillAmbiguous: string;
    pmAutofillNone: string;
    pmAutofillNoId: string;
    pmFilterPlaceholder: string;
    pmNoMatch: string;
    pmEmptyBadgeTip: string;
    /** Bound credential store — status badge kind labels. */
    storeKindOpencodeV2: string;
    storeKindOpencodeV2Readonly: string;
    storeKindOcr: string;
    /** Fallback for degraded codes this build does not know (loud raw-code display is the last resort). */
    storeDegradedGeneric: string;
    storeCredentialFile: string;
    /** Boot/reconcile exclusion list rendered under the status badge. */
    excludedTitle: string;
    exclDbUnreadable: string;
    exclNoRoutable: string;
    exclReconcilePushFailed: string;
    /** Honest error notice when a purgeAuth delete left credentials behind (Decision 8). */
    purgeFailed: string;
    /** Fallback detail when the store reports a failed purge without per-credential entries. */
    purgeFailedUnknown: string;
    pushOpencodeV2Unreachable: string;
    pushOpencodeV2DbUnreadable: string;
    syncTab: string;
    syncDesc: string;
    syncDescModes: string;
    syncColClient: string;
    syncColAuto: string;
    syncColLastRead: string;
    syncColLastWrite: string;
    syncColAction: string;
    syncAutoRead: string;
    syncAutoWrite: string;
    syncAutoReadTip: string;
    syncAutoWriteTip: string;
    syncPull: string;
    syncPush: string;
    syncPullTip: string;
    syncPushTip: string;
    syncNever: string;
    syncJustNow: string;
    syncMinutesAgo: string;
    syncHoursAgo: string;
    syncDaysAgo: string;
    syncClientAbsent: string;
    syncServiceMissing: string;
    syncReadSummary: string;
    syncWriteSummary: string;
    syncFailedCount: string;
    syncSkippedCount: string;
    syncReadEmpty: string;
    syncWriteEmpty: string;
    syncPrecClientAbsent: string;
    syncPrecClientUnreadable: string;
    syncPrecServiceUnreachable: string;
    syncDefsSummary: string;
    syncDefsReloadFailed: string;
    syncDefsReloadFailedShort: string;
    syncDefsImported: string;
    syncDefsDrift: string;
    syncDefsDriftTip: string;
    syncProvidersBreakdown: string;
    syncGenericFailure: string;
    syncToastOk: string;
    syncToastFail: string;
    syncEmpty: string;
    /** gap #8 tail: 'bind_failed' badge (degraded status + exclusion row). */
    storeDegradedBind: string;
    exclBindFailed: string;
    /** Per-credential write route reasonCodes (activate / rename / disconnect). */
    reasonCredentialNotFound: string;
    reasonCapabilityUnsupported: string;
    /** opencode v2 service does not recognize the provider's integration id (409). */
    reasonIntegrationUnmatched: string;
    /** Pre-write gate tooltip: the sink has no integration for this provider id. */
    integrationMissingTip: string;
    reasonInvalidLabel: string;
    /** Takedown refused: a row without a key hash has no Decision 5 identity. */
    reasonNoKeyIdentity: string;
    reasonInvalidReason: string;
    reasonStoreReadonly: string;
    reasonStoreUnreadable: string;
    reasonWriteFailed: string;
    /** Per-credential drill-down (ProvidersPage provider cards). */
    /** Chain head = opencode's own key + failover priority head, not the only serving row. */
    credentialDefaultTip: string;
    /** Tip for the pin-to-top affordance (credential reorder). */
    credentialPinTip: string;
    /** Spread-weight column header / editor label. */
    credentialWeight: string;
    /** Weight tooltip: what the number shapes (and what it never touches). */
    credentialWeightTip: string;
    /** Toast: weight committed. */
    credentialWeightSet: string;
    /** Under-list line: several credentials DO serve at once (per-session spread). */
    credentialsSpreadHint: string;
    /** Operator takedown (OCR credential state; reversible, never destructive). */
    credentialDisabled: string;
    credentialDisabledTip: string;
    credentialDisable: string;
    credentialDisableTip: string;
    credentialEnable: string;
    credentialEnableTip: string;
    credentialDisabledOk: string;
    credentialEnabled: string;
    credentialsAllDisabledTip: string;
    /** Per-provider credential maintenance (enlarged table dialog on ProvidersPage). */
    credentialManage: string;
    pmEmptyBadge: string;
    noBaseUrl: string;
    credentialZoomDesc: string;
    /** Zoom table: dim 'normal' word shown when a row carries no badges. */
    credentialZoomStatusNormal: string;
    /** Header status for a provider card that has no credential yet. */
    credentialsNone: string;
    credentialZoomColName: string;
    credentialZoomColKey: string;
    credentialZoomColStatus: string;
    /** Short action-column headers for the fixed-width zoom table. The full
     *  action name stays on the button's title / aria-label and on the header
     *  tooltip, so these only need to fit one narrow column. */
    credentialZoomColToggle: string;
    credentialZoomColPin: string;
    credentialZoomColTest: string;
    credentialZoomColLimits: string;
    credentialZoomColDisconnect: string;
    /** Full explanation behind the ⊘ icon (the two-word badge answered nothing). */
    credentialNotRoutableTip: string;
    credentialSuspectTip: string;
    credentialSuspectBadge: string;
    credentialOpenModelBreakers: string;
    /** Per-credential quota tracking badge — display-only, never
     *  gates routing. */
    quotaLeft: string;
    quotaLeftAbs: string;
    quotaBalance: string;
    quotaNoCap: string;
    quotaResets: string;
    quotaNoData: string;
    quotaBadgeDeclared: string;
    /** Tooltip lines: staleness cause, and the covered-but-not-yet-synced state. */
    quotaStaleSince: string;
    quotaUnverified: string;
    quotaVerified: string;
    quotaPlan: string;
    credentialPrefixTip: string;
    /** Button: move this credential to the head of the chain (reorder). */
    credentialPin: string;
    /** Per-credential connectivity probe (multi-credential: the provider-level Test rotates the enabled chain instead of stopping at the head row). */
    credentialTest: string;
    credentialTestTip: string;
    /** Toast: credential was pinned to the default credential position. */
    credentialPinned: string;
    credentialRename: string;
    credentialLabelPlaceholder: string;
    credentialRenamed: string;
    /** Neutral stand-in for an unlabeled credential (OCR never invents a name). */
    credentialUnnamed: string;
    /** The `ocr:machine` row: this machine's own CLI login, not a real secret. */
    credentialMachineLogin: string;
    credentialMachineLoginFixedName: string;
    credentialMachineLoginQuotaTip: string;
    /** Confirm button tooltip when the draft is empty = remove the name. */
    credentialClearLabel: string;
    credentialLabelCleared: string;
    /** Fallback sink name when the bound store is unknown (status endpoint failed). */
    credentialStoreNeutral: string;
    /** Adding a key must not steal the default credential slot (opencode's own active credential). */
    headPreserved: string;
    credentialDisconnect: string;
    credentialDisconnected: string;
    credentialRevokedEverywhere: string;
    credentialRevokeClientFailed: string;
    credentialRevokeClientSkipped: string;
    /** Decision 8 step 1 on a non-opencode v2 binding — store-neutral wording. */
    credentialDisconnectPurge: string;
    /** Decision 8 step 1 — same shape as the provider delete confirm. */
    credentialDisconnectConfirm: string;
    credentialClearSuspect: string;
    credentialLimits: string;
    credentialLimitsTip: string;
    credentialLimitsTitle: string;
    credentialLimitsDesc: string;
    credentialLimitsSaved: string;
    credentialLimitsCleared: string;
    credentialLimitsWindows: string;
    credentialLimitsRetryIn: string;
    /** A credential × model subject cooled by an upstream 429, with no local rule involved. */
    credentialLimitsCooldown: string;
    credentialSuspectCleared: string;
    credentialSuspectNone: string;
    reasonGeneric: string;
    reasonGenericCode: string;
    /** Password-gated raw-key copy (row action + dialog). */
    credentialCopyKey: string;
    credentialCopyNeedsAuthTip: string;
    copyKeyTitle: string;
    copyKeyDesc: string;
    copyKeyPassword: string;
    copyKeyConfirm: string;
    copyKeyCopying: string;
    credentialKeyCopied: string;
    credentialKeyCopiedUnlocked: string;
    reasonWebauthRequired: string;
    reasonInvalidPassword: string;
    reasonTooManyAttempts: string;
  };
  models: {
    title: string;
    desc: string;
    search: string;
    filterAll: string;
    sortDefault: string;
    memberCount: string;
    sortPriceAsc: string;
    sortPriceDesc: string;
    sortContextDesc: string;
    sortName: string;
    thModel: string;
    thProvider: string;
    thContext: string;
    thInput: string;
    thOutput: string;
    thCapabilities: string;
    badgeReasoning: string;
    badgeToolCall: string;
    /** Hint shown under the effort ladder when reasoning is explicitly off. */
    reasoningOffHint: string;
    /** Row action: hide the model from the catalog. */
    copyFullId: string;
    hideFromCatalog: string;
    /** Row action: show a hidden model in the catalog again. */
    showInCatalog: string;
    /** Row badge for a model hidden from the catalog. */
    hiddenBadge: string;
    priceLabelHint: string;
    /** Toast after toggling the hide flag (the pool is rebuilt at boot). */
    hiddenToast: string;
    shownToast: string;
    badgeVision: string;
    badgeAudio: string;
    badgeVideo: string;
    badgeTemperature: string;
    /** Kind filter label ("All Kinds"). */
    filterAllTypes: string;
    filterAllLabels: string;
    /** Capability facet: chip tooltip with the number of models declaring it. */
    capHint: string;
    /** Capability facet: the label of the switch that keeps undeclared rows. */
    capUndeclared: string;
    /** Why undeclared rows are a separate switch instead of a third chip state. */
    capUndeclaredHint: string;
    /** Empty-state line: models hidden only because their flags are unset. */
    capNearMiss: string;
    /** Placeholders of the two numeric bound fields (price / context window). */
    rangeMin: string;
    rangeMax: string;
    /** Tooltip of the input-price bounds: unit, inclusivity, and what an
     *  undeclared price does to the row. */
    priceRangeHint: string;
    /** Tooltip of the context-window bounds: `128k` / `1m` shorthand accepted. */
    contextRangeHint: string;
    /** Action pill that resets every filter axis on the page. */
    clearFilters: string;
    clearFiltersHint: string;
    /** Tooltip explaining that a non-chat kind never joins the text pool. */
    typeHint: string;
    type_chat: string;
    type_image: string;
    type_video: string;
    type_embedding: string;
    type_reranking: string;
    type_decision: string;
    type_transcription: string;
    type_speech: string;
    type_realtime: string;
    type_extraction: string;
    type_audio: string;
    srcModelsDev: string;
    srcOpenrouter: string;
    srcConfig: string;
    srcMapped: string;
    srcOpenaiCompatible: string;
    srcService: string;
    srcBuiltin: string;
    lockHint: string;
    unlockHint: string;
    lockedToast: string;
    unlockedToast: string;
    lockNeedLocal: string;
    modalitiesInput: string;
    modalitiesOutput: string;
    modText: string;
    modImage: string;
    modAudio: string;
    modVideo: string;
    modPdf: string;
    costCacheRead: string;
    costCacheWrite: string;
    notConnected: string;
    empty: string;
    emptyFiltered: string;
    emptyMaintainHint: string;
    emptyMaintainAction: string;
    viewTable: string;
    viewCards: string;
    viewLabel: string;
    refresh: string;
  };
  guardrails: {
    title: string;
    totalBreakers: string;
    openBreakers: string;
    openSubSafe: string;
    openSubTripped: string;
    resetAll: string;
    resetting: string;
    resetSuccess: string;
    resetAllConfirmTitle: string;
    resetAllConfirmDesc: string;
    failures: string;
    cooldown: string;
    cooldownH: string;
    noMatch: string;
    stateAll: string;
    stateTripped: string;
    stateHalfOpen: string;
    stateHealthy: string;
    resetOne: string;
    resetOneSuccess: string;
    resetOneFailed: string;
    tripOne: string;
    tripSuccess: string;
    tripFailed: string;
    tripReasonPlaceholder: string;
    tripCancel: string;
    /** Trip dialog title (scope + reason + cooldown form). */
    tripDialogTitle: string;
    /** Trip dialog field label over the scope Combobox. */
    tripScopeLabel: string;
    /** Trip dialog blast-radius preview: {n} = model × credential cards covered. */
    tripBlastRadius: string;
    /** Trip dialog field label over the cooldown preset group. */
    tripDurationLabel: string;
    /** Trip dialog confirm button. */
    tripConfirm: string;
    catQuota: string;
    catAuth: string;
    catRate: string;
    catService: string;
    catClient: string;
    catManual: string;
    catUnknown: string;
    /** Scope-aware manual trip / reset. */
    scopeModel: string;
    scopeProviderCredential: string;
    scopeModelCredential: string;
    scopeProvider: string;
    tripScopeTip: string;
    tripScopeSuccess: string;
    resetScope: string;
    resetScopeSuccess: string;
    resetScopeNone: string;
    resetProviderCredentialConfirmTitle: string;
    resetProviderCredentialConfirmDesc: string;
    resetProviderConfirmTitle: string;
    resetProviderConfirmDesc: string;
    /** The (model × credential) matrix grid. */
    singlePoint: string;
    singlePointTip: string;
    resetModelCredentialSuccess: string;
    modelCredentialSplit: string;
    modelCredentialTrippedSub: string;
    providerFilter: string;
    modelFilter: string;
    credentialFilter: string;
    noModelCredentialRecords: string;
    unmatchedHint: string;
    configKey: string;
    keyHashBadge: string;
    modelLevel: string;
    resetModelLevel: string;
    resetProviderCredentialScope: string;
    resetProviderScope: string;
    resetModelScopeSuccess: string;
    emptyMatrix: string;
    emptyMatrixCta: string;
    /** Structured trip-reason templates (backend BreakerReasonCode). */
    tierBadge: string;
    singleCredHint: string;
    reasonManualConsole: string;
    reasonManual: string;
    reasonQuota: string;
    reasonAuth: string;
    reasonRateLimit: string;
    reasonNetwork: string;
    reasonUnknown: string;
    reasonCanary: string;
    reasonConsecutive: string;
    reasonRateWindow: string;
    /** Entry link to the breaker-rules page — observe → configure loop. */
    editRulesLink: string;
  };
  /** Breaker-rules page (spec docs/design/circuit-breaker-rules-config.md UX contract). */
  breakerRules: {
    sectionTitle: string;
    blockA: string;
    blockB: string;
    blockC: string;
    /** Collapsed-block badge: block A classes with a non-ignore disposition (of 6). */
    badgeHandled: string;
    /** Collapsed-block badge: enabled detectors in block B (of 2). */
    badgeDetectors: string;
    thClass: string;
    thDisposition: string;
    thParams: string;
    rowQuota: string;
    rowAuth: string;
    rowRate: string;
    rowServer: string;
    rowUnknown: string;
    rowClient: string;
    dispTripNow: string;
    dispIgnore: string;
    dispTripAbove: string;
    dispCountOnly: string;
    dispCountIt: string;
    pDuration: string;
    pAbove: string;
    pRateHardMid: string;
    pMinDuration: string;
    countedTip: string;
    pBlast: string;
    rScopeAuto: string;
    rScopeModelCredential: string;
    rScopeProviderCredential: string;
    rScopeModel: string;
    rScopeProvider: string;
    markSuspect: string;
    markSuspectWarn: string;
    /** Shown in the auth row's params cell when disposition is "ignore": the
     *  penalty-free guarantee (backend gates SUSPECT on auth.enabled && markSuspect). */
    authIgnoreHint: string;
    notRecommended: string;
    clientParamsNote: string;
    editHint: string;
    revertHint: string;
    never: string;
    bConsecutive: string;
    bFailureRate: string;
    bConsAfterCount: string;
    bConsAfterInitial: string;
    bConsAfterMult: string;
    bRateLead: string;
    bRateAfterWindow: string;
    bRateAfterRate: string;
    bRateAfterMin: string;
    minCallsHelp: string;
    cIntro: string;
    cProbes: string;
    cSuccess: string;
    cFailIntro: string;
    cOnFail: string;
    cFailAfterWait: string;
    canaryBackoff: string;
    canaryInitial: string;
    canaryClose: string;
    canaryManualNote: string;
    cMultLead: string;
    pRecoveryMult: string;
    cProbing: string;
    pInterval: string;
    shadowLabel: string;
    shadowFoot: string;
    autoTripping: string;
    stateOn: string;
    statePartly: string;
    stateAllOff: string;
    stateShadow: string;
    stateOff: string;
    stateUnknown: string;
    zeroTitle: string;
    zeroDesc: string;
    zeroConfirm: string;
    defaultsToggle: string;
    defaultsHint: string;
    save: string;
    discard: string;
    saving: string;
    savedToast: string;
    discardedToast: string;
    saveFailed: string;
    loadFailed: string;
    loading: string;
    kEnabled: string;
    kFailureThreshold: string;
    kWindow: string;
    kRate: string;
    kInitial: string;
    kMax: string;
    kMult: string;
    kQuota: string;
    kProbes: string;
    kProbing: string;
    kInterval: string;
    kAffinity: string;
    kDebounce: string;
    kHardBoundary: string;
    kHardBoundaryNote: string;
    /** Read-only classifier reference dialog (ADR-0004 §1) — class → trigger →
     *  default blast radius. Deliberately no disposition copy: block A owns it. */
    clsTitle: string;
    clsBadge: string;
    clsHint: string;
    clsThTrigger: string;
    clsThRadius: string;
    /** Wire term for the "inherit the class default" scope. Identical in every
     *  locale — config says `auto` (like kindAuto / modelAuto), so it is a key
     *  rather than a literal baked into the sentence above. */
    clsAutoScope: string;
    clsTriggerQuota: string;
    clsTriggerAuth: string;
    clsTriggerRate: string;
    clsTriggerClient: string;
    clsTriggerServer: string;
    clsTriggerUnknown: string;
    /** Variant notes; clsHostNote/clsProviderCredentialNote/clsModelScopeNote interpolate a {scope} label. */
    clsHostNote: string;
    clsProviderCredentialNote: string;
    clsModelScopeNote: string;
    clsClientNote: string;
    clsToggle: string;
    /** Escalation: a plain 429 cools the model×credential subject; the
     *  credential is only reached when one key is throttled across distinct
     *  models in the window. Renders as one sentence:
     *  "and escalate → after [3] different models throttled / within [2m]
     *  / cool the credential for [1m]". */
    escalateToggle: string;
    escalateAfter: string;
    escalateModels: string;
    escalateWithin: string;
    escalateCooldown: string;
    escalateTip: string;
  };
  usage: {
    sessionTitle: string;
    modelTitle: string;
    back: string;
    thRequests: string;
    thAvgMs: string;
    thToks: string;
    /** Decode-TPS tooltip: generation-window denominator, streamed turns only. */
    toksTip: string;
    /** Detail-grid column label for time-to-first-token. */
    ttft: string;
    /** TTFT tooltip: user-perceived first-token wait, failed attempts included. */
    ttftTip: string;
    anonymous: string;
    empty: string;
    pageSubtitle: string;
    windowRetentionTip: string;
    autoRefresh: string;
    autoHint: string;
    refresh: string;
    clearFilter: string;
    dimKey: string;
    dimModel: string;
    dimProvider: string;
    dimTier: string;
    dimEffort: string;
    dimWire: string;
    dimClient: string;
    dimEgress: string;
    thDegraded: string;
    degradedTip: string;
    unknown: string;
    egressDirect: string;
    egressProxy: string;
    filterHint: string;
    filteredHint: string;
    filteredCard: string;
    windowTotalCard: string;
    shareOfRequests: string;
    outputHint: string;
    costHint: string;
    scopedTruncated: string;
    rangeToday: string;
    range30d: string;
    rangeShort5h: string;
    rangeShort24h: string;
    rangeShort7d: string;
    rangeShort30d: string;
    hourlyTitle: string;
    dailyTitle: string;
    chartTotalLabel: string;
    chartHourlyAvg: string;
    chartDailyAvg: string;
    chartStackedBy: string;
    chartMetricLabel: string;
    metricTokens: string;
    chartOther: string;
    chartLegendAria: string;
    chartAria: string;
    chartTotalTokens: string;
    chartMoreSeries: string;
    chartFooterHint: string;
    chartClickHint: string;
    chartEmptyRange: string;
    jumpLatestActiveDay: string;
    heatmapTitle: string;
    heatmapDesc: string;
    heatmapAria: string;
    heatmapLess: string;
    heatmapMore: string;
    heatmapTotalTokens: string;
    heatmapDailyPeak: string;
    heatmapActiveDays: string;
    heatmapAvgPerActiveDay: string;
    heatmapTotalRequestsSub: string;
    selectedSlotCard: string;
    showingSlot: string;
    inspectHourly: string;
    useWindowRange: string;
    clearDay: string;
    searchPlaceholder: string;
    exportCsv: string;
    dimensionBarLabel: string;
    heatmapModeCalendar: string;
    heatmapModeMatrix: string;
    matrixDesc: string;
    matrixAria: string;
    matrixEmpty: string;
    matrixActiveItems: string;
    matrixPeakSlot: string;
    matrixHotCells: string;
    detailTabSummary: string;
    detailTabTimeline: string;
    colTimeSlot: string;
    colCacheHitRate: string;
    moreDimensions: string;
  };
  sessions: {
    sessionsTitle: string;
    sessionsDesc: string;
    /** Tooltip for the credential-affinity chip (Decision 7 binding). */
    boundCredentialTip: string;
    copiedSessionId: string;
    copiedPrompt: string;
    /** Tooltip / accessible label of the micro-badge on the session title
     *  line: the conversation's opening user prompt. */
    promptBadgeTip: string;
    /** Toast after copying the client-minted conversation id (alias half). */
    copiedClientRef: string;
    /** Tooltip on the client conversation id under the gateway session id. */
    clientRefTooltip: string;
    /** Chip on a subagent session row naming its parent conversation id. */
    subagentChip: string;
    /** Tooltip: the owning agent id and the full parent session id. */
    subagentChipTip: string;
    copyFailed: string;
    clearAll: string;
    clearConfirmTitle: string;
    clearConfirmDesc: string;
    clearDone: string;
    chronologyMultiSelectHint: string;
    deleteSelected: string;
    deleteSelectedTitle: string;
    deleteSelectedConfirm: string;
    deleteSelectedDone: string;
    deleteSelectedPartial: string;
    deleteSession: string;
    deleteConfirmTitle: string;
    deleteConfirmDesc: string;
    deleteConflict: string;
    deleteDone: string;
    thActions: string;
    refresh: string;
    autoRefresh: string;
    autoRefreshHint: string;
    thTokensIn: string;
    thTokensOut: string;
    /** Sessions table: volume column header (In/Out/Cached/Hit 2×2). */
    thTokens: string;
    /**
     * Sessions table: speed column header — industry TTFT/TPS pair
     * (avg first-token wait over decode rate), streamed turns only.
     */
    thSpeed: string;
    /** Tooltip for thSpeed: what the two stacked figures mean. */
    thSpeedTip: string;
    /** Session-detail summary card: its fold header. */
    summaryTitle: string;
    /** Sessions table: labels inside the merged tokens cell (2×2 stat grid). */
    tokenIn: string;
    tokenOut: string;
    tokenCached: string;
    tokenHit: string;
    /** Percentile qualifier appended to the TTFT value (e.g. "(P95)"); the
     *  metric name itself is the row label, never the percentile. */
    speedP95: string;
    /** Label for the output-speed row (tokens ÷ decode window). */
    speedOutput: string;
    /** Short phase label for the decode-rate figure in the summary card. */
    speedDecode: string;
    /** Label for the stall-ratio figure (share of decode time spent in felt pauses). */
    speedStallRatio: string;
    /** Tooltip for speedStallRatio: what counts as output and as a pause, why a share, and what "—" means. */
    speedStallRatioTip: string;
    /** Tooltip for the TTFT P50 row: percentile definition + sample size. */
    ttftP50Tip: string;
    /** Tooltip for the P95 row: why the tail is the number that matters. */
    ttftP95Tip: string;
    /** Tooltip for the output-speed row: window boundary + OpenRouter caveat. */
    speedOutputTip: string;
    /** Sample-size suffix, e.g. "n = {n} streamed turns". */
    samples: string;
    thTokensCached: string;
    cacheHitRate: string;
    /** Session token cell: label of the FIXED-prefix overhead advisory row. */
    prefixShare: string;
    /** Tooltip of that row: the estimated share, its KB size, the byte/token
     *  caveat, and the CLIENT-side levers (the gateway forwards the prefix
     *  unchanged). */
    prefixShareTip: string;
    /** Aria-label of the trailing advisory mark on the tokens cell/tile: how many
     *  advisories this session triggered. Every definition rides the hover card. */
    advisoryMark: string;
    /** Session row label: how many cache controls (breakpoints or a request-level
     *  key) the served wire dropped (never refused) over the traces that dropped
     *  at least one. */
    cacheDropped: string;
    /** Tooltip of that row: how many requests dropped a control, why a wire drops
     *  it (it caches the same prefix on its own, or has no key-addressed cache),
     *  and that this row is the only place the drop is visible (ADR-0053). */
    cacheDroppedTip: string;
    /** Session row label: non-text tool-result content parts replaced with
     *  `[<kind> omitted]` placeholders by a text-only served tool slot. */
    toolResultDegraded: string;
    /** Tooltip of that row: that the call/result pair survived while the
     *  attachment did not reach the model (ADR-0054 §4). */
    toolResultDegradedTip: string;
    /** Session row/card/summary label: builtin/custom tool definitions the
     *  served portable Chat wire dropped (ADR-0033 amendment). */
    droppedTools: string;
    /** Tooltip: affected request count, dropped definition count, and that
     *  function tools survived while the response still succeeded. */
    droppedToolsTip: string;
    /** Per-request detail tooltip: same fact for one trace; names follow. */
    droppedToolsTraceTip: string;
    /** Session row/card label: signed reasoning / tool-call metadata the
     *  chat surface stripped on the output direction (ADR-0033 amendment). */
    signatureStripped: string;
    /** Tooltip: affected request count and that the answer survived while
     *  the unreplayable signature did not. */
    signatureStrippedTip: string;
    nativeChain: string;
    nativeChainTip: string;
    nativeChainReasons: string;
    nativeChainTraceTip: string;
    nativeChainCommitted: string;
    nativeChainCleanup: string;
    /** Gateway compression stage label and counts (RTK, headroom, caveman). */
    compression: string;
    /** Tooltip: per-stage run counts, savings and fail-open headroom skips. */
    compressionTip: string;
    /** Tooltip suffix listing headroom skip reasons with counts. */
    compressionSkippedReasons: string;
    /** Per-request tooltip: RTK byte reduction and rewrite kinds. */
    compressionRtk: string;
    /** Per-request tooltip: headroom token reduction. */
    compressionHeadroom: string;
    /** Per-request tooltip: headroom replayed the cached session prefix. */
    compressionHeadroomReplayed: string;
    /** Per-request tooltip: headroom skipped with a reason. */
    compressionSkipped: string;
    /** Per-request tooltip: caveman prompt level injected. */
    compressionCaveman: string;
    /** Session row/card action: context breakdown dialog (structural sections of the latest stored request). */
    openContext: string;
    /** Dialog title of the context breakdown. */
    contextTitle: string;
    /** Hover tip on `model · #turnIndex`: which conversation turn the shown request belongs to. */
    contextTurnTip: string;
    /** Hover tip when the request carries no user prompt (turnIndex is null). */
    contextTurnNoneTip: string;
    /** Headline: provider-reported prompt tokens against the served model's window. */
    contextUsedOf: string;
    /** Headline when the model declares no context window: usage only. */
    contextUsedOnly: string;
    /** Headline when no provider usage was recorded for the request. */
    contextNoUsage: string;
    /** Remaining tokens before the declared window is full. */
    contextFree: string;
    /** Breakdown row label: system prompt (instructions + system messages). */
    contextCategorySystem: string;
    /** Breakdown row label: user and developer messages. */
    contextCategoryUserMessages: string;
    /** Breakdown row label: assistant messages. */
    contextCategoryAssistantMessages: string;
    /** Breakdown row label: reasoning / thinking items. */
    contextCategoryThinking: string;
    /** Breakdown row label: tool call items. */
    contextCategoryToolCalls: string;
    /** Breakdown row label: tool result items. */
    contextCategoryToolResults: string;
    /** Breakdown row label: tool definitions. */
    contextCategoryTools: string;
    /** Breakdown row label: other canonical items (compaction, references). */
    contextCategoryOther: string;
    /** Tool-result child label when the result names no observed tool call. */
    contextToolUnknown: string;
    /** Tool-definition child label: function tools. */
    contextToolTypeFunction: string;
    /** Tool-definition child label: custom tools. */
    contextToolTypeCustom: string;
    /** Tool-definition child label: built-in tools. */
    contextToolTypeBuiltin: string;
    /** Tool-definition child label: extension tools. */
    contextToolTypeExtension: string;
    /** Footnote: total estimated section size. */
    contextEstimatedTotal: string;
    /** Footnote: how section estimates are derived. */
    contextEstimatedNote: string;
    /** Footnote: the request was compressed by the gateway, so usage and sections differ in basis. */
    contextCompressedNotice: string;
    /** Footnote: media parts excluded from the text estimate. */
    contextMediaNote: string;
    /** Dialog state: the session has no snapshot transcript. */
    contextNoTranscript: string;
    /** Dialog state: loading context breakdown failed. */
    contextLoadFailed: string;
    /** Table column: structural section name. */
    contextColSection: string;
    /** Table column: estimated tokens for the section. */
    contextColTokens: string;
    /** Table column: share of the estimated prompt total. */
    contextColShare: string;
    /** Table column: share of the served model's context window. */
    contextColWindow: string;
    /** Stat tile label: client context compactions observed in the session. */
    contextCompactions: string;
    /** Stat tile tooltip: what the compaction count means. */
    contextCompactionsTip: string;
    /** Stat tile label: gateway compression stages applied across the session. */
    contextCompressions: string;
    /** Stat tile tooltip: what the gateway compression count means. */
    contextCompressionsTip: string;
    /** Stat tile detail: per-stage hit counts. */
    contextCompressionStages: string;
    thTokensTotal: string;
    tokensTotalTip: string;
    thCost: string;
    /** Cost cell/column qualifier when only a subset of turns had a published price. */
    costPriced: string;
    costUnknownTip: string;
    requestsTitle: string;
    /** Session-detail summary label: the per-model cost split (multi-model only). */
    thCostByModel: string;
    /** One model's request count in the cost split, e.g. "12 requests". */
    modelReqCount: string;
    /** One model's unpriced request count in the cost split. */
    modelUnpriced: string;
    /** Request-detail filter chip that clears the model filter. */
    allModels: string;
    requestsSortAsc: string;
    requestsSortDesc: string;
    /** Parent-band label for the `turnIndex: null` bucket — requests that
     *  carried no user prompt (one-shot helper calls, ADR-0024). */
    noTurnGroup: string;
    /** Expand/collapse every turn band of the request-detail tree at once. */
    expandAllTurns: string;
    collapseAllTurns: string;
    /** View-mode toggle for the request-detail list — each string names the
     *  shape a click switches TO (tree bands vs one flat grid). */
    viewTree: string;
    viewFlat: string;
    /** Message-level view (ADR-0039): the transcript, not the request list. */
    messagesTitle: string;
    messagesBranched: string;
    msgViewList: string;
    msgViewTree: string;
    openMessages: string;
    messagesDialogTitle: string;
    messagesNoTranscript: string;
    messagesNoTranscriptHint: string;
    messagesLoadFailed: string;
    messagesOpenSnapshotSettings: string;
    msgUser: string;
    msgAssistant: string;
    msgToolCall: string;
    msgToolResult: string;
    msgThinking: string;
    msgSystem: string;
    msgImage: string;
    msgOther: string;
    msgInterruptedCount: string;
    msgRevertedCount: string;
    handoffTitle: string;
    handoffStatMessages: string;
    handoffStatMedia: string;
    handoffDirPlaceholder: string;
    handoffHint: string;
    handoffRunFork: string;
    handoffRunCompact: string;
    handoffRunTrim: string;
    handoffMigrate: string;
    handoffModeMenuTip: string;
    handoffRunning: string;
    handoffDone: string;
    handoffLocation: string;
    handoffSkippedMedia: string;
    handoffBlockedIncomplete: string;
    handoffPickProjectFirst: string;
    handoffExport: string;
    handoffExportHint: string;
    handoffExported: string;
    handoffModeForkHint: string;
    handoffModeCompactHint: string;
    handoffModeTrimHint: string;
    handoffModelPlaceholder: string;
    handoffModelPanelHintMigrate: string;
    handoffModelPanelHintExport: string;
    handoffTrimmed: string;
    handoffSummarized: string;
    handoffSummarizing: string;
    detailTitle: string;
    viewDetail: string;
    viewUsage: string;
    colStart: string;
    colEnd: string;
    colModel: string;
    /** Detail-grid thinking-level column: header + cell tooltip. */
    colThink: string;
    colPrompt: string;
    /** Transport-map column header + its tooltip: client shape → the shape the
     *  provider path actually ran on (`JSON→SSE`, `SSE→SSE`, em dash = unknown). */
    colStream: string;
    colStreamTip: string;
    /** Protocol-map column header (inbound surface → outbound wireKind). */
    colProtocol: string;
    /** Outbound-egress column header (direct / proxy / unknown). */
    colEgress: string;
    /** Egress column tooltip: the three glyphs (see `egress.*`). */
    colEgressTip: string;
    promptFallbackTip: string;
    /** Stream-tag tooltip (inbound / client side): SSE vs buffered JSON. */
    inboundStreamTip: string;
    /** Stream-tag tooltip (outbound / provider side): SSE vs buffered call. */
    outboundStreamTip: string;
    /** Protocol-map tooltip (inbound surface → outbound wireKind). */
    protocolTip: string;
    /**
     * Model cell: members the pool stood down BEFORE dialing, because the
     * request could not be encoded on their outbound wire (ADR-0033
     * amendment). Absent from the trace when every member was dialable.
     */
    structuralSkipTip: string;
    /** Summary-card row: first request's protocol + transport map. */
    firstRequestTip: string;
    firstRequestLabel: string;
    protocolMixed: string;
    protocolMixedTip: string;
    /** Ask-provenance attribution (ADR-0012): "source: X" tooltip line, the
     *  five author names, and the prefix marking a gateway-decided level. */
    thinkSource: string;
    thinkSrcClient: string;
    thinkSrcJudge: string;
    thinkSrcEntry: string;
    thinkSrcDirective: string;
    thinkSrcDefault: string;
    thinkAutoMark: string;
    thinkAutoTip: string;
    thinkClientTip: string;
    /** Tier-cell tooltip suffix: the latest turn's effort as a sample line
     *  ("last turn: X"), never worded as a session-level lock. */
    thinkLast: string;
    colIn: string;
    colOut: string;
    colCached: string;
    colCost: string;
    colMs: string;
    thSession: string;
    thApps: string;
    /** Session-table client badge tooltip — carries the raw User-Agent. */
    clientTip: string;
    /** Client-family selector: the "all clients" entry. */
    clientAll: string;
    /** Client-family selector: the fallback family for unrecognized User-Agents. */
    clientOther: string;
    /** Sessions filter: tier dropdown "all" entry + exact tier selector. */
    tierAll: string;
    daysAll: string;
    daysToday: string;
    days7: string;
    days30: string;
    daysAllTip: string;
    daysTodayTip: string;
    days7Tip: string;
    days30Tip: string;
    /** Session model field label: the last model that actually served the session (execution view — no pin semantics). */
    thCurrent: string;
    thTier: string;
    tierNameLite: string;
    tierNamePlus: string;
    tierNamePro: string;
    tierNameUltra: string;
    entryModeCombo: string;
    entryModeComboHint: string;
    /** Manual vs automatic routing badge in the sessions list and switch dialog. */
    decisionModeManual: string;
    decisionModeAuto: string;
    decisionModeMixed: string;
    decisionModeManualHint: string;
    decisionModeAutoHint: string;
    decisionModeMixedHint: string;
    thSwitches: string;
    thTurns: string;
    /** Tooltip: turns = distinct user prompts; tool-loop requests excluded */
    thTurnsTip: string;
    thRequests: string;
    thActive: string;
    jumpToCapture: string;
    switchTitle: string;
    switchHint: string;
    switchFirst: string;
    switchRatchet: string;
    switchReset: string;
    switchFallback: string;
    switchPlain: string;
    switchEmpty: string;
    switchLoadFailed: string;
    switchProviderTip: string;
    /** Legend beside the shared provider chip: rows below omit that prefix. */
    switchPrefixLegend: string;
    filterPlaceholder: string;
    /** Body-layout toggle: the sessions table vs one card per session. */
    viewModeLabel: string;
    viewModeList: string;
    viewModeCards: string;
    apiKeyAll: string;
    hideInternal: string;
    hideInternalTip: string;
    /** Toggle: hide genuine single-exchange conversations. */
    hideOneShot: string;
    hideOneShotTip: string;
    /** Toggle: list root conversations only, folding subagent branches. */
    hideSubagents: string;
    hideSubagentsTip: string;
    /** Toggle: keep only sessions that own at least one subagent branch. */
    hasChildren: string;
    hasChildrenTip: string;
    /** Branch caret labels on a parent row with subagent children. */
    branchExpand: string;
    branchCollapse: string;
    /** Chronology rail (left sidebar): title shown at the rail's head. */
    chronologyTitle: string;
    /** Chronology rail: expand the collapsed rail back to its full width. */
    chronologyExpand: string;
    /** Chronology rail: collapse the rail to a thin bar. */
    chronologyCollapse: string;
    /** Chronology rail: empty-state when no sessions match the current filters. */
    chronologyEmpty: string;
    /** Chronology rail: bucket label for sessions active today. */
    chronologyToday: string;
    /** Chronology rail: bucket label for sessions active yesterday. */
    chronologyYesterday: string;
    /** Chronology rail: per-bucket count template ({count} sessions). */
    chronologyCount: string;
    /** Chronology rail: button to reveal the next batch of nodes. Progressive
     *  rendering keeps the DOM light; the full set is still fetched so the
     *  index→page locate math stays exact. */
    chronologyLoadMore: string;
    /** Chronology rail: shown when every node in the filtered set is rendered. */
    chronologyReachedBottom: string;
    /** Table empty state while {@link hideSubagents} hides every visible root. */
    emptySubagentsHidden: string;
    /** Table empty state while {@link hideOneShot} hides every visible row. */
    emptyOneShotHidden: string;
    /** Table empty state while {@link hasChildren} filters out every row. */
    emptyWithChildren: string;
    /** Who minted the session id — see SessionIdSource (backend session-row.ts). */
    idSourceGateway: string;
    idSourceClient: string;
    /** Tooltips: gateway = cold start / content anchor; client = explicit
     *  session header, embedded user id or request.user adopted verbatim. */
    idSourceGatewayTip: string;
    idSourceClientTip: string;
    /** Row badge on an internal session, shown only while the filter is off. */
    internalBadge: string;
    /** Badge tooltip — the reserved `ocr-internal:` prefix explains the classification. */
    internalBadgeTip: string;
    filterEmpty: string;
    emptySessions: string;
  };
  /** Operator-facing wording for the gateway's machine-readable routing reasons. */
  routing: {
    reason: {
      forced: string;
      default: string;
      entryHit: string;
      directiveTierUp: string;
      directiveTierDown: string;
      directiveTierSet: string;
      directiveEffortUp: string;
      directiveEffortDown: string;
      directiveEffortSet: string;
      judgeSystemOne: string;
      judgeSystemOneUncalibrated: string;
      explicitModel: string;
      decisionModel: string;
      sessionEscalated: string;
      sessionRatchet: string;
      sessionRatchetReset: string;
      sessionPreserved: string;
      sessionContinuation: string;
      sessionSticky: string;
      combo: string;
      cachedPrefix: string;
      repinSuffix: string;
      repinConfig: string;
      repinHealth: string;
      repinCapability: string;
    };
  };
  logs: {
    title: string;
    refresh: string;
    levelAll: string;
    tailLines: string;
    searchPlaceholder: string;
    autoScroll: string;
    empty: string;
    noFile: string;
    clear: string;
    clearConfirmTitle: string;
    clearConfirmDesc: string;
    clearDone: string;
    clearNothing: string;
    clearFailed: string;
    clearWarning: string;
  };
  /** Rate-limit observability page: triggered-cap event ledger + live windows. */
  rateLimitPage: {
    eventsTitle: string;
    windowsTitle: string;
    shownOf: string;
    autoRefresh: string;
    autoHint: string;
    refresh: string;
    clear: string;
    clearConfirmTitle: string;
    clearConfirmDesc: string;
    clearDone: string;
    clearFailed: string;
    timeAll: string;
    time5m: string;
    time1h: string;
    time24h: string;
    time7d: string;
    dirAll: string;
    inbound: string;
    outbound: string;
    kindAll: string;
    kindDenied: string;
    kindGrace: string;
    kindSkipped: string;
    kindForced: string;
    kindShaped: string;
    searchPlaceholder: string;
    ledgerHint: string;
    eventsEmpty: string;
    filterEmpty: string;
    windowsEmpty: string;
    windowsFilterEmpty: string;
    winRuleAll: string;
    winStateAll: string;
    winStateAtCap: string;
    winStateNear: string;
    winStateIdle: string;
    atCap: string;
    colTime: string;
    colDirection: string;
    colKind: string;
    colSubject: string;
    colRule: string;
    colRetry: string;
    colDetail: string;
    colUsed: string;
    colFill: string;
    colNote: string;
    /** Live-windows Note column: inbound API-key cap (429 on excess). */
    windowNoteInbound: string;
    /** Live-windows Note column: outbound credentials-overlay cap. */
    windowNoteOutbound: string;
    /** Live-windows Note column: credential × model subject cap. */
    windowNoteModel: string;
    /** Live-windows Note column: cooldown-only subject row (no window math). */
    windowNoteCooldown: string;
    fmtKey: string;
    /** `{n}` is a localized duration label (duration.* — "12s" / "12 秒"), not raw ms. */
    noteGraceExhausted: string;
    noteGraceWait: string;
    noteKeepBound: string;
    noteLastCandidate: string;
    noteSpread: string;
    noteFailover: string;
    resetWindow: string;
    resetConfirmTitle: string;
    resetConfirmDesc: string;
    resetDone: string;
    resetFailed: string;
    resetFiltered: string;
    resetFilteredConfirmTitle: string;
    resetFilteredConfirmDesc: string;
    resetFilteredDone: string;
    resetFilteredPartial: string;
    deleteRule: string;
    deleteRuleConfirmTitle: string;
    deleteRuleConfirmDesc: string;
    deleteRuleDone: string;
    deleteRuleFailed: string;
    upstreamThrottleCooldown: string;
    throttleBadge: string;
    /** Rule dimension words — the countable ids ("requests" / "tokens" /
     *  "costUsd") the backend echoes in rule labels ("1m/requests"). */
    countableRequests: string;
    countableTokens: string;
    countableCost: string;
    /** Rule label shape: the localized window duration and dimension word. */
    ruleShape: string;
  };
  /** Model-call failure observability page: per model × credential aggregation
   *  strip + the failure_events ledger (serving + decision emitters). */
  failuresPage: {
    detailBreakerVerdict: string;
    detailBreakerWhy: string;
    tripBasisClassifier: string;
    tripBasisRule: string;
    tripBasisEscalation: string;
    overviewTab: string;
    eventsTitle: string;
    byModelCredentialTitle: string;
    shownOf: string;
    autoRefresh: string;
    autoHint: string;
    refresh: string;
    clear: string;
    clearConfirmTitle: string;
    clearConfirmDesc: string;
    clearDone: string;
    clearFailed: string;
    timeAll: string;
    time5m: string;
    time1h: string;
    time24h: string;
    time7d: string;
    roleAll: string;
    roleServing: string;
    roleJudge: string;
    roleProbe: string;
    classAll: string;
    classQuota: string;
    classAuth: string;
    classRate: string;
    classService: string;
    classClient: string;
    classManual: string;
    classTimeout: string;
    classUnknown: string;
    searchPlaceholder: string;
    ledgerHint: string;
    eventsEmpty: string;
    filterEmpty: string;
    colTime: string;
    colRole: string;
    colModel: string;
    colCredential: string;
    detailClose: string;
    detailOpen: string;
    detailTitle: string;
    detailCopyJson: string;
    detailCopied: string;
    detailCopyFailed: string;
    detailDelete: string;
    detailOccurrences: string;
    detailProvider: string;
    detailFirstSeen: string;
    detailLastSeen: string;
    colActions: string;
    colClass: string;
    colStatus: string;
    colMessage: string;
    colSession: string;
    credentialUnattributed: string;
    cardTotal: string;
    cardLastSeen: string;
    copyMessage: string;
    messageCopied: string;
    messageCopyFailed: string;
    removeRow: string;
    removeFailed: string;
  };
  quotaPage: {
    openCodeNoDebits: string;
    openCodeDebits: string;
    openCodePaymentFailure: string;
    openCodeBalanceLink: string;
    pageTitle: string;
    pageSubtitle: string;
    disabledBanner: string;
    refreshNow: string;
    autoRefresh: string;
    autoRefreshHint: string;
    /** Tooltip/aria of the per-card refresh: sync THIS credential only.
     *
     *  WORDING: user-facing text says SYNC (never "probe"). "Probe" is this
     *  console's health-check vocabulary (breaker half-open probes, model test,
     *  node latency), and the backend mechanism name `QuotaProber` stays
     *  internal — the UI must not spend the same word on two different things. */
    refreshCredential: string;
    /** Toast after a manual refresh finished: `{n}` credentials synced inside the
     *  request, the re-read snapshot already carries their fresh numbers. */
    refreshDone: string;
    /** Toast when the request budget ran out: `{n}` synced now, `{pending}`
     *  left due for the regular scheduler tick. */
    refreshPartial: string;
    /** Toast when a provider's 429 gate stopped the cycle (never hammer). */
    refreshRateLimited: string;
    /** Toast when another cycle (tick or a second refresh) held the slot past
     *  the request budget — nothing was synced this time. */
    refreshBusy: string;
    /** Toast when this scope was already refreshed inside the cooldown window:
     *  nothing was synced and the snapshot is shown instead. `sec` = seconds
     *  until the scope may sync again. */
    refreshCooldown: string;
    /** Toast when the refresh call itself failed (sync disabled, network). */
    refreshUnavailable: string;
    searchPlaceholder: string;
    credentialsEmpty: string;
    /** Credential identity for a provider that logs in through the machine CLI, not an OCR key. */
    cliLogin: string;
    /** Status segmented control next to the search: healthy (default —
     *  hides sync-failed credentials), failed only, or everything. */
    filterOk: string;
    filterFailed: string;
    filterAll: string;
    /** Summary strip chips: covered-credential count, nearly-drained window
     *  count, and the earliest upcoming window reset. (Failed-sync credentials are counted
     *  on the status segment's filterFailed, not repeated here.) */
    sumCredentials: string;
    sumLow: string;
    sumNextReset: string;
    /** Badge words. `probed` is the backend badge STATE name; the wording is
     *  "synced" (see `refreshCredential`). */
    stateProbed: string;
    stateDeclared: string;
    stateUnverified: string;
    stateStale: string;
    /** State word for a covered credential whose last attempt has a recorded
     *  verdict (never "unverified" — that word means "not tried yet"). */
    stateFailed: string;
    /** A covered credential with no numbers and no failure record. */
    neverProbed: string;
    /** Sync-failure reason words (closed backend vocabulary). */
    failAuth: string;
    failStatus: string;
    failShape: string;
    failNetwork: string;
    failTimeout: string;
    failHttp: string;
    /** Failure VERDICT words — the closed backend `QuotaFailureVerdict`
     *  vocabulary, assigned server-side from structured signals (HTTP status,
     *  envelope codes, declaration `refusalIf`), never from upstream prose.
     *  These are what a user acts on; the `fail*` words above only name the
     *  transport shape and are the fallback for pre-verdict records. */
    verdictCredential: string;
    verdictNoPlan: string;
    verdictGone: string;
    verdictRateLimited: string;
    verdictUpstream: string;
    verdictUnreadable: string;
    /** Prefix for the upstream's own sentence, quoted verbatim as evidence. */
    upstreamSaid: string;
    /** Qualifies meters that are the last good read while the sync fails. */
    staleNumbers: string;
    /** Absolute usage caption (`used / total`), labeled so the counts are not
     *  read against the remaining-percent headline as an inverted ratio. */
    usedOf: string;
    /** Window value: absolute used/total plus the remaining percent, labeled. */
    windowUsedOf: string;
    /** Window value when only a percent is known. */
    windowPctLeft: string;
    windowNoCap: string;
    /** Display-only unit names for a window's upstream currency token. */
    unitCredits: string;
    unitUsd: string;
    unitCny: string;
    windowResets: string;
    /** Quota-peek countdown (no leading separator — it stands alone). */
    peekResets: string;
    windowExpired: string;
    agoLine: string;
    wn: {
      weekly: string;
      monthly: string;
      rolling: string;
      credits: string;
      /** WorkBuddy CreditGroup kinds (summary face). */
      planBase: string;
      planBonus: string;
      addonCredits: string;
      benefitCredits: string;
      /** Org/team credit package (Qoder Teams: `orgResourcePackage`) — the
       *  second pool behind the account's own quota. */
      orgPool: string;
      balance: string;
      /** `{period}` is a duration.* span (e.g. "5h" / "5 小时"), so the fixed
       *  windows map their length through the locale unit table, never a
       *  hardcoded "5h"/"7d". */
      sessionHours: string;
      session5h: string;
      weekly7d: string;
      limit: string;
      modelSession: string;
      modelWeekly: string;
    };
    lastProbeTitle: string;
    lastProbeBtn: string;
    lastProbeEmpty: string;
    lastProbeNetwork: string;
    lastProbeCopy: string;
    lastProbeCopied: string;
    lastProbeCopyFailed: string;
  };
  routeEntries: {
    pageTitle: string;
    pageSubtitle: string;
    searchPlaceholder: string;
    clearSearch: string;
    clearAll: string;
    clearConfirmTitle: string;
    clearConfirmDesc: string;
    clearDone: string;
    clearFailed: string;
    sortBy: string;
    refresh: string;
    colPrompt: string;
    colTier: string;
    colEffort: string;
    colSource: string;
    colHits: string;
    colSessions: string;
    colUpdated: string;
    source_human: string;
    source_judge_confident: string;
    effortDefault: string;
    noSnippet: string;
    copyPrompt: string;
    copyPromptOk: string;
    copyPromptFailed: string;
    /** Enum glosses for the tier/effort editors: the wire identifier stays the
     *  label's anchor (`lite · <zh gloss>` — see zh-CN.ts); a locale whose
     *  readers need no gloss (English — the identifiers ARE English) keeps
     *  the empty string. */
    glossTierLite: string;
    glossTierPlus: string;
    glossTierPro: string;
    glossTierUltra: string;
    glossEffortNone: string;
    glossEffortMinimal: string;
    glossEffortLow: string;
    glossEffortMedium: string;
    glossEffortHigh: string;
    glossEffortXhigh: string;
    glossEffortMax: string;
    empty: string;
    loading: string;
    loadFailed: string;
    savedOk: string;
    saveFailed: string;
    deleteOk: string;
    deleteFailed: string;
    delete: string;
    gateDisabled: string;
    directiveNote: string;
    /** Install context above the table: the CONFIGURED work mode plus the fact
     *  that a learned row is scoped to the variant it was learned under
     *  (switching modes stops serving other variants' rows) while a human row
     *  answers every variant. `{profile}` is a localized mode label. */
    workProfileNote: string;
    /** Per-row scope of a learned row: `{variant}` is the localized criteria
     *  variant the row belongs to (it hits only while a request resolves to it). */
    criteriaScopedTo: string;
    /** Per-row scope of a human row: applies to every criteria variant. */
    criteriaHumanScope: string;
    /** Hover text: a learned row's variant scope; editing turns it human. */
    criteriaScopeHint: string;
  };
  captures: {
    title: string;
    loadFailed: string;
    refresh: string;
    dir: string;
    retention: string;
    days: string;
    totalSize: string;
    disabledHint: string;
    on: string;
    off: string;
    hotHint: string;
    enableConfirm: string;
    toggleSaved: string;
    emptyDates: string;
    sessionsUnit: string;
    deleteDate: string;
    deleteConfirm: string;
    deleted: string;
    deleteSession: string;
    deleteSessionConfirm: string;
    sessionDeleted: string;
    emptySessions: string;
    pickSession: string;
    detailTitle: string;
    refreshRequestsHint: string;
    /** Detail-pane auto-refresh toggle label + title hint. */
    autoRefresh: string;
    autoRefreshHint: string;
    /** Detail header: user-prompt round count and client-request count are
     *  separate axes and must never share a label. */
    turnsUnit: string;
    requestsUnit: string;
    /** Prompt-round navigator: "all rounds" option + labels. */
    turnAll: string;
    turnNoPrompt: string;
    turnRequests: string;
    /** Header tally tooltip: page requests vs the archive-wide exact count. */
    requestsCountHint: string;
    /** Header tally tooltip: user-prompt rounds over the whole archive. */
    turnsCountHint: string;
    /** Row tooltips explaining the two independent numbering axes. */
    turnSeqHint: string;
    requestSeqHint: string;
    /** Timeline header summary: total gateway latency over the displayed turns. */
    totalTime: string;
    totalTimeHint: string;
    emptyRecords: string;
    /** Cross-midnight stitching: session continues across N date archives. */
    spansDays: string;
    /** Badge on a shard that is NOT the conversation's opening day. */
    continuedFrom: string;
    /** Header hint when the timeline was merged from N date archives. */
    stitchedHint: string;
    stitchedFiles: string;
    statusOk: string;
    statusError: string;
    truncatedBadge: string;
    fileTruncatedHint: string;
    tabReqIn: string;
    tabReqOut: string;
    tabResp: string;
    tabEmpty: string;
    /** Tooltip of the caller correlation id chip in the capture drawer (ADR-0021). */
    clientRequestId: string;
    inboundModel: string;
    outboundModel: string;
    tabClientRequest: string;
    tabClientResponse: string;
    tabUpstreamRequest: string;
    tabUpstreamResponse: string;
    tabDecisionRequest: string;
    tabDecisionResponse: string;
    decisionBadge: string;
    decisionHint: string;
    /** Inbound-protocol badge (every recognized surface; legacy = unbadged). */
    protocolChat: string;
    protocolAnthropic: string;
    protocolResponses: string;
    protocolGemini: string;
    protocolDecision: string;
    protocolTip: string;
    clientLatency: string;
    upstreamLatency: string;
    /** Tooltip for the capture chips' TTFT + tok/s segments (decode-TPS basis). */
    timingTip: string;
    copy: string;
    copied: string;
    formatJson: string;
    showRaw: string;
    /** Toggle label: merge streamed chunks into the non-stream response body. */
    merge: string;
    /** Tooltip for the merge toggle (target shape + merged fields). */
    mergeHint: string;
    /** Toggle label: parse the body and render the final text. */
    parseRender: string;
    /** Tooltip for the parse-and-render toggle (the rendered sections). */
    parseRenderHint: string;
    viaProxy: string;
    replay: string;
    replaying: string;
    replayFailed: string;
    replayHint: string;
    replayCopyCurlPosix: string;
    replayTiming: string;
    replayElapsed: string;
    replayResult: string;
    replayRespHeaders: string;
    replayRespBody: string;
    exportTitle: string;
    exported: string;
    exportOptionsTitle: string;
    exportOptionsHint: string;
    exportBtn: string;
    lastOkTitle: string;
    lastErrorTitle: string;
    lastUnknownTitle: string;
    searchPlaceholder: string;
    apiKeyAll: string;
    apiKeyTooltip: string;
    noMatchSessions: string;
    sessionNotFound: string;
    /** Conversation replay (chat lens) keys. */
    viewTimeline: string;
    viewChat: string;
    chatFullscreen: string;
    chatExitFullscreen: string;
    turnFocus: string;
    expand: string;
    collapse: string;
    msgSystem: string;
    injectedContext: string;
    backToTop: string;
    scrollToBottom: string;
    injectedSegments: string;
    expandSectionsBtn: string;
    expandSectionsHint: string;
    selectAll: string;
    clearAll: string;
    msgUser: string;
    msgAssistant: string;
    msgTool: string;
    msgThinking: string;
    toolCallLabel: string;
    requestRawBtn: string;
    chatEmpty: string;
    requestLoading: string;
    requestOutOfRange: string;
    loadingMoreTurns: string;
    turnMidOpenNote: string;
    turnStepsUnit: string;
    turnOrdinal: string;
    turnTailLabel: string;
    view: string;
    answerSection: string;
    turnUnconvergedNote: string;
    resultsMissingShort: string;
    resultsMissingNote: string;
    divergedNote: string;
    reqTruncatedNote: string;
    reqUnparsedNote: string;
    outputUnparsedNote: string;
    nothingNote: string;
    /** Scrubbed [MEDIA …] placeholder rendering. */
    mediaOmitted: string;
    mediaStoreOff: string;
    mediaDateMissing: string;
    mediaOpenHint: string;
    mediaChip: string;
    exportIncludeImages: string;
  };
  projects: {
    title: string;
    subtitle: string;
    add: string;
    name: string;
    namePlaceholder: string;
    path: string;
    pathPlaceholder: string;
    pathHelp: string;
    active: string;
    setActive: string;
    delete: string;
    deleteConfirm: string;
    empty: string;
    save: string;
    validating: string;
    created: string;
    deleted: string;
    switchSuccess: string;
  };
  worktrees: {
    manage: string;
    title: string;
    subtitle: string;
    main: string;
    selectPlaceholder: string;
    noGit: string;
    noLinked: string;
    create: string;
    existingBranch: string;
    newBranch: string;
    branch: string;
    current: string;
    baseBranch: string;
    branchName: string;
    branchPlaceholder: string;
    branchNamePlaceholder: string;
    path: string;
    pathHelp: string;
    created: string;
    remove: string;
    removeConfirm: string;
    forceRemoveConfirm: string;
    removed: string;
    lock: string;
    unlock: string;
    locked: string;
    prunable: string;
    detached: string;
    prune: string;
    pruned: string;
  };
  harness: {
    subtitle: string;
    installedSkills: string;
    installedMcp: string;
    installedPlugins: string;
    filterAll: string;
    filterIssues: string;
    foreignHint: string;
    removeNoteTrash: string;
    removeNoteConfig: string;
    removeNoteDecl: string;
    removeNoteCli: string;
    removeNotePluginCli: string;
    installedBadge: string;
    targetInstalled: string;
    targetTakenHint: string;
    local: string;
    localHint: string;
    translate: string;
    translated: string;
    mtBadge: string;
    origBadge: string;
    showOriginal: string;
    translateFailed: string;
    translateAll: string;
    translateAllConfirm: string;
    translateAllDone: string;
    translateAllPartial: string;
    allHosts: string;
    hideShared: string;
    marketSkills: string;
    marketMcp: string;
    marketPlugins: string;
    name: string;
    repository: string;
    stars: string;
    starsFetch: string;
    starsFetchHint: string;
    starsMissing: string;
    starsFailed: string;
    starsHint: string;
    detailOpen: string;
    detailLoading: string;
    detailCatalog: string;
    detailNoReadme: string;
    detailOpenExternal: string;
    registryCounts: string;
    starsRegistryHint: string;
    detailTranslate: string;
    detailRetranslate: string;
    detailTranslating: string;
    detailTranslatingProgress: string;
    detailExpand: string;
    detailCollapse: string;
    marketSearch: string;
    marketSortName: string;
    marketSortRelevance: string;
    marketSortStars: string;
    marketSortUpdated: string;
    marketSortDownloads: string;
    marketSortRecent: string;
    marketSortAllTime: string;
    marketSortTrending: string;
    marketSortHot: string;
    marketSortCatalog: string;
    marketSortLabel: string;
    marketRefresh: string;
    marketRefreshHint: string;
    installScope: string;
    installProfile: string;
    profileWillInitialize: string;
    profileInstalled: string;
    profileCustom: string;
    profileCustomPlaceholder: string;
    profileCustomInvalid: string;
    scopeGlobal: string;
    scopeProject: string;
    scopeGlobalHint: string;
    scopeProjectHint: string;
    targetProject: string;
    selectProjectPlaceholder: string;
    noProjectsAvailable: string;
    viewGlobal: string;
    viewProject: string;
    scopeKindSkill: string;
    scopeKindMcp: string;
    scopeKindPlugin: string;
    switchProject: string;
    manageProjects: string;
    install: string;
    installing: string;
    installTitle: string;
    installHost: string;
    installDone: string;
    installPartial: string;
    installFailed: string;
    installLog: string;
    installLogWaiting: string;
    multiSkillsTitle: string;
    multiSkillsHint: string;
    multiSkillsPick: string;
    empty: string;
    scan: string;
    searchPlaceholder: string;
    description: string;
    noMatch: string;
    scanning: string;
    list: string;
    card: string;
    host: string;
    state: string;
    stateClean: string;
    stateDirty: string;
    pluginDisabled: string;
    stateMissing: string;
    stateForeign: string;
    stateShadowed: string;
    stateIssue: string;
    mcpRuntimeConnected: string;
    mcpRuntimePending: string;
    mcpRuntimeDisabled: string;
    mcpRuntimeNeedsAuth: string;
    mcpRuntimeFailed: string;
    mcpRuntimeProbing: string;
    remove: string;
    selectedCount: string;
    removeSelected: string;
    removeTitle: string;
    removeDesc: string;
    removeDirtyTitle: string;
    removeDirtyDesc: string;
    removeDone: string;
    removeFailed: string;
    railTitle: string;
    skillsNoHarness: string;
    mcpNoHarness: string;
    mcpAdd: string;
    mcpAddTitle: string;
    mcpAddSubtitle: string;
    mcpInstallTitle: string;
    mcpName: string;
    mcpNameInvalid: string;
    mcpTransport: string;
    mcpTransportStdio: string;
    mcpTransportRemote: string;
    mcpEditMode: string;
    mcpEditModeHint: string;
    mcpModeAdvanced: string;
    mcpModeCustom: string;
    mcpRunner: string;
    mcpPackage: string;
    mcpPackageHint: string;
    mcpPackageInvalid: string;
    mcpCommandHint: string;
    mcpCommand: string;
    mcpArgs: string;
    mcpArgsHint: string;
    mcpArgsEdit: string;
    mcpArgsEditorTitle: string;
    mcpArgsEditorHint: string;
    mcpArgFlag: string;
    mcpArgAdd: string;
    mcpParamCandidate: string;
    mcpClearCandidates: string;
    mcpParamOptionalTag: string;
    mcpParamUse: string;
    mcpParamUseHint: string;
    mcpParamRequiredHint: string;
    mcpArgsEditorApply: string;
    mcpUrl: string;
    mcpUrlInvalid: string;
    mcpHeaders: string;
    mcpHeadersHint: string;
    mcpHeaderName: string;
    mcpHeaderValue: string;
    mcpHeaderValueSet: string;
    mcpHeaderAdd: string;
    mcpHeadersEmpty: string;
    mcpDetect: string;
    mcpDetectHint: string;
    mcpDetectDerivedHint: string;
    mcpDetectPlaceholder: string;
    mcpDetectAction: string;
    mcpDetecting: string;
    mcpDetectEmpty: string;
    mcpDetectFailed: string;
    mcpDetectUnsupported: string;
    mcpDetectPick: string;
    mcpProbeEmpty: string;
    mcpProbeFailed: string;
    mcpProbeEnvHint: string;
    mcpParamValue: string;
    mcpParamRequired: string;
    mcpValueExpand: string;
    mcpValueEditorTitle: string;
    mcpValueEditorHint: string;
    mcpValueEditorSave: string;
    /** DSN builder: a `dsn`-format param edits a connection string in a structured dialog (ADR-0015 §D11). */
    mcpDsnExpand: string;
    mcpDsnBuilderTitle: string;
    mcpDsnDriver: string;
    mcpDsnHost: string;
    mcpDsnPort: string;
    mcpDsnDatabase: string;
    mcpDsnUser: string;
    mcpDsnPassword: string;
    mcpDsnSslMode: string;
    mcpDsnParams: string;
    mcpDsnParamKey: string;
    mcpDsnParamValue: string;
    mcpDsnParamAdd: string;
    mcpDsnSwitchRaw: string;
    mcpDsnSwitchBuilder: string;
    mcpDsnSwitchDisabled: string;
    mcpDsnRawHint: string;
    mcpDsnPreview: string;
    mcpDsnTest: string;
    mcpDsnTestRunning: string;
    mcpDsnTestReachable: string;
    mcpDsnTestUnreachable: string;
    mcpDsnTestOk: string;
    mcpDsnTestAuthFailed: string;
    mcpDsnTestDbMissing: string;
    mcpDsnTestTlsFailed: string;
    mcpDsnTestUnsupportedAuth: string;
    mcpDsnTestError: string;
    mcpDsnTestHintDb: string;
    mcpDsnTestHintTcp: string;
    mcpDsnTestNoTarget: string;
    mcpDsnPortInvalid: string;
    mcpGateTitle: string;
    mcpGateDesc: string;
    mcpPlanAdd: string;
    mcpPlanChange: string;
    mcpEdit: string;
    mcpEditTitle: string;
    mcpEditConfirm: string;
    mcpEditSave: string;
    mcpEditSubtitle: string;
    mcpEditLoadFailed: string;
    mcpEditGone: string;
    mcpEditFailed: string;
    mcpEditDone: string;
    mcpEditNoChange: string;
    mcpNameLocked: string;
    mcpEditGateDesc: string;
    extScopeNote: string;
    extManaged: string;
    originRuntimeStore: string;
    originConfigEntry: string;
    originLocalFile: string;
    railCount: string;
    railAria: string;
    railUndetected: string;
    /** Rail section header: harnesses whose CLI is present on this machine. */
    railInstalled: string;
    /** Rail section header: harnesses whose CLI is absent here (kept for deep links, not targets). */
    railNotInstalled: string;
    sourceCountAria: string;
    railFilter: string;
    railNoMatch: string;
    noBrowsableSource: string;
    installGateTitle: string;
    installGateDesc: string;
    /** Provenance column header on the market table. */
    source: string;
    sourceNames: {
      piDev: string;
      clawhub: string;
    };
    srcMgmt: {
      manage: string;
      close: string;
      enabled: string;
      updated: string;
      rescanEnabled: string;
      intervalMin: string;
      rescanNow: string;
      rescanDiff: string;
      rescanOk: string;
      title: string;
      placeholder: string;
      check: string;
      add: string;
      catalog: string;
      catalogPlaceholder: string;
      defaultCatalog: string;
      configuredCount: string;
      currentHost: string;
      remove: string;
      builtin: string;
      operatorSources: string;
      isolatedSubtitle: string;
      checkOk: string;
      addOk: string;
      removed: string;
      fail: string;
      syncFailed: string;
      syncSynced: string;
      syncImported: string;
      syncDiscovered: string;
      syncOk: string;
      syncMarketplaces: string;
      hostsDetected: string;
      hostsNone: string;
      sharedEntry: string;
      /** Offered only after a check detected several supporting harnesses. */
      scopePinned: string;
      scopeShared: string;
      /** Phase-1 note: the add click probed first and found several hosts. */
      sharePrompt: string;
      scopeTitle: string;
      srcUnsupportedHere: string;
      removeConfirm: string;
      addPlugin: string;
      /** Skill sources are global: their own title/copy never says "plugin" or a harness name. */
      titleSkill: string;
      subtitleSkill: string;
      emptySkill: string;
      addSkill: string;
      globalScope: string;
      checkSkillOk: string;
      emptyPlugin: string;
      /** Shown when built-in markets exist but no custom source is registered. */
      emptyPluginCustom: string;
      emptyStepSync: string;
      emptyStepAdd: string;
      titlePlugin: string;
      placeholderNpm: string;
      typeNpm: string;
      typeGithub: string;
      typePypi: string;
      placeholderPypi: string;
      /** MCP sources are packages: this placeholder names the two ecosystems, never a repository. */
      placeholderMcpPackage: string;
      /** MCP sources carry server packages only, so their own title/copy says so. */
      titleMcp: string;
      subtitleMcp: string;
      emptyMcp: string;
      addMcp: string;
      checkMcpOk: string;
      /** Source add/check outcomes (backend `reason` + `params`) — never echo backend English. */
      srcRegistered: string;
      srcRegisteredScoped: string;
      srcAlreadyShared: string;
      srcAlreadyPinned: string;
      srcAlreadyPinnedLayer: string;
      srcAlreadyLayer: string;
      srcSlugTaken: string;
      srcNoForm: string;
      srcNotARepo: string;
      srcInvalidSource: string;
      srcInvalidLayer: string;
      srcProbeFailed: string;
      srcNoSkill: string;
    };
    browseError: {
      network: string;
      timeout: string;
      http: string;
      rateLimited: string;
      unavailable: string;
      markupChanged: string;
      badPayload: string;
      unsupportedSource: string;
    };
    marketNote: {
      piDev: string;
      clawhubCatalog: string;
      clawhubSearch: string;
      skillsShBoard: string;
      skillsShSearch: string;
      dshPluginNet: string;
    };
  };
  clients: {
    title: string;
    refresh: string;
    /** Back bar of the drilled-in detail card: returns to the roster. */
    backToList: string;
    /** Roster layout toggle: table-style rows. */
    viewList: string;
    /** Roster layout toggle: tile grid. */
    viewCard: string;
    configPath: string;
    /** Detail-card note on roster rows that carry no setup hook (read-only). */
    metadataOnlyNote: string;
    /** Cursor owns launcher scripts, not a config file: the card lists every
     *  launcher path (primary + CLI) under this label. */
    launcherPaths: string;
    fileExists: string;
    backupMissingWarn: string;
    yes: string;
    no: string;
    none: string;
    teardownBtn: string;
    rehookBtn: string;
    /** Hover detail for the re-hook action: the setup re-runs with the
     *  currently selected key (follow mode re-snapshots its model list; the
     *  context window stays as remembered). */
    rehookTitle: string;
    setupBtn: string;
    /** Launcher hooks (cursor/qoder) only publish a start script — no client
     *  state is taken over until `ocr <client>` actually launches it. Their
     *  action buttons share the unified takeover vocabulary; only the status
     *  badge and launcher-path heading stay launcher-scoped. */
    launcherHookedBadge: string;
    launcherNotHookedBadge: string;
    /** Launch-command block shown once a launcher is ready: the primary
     *  command is the actionable next step (not the launcher script path). */
    launchCmdLabel: string;
    launchCmdQuit: string;
    launchCmdAlt: string;
    launchCmdDesktop: string;
    slotMain: string;
    slotDefaultAgent: string;
    slotColAgent: string;
    slotColModel: string;
    slotColDesc: string;
    slotDelegationTip: string;
    agentMatrixTitle: string;
    agentMatrixTip: string;
    slotDelegation: string;
    slotOpus: string;
    slotSonnet: string;
    slotHaiku: string;
    slotFable: string;
    slotUnset: string;
    slotFallback: string;
    slotUtility: string;
    slotDecision: string;
    apiKey: string;
    apiKeySelect: string;
    apiKeyRequired: string;
    apiKeyUnusable: string;
    gatewayKeyRequired: string;
    /** WorkBuddy's config dir differs between editions; the card names the
     *  resolved file and the merge/reopen semantics. */
    workbuddyHint: string;
    zcodeHint: string;
    /** Codex: one hook for CLI + Desktop (custom BYOK provider + picker catalog merging OCR ids and routable official models, ChatGPT login untouched). */
    codexHint: string;
    /** Gemini CLI: the model list lands in settings.json's native model registry (/model dialog). */
    geminiCliHint: string;
    versionOk: string;
    /** Version probe found no such command on this machine. */
    versionMissing: string;
    versionMissingTip: string;
    /** The command exists but reported no usable version. */
    versionUnknown: string;
    versionUnknownTip: string;
    /** Newest published version chip (opens the vendor's own page). */
    updateAvailableTip: string;
    /** Manual "check for new client versions" button. */
    checkUpdates: string;
    checkingUpdates: string;
    checkUpdatesTip: string;
    updateCheckBehind: string;
    updateCheckUpToDate: string;
    updateCheckFailed: string;
    /** Generic hook hint for clients whose package declares no `clientText.hint`. */
    caHint: string;
    versionBelow: string;
    clientErrTakeoverLost: string;
    clientErrNotActive: string;
    gatewayModels: string;
    gatewayModelsInfo: string;
    gatewayReplace: string;
    gatewayModelList: string;
    gatewayDefaultModel: string;
    gatewayForceModel: string;
    mappingRowClientId: string;
    mappingRowTarget: string;
    mappingRowLevel: string;
    mappingRowLabel: string;
    mappingRowRemove: string;
    mappingRowToggle: string;
    mappingToggleAll: string;
    /** Placeholder for the permanent blank add-row at the bottom of the mapping table. */
    mappingAddRowPlaceholder: string;
    mappingCatalogEmpty: string;
    /** Chip on a client-model row the plugin shipped ready-made (a preset), not one the client reported. */
    mappingApplyPresets: string;
    mappingPresetsAllApplied: string;
    mappingSmartLabel: string;
    mappingSmartTip: string;
    mappingSmartDialogTitle: string;
    mappingSmartDialogDesc: string;
    mappingSmartTargetLabel: string;
    mappingSmartConfirm: string;
    mappingSmartSources: string;
    mappingSmartFilter: string;
    mappingClearAll: string;
    mappingClearAllTitle: string;
    mappingClearAllDesc: string;
    mappingClearAllConfirm: string;
    mappingPresetDialogTitle: string;
    mappingPresetDialogDesc: string;
    mappingPresetSelectAll: string;
    mappingPresetDeselectAll: string;
    mappingPresetConfirm: string;
    gatewaySchemaUnavailable: string;
    gatewayCatalogPrefix: string;
    gatewaySaveDropped: string;
    gatewayAutoSaveHint: string;
    gatewayCatalogRestartNotice: string;
    gatewayAdvancedSettings: string;
    gatewayAppendSummary: string;
    gatewayReplaceSummary: string;
    gatewayConfigureModels: string;
    gatewayInstallPlugin: string;
    gatewayPluginMissing: string;
    gatewayPluginDisabled: string;
    gatewayPluginNotLoaded: string;
    gatewayPluginRequired: string;
    warnIdeRunning: string;
    /** Consent dialog title: a client is running while the operator asks to hook/unhook it. */
    ideRunningTitle: string;
    /** Dialog body for setup: the hook lands but the app rewrites its settings on exit. */
    ideRunningSetup: string;
    /** Dialog body for teardown: the restore can be undone the same way. */
    ideRunningTeardown: string;
    /** Confirm button on that dialog ("hook anyway"). */
    ideRunningContinue: string;
    warnCaNotTrusted: string;
    warnCaTrustUnknown: string;
    warnProxyNotRunning: string;
    /** IDE install's truststore is read-only: the CA lives in a copy its vmoptions point at. */
    warnIdeTruststoreReadonly: string;
    /** Hook exclusivity: enabling this mode removed the previous sibling hook. */
    warnExclusiveTeardown: string;
    /** A plugin-owned advisory code with no text declared in its package. */
    warnUndeclaredAdvisory: string;
    vscodeSecretTitle: string;
    vscodeSecretDesc: string;
    vscodeSecretStep1: string;
    vscodeSecretStep2: string;
    vscodeSecretStep3: string;
    vscodeSecretNote: string;
    vscodeSecretCopy: string;
    vscodeSecretCopied: string;
    vscodeSecretDone: string;
    contextWindow: string;
    ctxDefault: string;
    models: string;
    modelsInfo: string;
    addModel: string;
    modelAuto: string;
    modelModeDefault: string;
    modelModeFollow: string;
    modelModeCustom: string;
    modelModeDefaultBlockHint: string;
    modelModeUnsetHint: string;
    followNoKey: string;
    gatewayApiKey: string;
    gatewayApiKeyHint: string;
    gatewayFollowSnapshot: string;
    followLoading: string;
    followCount: string;
    followSnapshot: string;
    /** Banner when auto-resync queued clients that were running */
    followSyncPending: string;
    followSyncNow: string;
    followSyncToast: string;
    followSyncRunningConfirm: string;
    followSyncPendingBadge: string;
    followSyncFailedBadge: string;
    followSyncBannerFailed: string;
    followSyncBannerMixed: string;
    followSyncCardPending: string;
    followSyncCardKeyUnusable: string;
    followSyncCardFailed: string;
    /** Short roster PILL; the long cause rides the InfoTip beside it */
    followSyncChipFailed: string;
    followSyncChipPending: string;
    /** Truncation toggle for long model-chip walls (follow/custom lists) */
    modelsMore: string;
    modelsClear: string;
    modelsClearHint: string;
    modelsShowAll: string;
    modelsCollapse: string;
    reset: string;
    /** Claude one-click slot fill (auto + the four role-stage defaults) */
    autoSetup: string;
    autoSetupTip: string;
    /** Claude/clients slot-section header */
    slotsTitle: string;
    /** Smart-assign dialog (decider model picks slot/role models) */
    smartBtn: string;
    smartTitle: string;
    smartSubtitle: string;
    smartDecider: string;
    smartDeciderPick: string;
    smartCandidates: string;
    smartFilterAll: string;
    smartFilterTier: string;
    smartFilterCombo: string;
    smartFilterModel: string;
    smartTargets: string;
    smartConfirm: string;
    smartApplyDone: string;
    smartFailed: string;
    smartBusy: string;
    smartBusyHint: string;
    smartScopeKey: string;
    smartScopeNone: string;
    smartScopeEmpty: string;
    /** Proxy-tab prerequisite banners (inbound ingress proxy off / not running) */
    fpPrereqOff: string;
    fpPrereqDown: string;
    /** Hook-tab roster filter placeholder */
    filterPh: string;
    /** Agent inventory fetch in flight (opencode). */
    rowsLoading: string;
    /** Inventory fetch failed: explanatory line + retry button. */
    rowsError: string;
    rowsRetry: string;
    rowsEmpty: string;
    rowsNone: string;
    /** Binding table ergonomics (25+ agents): filter box + mode groups. */
    rowsFilter: string;
    rowsClear: string;
    rowsClearHint: string;
    rowsGroupPrimary: string;
    rowsGroupSubagent: string;
    rowsGroupAll: string;
    rowsNoMatch: string;
    /** Row-order button group: by agent name, or cluster rows by the name's last / first hyphen segment. */
    rowsSortLabel: string;
    rowsSortName: string;
    rowsSortSuffix: string;
    rowsSortPrefix: string;
    rowsSortHint: string;
    rowsCurrentModel: string;
    rowsHint: string;
    /** pi variant: picks land in settings.json agentOverrides; presets are the default. */
    rowsHintPi: string;
    rowsHintOmp: string;
    /** Short header-row label naming what the table binds (Subagent). */
    rowsLabel: string;
    /** pi form hint: models.json entries are written with full model metadata. */
    piMetaHint: string;
    ompMetaHint: string;
    /** Switch-OFF explanatory line. */
    rowsOffHint: string;
    /** Static "Other clients" row: manual hookup guide for non-hooked clients. */
    tabHook: string;
    tabProxy: string;
    tabManual: string;
    /** Header count badge: hooked clients out of the roster visible on the
     *  active access-mode tab (launcher-proxy clients count as a group for the
     *  proxy tab; manual hookup has no roster and shows nothing). */
    hookedCount: string;
    manualKeyPh: string;
    manualTest: string;
    manualTestOk: string;
    manualTestFail: string;
    manualCopied: string;
    otherIntro: string;
    otherStep1: string;
    otherStep2: string;
    otherProtoOpenai: string;
    otherProtoAnthropic: string;
    otherOpenaiAuth: string;
    otherAnthropicAuth: string;
    otherStep3: string;
    /** BrowserKitten unpacked-extension bridge: one manual Reload at
     *  chrome://extensions finishes setup/teardown; errors for the adapter. */
    bkReloadApplyNotice: string;
    bkReloadRemoveNotice: string;
    bkErrNotInstalled: string;
    bkErrWriteFailed: string;
    bkCopyExtensionsUrl: string;
    otherMore: string;
  };
  settings: {
    title: string;
    saveBtn: string;
    savedNotice: string;
    navNet: string;
    navCapture: string;
    navSnapshots: string;
    navWebAuth: string;
    navGithub: string;
    githubTitle: string;
    githubHint: string;
    githubTokenLabel: string;
    githubTokenUnset: string;
    navMenu: string;
    menuTitle: string;
    menuStyleLabel: string;
    menuStyleRail: string;
    menuStyleFlat: string;
    menuStyleHint: string;
    menuRailLabels: string;
    menuDensity: string;
    menuDensityHint: string;
    menuCollapsible: string;
    menuCollapsibleHint: string;
    menuLocalGroup: string;
    menuLocalGroupHint: string;
    menuContextMenu: string;
    menuContextMenuHint: string;
    menuStorageHint: string;
    netTitle: string;
    port: string;
    host: string;
    hostAuthHint: string;
    hostAuthJump: string;
    githubMirrorsTitle: string;
    githubMirrors: string;
    githubMirrorsHint: string;
    githubMirrorsPlaceholder: string;
    githubMirrorsPresets: string;
    githubMirrorsEmpty: string;
    githubMirrorsAdd: string;
    githubMirrorsInvalid: string;
    githubMirrorsMax: string;
    githubMirrorsMoveUp: string;
    githubMirrorsMoveDown: string;
    githubMirrorsRemove: string;
    githubMirrorsTest: string;
    githubMirrorsTesting: string;
    githubMirrorsProbeFail: string;
    githubMirrorsManage: string;
    capTitle: string;
    capEnable: string;
    capRetention: string;
    capMaxTotal: string;
    capSession: string;
    capMaxBody: string;
    capPolicyGroup: string;
    capPolicySummary: string;
    capStoreMedia: string;
    capRedactSecrets: string;
    capPrivacyHint: string;
    snapTitle: string;
    snapEnable: string;
    snapRetention: string;
    snapMaxTotal: string;
    snapMaxTurn: string;
    snapPrivacyHint: string;
    snapHotHint: string;
    capHotHint: string;
    bodyLimits: string;
    capGatewayBytes: string;
    capAdminBytes: string;
    bodyLimitsHint: string;
    autoResyncFollowCatalogs: string;
    autoResyncFollowCatalogsHint: string;
    sysoneModelLabel: string;
    sysoneModelUnset: string;
    sysoneModelHint: string;
    sysoneTimeoutLabel: string;
    sysoneTimeoutHint: string;
    navRetry: string;
    retryTitle: string;
    failoverWindowLabel: string;
    failoverWindowHint: string;
    inplaceRetriesLabel: string;
    inplaceRetriesHint: string;
    retryBackoffLabel: string;
    retryBackoffHint: string;
    sysoneProbeOk: string;
    sysoneProbeFail: string;
    navDefaults: string;
    defaultsTitle: string;
    effortFallbackLabel: string;
    effortFallbackDown: string;
    effortFallbackUp: string;
    effortFallbackNearest: string;
    effortFallbackHintDown: string;
    effortFallbackHintUp: string;
    effortFallbackHintNearest: string;
    effortFallbackScope: string;
    capabilityPinSwitchLabel: string;
    capabilityPinSwitchConfirm: string;
    capabilityPinSwitchAuto: string;
    capabilityPinSwitchHintConfirm: string;
    capabilityPinSwitchHintAuto: string;
    capabilityPinSwitchScope: string;
    capabilityMediaFallbackLabel: string;
    capabilityMediaFallbackPlaceholder: string;
    capabilityMediaFallbackHistoryOnly: string;
    capabilityMediaFallbackRefuse: string;
    capabilityMediaFallbackHintPlaceholder: string;
    capabilityMediaFallbackHintHistoryOnly: string;
    capabilityMediaFallbackHintRefuse: string;
    capabilityMediaFallbackScope: string;
    translationModelLabel: string;
    translationModelUnset: string;
    translationModelHint: string;
    probeBtn: string;
    probeOk: string;
    probeFail: string;
    routingTitle: string;
    reTitle: string;
    reEnable: string;
    reEnableHint: string;
    reSnippet: string;
    reSnippetHint: string;
    reDirectiveHint: string;
    dirTitle: string;
    dirEnable: string;
    dirEnableHint: string;
    dirPrefix: string;
    dirPrefixHint: string;
    dirPrefixInvalid: string;
    dirCheatBtn: string;
    dirCheatTitle: string;
    dirCheatClose: string;
    dirCheatThToken: string;
    dirCheatThEffect: string;
    dirCheatGroupStep: string;
    dirCheatGroupPin: string;
    dirCheatGroupContent: string;
    dirCheatRuleLast: string;
    dirCheatRuleScrub: string;
    dirCheatRuleTurn: string;
    dirCheatTierUp: string;
    dirCheatTierDown: string;
    dirCheatEffortUp: string;
    dirCheatEffortDown: string;
    dirCheatTierPin: string;
    dirCheatEffortPin: string;
    dirCheatContinue: string;
    dirCheatSwitch: string;
    reMaxEntries: string;
    reMaxEntriesHint: string;
    waTitle: string;
    waEnable: string;
    waForcedHint: string;
    waUsername: string;
    waNewPassword: string;
    waKeepPassword: string;
    waConfirm: string;
    waSave: string;
    waSaved: string;
    waUnsaved: string;
    waUnsavedHint: string;
    waTopSaveConfirmTitle: string;
    waHint: string;
    waLogout: string;
    waLogoutConfirmTitle: string;
    waLogoutConfirmDesc: string;
    waPasswordRequired: string;
    waMismatch: string;
    waTooShort: string;
    /** Outbound client identity (gateway-level, every provider/wire). */
    ciTitle: string;
    ciHint: string;
    ciStrip: string;
    ciStripHint: string;
    ciAppend: string;
    ciAppendHint: string;
    ciStripPlaceholder: string;
    ciAppendPlaceholder: string;
    ciNoFallback: string;
  };
  authLogin: {
    title: string;
    subtitle: string;
    username: string;
    password: string;
    remember: string;
    submit: string;
    submitting: string;
    failed: string;
    locked: string;
    /** Shown when the gate re-appears because a live session died (401). */
    expired: string;
  };
  /** Model egress rules (Proxy Management group): the proxy.modelRules
   *  editor (model glob → direct/proxy plus an optional endpoint/group target).
   *  The endpoint itself is capability config on the Outbound Proxy page. */
  modelEgressRules: {
    duplicateRule: string;
    proxyTitle: string;
    priority: string;
    directEmpty: string;
    proxyEmpty: string;
    addDirect: string;
    addProxy: string;
    directProvider: string;
    proxyProvider: string;
    patternColumn: string;
    targetColumn: string;
    actionsColumn: string;
    targetHintMihomo: string;
    targetHintUrl: string;
    openProxyGroups: string;
    tablePriority: string;
    moveUp: string;
    moveDown: string;
    addRule: string;
    title: string;
    endpointManage: string;
    enabled: string;
    disabled: string;
    noEndpoint: string;
    blockedHint: string;
    directTitle: string;
    defaultDirect: string;
    saving: string;
    chooseProvider: string;
    patternHint: string;
    loadFailed: string;
  };
  /** Host egress rules (Proxy Management group): the proxy.hostRules editor
   *  (hostname glob → direct/proxy plus an optional endpoint/group). Applies
   *  only after a call is already using the outbound proxy. */
  hostEgressRules: {
    duplicateRule: string;
    proxyTitle: string;
    priority: string;
    directEmpty: string;
    proxyEmpty: string;
    addDirect: string;
    addProxy: string;
    patternColumn: string;
    targetColumn: string;
    actionsColumn: string;
    targetHintMihomo: string;
    targetHintUrl: string;
    openProxyGroups: string;
    tablePriority: string;
    moveUp: string;
    moveDown: string;
    addRule: string;
    title: string;
    endpointManage: string;
    enabled: string;
    disabled: string;
    noEndpoint: string;
    blockedHint: string;
    directTitle: string;
    scopeHint: string;
    scopeHintMihomo: string;
    saving: string;
    patternHint: string;
    patternPlaceholder: string;
    loadFailed: string;
  };
  /** The inbound ingress-proxy ACCESS page (IngressPage): CA trust, the
   *  setup wizard and the OS-proxy controls. Rule-table keys live under
   *  `ingressProxy`. */
  proxy: {
    title: string;
    saveBtn: string;
    savedNotice: string;
    unsaved: string;
    saveHintMode: string;
    currentModeBadge: string;
    activateMode: string;
    activateModeTitle: string;
    activateModeConfirm: string;
    saveBeforeActivate: string;
    saveSettings: string;
    discardChanges: string;
    discardHint: string;
    saveHintCore: string;
    saveDnsBtn: string;
    saveHintDns: string;
    stateOn: string;
    stateOff: string;
    url: string;
    urlSupersededHint: string;
    endpoints: string;
    endpointsHint: string;
    endpointsEmpty: string;
    endpointPrimary: string;
    endpointName: string;
    endpointNameInvalid: string;
    endpointNameDuplicate: string;
    endpointRemove: string;
    endpointAdd: string;
    routePattern: string;
    routePrimaryTarget: string;
    routeRemove: string;
    routeEndpointMissing: string;
    addPattern: string;
    pattern: string;
    /** Core card: run policy, orthogonal to the outbound mode. */
    mihomoAutoStart: string;
    mihomoAutoStartHint: string;
    tabGeneral: string;
    tabDns: string;
    ipPurityTitle: string;
    ipPurityBtn: string;
    ipPurityHint: string;
    ipPurityRun: string;
    ipPurityRerun: string;
    ipPurityRunning: string;
    ipPurityNeedsCore: string;
    ipPurityEmpty: string;
    ipPurityScore: string;
    ipPurityScoreHint: string;
    ipPurityLevelVeryClean: string;
    ipPurityLevelClean: string;
    ipPurityLevelNeutral: string;
    ipPurityLevelLightRisk: string;
    ipPurityLevelMediumRisk: string;
    ipPurityLevelHighRisk: string;
    ipPurityIp: string;
    ipPurityLocation: string;
    ipPurityNetwork: string;
    ipPurityBotRatio: string;
    ipPurityNativeIp: string;
    ipPurityBroadcastIp: string;
    ipPurityWarp: string;
    ipPurityTypeResidential: string;
    ipPurityTypeHosting: string;
    ipPurityTypeBusiness: string;
    ipPurityTypeEducation: string;
    ipPurityTypeGovernment: string;
    ipPurityHuman: string;
    ipPurityBot: string;
    ipPurityNoBotData: string;
    ipPuritySourceNote: string;
    ipPurityFailed: string;
    ipPurityTimeout: string;
    ipPurityProxyFailed: string;
    tabDashboard: string;
    dashOfflineTitle: string;
    dashOfflineHint: string;
    dashOpenCore: string;
    dashDownloadRate: string;
    dashUploadRate: string;
    dashMemory: string;
    dashActiveConnections: string;
    dashTotalTraffic: string;
    dashTrafficTitle: string;
    dashConnectionsEmpty: string;
    dashConnFilter: string;
    dashWaiting: string;
    dashConnHost: string;
    dashConnRule: string;
    dashConnChain: string;
    dashConnDownload: string;
    dashConnUpload: string;
    tabMihomo: string;
    reinstall: string;
    alreadyRunning: string;
    stopFirst: string;
    tabSubscriptions: string;
    tabNodes: string;
    /** Title of the endpoint-probe dialog and label of its opener button on the
     *  nodes header (and the general page's probe-URL link). */
    endpointTestTitle: string;
    endpointTestBtn: string;
    modeUrl: string;
    modeMihomo: string;
    statusTitle: string;
    installed: string;
    notInstalled: string;
    running: string;
    stopped: string;
    pid: string;
    mixedPort: string;
    controllerPort: string;
    start: string;
    stop: string;
    restart: string;
    install: string;
    installing: string;
    installingPct: string;
    installingSize: string;
    errDisabled: string;
    errPortCollision: string;
    errPortInUse: string;
    errBinaryMissing: string;
    errStart: string;
    errReload: string;
    errNotReady: string;
    errProbeBlocked: string;
    errSpawnExited: string;
    errKillFailed: string;
    errPidUnknown: string;
    errUnauthorized: string;
    nodeNotFound: string;
    nodeAmbiguous: string;
    errInstall: string;
    errUnsupported: string;
    errUnpack: string;
    errInstallChecksum: string;
    errInstallInterrupted: string;
    portsLocked: string;
    nodeAllSources: string;
    nodeAllTypes: string;
    tabRules: string;
    tabLogs: string;
    logsHint: string;
    logsEmpty: string;
    dnsLogsTitle: string;
    logsAdopted: string;
    dnsLogsHint: string;
    dnsLogsEmpty: string;
    /** DNS test dialog: one lookup through the live core's resolver. */
    dnsTestBtn: string;
    dnsTestTitle: string;
    dnsTestHint: string;
    dnsTestDomain: string;
    dnsTestRun: string;
    dnsTestRunning: string;
    /** Non-zero DNS RCODE; `{code}` is the mnemonic (NXDOMAIN, SERVFAIL, …). */
    dnsTestFailed: string;
    dnsTestEmpty: string;
    dnsTestGeoUnavailable: string;
    dnsTestTimeout: string;
    dnsTestDisabled: string;
    dnsTestTtl: string;
    rulesNoCore: string;
    rulesEmpty: string;
    rulesCustomTitle: string;
    rulesCustomHint: string;
    rulesAdd: string;
    rulesAddSubtitle: string;
    rulesAddConfirm: string;
    rulesApply: string;
    rulesReset: string;
    rulesCustomEmpty: string;
    rulesImport: string;
    rulesImportTitle: string;
    rulesImportSubtitle: string;
    rulesImportSource: string;
    rulesImportSourceSub: string;
    rulesImportSourceText: string;
    rulesImportPickSub: string;
    rulesImportText: string;
    rulesImportBack: string;
    rulesImportMapTarget: string;
    rulesImportRun: string;
    rulesImportResult: string;
    rulesImportSkipped: string;
    rulesSelected: string;
    rulesSetTarget: string;
    rulesSelectAll: string;
    rulesSelectRow: string;
    rulesClearSel: string;
    errImport: string;
    /** Save/start refused: a GEOIP/GEOSITE row without the geo databases. */
    errGeoMissing: string;
    /** The explicit geo-data download failed (network / HTTP / disk). */
    errGeoDownload: string;
    /** Geo database card (basic settings): installed files and their sync. */
    geoSyncTitle: string;
    geoSyncHint: string;
    geoSyncRouteMachine: string;
    geoSyncRouteNode: string;
    /** The node route needs a running core; doubles as its tooltip and hint. */
    geoSyncNodeNeedsCore: string;
    geoSyncRouteHint: string;
    geoSyncAction: string;
    geoSyncGroup: string;
    /** `{file}` = geo asset key (geoip / geosite); the percentage is appended by the page. */
    geoSyncDownloading: string;
    geoSyncDone: string;
    geoFixTitle: string;
    geoFixBody: string;
    geoFixAction: string;
    geoFixFailed: string;
    geoFileMissing: string;
    /** `{time}` = localized timestamp of the installed copy. */
    geoUpdatedAt: string;
    /** Advisory: the installed copy is past the re-sync window. */
    geoStale: string;
    rulesImportCacheNote: string;
    rulesImportNetNote: string;
    rulesImportPreview: string;
    rulesImportNone: string;
    rulesImportCommit: string;
    rulesImportAdded: string;
    rulesImportApplyMatch: string;
    rulesSource: string;
    rulesSourceAll: string;
    rulesSourceManual: string;
    /** Provenance of a seeded row (`source: 'default'`). */
    rulesSourceDefault: string;
    /** Provenance of a one-click preset row (`source: 'preset'`). */
    rulesSourcePreset: string;
    rulesPreset: string;
    rulesPresetTitle: string;
    rulesPresetSubtitle: string;
    rulesPresetLan: string;
    rulesPresetLanHint: string;
    rulesPresetGeoReady: string;
    rulesPresetGeoMissing: string;
    rulesPresetApply: string;
    rulesPresetAdded: string;
    rulesPresetNothing: string;
    /** `{file}` = geo asset key (geoip / geosite); the percentage is appended by the page. */
    rulesPresetDownloading: string;
    rulesShown: string;
    rulesViewEdit: string;
    rulesViewLive: string;
    rulesViewRuleSets: string;
    rulesMatchHint: string;
    rulesPresetModeLabel: string;
    rulesPresetModeRegion: string;
    rulesPresetModeCnWhitelist: string;
    rulesPresetModeLan: string;
    rulesPresetRegionHint: string;
    rulesPresetWhitelistHint: string;
    rulesPresetCreateFinal: string;
    rulesPresetCreateFinalHint: string;
    rulesPresetEnableDnsSplit: string;
    rulesPresetEnableDnsSplitHint: string;
    dnsSplitMode: string;
    dnsSplitOff: string;
    dnsSplitOffHint: string;
    dnsSplitRules: string;
    dnsSplitRulesHint: string;
    dnsSplitGeoFallback: string;
    dnsSplitGeoFallbackHint: string;
    dnsDirectNameservers: string;
    dnsDirectNameserversHint: string;
    dnsPresetSystem: string;
    dnsPresetGlobalDoh: string;
    dnsPresetCnDoh: string;
    dnsDirectCountry: string;
    dnsDirectCountryHint: string;
    dnsDirectCountryRequired: string;
    dnsSplitGeoMissing: string;
    ruleSetTitle: string;
    ruleSetHint: string;
    ruleSetSyncAll: string;
    ruleSetSyncGroup: string;
    ruleSetAddCatalog: string;
    ruleSetAddCustom: string;
    ruleSetCatalogHint: string;
    ruleSetCatalogConfirm: string;
    ruleSetCatalogConfirmAndSync: string;
    ruleSetCatalogAdded: string;
    ruleSetCatalogSearch: string;
    ruleSetCatalogFeatured: string;
    ruleSetCatalogAll: string;
    ruleSetCatalogViewList: string;
    ruleSetCatalogViewCard: string;
    ruleSetCatalogMeta: string;
    ruleSetCatalogSourceCache: string;
    ruleSetCatalogSourceBuiltin: string;
    ruleSetCatalogRefreshing: string;
    ruleSetCatalogRefreshed: string;
    ruleSetCatalogRefreshFailed: string;
    ruleSetCatalogTruncated: string;
    ruleSetAdded: string;
    ruleSetUpdated: string;
    ruleSetEdit: string;
    ruleSetEnabled: string;
    ruleSetDisabled: string;
    ruleSetDeleted: string;
    ruleSetView: string;
    ruleSetViewSearch: string;
    ruleSetViewSummary: string;
    ruleSetViewEmpty: string;
    ruleSetViewPrev: string;
    ruleSetViewNext: string;
    ruleSetViewCopy: string;
    ruleSetViewCopied: string;
    ruleSetSyncDone: string;
    ruleSetDownloading: string;
    ruleSetEmpty: string;
    ruleSetColName: string;
    ruleSetColKind: string;
    ruleSetColStatus: string;
    ruleSetMissingShort: string;
    ruleSetId: string;
    ruleSetFormat: string;
    ruleSetBehavior: string;
    ruleSetUrl: string;
    ruleSetDeleteInUseTitle: string;
    ruleSetDeleteInUseBody: string;
    ruleSetQuickRule: string;
    ruleSetQuickRuleTitle: string;
    ruleSetQuickRulePosition: string;
    ruleSetQuickRulePosTop: string;
    ruleSetQuickRulePosBottom: string;
    ruleSetQuickRuleApply: string;
    ruleSetQuickRuleDraft: string;
    ruleSetQuickRuleApplied: string;
    ruleSetQuickRuleDraftAdded: string;
    ruleSetQuickRuleNeedDownload: string;
    ruleSetQuickRuleNeedEnabled: string;
    ruleSetQuickRuleExisting: string;
    ruleSetQuickRuleDuplicate: string;
    ruleSetQuickRuleDirtyHint: string;
    errRuleSetMissing: string;
    errRuleSetInUse: string;
    errRuleSetDownload: string;
    errRuleSetInvalidContent: string;
    rulesFilterPlaceholder: string;
    rulesFilterEmpty: string;
    rulesMoveUp: string;
    rulesMoveDown: string;
    rulesDelete: string;
    rulesPayloadRequired: string;
    rulesCount: string;
    rulesEffective: string;
    ruleProbeBtn: string;
    ruleProbeTitle: string;
    ruleProbeSubtitle: string;
    ruleProbeTargetLabel: string;
    ruleProbeTargetPlaceholder: string;
    ruleProbeQuickTargets: string;
    ruleProbeRun: string;
    ruleProbeRunning: string;
    ruleProbeUnsavedHint: string;
    ruleProbeModeBypass: string;
    ruleProbeMatchedRule: string;
    ruleProbeNoVerdict: string;
    ruleProbeSystemBadge: string;
    ruleProbeLocate: string;
    ruleProbeChain: string;
    ruleProbeConnected: string;
    ruleProbeConnectedMs: string;
    ruleProbeRejected: string;
    ruleProbeTimeout: string;
    ruleProbeUnreachable: string;
    ruleProbeUnreachableErr: string;
    ruleProbeScopeHint: string;
    rulesSystemTitle: string;
    rulesSystemHint: string;
    rulesType: string;
    rulesPayload: string;
    rulesTarget: string;
    pacLabel: string;
    routingModeLabel: string;
    routingRule: string;
    routingGlobal: string;
    routingDirect: string;
    routingHint: string;
    routingNotApplied: string;
    routingLiveMismatch: string;
    groupTypeLabel: string;
    groupSelect: string;
    groupUrlTest: string;
    groupFallback: string;
    groupLoadBalance: string;
    groupStrategyLabel: string;
    groupStrategyHash: string;
    groupStrategyRoundRobin: string;
    mainGroupGroupsLabel: string;
    mainGroupGroupsHint: string;
    mainGroupGroupsPlaceholder: string;
    proxyGroupMemberGroup: string;
    proxyGroupMemberReject: string;
    proxyGroupSubAll: string;
    proxyGroupFilterLabel: string;
    proxyGroupExcludeFilterLabel: string;
    proxyGroupEmptyError: string;
    proxyGroupCycleError: string;
    proxyGroupCycleOption: string;
    proxyGroupAutoSelectOnly: string;
    proxyGroupMixedSubError: string;
    proxyGroupDisabledOnlyWarn: string;
    nodeSourceGroup: string;
    errGroupEmpty: string;
    errGroupCycle: string;
    errGroupMixedSub: string;
    errGroupInvalid: string;
    groupHint: string;
    mainGroupTitle: string;
    mainGroupHint: string;
    proxyGroupsTitle: string;
    proxyGroupsHint: string;
    proxyGroupAdd: string;
    proxyGroupEmpty: string;
    proxyGroupName: string;
    proxyGroupMembers: string;
    proxyGroupMembersPlaceholder: string;
    proxyGroupNodeUnavailable: string;
    proxyGroupNameInvalid: string;
    proxyGroupNameReserved: string;
    proxyGroupLimit: string;
    groupInterval: string;
    groupIntervalHint: string;
    groupTolerance: string;
    nodePickAuto: string;
    nodeAutoBadge: string;
    pacHint: string;
    outboundSection: string;
    pacOpen: string;
    pacSummary: string;
    pacCopyUrl: string;
    pacPreview: string;
    pacPreviewUnavailable: string;
    secretSet: string;
    secretMissing: string;
    subName: string;
    subUrl: string;
    subInterval: string;
    subAutoEvery: string;
    subIntervalHint: string;
    subProxy: string;
    subProxyHint: string;
    subProxyFollow: string;
    subProxyMachine: string;
    subProxyMissing: string;
    subEnabled: string;
    subDisabled: string;
    subEnabledHint: string;
    subAdd: string;
    subEdit: string;
    subDelete: string;
    subRefresh: string;
    subRefreshAll: string;
    subEmpty: string;
    subNodes: string;
    subUpdated: string;
    subNever: string;
    /** Partial failure of a refresh-all: `{ok}` refreshed, `{failed}` failed. */
    subRefreshPartial: string;
    /** Delay-test timeout: the node did not answer the controller's probe. */
    nodeTestTimeout: string;
    nodeUdp: string;
    nodeVmessCipher: string;
    nodeGrpcService: string;
    nodeRealityPublicKey: string;
    nodeRealityShortId: string;
    nodeAlpn: string;
    nodeFingerprint: string;
    nodePlugin: string;
    nodeOptionNone: string;
    nodePluginMode: string;
    nodePluginHost: string;
    nodePluginPath: string;
    nodeObfs: string;
    nodeObfsPassword: string;
    nodeUp: string;
    nodeDown: string;
    nodeTfo: string;
    nodeIpVersion: string;
    nodeH2Host: string;
    nodeH2Path: string;
    nodePluginTls: string;
    nodePorts: string;
    nodeFieldInvalid: string;
    nodeUnmodeled: string;
    group: string;
    nodeSearch: string;
    nodeEmpty: string;
    nodeSelect: string;
    nodeSelected: string;
    nodeCurrent: string;
    nodeNone: string;
    /** AXIS 2 — ACTION: measure one node's LATENCY (ADR-0022 "latency"). It is
     *  never the word for the connectivity verdict (`testUrlBtn`) or for the
     *  direct-TCP port check (`tcpProbe`); mixing them costs a node. */
    nodeTest: string;
    nodeTestAll: string;
    /** In-flight label for a latency measurement (`nodeTest` / `nodeTestAll`). */
    nodeTesting: string;
    /** AXIS 3 — ACTION: direct TCP connect to an unsaved node's server:port.
     *  This is the only check a row that is not in the config yet can answer,
     *  and it proves nothing about the proxy (ADR-0022). */
    tcpProbe: string;
    /** In-flight label for `tcpProbe`. */
    tcpProbeRunning: string;
    /** `tcpProbe` outcome: the port accepted a direct socket. */
    tcpOk: string;
    /** `tcpProbe` outcome: the direct socket failed. `{error}`. */
    tcpFail: string;
    /** Says out loud what `tcpProbe` does NOT prove, and where the real answer
     *  lives. Without it an operator reads "port reachable" as "this node
     *  works" and saves a node that cannot carry traffic. */
    tcpProbeHint: string;
    healthProbeTitle: string;
    healthProbeHint: string;
    nodeTestUrl: string;
    nodeTestUrlHint: string;
    /** DNS settings card: upstream resolvers and leak policy. */
    dnsSection: string;
    dnsViaProxy: string;
    dnsViaProxyHint: string;
    dnsNameservers: string;
    dnsNameserversHint: string;
    dnsLeakHint: string;
    nodeDelay: string;
    /** Column header: the latency reading, not the action. */
    nodeColDelay: string;
    nodeSortDelay: string;
    nodeType: string;
    nodeOffline: string;
    nodeError: string;
    nodeAdd: string;
    nodeEdit: string;
    nodeDelete: string;
    nodeSource: string;
    nodeSourceManual: string;
    nodeSourceBuiltin: string;
    nodeHint: string;
    nodeServer: string;
    nodePort: string;
    nodeCipher: string;
    nodePassword: string;
    nodeUuid: string;
    nodeAlterId: string;
    nodeNetwork: string;
    nodeTls: string;
    nodeSni: string;
    nodeFlow: string;
    nodeWsPath: string;
    nodeWsHost: string;
    nodeSkipCertVerify: string;
    nodeUsername: string;
    nodeModeForm: string;
    nodeModePaste: string;
    nodeModeRaw: string;
    nodePasteHint: string;
    nodeRawHint: string;
    nodeRawFormHint: string;
    /** AXIS 1 — ACTION: fetch one endpoint THROUGH the proxy (ADR-0022
     *  "connectivity"). The answer is a verdict about the proxy, not a node
     *  ranking, so its result string never shares a word with AXIS 2. */
    testUrlBtn: string;
    /** In-flight label for `testUrlBtn`. */
    testUrlRunning: string;
    /** `testUrlBtn` outcome: the tunnel carried the request. `{ms}` is the
     *  round trip through the proxy, spelled as such so it is never read as a
     *  node latency. */
    connOk: string;
    /** `testUrlBtn` outcome: the proxy did not carry the request. `{error}`. */
    connFail: string;
    /** Machine-route outcome: the machine's own egress reached the endpoint.
     *  `{ms}` is the machine's round trip, never read as node latency. */
    connMachineOk: string;
    /** Machine-route outcome: the machine's own egress failed. `{error}`. */
    connMachineFail: string;
    /** Suffix on a machine-route outcome when the request left through the OS
     *  system proxy: which endpoint carried it. `{proxy}`. */
    connMachineViaProxy: string;
    /** Endpoint-check route: through the proxy core node (default). */
    testRouteTunnel: string;
    /** Endpoint-check route: the machine's own egress — through the OS system
     *  proxy when one is enabled, directly otherwise. Needs no running core. */
    testRouteMachine: string;
    /** Shown while the machine route is active: how it leaves this machine and
     *  what its result compared with the tunnel answers. */
    testRouteMachineHint: string;
    testRouteGroup: string;
    /** Disabled-reason tooltip and inline hint when the tunnel route is
     *  selected but the proxy core is not running. */
    testNeedsCore: string;
    /** Shown while the machine route is active AND the OS system proxy is held by
     *  proxy core: the route follows that proxy, so it shares the node path. */
    testCurrentNode: string;
    testProbeGroup: string;
    testInUse: string;
    testCustomLabel: string;
    testCustomHint: string;
    /** `testUrlBtn` timeout outcome: the short inline verdict. The cause lives
     *  in `testUrlTimeoutHint` / `testUrlTimeoutMachineHint` (InfoTip). */
    testUrlTimeout: string;
    /** Tunnel-route timeout cause, shown in an InfoTip beside the verdict. */
    testUrlTimeoutHint: string;
    /** Machine-route timeout cause, shown in an InfoTip beside the verdict. */
    testUrlTimeoutMachineHint: string;
    /** Batch of `testUrlBtn` over every candidate endpoint. Node latency is
     *  AXIS 2 and lives on the nodes tab only. */
    testUrlBatch: string;
    /** {done} of {n} endpoints probed so far. */
    testUrlBatchRunning: string;
    /** Opens the preset picker as its own dialog layer over the endpoint dialog. */
    testManagePresets: string;
    testManageTitle: string;
    /** Selection and custom sites persist in this browser only; they never edit config. */
    testManageHint: string;
    testManageReset: string;
    /** Section heading over the built-in preset checklist in the manager. */
    testSitePresetTitle: string;
    /** Section heading over the operator-added sites in the manager. */
    testSiteCustomTitle: string;
    /** Empty state of the custom-site list. */
    testSiteEmpty: string;
    /** Name field of a custom site (optional; an empty name falls back to the host). */
    testSiteNamePlaceholder: string;
    /** Address field of a custom site; also its validation message caption. */
    testSiteUrlPlaceholder: string;
    /** Submits the new custom site row. */
    testSiteAdd: string;
    /** Rejected address that is not an http(s) URL. */
    testSiteUrlInvalid: string;
    /** Rejected address already present among the built-in or custom sites. */
    testSiteDuplicate: string;
    /** Empty grid state when every site is unticked. */
    testPresetsEmpty: string;
    coreHint: string;
    notRunning: string;
    direct: string;
  };
  ingressProxy: {
    secListener: string;
    secLog: string;
    title: string;
    saveBtn: string;
    savedNotice: string;
    savedHotNotice: string;
    enable: string;
    hint: string;
    port: string;
    portHint: string;
    socksPort: string;
    socksPortHint: string;
    socksPortNote: string;
    socksEnvNote: string;
    forwardTcp: string;
    forwardTcpRules: string;
    forwardTcpProxy: string;
    forwardTcpDirect: string;
    forwardUdp: string;
    forwardUdpReject: string;
    forwardUdpProxy: string;
    forwardUdpDirect: string;
    forwardHint: string;
    ruleTable: string;
    ruleTableHint: string;
    /** Column labels of the rule table's head row (ADR-0018). */
    ruleColMatch: string;
    ruleColIngress: string;
    ruleColEgress: string;
    ruleColActions: string;
    ingressIntercept: string;
    ingressPassthrough: string;
    ingressReject: string;
    exitDirect: string;
    exitProxy: string;
    exitAuto: string;
    exitReject: string;
    ruleDescEgressDirect: string;
    ruleDescEgressProxy: string;
    ruleDescEgressAuto: string;
    ruleDescIngressIntercept: string;
    ruleDescIngressPassthrough: string;
    ruleDescIngressReject: string;
    ruleAdd: string;
    ruleMoveUp: string;
    ruleMoveDown: string;
    ruleDormant: string;
    ruleProxyOff: string;
    ruleClaimProxyOff: string;
    ruleUpstreamInsecure: string;
    ruleNoCatchAll: string;
    ruleCatchAllIntercepts: string;
    ruleTighten: string;
    ruleTightenDone: string;
    interceptAll: string;
    interceptAllHint: string;
    interceptAllWarning: string;
    ruleClaimsBtn: string;
    ruleClaimsTitle: string;
    ruleClaimsHint: string;
    ruleClaimsColHost: string;
    ruleClaimsColPlugin: string;
    ruleClaimsColIngress: string;
    ruleClaimsGroupHosts: string;
    ruleClaimsFoldAll: string;
    ruleClaimsUnfoldAll: string;
    ruleClaimsClientNotAttachedTip: string;
    ruleClaimsFilterAll: string;
    ruleClaimsEmpty: string;
    ruleClaimsColEgress: string;
    ruleClaimsEgressFromOperator: string;
    ruleClaimsEgressFromPlugin: string;
    ruleClaimsEgressFromManifest: string;
    ruleClaimsEgressFromRule: string;
    ruleClaimsEgressFromCatchAll: string;
    ruleClaimsEgressBlinded: string;
    ruleClaimsPluginPassthroughTip: string;
    ruleClaimsEgressDrawerHint: string;
    ruleClaimsEgressInherit: string;
    ruleClaimsEgressSaved: string;
    ruleClaimsEgressControlTip: string;
    ruleClaimOwnsEgress: string;
    ruleClaimIngressBlinded: string;
    ruleProbe: string;
    ruleProbeRule: string;
    ruleProbeLoopback: string;
    ruleProbeFallback: string;
    ruleProbeClaim: string;
    ruleInvalid: string;
    ruleUnreachable: string;
    maxConnections: string;
    maxConnectionsRange: string;
    maxConnectionsHint: string;
    pattern: string;
    caBtn: string;
    caCardDetails: string;
    caCardFingerprint: string;
    caCardValidUntil: string;
    caCardCopied: string;
    /** Installed-root DETECTION (read-only, on demand — never monitoring). */
    caInvDetect: string;
    /** Config-card entry into the inventory dialog + its title. */
    caInvOpen: string;
    caInvDialogTitle: string;
    caInvHint: string;
    caInvSummary: string;
    caInvError: string;
    caInvUnknown: string;
    caInvCheckedAt: string;
    caInvTruncated: string;
    caInvActiveMissing: string;
    caInvOrphanWarn: string;
    caInvEmpty: string;
    caInvCopied: string;
    caInvActiveLocked: string;
    caInvRowActive: string;
    caInvRowOrphan: string;
    caInvColState: string;
    caInvColCert: string;
    caInvColStore: string;
    caInvColSha1: string;
    caInvColAction: string;
    caInvStoreWinUser: string;
    caInvStoreWinMachine: string;
    caInvStoreMacLogin: string;
    caInvStoreMacSystem: string;
    caInvStoreMacRoots: string;
    caInvStoreLinuxAnchor: string;
    caInvStoreLinuxBundle: string;
    caInvStoreLinuxNss: string;
    caInvHintElevation: string;
    caInvHintSourceAnchor: string;
    caInvHintNssNickname: string;
    caInvHintNoIdentity: string;
    caInvHintUnsupported: string;
    caInvFailToolMissing: string;
    caInvFailNotReadable: string;
    caInvFailUnparsed: string;
    caInvFailTooLarge: string;
    caTrustHint: string;
    caTrustTrusted: string;
    caTrustNotTrusted: string;
    caTrustUnknown: string;
    caTrustRecheck: string;
    caTrustOpenWizard: string;
    caHint: string;
    hostNote: string;
    /** Wizard heading (trust the CA → configure clients → verify). */
    helpTitle: string;
    wizardPrev: string;
    wizardNext: string;
    wizardDisabledHint: string;
    step2Title: string;
    helpStep2: string;
    helpStep2Code: string;
    /** Trust-route sub-tab labels (step 1): store install for shell clients
     *  vs process-env injection for code clients. */
    trustTabShell: string;
    trustTabCode: string;
    /** One-line note under the code tab: what the env route does. */
    trustTabCodeHint: string;
    sysInstallTitle: string;
    sysInstallWinCmd: string;
    sysInstallWinHint: string;
    sysInstallMacCmd: string;
    sysInstallLinuxCmd: string;
    sysRemoveTitle: string;
    sysRemoveWinCmd: string;
    sysRemoveWinHint: string;
    sysRemoveMacCmd: string;
    sysRemoveMacHint: string;
    sysRemoveLinuxCmd: string;
    sysRemoveNote: string;
    /** Wizard step 2 client-routing sub-tabs: env vars (default) / OS proxy (optional). */
    clientTabEnv: string;
    clientTabOs: string;
    step3Title: string;
    helpStep3: string;
    step4Title: string;
    helpStep4: string;
    helpStep4Code: string;
    helpNotes: string;
    statusRunning: string;
    statusRestartPending: string;
    statusStopPending: string;
    statusDisabled: string;
    statusError: string;
    /** The two listeners a start failure can name (ADR-0060 revision 2026-12-19). */
    listenerHttp: string;
    listenerSocks5: string;
    failPortInUse: string;
    failPortInUseHolder: string;
    failBindRefused: string;
    failGeneric: string;
    failSiblingClosedSuffix: string;
    failRetryingSuffix: string;
    failPortInUseHint: string;
    retryBtn: string;
    applyBtn: string;
    restartDone: string;
    restartStopped: string;
    restartRefused: string;
    statusApplyPending: string;
  };
  protoLog: {
    dec: {
      hex: string;
      text: string;
      json: string;
      image: string;
      pdf: string;
      dissector: string;
    };
  };
  proxyHosts: {
    title: string;
    hint: string;
    search: string;
    kind: string;
    kindHttp: string;
    kindConnect: string;
    kindPlugin: string;
    range: string;
    rangeAll: string;
    range1h: string;
    range24h: string;
    range7d: string;
    auto: string;
    autoHint: string;
    refresh: string;
    colHost: string;
    colRequests: string;
    colErrors: string;
    colReqBytes: string;
    colResBytes: string;
    colFirstSeen: string;
    colLastSeen: string;
    breakdown: string;
    empty: string;
    noMatch: string;
    sortHint: string;
    sortBy: string;
    sortAsc: string;
    sortDesc: string;
  };
  proxyLog: {
    clearLiveNote: string;
    clearLiveDone: string;
    rpcMethodHint: string;
    encProto: string;
    encJson: string;
    colDecoder: string;
    capturedBy: string;
    downloadRaw: string;
    exportDecoded: string;
    exportDecodedHint: string;
    copyBody: string;
    bodyCopied: string;
    exportWindowedHint: string;
    previewWindowed: string;
    bodyTruncated: string;
    colReqBytes: string;
    colResBytes: string;
    colReqBytesHint: string;
    colResBytesHint: string;
    colProto: string;
    colHost: string;
    colMethod: string;
    colPath: string;
    fProto: string;
    fRpc: string;
    rowCount: string;
    newRows: string;
    rpcConnect: string;
    rpcGrpc: string;
    protoH1: string;
    protoH2: string;
    protoWs: string;
    title: string;
    hint: string;
    clearPersistHint: string;
    clearPersistNote: string;
    clearPersistScope: string;
    deleting: string;
    deleteProgress: string;
    deleteBusy: string;
    histFilterHint: string;
    modeLive: string;
    modeHistory: string;
    histEmpty: string;
    onChip: string;
    offChip: string;
    auto: string;
    /** Short state tokens for the Mihomo page header pill ("OS proxy · <token>"):
     *  the state vocabulary without its own "system proxy" prefix. */
    autoHint: string;
    refresh: string;
    clear: string;
    clearConfirmTitle: string;
    clearConfirmDesc: string;
    persistSwitch: string;
    persistHint: string;
    persistDays: string;
    clearDone: string;
    empty: string;
    colTime: string;
    colKind: string;
    colStatus: string;
    colMs: string;
    kindHttp: string;
    kindConnect: string;
    reqHeaders: string;
    resHeaders: string;
    reqBody: string;
    resBody: string;
    truncated: string;
    detailNone: string;
    detailTitle: string;
    search: string;
    fKind: string;
    noBodyStatus: string;
    fMethod: string;
    fStatus: string;
    fHost: string;
    fPath: string;
    fReset: string;
    noMatch: string;
    tabReq: string;
    tabRes: string;
    sortTimeHint: string;
    captureEmpty: string;
    /** Link label in the settings page's log section: opens the log page. */
    openLog: string;
    hexLoadFailed: string;
    copyUrl: string;
    urlCopied: string;
    copyCurl: string;
    curlCopied: string;
    copyFailed: string;
    switch: string;
    switchHint: string;
    sysTitle: string;
    sysHint: string;
    gpSocksLabel: string;
    gpForwardSummary: string;
    sysStateOn: string;
    sysStateOff: string;
    sysStateExternal: string;
    sysStateStale: string;
    sysStateUnsupported: string;
    sysStateUnreadable: string;
    sysStaleHint: string;
    /** Config-tab warning when the ingress proxy is off but the OS proxy still
     *  points at OCR (or a snapshot is pending): badge / hint / direct clear. */
    sysClearBarTitle: string;
    sysClearBarHint: string;
    sysClearBarBtn: string;
    sysEnableBtn: string;
    sysEnableFailed: string;
    sysReadError: string;
    sysClearBtn: string;
    sysOverrideLabel: string;
    sysUnsupportedNote: string;
    /** Dedicated Global Proxy page: one machine-wide slot, ONE OCR target
     *  (the ingress proxy). */
    sysPageIntro: string;
    sysForwardTitle: string;
    /** Global Proxy page: capture-mode chooser (system proxy / TUN). */
    gpModeTitle: string;
    gpModeSystemDesc: string;
    gpModeTunTitle: string;
    gpModeTunDesc: string;
    gpModeTunReq: string;
    gpModeTunUnavailable: string;
    gpModeTunReasonPlatform: string;
    gpModeTunReasonBinary: string;
    gpModeTunReasonPrivilege: string;
    /** Enabling TUN asks once for administrator authorization of the proxy core; the gateway stays unprivileged. */
    gpModeTunElevationNote: string;
    gpModeTunErrElevationDeclined: string;
    gpModeTunErrElevationUnavailable: string;
    gpModeTunReasonDriver: string;
    gpModeTunGuideTitle: string;
    gpModeTunGuideWin: string;
    gpModeTunGuideUnix: string;
    gpModeTunStaleBadge: string;
    gpModeTunStaleHint: string;
    /** TUN was the chosen mode but did not start after a gateway restart. */
    gpModeTunNotStartedBadge: string;
    gpModeTunRestartHint: string;
    gpModeTunRestartNotice: string;
    gpModeTunRestartNoticeAction: string;
    gpModeTunRestoringBadge: string;
    gpModeTunRestoringHint: string;
    gpModeTunRestoringNotice: string;
    gpModeTunErrClear: string;
    /** Another application's TUN is capturing the machine; the device name rides as detail. */
    gpModeTunErrConflict: string;
    /** Clearing a system proxy another application set (no capture of ours is active). */
    gpClearExternalTitle: string;
    gpClearExternalDesc: string;
    gpClearExternalDone: string;
    /** On-demand diagnostic: the TUN adapters on this machine and which one is carrying Internet traffic. */
    gpTunAdaptersBtn: string;
    gpTunAdaptersTitle: string;
    gpTunAdaptersColName: string;
    gpTunAdaptersColStatus: string;
    gpTunAdaptersUp: string;
    gpTunAdaptersDown: string;
    gpTunAdaptersCapturing: string;
    gpTunAdaptersNone: string;
    gpTunAdaptersConflict: string;
    gpTunAdaptersIdle: string;
    /** The routed adapter is OCR's own running capture, not another application's. */
    gpTunAdaptersOwn: string;
    gpTunAdaptersOwnHint: string;
    gpTunAdaptersFailed: string;
    /** Uninstalling the Wintun adapters earlier clients left behind: the
     *  button opens a dialog, nothing goes unless it is ticked there, one OS
     *  administrator prompt, the result read back. */
    gpTunAdaptersRemoveBtn: string;
    /** The dialog's action: how many ticked adapters will be uninstalled. */
    gpTunAdaptersRemoveBtnSelected: string;
    /** Accessible names of the dialog's header box and of a row's box. */
    gpTunAdaptersSelectAll: string;
    gpTunAdaptersSelectOne: string;
    /** Dialog title (it asks) and its instruction line. */
    gpTunAdaptersRemoveTitle: string;
    gpTunAdaptersRemoveDesc: string;
    /** Appended when a disconnected adapter will be left alone (TAP-Windows). */
    gpTunAdaptersRemoveTapNote: string;
    gpTunAdaptersRemoveDone: string;
    gpTunAdaptersRemovePartial: string;
    /** Ticked adapters that were no candidates at the moment of the call. */
    gpTunAdaptersRemoveSkipped: string;
    gpTunAdaptersRemoveNothing: string;
    gpTunAdaptersRemoveDeclined: string;
    gpTunAdaptersRemoveUnavailable: string;
    gpTunAdaptersRemoveFailed: string;
    gpModeTunErrPort: string;
    gpModeTunErrStart: string;
    gpModeTunErrStop: string;
    gpModeTunErrCore: string;
    gpModeTunErrUdpEgress: string;
    gpModeTunIngressLabel: string;
    gpModeTunDirectLabel: string;
    gpModeTunEnableBtn: string;
    gpModeTunInstallBtn: string;
    gpModeTunInstallDone: string;
    gpModeTunInstallFailed: string;
    gpModeUnavailableBadge: string;
    /** Global Proxy page: shell env-variable guide dialog (set + clear). */
    shellGuideOpen: string;
    shellGuideTitle: string;
    shellGuideHint: string;
    shellGuideSetLabel: string;
    shellGuideClearLabel: string;
    /** Global Proxy page: read-only URL path probe dialog. */
    gpProbeOpen: string;
    gpProbeTitle: string;
    gpProbeSubtitle: string;
    gpProbeInputLabel: string;
    gpProbePlaceholder: string;
    gpProbeRun: string;
    gpProbeRunning: string;
    gpProbeInvalid: string;
    gpProbeFailed: string;
    gpProbeStepCapture: string;
    gpProbeStepIngress: string;
    gpProbeStepDns: string;
    gpProbeStepEgress: string;
    gpProbeStepTarget: string;
    gpProbeDnsLocal: string;
    gpProbeDnsLocalEmpty: string;
    gpProbeCaptureLoopback: string;
    gpProbeCaptureTun: string;
    gpProbeCaptureSystemProxy: string;
    gpProbeCaptureSystemProxyBypass: string;
    gpProbeCaptureInactive: string;
    gpProbeCaptureStale: string;
    gpProbeCaptureExternal: string;
    gpProbeCaptureUnsupported: string;
    gpProbeEntryHttp: string;
    gpProbeEntrySocks: string;
    gpProbeEntryLine: string;
    gpProbeIngressDisabled: string;
    gpProbeIngressDown: string;
    gpProbeDnsCore: string;
    gpProbeDnsCoreEmpty: string;
    gpProbeDnsNotRunning: string;
    gpProbeDnsTimeout: string;
    gpProbeDnsDisabled: string;
    gpProbeDnsFailed: string;
    gpProbeEgressProxyMihomo: string;
    gpProbeEgressProxyManual: string;
    gpProbeEgressDirect: string;
    gpProbeEgressHostRuleDirect: string;
    gpProbeEgressHostRuleProxyTarget: string;
    gpProbeEgressHostRuleProxyPrimary: string;
    gpProbeEgressDirectTunBypass: string;
    gpProbeEgressRejected: string;
    gpProbeEgressBlockedNoEndpoint: string;
    gpProbeEgressBlockedDirect: string;
    gpProbeEgressBlockedUpstream: string;
    /** Global Proxy page: unified exit action (optional deep cleanup). */
    gpExitTitle: string;
    gpExitDesc: string;
    gpExitTunDesc: string;
    gpExitTunIdleDesc: string;
    gpExitDeepOption: string;
    gpExitDone: string;
    gpExitFailed: string;
    /** Global Proxy page: machine-wide leftover cleanup. */
    gpCleanupBtn: string;
    gpCleanupTitle: string;
    gpCleanupDesc: string;
    gpCleanupDone: string;
    gpCleanupNone: string;
    gpCleanupPartial: string;
    /** Deep cleanup needed an administrator consent the operator declined. */
    gpCleanupDeclined: string;
    /** Deep cleanup needed a consent this session cannot show. */
    gpCleanupUnavailable: string;
    /** Heading over the copyable manual commands that finish what was left behind. */
    gpCleanupManualHint: string;
    sysForwardOff: string;
    sysForwardRestartPending: string;
    sysOpenPage: string;
    sysActiveBtn: string;
    sysCurrentLabel: string;
  };
  combos: {
    title: string;
    saveBtn: string;
    savedNotice: string;
    addCombo: string;
    /** Header action that groups the physical catalog by display name and
     *  lets the operator check which groups become combos. */
    autoCreate: string;
    autoTitle: string;
    autoHint: string;
    /** Auto-create default order (first = leader); existing combos keep theirs. */
    autoOrderHint: string;
    /** Points at the Providers page, where the Priority dialog lives. */
    autoProviderPriorityFromCards: string;
    autoSelectAll: string;
    autoClear: string;
    /** {count} = number of checked groups. */
    autoCreateBtn: string;
    autoEmpty: string;
    /** Filter box over auto-create groups (matches label, id or member id). */
    autoFilterPlaceholder: string;
    autoFilterClear: string;
    /** Auto-create empty result after filtering. */
    autoNoMatch: string;
    /** Auto-create found an existing combo with the derived id. */
    autoUpdateExisting: string;
    /** Auto-create row disabled because the derived id is empty. */
    autoConflictEmpty: string;
    /** Tooltip marking a member whose provider has no live credential. */
    autoOfflineMember: string;
    /** Header action that opens the AI regrouping dialog. */
    smartCreate: string;
    smartTitle: string;
    smartHint: string;
    /** Button inside the name-based picker that opens the AI regroup view. */
    autoAiOpen: string;
    autoAiHint: string;
    autoAiDecider: string;
    autoAiRun: string;
    /** Re-run label once an AI preview already exists. */
    autoAiRerun: string;
    autoAiBusy: string;
    /** Shown before the first AI run. */
    autoAiPrompt: string;
    /** {count} = number of groups in the AI's proposed partition. */
    autoAiApplied: string;
    autoAiBadge: string;
    autoAiFailed: string;
    newCombo: string;
    edit: string;
    /** Card action: apply the saved provider preference to one member chain. */
    reorderByPriority: string;
    reorderTitle: string;
    /** {combo} slot receives the combo id. */
    reorderConfirm: string;
    reorderUnchanged: string;
    reorderNoPriority: string;
    deleteTitle: string;
    comboId: string;
    membersUnit: string;
    comboIdPlaceholder: string;
    selection: string;
    selPriority: string;
    selWeighted: string;
    selRoundRobin: string;
    members: string;
    /** Placeholder for the always-present blank add-row at the list bottom. */
    addRowPlaceholder: string;
    memberCount: string;
    /** Add-row toggle that swaps the model picker for the wildcard input. */
    quickAdd: string;
    patternPlaceholder: string;
    /** Commit-button label while the wildcard box has no usable hit yet. */
    patternAdd: string;
    /** Tooltip of the quick-add toggle: preview first, existing members skipped. */
    patternHint: string;
    /** Caption for the preview chips that are already in the chain. */
    patternSkipped: string;
    /** Wildcard hit, but nothing left to add. */
    patternAllPresent: string;
    patternAdded: string;
    /** Live hit-list line before the operator confirms the bulk append. */
    patternPreview: string;
    patternConfirm: string;
    patternNoMatch: string;
    noteLabel: string;
    notePlaceholder: string;
    memberPlaceholder: string;
    weight: string;
    moveUp: string;
    moveDown: string;
    dragSort: string;
    unregisteredWarn: string;
    inactiveBadge: string;
    inactiveWarn: string;
    disabledBadge: string;
    disabledWarn: string;
    disableBtn: string;
    enableBtn: string;
    warnReservedId: string;
    warnShadowModel: string;
    empty: string;
    warnEmptyId: string;
    warnDupId: string;
    warnNoMembers: string;
    /** Every configured member failed the registration probe — the routing
     *  path fail-fasts this combo; the card names the provider re-pull fix. */
    warnAllUnregistered: string;
    warnEmptyMember: string;
    warnDupMember: string;
    showMoreMembers: string;
    collapseMembers: string;
    testBtn: string;
    /** {n} slot receives a fmtLatency duration label ("3.5s"), not raw ms. */
    testOk: string;
    testOkFailover: string;
    testFailed: string;
    testInactive: string;
  };
  /** The registry-driven marketplace (ADR-0037): one card per GitHub repository
   *  the operator's `plugins/registry.json` names. */
  pluginMarket: {
    title: string;
    desc: string;
    refresh: string;
    refreshHint: string;
    loadFail: string;
    backToInstalled: string;
    /** Entry point for a plugin AUTHOR: the guide that explains how to write a
     *  plugin and get the repository listed (a GitHub URL — a packaged install
     *  has no local `docs/`). */
    authorGuide: string;
    authorGuideHint: string;
    authorGuideLead: string;
    empty: string;
    noMatch: string;
    count: string;
    /** The same label for EXACTLY one. English and the Romance/Germanic locales
     *  inflect, so `{n} plugins` renders as "1 plugins" — this key exists to say
     *  "1 plugin" without a pluralization library. Rendered with NO arguments. */
    countOne: string;
    searchPlaceholder: string;
    filterInstalled: string;
    /** Only the plugins a SOURCE scan found — the official registry's rows are
     *  excluded. `{n}` is how many the current market has. */
    filterScanned: string;
    /** Tooltip: what "third-party" means, since the label is now a category. */
    filterScannedHint: string;
    install: string;
    update: string;
    installed: string;
    updateBadge: string;
    installedDetail: string;
    incompatible: string;
    incompatibleHint: string;
    unreadable: string;
    noDescription: string;
    /** Same plugin `id` claimed by more than one repository — the id is the
     *  install identity, so neither card is installable until one is removed. */
    conflictBadge: string;
    conflictHint: string;
    noPackage: string;
    source: string;
    fromRelease: string;
    fromRepo: string;
    stars: string;
    /** Where the registry was read from — `{origin}` is one of the three
     *  `registryOrigin` labels, `{file}` the absolute path. */
    registryFrom: string;
    registryOrigin: {
      env: string;
      home: string;
      repo: string;
    };
    /** The OFFICIAL registry pull (ADR-0037 §12): the read-only URL, the switch
     *  and the last attempt's verdict. A failed pull keeps the local file
     *  serving, so the failure is reported beside this field and never as a
     *  market problem. */
    registryUrlTitle: string;
    registryUrlDesc: string;
    registrySyncOn: string;
    registrySyncOnHint: string;
    registrySyncOff: string;
    registrySyncOffHint: string;
    registrySynced: string;
    /** The collapsed panel's toggle (it is closed by default). */
    registryPanelExpand: string;
    registryPanelCollapse: string;
    registrySyncedAt: string;
    registrySyncFailed: string;
    registrySaveFail: string;
    stale: string;
    fetchedAt: string;
    /** The market's egress switch: read GitHub directly or through the outbound proxy. */
    egressDirect: string;
    egressDirectHint: string;
    egressProxy: string;
    egressProxyHint: string;
    egressSaved: string;
    egressSaveFail: string;
    /** How the registry entry is installed: the published zip, or a source build. */
    method: {
      release: string;
      code: string;
    };
    methodHint: {
      release: string;
      code: string;
    };
    /** `code` rows: where the build reads from, and whether it can run here. */
    buildFromSource: string;
    buildToolsReady: string;
    buildToolsMissing: string;
    buildToolsMissingShort: string;
    /** `code` rows: the version picker (latest = the branch, older = a tag). */
    versionLatest: string;
    versionTag: string;
    sourceButton: string;
    sourceSync: string;
    official: string;
    fromSourceHint: string;
    fromSource: string;
    officialHint: string;
    /** Why re-scanning costs an API call per repository, and that it REPLACES
     *  the previous index. Used as the sync button's tooltip. */
    sourceSyncHint: string;
    /** Sync button in-progress label and the result/failure toasts. */
    sourceSyncing: string;
    sourceSynced: string;
    sourceSyncFail: string;
    /** Visible but not a plugin — answers "I authorised a lot, why so few?". */
    sourceSyncNotPlugins: string;
    sourceSyncSummary: string;
    sourceSyncNotBuilt: string;
    sourceSyncAt: string;
    sourceEdit: string;
    sourceEditOk: string;
    sourceEditFail: string;
    sourceAddTitle: string;
    sourceEditTitle: string;
    sourceFormHint: string;
    sourceTargetRenameHint: string;
    sourceRemoveConfirm: string;
    sourceRemoveConfirmDetail: string;
    sourceTokenKeep: string;
    sourceTokenReplace: string;
    sourceTokenClear: string;
    sourceScanOk: string;
    sourceScanNotPlugins: string;
    /** Visible in the listing but not READABLE (`403`) — a permission answer. */
    sourceScanForbidden: string;
    sourceScanNever: string;
    sourceTitle: string;
    sourceSubtitle: string;
    sourceDesc: string;
    sourceListTitle: string;
    sourceListDesc: string;
    sourceListEmpty: string;
    sourceTarget: string;
    sourceTargetPlaceholder: string;
    sourceTargetHint: string;
    sourceLabel: string;
    sourceLabelPlaceholder: string;
    sourceLabelRequired: string;
    sourceAdd: string;
    sourceAdded: string;
    sourceAddFail: string;
    sourceRemove: string;
    sourceRemoved: string;
    sourceRemoveFail: string;
    sourceTargetRequired: string;
    sourceToken: string;
    sourceTokenPlaceholder: string;
    sourceTokenHint: string;
    sourcePublic: string;
    sourcePublicHint: string;
    sourceAuth: string;
    sourceAuthHint: string;
    sourceHintOn: string;
    sourceHintOff: string;
    /** Drawer form state. */
    sourceSaving: string;
    problem: {
      /** The copy-paste registry shape shown when none is found. */
      sample: string;
      /** A broken OFFICIAL registry beside cards a source scan still produced. */
      sourceOnly: string;
      'no-registry': {
        title: string;
        desc: string;
      };
      'malformed-registry': {
        title: string;
        desc: string;
      };
      'empty-registry': {
        title: string;
        desc: string;
      };
      /** `egress: 'proxy'` with no usable endpoint — refused, never direct. */
      'egress-unavailable': {
        title: string;
        desc: string;
      };
    };
  };
  /** The plugin family's tab strip: one nav entry, four views of one subject. */
  pluginFamily: {
    label: string;
    installed: string;
    market: string;
    updates: string;
    activity: string;
  };
  pluginPage: {
    title: string;
    desc: string;
    reload: string;
    reloadOk: string;
    reloadRegistered: string;
    install: string;
    installing: string;
    installOk: string;
    /** An upload stored on disk but refused at load (ADR-0036 parking). */
    installParked: string;
    uninstall: string;
    uninstallConfirm: string;
    uninstallConfirmDetail: string;
    /** Uninstall also removes the provider defs the package registered. */
    uninstallPurgeConfig: string;
    uninstallOk: string;
    uninstallFail: string;
    installFail: string;
    download: string;
    downloadFail: string;
    downloadOk: string;
    reloadFail: string;
    colLoadedAt: string;
    empty: string;
    searchPlaceholder: string;
    noMatch: string;
    colName: string;
    colVersion: string;
    apiVersionLabel: string;
    apiVersionTip: string;
    colType: string;
    colWires: string;
    colStatus: string;
    colActions: string;
    statusAll: string;
    statusLoaded: string;
    statusIncompatible: string;
    incompatibleHint: string;
    envTitle: string;
    envCheck: string;
    envCheckHint: string;
    envChecking: string;
    envOk: string;
    envCheckedAt: string;
    envStale: string;
    envOptional: string;
    envHint: string;
    envBadge: string;
    envAck: string;
    envUnack: string;
    envAckHint: string;
    statusError: string;
    sourceDev: string;
    sourcePackaged: string;
    statusDisabled: string;
    disable: string;
    disableOk: string;
    disableFail: string;
    enable: string;
    enableOk: string;
    enableFail: string;
    typeModelService: string;
    typeClientGateway: string;
    typeClientAdapter: string;
    typeLocalEngine: string;
    typeAll: string;
    settings: string;
    changelog: string;
    changelogTitle: string;
    changelogCurrent: string;
    configTitle: string;
    configSave: string;
    configSaved: string;
    gatewayModelsMoved: string;
    cursorOpenClients: string;
    configInvalid: string;
    configWarnings: string;
    configEmpty: string;
    /** The core-injected outbound-egress switch (ADR-0018 Revision 5) on a
     *  client-gateway: its host-egress sentence and the three state labels. */
    egressTitle: string;
    egressDesc: string;
    /** The same switch on a MODEL-SERVICE package, where the traffic is the
     *  wire's own dials rather than claimed hosts (ADR-0022 amendment). A
     *  separate pair because "every host this plugin claims" would be a false
     *  sentence on a package that claims no host. */
    egressWireTitle: string;
    egressWireDesc: string;
    egressInherit: string;
    egressProxy: string;
    egressDirect: string;
    captureTitle: string;
    captureDesc: string;
    configAddModel: string;
    configModeQuick: string;
    configModeAdvanced: string;
    configExpand: string;
  };
  /** The version monitor: installed plugins vs. their repositories. */
  pluginUpdates: {
    title: string;
    desc: string;
    check: string;
    checking: string;
    loadFail: string;
    upgrade: string;
    upgradeAll: string;
    upgradingAll: string;
    nothingToUpgrade: string;
    noUpdates: string;
    noneCurrent: string;
    sectionAvailable: string;
    sectionCurrent: string;
    sectionUnmonitored: string;
    unmonitoredDesc: string;
    colInstalled: string;
    colAvailable: string;
    colSource: string;
    upgradedOne: string;
    upgradedAll: string;
    upgradedSome: string;
    upgradeFail: string;
    checkedAt: string;
    toMarket: string;
  };
  /** Job-level plugin activity log (day JSONL under plugins/activity/<id>/). */
  pluginActivity: {
    title: string;
    desc: string;
    pickPlugin: string;
    refresh: string;
    refreshing: string;
    loading: string;
    loadFail: string;
    empty: string;
    noPlugins: string;
    unavailable: string;
    colTime: string;
    colLevel: string;
    colKind: string;
    colMessage: string;
    allPlugins: string;
    colPlugin: string;
    loadOlder: string;
    filterFrom: string;
    filterTo: string;
    filterClear: string;
    clearLog: string;
    clearTitle: string;
    clearWarn: string;
    clearScope: string;
    clearRangeHint: string;
    clearDone: string;
    clearNothing: string;
    clearFail: string;
    level: {
      info: string;
      warn: string;
      error: string;
    };
  };
  downloads: {
    title: string;
    preparing: string;
    downloading: string;
    saving: string;
    done: string;
    failed: string;
    canceled: string;
    openFolder: string;
    copyPath: string;
    clearDone: string;
  };
  catalogPage: {
    title: string;
    subtitle: string;
    subtitleMerge: string;
    viewJson: string;
    viewStructured: string;
    ocrViewGroup: string;
    ocrViewGroupHint: string;
    ocrViewFlat: string;
    ocrViewFlatHint: string;
    jsonTruncated: string;
    copyJson: string;
    jsonCopied: string;
    refreshAll: string;
    refreshing: string;
    addSource: string;
    colSource: string;
    colUrl: string;
    colType: string;
    colPriority: string;
    colRecords: string;
    colSync: string;
    colEnabled: string;
    colActions: string;
    statusNetwork: string;
    statusCache: string;
    statusStale: string;
    statusNone: string;
    statusDisabled: string;
    builtinBadge: string;
    builtinHint: string;
    neverSynced: string;
    refresh: string;
    remove: string;
    removeTitle: string;
    removeConfirm: string;
    removed: string;
    enabledOn: string;
    enabledOff: string;
    refreshed: string;
    refreshedAll: string;
    addTitle: string;
    fieldId: string;
    fieldIdPlaceholder: string;
    fieldType: string;
    fieldUrl: string;
    fieldUrlPlaceholder: string;
    fieldPriority: string;
    fieldEnabled: string;
    submit: string;
    cancel: string;
    added: string;
    warnRequired: string;
    typeProviderCatalog: string;
    typeModelList: string;
    typeOpenAICompatible: string;
    ocrEditTitle: string;
    ocrEditHint: string;
    ocrEditSave: string;
    ocrEditRestore: string;
    ocrEditSaved: string;
    ocrEditRestored: string;
    capToolCall: string;
    capReasoning: string;
    capTemperature: string;
    ocrEditEfforts: string;
    ocrEditModalities: string;
    ocrEditModIn: string;
    ocrEditModOut: string;
    ocrEditNpm: string;
    ocrEditAddVariant: string;
    ocrEditDefaultEffort: string;
    /** Save-time validation: default effort is outside the declared levels. */
    ocrDefaultEffortNotInLadder: string;
    ocrEditRemoveVariant: string;
    ocrEditNpmHint: string;
    ocrEditNpmFollow: string;
    dataColCacheRead: string;
    dataColCacheWrite: string;
    dataColOutputLimit: string;
    typeCustom: string;
    mapLabel: string;
    mapPlaceholder: string;
    mapHint: string;
    mapInvalid: string;
    mapNeedId: string;
    empty: string;
    viewData: string;
    dataTitle: string;
    dataSearch: string;
    dataColProvider: string;
    dataColModel: string;
    dataColName: string;
    dataColInput: string;
    dataColOutput: string;
    dataColCtx: string;
    dataModelsUnit: string;
    dataProviders: string;
    dataModelsN: string;
    dataFetchedAt: string;
    dataEmpty: string;
    dataTruncated: string;
    dataLoading: string;
    syncIntervalLabel: string;
    syncIntervalHint: string;
    nextSyncHint: string;
    syncIntervalSaved: string;
    iv30m: string;
    iv1h: string;
    iv6h: string;
    iv12h: string;
    iv24h: string;
    iv7d: string;
    close: string;
    tabSources: string;
    tabCatalog: string;
    ocrTitle: string;
    ocrHint: string;
    ocrLocked: string;
    ocrOnlyLockedHint: string;
    ocrHidden: string;
    ocrOnlyHiddenHint: string;
    ocrNoHidden: string;
    ocrNoLocked: string;
    ocrLocal: string;
    /** Sort-control label (both tabs of the sources page). */
    sortLabel: string;
    sortDefault: string;
    sortPriority: string;
    sortId: string;
    sortRecords: string;
    sortSynced: string;
    sortStatus: string;
    sortModelCount: string;
    sortLockedCount: string;
    sortModelName: string;
    sortPriceAsc: string;
    sortContextDesc: string;
  };
  tokenSaver: {
    title: string;
    subtitle: string;
    saveBtn: string;
    savedNotice: string;
    hint: string;
    rtkTitle: string;
    rtkEnable: string;
    rtkDesc: string;
    headroomTitle: string;
    headroomEnable: string;
    headroomDesc: string;
    headroomStepInstall: string;
    headroomStepRun: string;
    headroomStepNote: string;
    headroomCacheNote: string;
    headroomDocs: string;
    headroomDashboard: string;
    headroomUrl: string;
    headroomTimeout: string;
    headroomAutoStart: string;
    headroomAutoStartShort: string;
    headroomSidecarLabel: string;
    headroomStatusChecking: string;
    headroomStatusRunning: string;
    headroomStatusStopped: string;
    headroomStartBtn: string;
    headroomStopBtn: string;
    headroomStarted: string;
    headroomReused: string;
    headroomStopped: string;
    headroomErrUrlMissing: string;
    headroomErrNotLoopback: string;
    headroomErrSpawnFailed: string;
    headroomErrSpawnExited: string;
    headroomErrNotReady: string;
    headroomErrDisabled: string;
    headroomErrPidUnknown: string;
    headroomErrKillFailed: string;
    cavemanTitle: string;
    cavemanEnable: string;
    cavemanDesc: string;
    cavemanLevel: string;
  };
  auto: {
    flowRoute: string;
    flowRouteHint: string;
    flowJudge: string;
    flowJudgeHint: string;
    flowFallback: string;
    flowFallbackHint: string;
    title: string;
    modeTitle: string;
    modeSmart: string;
    modeCost: string;
    modeQuality: string;
    modeHint: string;
    costEscalationLabel: string;
    costEscalationFallback: string;
    costEscalationNever: string;
    costEscalationHint: string;
    judgeTitle: string;
    judgeEnable: string;
    /** `routing.auto.workProfile` selector — which criteria variant the judge
     *  reads (ADR-0001 §4a). Criteria TEXT only: it never moves the default
     *  tier, the adoption floor, the allowed tiers or the cost ceiling. */
    workProfileLabel: string;
    workProfileAuto: string;
    workProfileCoding: string;
    workProfileGeneral: string;
    workProfileHint: string;
    judgeModelLabel: string;
    judgeModelFollow: string;
    judgeModelHint: string;
    judgeModelEffective: string;
    judgeModelUnset: string;
    /** The resolved candidate chain (backend `providers/decider-candidates.ts`):
     *  shown because a combo or a tier alias is a LIST, never a single blind
     *  pick. Health only reorders the chain — an unhealthy candidate is tried
     *  last, so it appears here marked, never missing. */
    judgeChain: string;
    judgeChainDown: string;
    /** Tail marker when the chain is longer than the strip names (a tier alias
     *  can stand for forty-odd pool members). */
    judgeChainMore: string;
    judgeTimeoutLabel: string;
    judgeTimeoutHint: string;
    decisionLastFail: string;
    judgeEffortDecision: string;
    judgeEffortDecisionHint: string;
    judgeCollectEnable: string;
    judgeCollectHint: string;
    judgeCollectSize: string;
    judgeCollectPaused: string;
    judgeCollectArchive: string;
    judgeCollectArchiveConfirm: string;
    judgeCollectArchived: string;
    collectTitle: string;
    cacheTitle: string;
    saveDirty: string;
    cacheEnable: string;
    cacheTtl: string;
    cacheMax: string;
  };
  yaml: {
    title: string;
    reload: string;
    save: string;
    /** Optional: only zh-CN and en ship the comment-panel copy; other locales fall back to en. */
    commentsTitle: string;
    commentsHint: string;
    commentsTruncated: string;
    desc: string;
    savedNotice: string;
    filterPlaceholder: string;
  };
  /** Local Models console: engine catalog, dependency probe, install/uninstall. */
  localModels: {
    moreEngines: string;
    description: string;
    refresh: string;
    detectTitle: string;
    detectAction: string;
    detecting: string;
    detectHint: string;
    gpusLabel: string;
    noGpu: string;
    fitNoProbe: string;
    fitFiltering: string;
    fitMatched: string;
    recommended: string;
    recommendNone: string;
    checkMissing: string;
    notInstalled: string;
    installed: string;
    targetLabel: string;
    targetAuto: string;
    install: string;
    reinstall: string;
    /** Upgrade an installed build to the version the current release ships. */
    update: string;
    updateAvailableHint: string;
    updateHint: string;
    updateDone: string;
    installing: string;
    uninstall: string;
    uninstallConfirmTitle: string;
    uninstallConfirmDesc: string;
    binariesLabel: string;
    /** A declared companion file (a vision encoder) that this
     *  build no longer ships; `{part}` is the file name. */
    buildMissing: string;
    /** Why the row says it: the feature degrades, and a reinstall restores it. */
    buildMissingHint: string;
    installedAt: string;
    stageResolve: string;
    latestRelease: string;
    sourceVersion: string;
    targetUnavailable: string;
    targetNeeds: string;
    errAssetMissing: string;
    errVersionMissing: string;
    errReleaseLookup: string;
    errReleaseLookupRateLimited: string;
    errUnpackFailed: string;
    errUnsupportedPlatform: string;
    stageDownload: string;
    stageExtract: string;
    stageExtractPct: string;
    stageFinalize: string;
    installingPct: string;
    installingSize: string;
    installDone: string;
    installCancelled: string;
    installCancelLocked: string;
    installFailed: string;
    uninstalled: string;
    resumableHint: string;
    /** Installation assets (ADR-0045 §7): the front-end runtime every launch
     *  goes through, and the per-geometry shape engines. */
    assetTitle: string;
    assetHint: string;
    /** Shared row titles; the engine's declaration names the key. */
    assetVersionUnknown: string;
    assetPinned: string;
    assetPinnedHint: string;
    /** Derived asset (auto-written by installing the engine, not a separate
     *  download): shown as a status detail with no install/remove action. */
    assetDerivedHint: string;
    assetNoArchive: string;
    assetRemove: string;
    assetRemoveConfirmTitle: string;
    assetRemoveConfirmDesc: string;
    assetRemoveFailed: string;
    assetRemoved: string;
    assetInstallDone: string;
    assetInstallFailed: string;
    /** Modal shown when an engine's install preflight reports missing build tools. */
    toolchainGuideTitle: string;
    toolchainGuideIntro: string;
    toolchainGuideCommand: string;
    toolchainGuideHint: string;
    toolchainGuideClose: string;
    descLlamacpp: string;
    /** HuggingFace marketplace (search → expand repo → download a GGUF). */
    marketTitle: string;
    marketSource: string;
    /** The Hub search row's source-site icon: opens the repo on the hub host. */
    openOnHub: string;
    /** Installed-row repo id: opens the model's version ladder in the market. */
    openInMarket: string;
    marketSearchPlaceholder: string;
    marketHint: string;
    /** Search tab: the button that opens the hot-keyword / history dialog. */
    marketHot: string;
    /** Recent queries kept client-side; `Empty` when none ran yet, `Clear` empties them. */
    marketHistory: string;
    marketHistoryEmpty: string;
    marketHistoryClear: string;
    searchAction: string;
    /** Shown (with a spinner) while a market search is in flight. */
    searching: string;
    marketEmpty: string;
    /** The use-case pills hid every result ({cat} is the pill's label) — the
     *  query itself matched, so the copy must not blame the keyword. */
    marketCatEmpty: string;
    /** The engine's own catalog tab, labelled with the engine's own name plus
     *  the engine axis. "Official" was dropped: the table is the vendor's
     *  declaration, not a gateway endorsement. */
    tabEngine: string;
    catalogHint: string;
    /** Shown (with a spinner) inside the catalog tab while its table loads. */
    catalogLoading: string;
    /** The named engine ships no model table in this build. */
    catalogUnavailable: string;
    catalogSearchPlaceholder: string;
    /** Shows the query back when the filter keeps no family and no size. */
    catalogNoMatch: string;
    /** Accessible label of the compatibility filter's chip group. */
    catalogKindLabel: string;
    catalogKindAll: string;
    /** GGUF: llama.cpp serves it directly; this engine reads or packs it. */
    catalogKindGeneral: string;
    catalogKindGeneralHint: string;
    /** Engine-native pack (.bin): only this engine runs it. */
    catalogKindDedicated: string;
    catalogKindDedicatedHint: string;
    /** Short row tag for a general family (the filter chip keeps the long label). */
    catalogKindGeneralTag: string;
    /** Short row tag for a dedicated family. */
    catalogKindDedicatedTag: string;
    /** The kind filter kept nothing ({kind} is the chip's label). */
    catalogKindEmpty: string;
    /** Accessible name of the catalog's use-case pill group. */
    catalogCatLabel: string;
    /** The use-case filter kept nothing ({cat} is the pill's label). */
    catalogCatEmpty: string;
    catalogReinstall: string;
    catalogPreparing: string;
    catalogPrepareManual: string;
    catalogLayoutInplace: string;
    catalogLayoutReady: string;
    catalogLayoutShape: string;
    catalogLayoutCheckpoint: string;
    /** Catalog provenance line (ADR-0056): the committed seed, never revalidated yet. */
    catalogSwrSeed: string;
    /** Revalidated snapshot, still fresh ({when} = local date-time). */
    catalogSwrFresh: string;
    /** Revalidated snapshot past its TTL; a background pass is due ({when}).
     *  The stale table keeps serving until a pass succeeds. */
    catalogSwrStale: string;
    /** A revalidation pass is in flight. */
    catalogSwrRefreshing: string;
    /** The newest pass failed; the previous table keeps serving ({message}). */
    catalogSwrError: string;
    /** Tooltip of the provenance line: what revalidation reads and pins. */
    catalogSwrHint: string;
    catalogGateEngineOld: string;
    catalogGateNeedsNvidia: string;
    catalogGateRequirement: string;
    catalogGateShapeEngine: string;
    catalogGateFrontEnd: string;
    /** A gate naming a part whose CODE this build has no copy for: the generic
     *  sentence ({part} is the part's literal name). The jump still comes from
     *  the gate's `part.asset`, so a new engine needs no console edit. */
    catalogGatePart: string;
    /** A coded engine refusal (ADR-0045 §7): the copy the console shows instead
     *  of the backend's English prose, because the fix is an installable part. */
    engineVerdictFrontEnd: string;
    /** Same, for a shape family's compiled engine ({component} is its id). */
    engineVerdictShape: string;
    /** Same, for a file llama.cpp merged its tensors in — not installable, so no part. */
    engineVerdictMergedTensors: string;
    /** A `.gguf` that is a LoRA adapter, not a checkpoint. */
    engineVerdictAdapter: string;
    /** A `.gguf` that is a control (steering) vector, not a checkpoint. */
    engineVerdictControlVector: string;
    /** A file no dedicated-pack family pins: the Strata engine serves its own
     *  packs only and names PolyStrata / llama.cpp for generic GGUF. */
    engineVerdictDedicatedPack: string;
    /** Same, for a refusal whose code this build has no copy for ({part} is the
     *  part's literal name). */
    engineVerdictPart: string;
    /** Action beside a row whose prerequisite is missing: opens the engines
     *  page, the ONE place runtime parts are installed. The row's own download
     *  stays offered — the weights do not need the part, only the launch does. */
    catalogInstallDependency: string;
    /** Tooltip of that action: it opens the engines page ON the missing part,
     *  and says the size can already be downloaded. */
    catalogInstallDependencyHint: string;
    /** Badge / blocked-engine reason for an engine whose scan verdict says it
     *  serves this model while no build of it is installed on this host. */
    engineNotInstalled: string;
    catalogGateEngineMissing: string;
    catalogDetails: string;
    catalogDetailsHint: string;
    catalogSizeHint: string;
    catalogVariantsOne: string;
    catalogVariants: string;
    /** Provenance labels inside one expanded model: curated vs Hub scan. */
    catalogSourceCurated: string;
    catalogSourceCuratedHint: string;
    catalogSourceHub: string;
    catalogSourceHubHint: string;
    catalogRam: string;
    catalogRamHint: string;
    /** Micro-badge tooltip for a size whose download carries a projector. */
    catalogVisionHint: string;
    catalogPleBadge: string;
    catalogRoleHint: string;
    catalogFilesTitle: string;
    catalogFilesHint: string;
    catalogFileAnchor: string;
    catalogFileWeight: string;
    catalogRolePack: string;
    catalogRoleDense: string;
    catalogRoleEmbd: string;
    catalogRoleMtp: string;
    catalogRoleVision: string;
    catalogRoleTokenizer: string;
    catalogRoleTemplate: string;
    catalogMinEngine: string;
    downloadsLabel: string;
    likesLabel: string;
    filesTitle: string;
    filesLoading: string;
    filesNone: string;
    filesOthers: string;
    fitGpu: string;
    fitSplit: string;
    fitRam: string;
    tabRecommended: string;
    /** Recommended tab: the live Hub-trending source label. */
    marketTrending: string;
    /** Recommended tab: when the snapshot was fetched (`{time}`). */
    marketTrendingUpdated: string;
    /** Recommended tab: the refresh failed and the cache is still shown. */
    marketTrendingStale: string;
    marketSearchStale: string;
    /** Recommended tab: the Hub is unreachable, so the built-in picks show. */
    marketOfflineSeed: string;
    /** Badge on a gated repo that needs an HF token. */
    marketGatedToken: string;
    /** Badge on a pinned curated pick. */
    marketPinned: string;
    /** Recommended tab: local filter field (name / repo / vendor / description). */
    marketFilterPlaceholder: string;
    /** Recommended tab: no row survives the local filter (`{query}`). */
    marketFilterEmpty: string;
    tabSearch: string;
    /** Title fallback for a GGUF file with no parseable quant tag. */
    quantOther: string;
    /** Badge on a collapsed split-weight entry (`{n}` = shard count). */
    shardBadge: string;
    shardBadgeRange: string;
    shardPartBadge: string;
    filesNoMatch: string;
    fitOnly: string;
    catAll: string;
    catChat: string;
    catCode: string;
    catVision: string;
    catReasoning: string;
    speedSmooth: string;
    speedRunnable: string;
    speedStruggling: string;
    /** Rough decode-speed estimate, e.g. `est. ~{n} tok/s`. */
    estSpeed: string;
    /** The card header's banded range, e.g. `est. {min}–{max} tok/s`. */
    estSpeedRange: string;
    /** Tooltip on a Hub card's range: which quants and whose hardware. */
    estSpeedHint: string;
    /** Tooltip on an engine catalog card's range: per-size, engine plan. */
    estSpeedHintCatalog: string;
    /** Tooltip when an engine catalog declares neither a speed nor a RAM plan. */
    catalogNoSpeed: string;
    /** Badge on the row `pickDefaultFile` recommends. */
    quantBest: string;
    /** Replaces the speed estimate on a row this machine cannot hold. */
    fitTooBig: string;
    /** Empty option of the inline drafter picker. */
    companionNone: string;
    /** Expands the drafter menu past the one closest head per kind; `{n}` is
     *  how many extra rows the expansion adds. */
    drafterShowAll: string;
    /** Appended to the market hint when the VRAM probe has a reading. */
    fitHintOn: string;
    modelDownload: string;
    modelDownloadDone: string;
    /** Button on an active model download: stop the stream but keep the staged
     *  bytes and the task entry so it can be resumed later. */
    modelDownloadPause: string;
    /** Button on a paused model download: re-run the request plan; the gateway
     *  resumes from `.part` over Range/If-Range. */
    modelDownloadResume: string;
    /** Button on a transfer: discard the staged `.part` / parallel ledger and
     *  fetch the asset again from byte zero. */
    modelDownloadRestart: string;
    /** State label / badge for a paused model download. */
    modelDownloadPaused: string;
    companionsButton: string;
    /** How many extra files are currently selected, e.g. `2 selected`. */
    companionsSelected: string;
    /** Dialog action: drop every extra file (weights-only download). */
    companionsClear: string;
    companionsTitle: string;
    companionsHint: string;
    /** Standalone mode (opened from the footer extra-files button): the
     *  dialog downloads the ticked files THEMSELVES, no weights. */
    companionsDownloadTitle: string;
    companionsStandaloneHint: string;
    /** Confirm action for a standalone companion download; `{n}` = files. */
    companionsDownload: string;
    /** Row badge: this file is already on disk (verified) and will not be
     *  fetched again. */
    companionsOnDisk: string;
    /** Standalone confirm when every ticked file is already on disk. */
    companionsAllDownloaded: string;
    /** Toast after a standalone download that transferred nothing. */
    companionsAlreadyLocal: string;
    companionsDownloaded: string;
    companionsDownloadFailed: string;
    companionsOnlyHint: string;
    companionsInstalled: string;
    companionsInstalledNone: string;
    companionsAttach: string;
    companionsAttachHint: string;
    companionsAttachPath: string;
    companionsAttachRepo: string;
    companionsAttachFile: string;
    companionsAttachSourcePath: string;
    companionsAttachSourceRepo: string;
    companionsAttached: string;
    companionsAlready: string;
    companionsDetach: string;
    companionsDetachConfirmTitle: string;
    companionsDetachConfirmBody: string;
    companionsDetached: string;
    companionDrafter: string;
    companionProjector: string;
    companionLora: string;
    companionControl: string;
    modelDownloadFailed: string;
    modelRemove: string;
    modelRemoveConfirmTitle: string;
    /** Confirm body for DOWNLOAD-installed rows: the delete is physical
     *  (weights, shards, packs and sidecars) and cannot be undone. */
    modelRemoveBody: string;
    /** Confirm body for imported rows (repo `local-import`): only the
     *  registry entry is dropped — the file on disk is never touched. */
    modelRemoveImportedBody: string;
    modelRemoved: string;
    /** Row action: rename the model (the name IS the gateway id `local/<name>`
     *  and the row title — one token, ADR-0044 §7). */
    modelNameAction: string;
    /** Row action: copy the model file's absolute path to the clipboard. */
    modelPathCopy: string;
    modelNamePlaceholder: string;
    modelNameSave: string;
    modelNameSaved: string;
    modelNameFailed: string;
    /** The rename landed but config spots still reference the OLD gateway id. */
    modelNameRefsWarning: string;
    /** Status filter chips on the installed-models list (enable/disable). */
    statusAll: string;
    statusEnabled: string;
    statusDisabled: string;
    /** Per-row enable/disable switch labels and actions. */
    modelEnable: string;
    modelDisable: string;
    modelEnableAction: string;
    modelDisableAction: string;
    /** Pack button label (the model's engine still needs its build). */
    modelPackAction: string;
    modelDisabledHint: string;
    modelDisabledToast: string;
    modelEnabledToast: string;
    modelToggleFailed: string;
    installedTitle: string;
    modelExtrasTitle: string;
    modelExtrasOpen: string;
    viewLabel: string;
    viewCards: string;
    viewList: string;
    columnModel: string;
    columnEngines: string;
    columnCapabilities: string;
    columnStorage: string;
    columnActions: string;
    /** Drafters the installed-models row shows for one file. */
    installedDrafts: string;
    installedDraftsNone: string;
    installedDraftsEmpty: string;
    installedDraftsDone: string;
    installedNone: string;
    /** Skeleton line while the registry read is still in flight — the page shell renders before it. */
    installedLoading: string;
    /** Filter box on the installed-models list. */
    installedSearchPlaceholder: string;
    installedSearchEmpty: string;
    diskUsage: string;
    /** The share of `diskUsage` an interrupted download staged ({size} interpolated);
     *  the retention sweep reclaims it after a week. */
    partialBytes: string;
    /** Import on-disk .gguf files (register in place, never copied). */
    importAction: string;
    /** Import source switch: Path / LM Studio / Ollama. */
    importSourcePath: string;
    importSourceHuggingFace: string;
    importSourceLmStudio: string;
    importSourceOllama: string;
    /** Library probe status: {n} models at {path}. */
    importLibraryReady: string;
    /** Library probe: product not installed ({name}). */
    importLibraryMissing: string;
    /** Library folder exists but no importable GGUF. */
    importLibraryEmpty: string;
    importPlaceholder: string;
    importDone: string;
    importDuplicate: string;
    importNoneFound: string;
    /** Settings page: background import from known model libraries (ADR-0043). */
    librarySyncTitle: string;
    librarySyncHint: string;
    librarySyncToggle: string;
    librarySyncNow: string;
    librarySyncRunning: string;
    librarySyncDone: string;
    librarySyncNoNew: string;
    librarySyncAt: string;
    librarySyncNever: string;
    librarySyncAdded: string;
    librarySyncErrors: string;
    /** Display name for rows whose repo is the `local-import` marker. */
    importedRepo: string;
    /** Source label for registry-downloaded rows (ADR-0044 §7 meta line). */
    downloadedRepo: string;
    /** Provenance filter labels (ADR-0043): where an installed row came from. */
    sourceAll: string;
    sourceDownload: string;
    sourceHuggingFace: string;
    sourceLmStudio: string;
    sourceOllama: string;
    sourcePath: string;
    /** Family filter on the installed registry and every marketplace tab. */
    familyAll: string;
    familyOther: string;
    familyEmpty: string;
    /** Settings page (mirror / token / storage dir). */
    settingsTitle: string;
    settingsSubtitle: string;
    /** DFlash2 drafter fetch on an engine card (ADR-0045 §13). */
    drafterTitle: string;
    drafterHint: string;
    drafterReady: string;
    drafterMissing: string;
    drafterFetch: string;
    drafterFetching: string;
    drafterCancel: string;
    drafterNoRuntime: string;
    settingsSave: string;
    savedToast: string;
    mirrorLabel: string;
    mirrorHint: string;
    downloadConnectionsLabel: string;
    downloadConnectionsHint: string;
    downloadConnectionsInvalid: string;
    pipIndexLabel: string;
    pipIndexHint: string;
    tokenLabel: string;
    tokenHint: string;
    tokenSetPrefix: string;
    tokenClear: string;
    githubTokenLabel: string;
    githubTokenHint: string;
    dirLabel: string;
    dirHint: string;
    dirDefaultPrefix: string;
    sourceSetting: string;
    sourceEnv: string;
    sourceDefault: string;
    /** Mirror preset list (latency probe + one-click apply). */
    mirrorPresets: string;
    /** Open the add-mirror dialog (URL + required chip label). */
    mirrorAdd: string;
    /** Dialog title for a new mirror row. */
    mirrorAddTitle: string;
    /** Dialog field: the mirror's base URL. */
    mirrorUrlLabel: string;
    mirrorUrlHint: string;
    /** Inline dialog error: the URL is not an http(s) base URL. */
    mirrorUrlInvalid: string;
    /** Inline dialog error: the URL is already a row. */
    mirrorDuplicate: string;
    /** Dialog field: the row's chip label, ≤10 characters. */
    mirrorNameLabel: string;
    mirrorNameHint: string;
    /** Drop an operator-added row; the effective mirror is unchanged. */
    mirrorRemove: string;
    pingAction: string;
    pinging: string;
    pingFailed: string;
    useMirror: string;
    mirrorInUse: string;
    mirrorOfficial: string;
    /** Country badge on a regional endpoint preset — the country NAME only,
     *  never "domestic/local": the row that wins is whichever is fastest here. */
    mirrorChina: string;
    /** The egress-switch field label (local-settings form row). */
    egressLabel: string;
    /** The market's egress switch: direct dial vs the outbound proxy. */
    egressDirect: string;
    egressProxy: string;
    egressDirectHint: string;
    egressProxyHint: string;
    egressSaved: string;
    egressStaleList: string;
    /** Toast after the market mirror picker saves a new endpoint. */
    mirrorSaved: string;
    mirrorSaveFail: string;
    /** Stale-list notice shown when the rows on screen predate a mirror switch. */
    mirrorStaleList: string;
    egressSaveFail: string;
    egressNoEndpoint: string;
    /** Short row label for a failed repo tree load (full error rides an InfoTip). */
    loadFailed: string;
    /** HuggingFace rate limit notice with a live countdown until retry is allowed. */
    rateLimited: string;
    /** Retry action beside a load-failure message. */
    retry: string;
    /** Folder picker (server-side browse). */
    browse: string;
    pickerTitleDir: string;
    pickerTitleFile: string;
    pickerTitleImport: string;
    pickerHome: string;
    pickerDrives: string;
    pickerFavorites: string;
    /** Sidebar section for the flexible quick-jump directory list. */
    pickerPlaces: string;
    pickerRecents: string;
    pickerEmpty: string;
    pickerLoading: string;
    pickerChooseDir: string;
    pickerChooseFile: string;
    /** Editable path-bar placeholder (paste a path + Enter jumps there). */
    pickerPathHint: string;
    /** Places row for OCR's GGUF storage directory. */
    pickerModelsDir: string;
    /** Role-aware picker: filter toggle, empty-role message, role badges. */
    pickerFilteredRole: string;
    pickerNoRoleMatch: string;
    pickerRoleModel: string;
    pickerRoleShard: string;
    /** Run console — model pick, layered plan, launch options. */
    runAction: string;
    runManage: string;
    runSelectModel: string;
    runEngine: string;
    /** Caption over the engine pick's FIRST axis (the engine rows). */
    runEngineLabel: string;
    /** Caption over the engine pick's SECOND axis: the builds (targets) the
     *  picked engine offers for this model. */
    runBuildTarget: string;
    /** Group legend: the ctx ladder + resource mode + layer split, i.e. the
     *  three inputs the plan column's GPU/RAM bars are computed from. */
    runGroupResources: string;
    /** Group legend: spec decoding, vision, thinking, acceleration. */
    runGroupOptions: string;
    runNoEngine: string;
    runGoEngines: string;
    /** Collapsed blocked-engine toggle: the count of installed engines that
     *  cannot serve the selected model. */
    runBlockedCount: string;
    runPlanTitle: string;
    runPlanLoading: string;
    runPlanFullGpu: string;
    runPlanSplit: string;
    runPlanCpu: string;
    runGpuLabel: string;
    runResourceLive: string;
    runDefaultTemperature: string;
    runResourceUnknown: string;
    runResourceReading: string;
    runResourceRss: string;
    runHostLiveHint: string;
    runHostEstimateHint: string;
    runModelContribution: string;
    runResourceBudget: string;
    runVramBudget: string;
    runGpuDetailFull: string;
    runGpuDetailSplit: string;
    runRamLabel: string;
    /** `{layers}` offloaded + `{reserve}` kept for the OS (resource switch). */
    runRamDetailSplit: string;
    /** `{reserve}` kept for the OS (resource switch). */
    runRamDetailCpu: string;
    runRamDetailIdle: string;
    /** The machine card ("this computer") on the run console. */
    runMachine: string;
    runMachineNoGpu: string;
    /** `{free}` available of `{total}` (VRAM / RAM availability rows). */
    runMachineFree: string;
    /** What this launch would spend: `{vram}` VRAM + `{ram}` RAM. */
    runMachineUse: string;
    /** CPU-only spend line: `{ram}` RAM. */
    runMachineUseCpu: string;
    /** Shown by the start button when free VRAM or RAM is below the estimate.
     *  The plan is not recomputed. */
    runMachineTight: string;
    /** The drafter's own cost, already counted in the totals above. */
    runDraftFootprint: string;
    runDraftFootprintRam: string;
    /** The model file's directory readout under the machine card. */
    runModelFiles: string;
    runStorageSsd: string;
    runStorageHdd: string;
    runStorageNetwork: string;
    runStorageHddWarn: string;
    runStorageNetworkWarn: string;
    /** Speculative-draft switch (engines whose `accepts.spec` is true). */
    runSpec: string;
    runSpecAuto: string;
    runSpecOff: string;
    /** Re-pair this model with the drafters currently on disk. */
    runSpecDetect: string;
    /** Button label once a pairing already exists (rescan, not first detect). */
    runSpecRescan: string;
    /** Tooltip on the drafter block's collapse toggle. */
    runSpecToggle: string;
    /** Title of the ADVANCED drawer's drafter group: the knobs of the picked
     *  type (the run page owns the type itself). */
    runSpecTuning: string;
    /** Title of the ADVANCED drawer's launch group: knobs the launch itself
     *  reads (reasoning parsing, flash attention, CPU threads). */
    runLaunchParams: string;
    /** llama.cpp's `--jinja --reasoning-format auto` toggle. */
    runThinking: string;
    runThinkingHint: string;
    /** llama.cpp's `--flash-attn` (`on` / `off`). */
    runFlashAttn: string;
    /** llama.cpp's `--threads`; 0 leaves the engine default. */
    runThreads: string;
    /** Collapsed summary: the pick reads a GGUF that is not chosen yet. */
    runSpecNoFile: string;
    /** Badge when Auto has resolved a concrete drafter: `{name}`. */
    runSpecAutoUsing: string;
    runSpecHint: string;
    /** llama.cpp's draft list (`--spec-type`), not another engine's modes. */
    runSpecLlamaHint: string;
    runSpecDraftSimple: string;
    runSpecNgramSimple: string;
    runSpecNgramCache: string;
    runSpecNgramMapK: string;
    runSpecNgramMapK4v: string;
    runSpecNgramMod: string;
    /** Additional `--spec-type` values stored beside the primary pick. */
    /** Path of the GGUF a llama.cpp `draft-*` type reads. */
    runDraftModel: string;
    runDraftModelHint: string;
    /** One-line paired-file status: `{name}` is the draft GGUF basename. */
    runDraftPaired: string;
    /** Reveal the hand-edit path field under the paired status. */
    runDraftEditPath: string;
    runDraftSourceBuiltin: string;
    runDraftSourceEngine: string;
    runDraftSourceFile: string;
    runDraftAutoNone: string;
    runDraftUnavailable: string;
    /** Hover of the UNAVAILABLE chip: the drafter's file is not on disk. */
    runDraftUnavailableMissing: string;
    /** Hover of the UNAVAILABLE chip: the drafter's vocabulary would be refused. */
    runDraftUnavailableVocab: string;
    runCompanionCustom: string;
    runDraftNgl: string;
    runDraftNglHint: string;
    runDraftThreads: string;
    runDraftThreadsHint: string;
    runDraftNMax: string;
    runDraftNMaxHint: string;
    runDraftNMin: string;
    runDraftNMinHint: string;
    runDraftPMin: string;
    runDraftPMinHint: string;
    runDraftNubatch: string;
    runDraftNubatchHint: string;
    runDraftCacheQ8: string;
    runDraftCacheQ8Hint: string;
    runNgramSizeN: string;
    runNgramSizeNHint: string;
    runNgramSizeM: string;
    runNgramSizeMHint: string;
    runNgramMinHits: string;
    runNgramMinHitsHint: string;
    /** Vision-sidecar switch (engines whose `accepts.vision` is true). */
    runVision: string;
    runVisionLabel: string;
    runVisionHint: string;
    /** Resource-mode switch (gateway-owned placement only). */
    runResources: string;
    runResourcesBalanced: string;
    runResourcesPerf: string;
    runResourcesHint: string;
    runDiskLabel: string;
    runDiskNone: string;
    runDiskStream: string;
    runAdvanced: string;
    runExtraArgs: string;
    runCtxTitle: string;
    runCtxAuto: string;
    runCtxHint: string;
    /** Tooltip on a ctx chip that exists only because Tune picked it. */
    runCtxMeasured: string;
    runNglTitle: string;
    runNglTotal: string;
    runNglHint: string;
    runAccel: string;
    runAccelSummary: string;
    runToggleOn: string;
    runToggleOff: string;
    runKvQ8: string;
    runKvQ8Hint: string;
    runAutoRestart: string;
    runEstSpeed: string;
    /** Under the estimate: draft acceleration is not in this number. */
    runEstSpeedNote: string;
    /** ...replaced when the launch cannot draft at all (off, no drafter
     *  paired, engine without draft control), so nothing is left to measure. */
    runEstSpeedNoDraft: string;
    /** ...replaced when the engine's experts do not fit in RAM: they stream
     *  off the drive and the number is a different product. */
    runEstSpeedDiskNote: string;
    /** The speed card's heading/note once a real reading exists for this model. */
    runMeasuredSpeed: string;
    runMeasuredSpeedNote: string;
    /** One fixed-prompt speed reading of the running model. */
    runBenchmark: string;
    runBenchmarkDone: string;
    /** "Tune this model": measured candidate launches, fastest kept. */
    runTune: string;
    runTuneHint: string;
    /** The one-line cost note under the button (before it runs). */
    runTuneShort: string;
    /** Opt-in extra axis: also measure with the draft layer disabled. */
    runTuneAxisDrafting: string;
    runTuneAxisDraftingHint: string;
    /** Shown next to the winning reading after a tune. */
    runTuneSaved: string;
    runTuneProgress: string;
    runTuneDone: string;
    runTuneNotSaved: string;
    runTuneMeasuredNote: string;
    runTuneCancelled: string;
    /** The winner's mean and spread, e.g. "42.1 tok/s ± 1.3". */
    runTuneReading: string;
    /** Caption over the measured-candidate list. */
    runTuneCandidates: string;
    runTuneSkipped: string;
    /** Explains a winner that was NOT the fastest reading (inside the noise band). */
    runTuneNearest: string;
    runFirstLoad: string;
    runFirstLoadValue: string;
    runStart: string;
    runStarting: string;
    runStarted: string;
    runReady: string;
    runStop: string;
    runStopFailed: string;
    runFailed: string;
    /** Confirmation dialog for the host-RAM launch gate (ADR-0055): the
     *  shortfall sentence rides as the description, this is its title and the
     *  explicit-override button. */
    runHostRamTitle: string;
    runHostRamForce: string;
    runCopy: string;
    runCopied: string;
    runCopyFailed: string;
    /** Ready-state block: the gateway-facing model id a client calls. */
    runGatewayTitle: string;
    /** How to point a client at the gateway ({base} = the gateway /v1 URL). */
    runGatewayHint: string;
    /** Label of the demoted raw engine endpoint row. */
    runGatewayDirect: string;
    /** Caption of the copyable cURL quick-call sample. */
    runGatewayCurl: string;
    /** Blocked-engine action: the engine builds its missing input, then runs. */
    runBuild: string;
    /** A build job is running. */
    runBuilding: string;
    runBuildStarted: string;
    /** Toast: the build finished and the launch is firing. */
    runBuildDone: string;
    /** Status badge of a finished build. */
    runBuildDoneShort: string;
    runBuildFailed: string;
    /** The build-log drawer toggle. */
    runBuildLogs: string;
    /** Models-page pack action: the engine builds its missing launch input
     *  (the pack) WITHOUT launching — Run appears once it finishes (ADR-0045 §9). */
    packAction: string;
    runNotRunnableHint: string;
    /** Toast: the pack build job started from the models page. */
    packStarted: string;
    /** Toast: the pack finished; the model row now offers Run. */
    packDone: string;
    /** Search tab: the dropdown's "no engine filter" option. */
    compatEngineAll: string;
    /** Search tab: empty state when the selected engine removed every row. */
    compatEngineEmpty: string;
    runLogs: string;
    runLogsEmpty: string;
    /** Enlarge the run or build log preview into a readable dialog. */
    runLogsExpand: string;
    /** Clear one run's transcript (memory ring + on-disk snapshot). */
    runLogsClear: string;
    runLogsClearConfirmTitle: string;
    runLogsClearConfirmDesc: string;
    runLogsCleared: string;
    runLogsClearFailed: string;
    /** Live runs (ready or starting) listed above the picker. */
    runLiveModels: string;
    /** Title on a live-run name: select that model in the picker below. */
    runPickLive: string;
    /** Tooltip of the MoE badge when the family matches an engine's targets. */
    moeHint: string;
    /** Chip on an installed model whose serving engine pairs a projector with it
     *  (ADR-0045 capability tag). */
    capVision: string;
    /** Tooltip of the capability chip; `{engines}` names who declared it. */
    capVisionHint: string;
    runEngineNeedsProfile: string;
    runEngineForeignFamily: string;
    runAddProfile: string;
    runPlanDeclared: string;
    /** The full command a launch will spawn (both placement modes). */
    runCommandTitle: string;
    runCommandHint: string;
    runCommandCwd: string;
    /** A file the launch writes and hands to the process (a run config). */
    runCommandWrites: string;
    /** Maximize / restore the command dialog (a long argv needs the width). */
    runCommandExpand: string;
    runCommandCollapse: string;
    runDeclaredMtp: string;
    runDeclaredNoMtp: string;
    runDeclaredPle: string;
    runDeclaredNoPle: string;
    runDeclaredVision: string;
    runDeclaredNoVision: string;
    llamacppProfileIntro: string;
    runMmprojPath: string;
    runMmprojHint: string;
    runMmprojAutoNone: string;
    runMmprojReadOnlyHint: string;
    /** Projector picker: the engine resolves the file itself. */
    runMmprojAuto: string;
    /** The file Auto resolves, shown under the select rather than in its label. */
    runMmprojAutoUsing: string;
    /** Where a projector candidate came from, in the operator's terms. */
    runMmprojSourceModel: string;
    runMmprojSourceCatalog: string;
    runMmprojSourceScan: string;
    /** A stored override the current scan does not list. */
    runMmprojSourceOverride: string;
    /** Hover of a projector row's UNAVAILABLE chip: the file is not on disk. */
    runMmprojUnavailableMissing: string;
    /** Refusal when the browsed projector path is not an mmproj-named GGUF. */
    runMmprojPickInvalid: string;
    engineSwitchesTitle: string;
    engineSwitchesHint: string;
    /** The engine card's ordering note (ADR-0045 amendment 2026-12-13): the
     *  list order is the run console's engine priority. */
    engineOrderHint: string;
    /** Aria/tooltip of an engine row's move-up arrow. */
    engineMoveUp: string;
    /** Engine setup section (ADR-0045 §10) — installation facts per engine. */
    engineSetupTitle: string;
    /** Placeholder of a setup field: discovery owns the empty value. */
    engineSetupAuto: string;
    /** Tooltip of a setup field's directory-picker button. */
    engineSetupBrowse: string;
    /** Toast: engine setup saved. */
    engineSetupSaved: string;
    /** Label of the engine setup form's save button. */
    engineSetupSave: string;
    /** Intro line of an engine's setup (declared by the engine). */
    engineProfileSave: string;
    engineProfileClear: string;
    engineProfileSaved: string;
    engineProfileCleared: string;
    engineProfileSaveFailed: string;
    engineProfileConfigured: string;
    engineProfileUnset: string;
    engineFieldUnset: string;
    engineFieldOn: string;
    engineFieldOff: string;
    /** A `customizable` select's extra entry: swaps the dropdown for a typed
     *  path input. */
    engineFieldCustom: string;
    /** Leaves the typed input and returns to the preset dropdown. */
    engineFieldPresets: string;
    /** Localized text for a run's `lastErrorCode` — the raw backend sentence in
     *  `lastError` is never shown to the operator as-is. */
    runErrEngineDied: string;
    runErrLoadTimeout: string;
    runErrEngineExited: string;
    runErrCrashedRestarting: string;
    runErrSpawnFailed: string;
    runErrGatewayRestarted: string;
    /** The free-RAM guard stopped the engine (ADR-0055) — the machine, not the
     *  operator, closed the run. */
    runErrMemoryGuard: string;
    /** Localized `LocalRunStatus` labels — a status is never shown as its wire
     *  token (`ready` -> Ready). */
    runStatusStarting: string;
    runStatusReady: string;
    runStatusStopping: string;
    runStatusStopped: string;
    runStatusFailed: string;
    /** Localized engine build-job error ({step} / {exit} interpolated). */
    buildErrStepExited: string;
    /** Smart Select / launch recommendation controls on LocalRunPage. */
    smartDetails: string;
    smartModeBalanced: string;
    smartModePerformance: string;
    smartSelectBtn: string;
    smartSelectTip: string;
    smartTuneCurrent: string;
    smartTuneCurrentTip: string;
    smartConfiguredPrefix: string;
    smartConfiguredToast: string;
    smartConfiguredGenericToast: string;
    smartNoCandidates: string;
    smartStrategyPerformance: string;
    smartStrategyBalanced: string;
    smartExplainer: string;
    smartRememberedHint: string;
    smartEmptyHint: string;
    smartDiskStreaming: string;
    smartUnavailable: string;
    smartApply: string;
  };
  /** Local run monitor board (ADR-0046): live runs with gateway-side counters. */
  localMonitor: {
    title: string;
    /** Summary strip: runs that can answer right now. */
    liveRuns: string;
    /** Summary strip: every run the registry still remembers. */
    totalRuns: string;
    /** Gauge: requests currently being served. */
    inFlight: string;
    inFlightHint: string;
    requests: string;
    errors: string;
    inputTokens: string;
    outputTokens: string;
    /** Decode speed (tok/s) over the first-delta → stream-end window. */
    decode: string;
    /** Time to first token. */
    ttft: string;
    /** Tooltip on a rolling average (replaces {avg} / {n}). */
    rateHint: string;
    /** Tooltip when the headline is a single observation — states that one
     *  sample is not a trend (ADR-0046 §3). */
    rateOneSample: string;
    /** TTFT caveat for a run whose requests were all buffered. */
    ttftBuffered: string;
    /** Uptime label for a LIVE run. */
    uptime: string;
    restarts: string;
    /** Shown on a live run that has served nothing yet. */
    noTraffic: string;
    /** Summary strip: total decode speed across live runs. */
    aggregate: string;
    aggregateHint: string;
    /** The gateway's listen port (summary chip). */
    gatewayPort: string;
    gatewayPortHint: string;
    /** Where clients should point ({port} = the gateway port). */
    clientHint: string;
    /** Title of the ready-run port link (the engine page on this machine). */
    openEngine: string;
    /** Counters are process-local — states the window. */
    windowHint: string;
    /** Host card title. Says "gateway host" so a remote viewer never reads it
     *  as the browser's own machine. */
    hostTitle: string;
    /** Age of the host reading ({age} = a formatted duration). */
    hostSampled: string;
    /** Shown before the first reading lands. */
    hostSampling: string;
    hostRam: string;
    hostCpu: string;
    hostVram: string;
    /** Logical cores busy / total ({busy} and {total} interpolated). */
    hostCores: string;
    /** No discrete GPU answered the probe. */
    hostNoGpu: string;
    /** GPU utilisation unit ("51% util"). */
    hostUtil: string;
    /** Legend entry for VRAM held by processes outside the gateway. */
    hostOther: string;
    /** Shown under the gauges when the driver reports no per-process VRAM. */
    hostNoAttribution: string;
    /** Threshold explanation ({name} run, {size} a formatted VRAM figure). */
    hostPressureVram: string;
    /** Same, when no gateway run holds the VRAM ({used} / {total}). */
    hostPressureVramGeneric: string;
    /** Threshold explanation ({used} / {total} interpolated). */
    hostPressureRam: string;
    hostPressureCpu: string;
    /** Empty board. */
    empty: string;
    /** Gateway predates the monitor route. */
    unsupported: string;
    stopTitle: string;
    stopDesc: string;
    stopping: string;
    /** Uptime label for an ENDED run — the span it actually ran, which must not
     *  keep ticking after the process is gone. */
    ranFor: string;
    /** History row: the wall-clock instant the run ended ("ended 14:03"). */
    endedAt: string;
    /** History row whose counters this process never observed ({since} = the
     *  instant counting began). Null is not zero — say so, never print 0. */
    uncounted: string;
    /** Collapsible history section header ({n} = number of ended runs). */
    history: string;
    /** Delete ONE history record ({name} interpolated). */
    delete: string;
    deleteTitle: string;
    deleteDesc: string;
    deleteHint: string;
    deleteFailed: string;
    /** Bulk clear of every ended record. */
    historyClearAll: string;
    clearAllDesc: string;
    /** Backend delete refusal: the run is still live (409 `run-live`). */
    deleteErrRunLive: string;
    /** Backend delete answer: the record was already gone (404 `not-found`). */
    deleteErrNotFound: string;
  };
  apiKeys: {
    title: string;
    desc: string;
    newKeyBtn: string;
    totalKeys: string;
    activeKeys: string;
    authStatus: string;
    authProtected: string;
    authOpen: string;
    createModalTitle: string;
    nameLabel: string;
    namePlaceholder: string;
    customKeyLabel: string;
    customKeyPlaceholder: string;
    descLabel: string;
    descPlaceholder: string;
    limitsLabel: string;
    limitsHint: string;
    limitsTh_window: string;
    limitsTh_requests: string;
    limitsTh_tokens: string;
    limitsTh_costUsd: string;
    limitsAddBtn: string;
    limitsBadge: string;
    limitsErrWindow: string;
    limitsErrNumber: string;
    limitsErrNoCountable: string;
    cancelBtn: string;
    createBtn: string;
    createdNoticeTitle: string;
    createdNoticeDesc: string;
    doneBtn: string;
    thName: string;
    idCopyHint: string;
    thKey: string;
    thAccess: string;
    thStatus: string;
    thCreated: string;
    thActions: string;
    statusActive: string;
    statusDisabled: string;
    enableTooltip: string;
    disableTooltip: string;
    deleteConfirm: string;
    viewUsageTooltip: string;
    toggleVisTooltip: string;
    copyKeyTooltip: string;
    deleteTooltip: string;
    accessLabel: string;
    accessTabNone: string;
    accessTabAllow: string;
    accessTabDeny: string;
    accessModeNone: string;
    accessModeAllow: string;
    accessModeDeny: string;
    accessAddPlaceholder: string;
    accessPatternPlaceholder: string;
    accessPatternAdd: string;
    accessPatternInvalid: string;
    accessPatternDuplicate: string;
    accessPatternBadgeTitle: string;
    accessAllBadge: string;
    accessAllowBadge: string;
    accessDenyBadge: string;
    editModalTitle: string;
    editTooltip: string;
    viewModelsTooltip: string;
    viewRawBtn: string;
    viewListBtn: string;
    viewFormatBtn: string;
    viewFlatBtn: string;
    viewExpandTitle: string;
    viewCollapseTitle: string;
    viewModelsTitle: string;
    modelsTestHint: string;
    modelsTestBtn: string;
    modelsDeniedBadge: string;
    viewModelsSearchPlaceholder: string;
    modelsTierTitle: string;
    modelsKindTitle: string;
    kindAuto: string;
    kindTier: string;
    kindCombo: string;
    kindModel: string;
    kindVariant: string;
    tierLite: string;
    tierPlus: string;
    tierPro: string;
    tierUltra: string;
    accessEmptyError: string;
    accessSaved: string;
    emptyTitle: string;
    emptyDesc: string;
    quickConnectTitle: string;
    quickConnectDesc: string;
    quickConnectKeyPlaceholder: string;
    quickConnectRevealShow: string;
    quickConnectRevealShowTitle: string;
    quickConnectRevealHide: string;
    quickConnectRevealHideTitle: string;
    quickConnectSecurityNotice: string;
    quickConnectNeedPickNotice: string;
    quickConnectSingleKeyNotice: string;
    quickConnectPickerTitle: string;
    quickConnectPickerDesc: string;
    quickConnectPickerSearchPlaceholder: string;
    quickConnectPickerConfirm: string;
    quickConnectPickerCancel: string;
    quickConnectPickerNoKeysTitle: string;
  };
  /**
   * Environments admin ("book-sets"): one named, fully isolated
   * config + data set the gateway boots with. `badge.*` keys are shared with
   * the Layout top-bar env chip.
   */
  env: {
    title: string;
    subtitle: string;
    running: string;
    pointer: string;
    pendingRestart: string;
    switchHint: string;
    trashNote: string;
    nameInvalid: string;
    nameReserved: string;
    empty: string;
    loadFailed: string;
    createdOk: string;
    savedOk: string;
    deletedOk: string;
    resetOk: string;
    exportOk: string;
    badge: {
      running: string;
      current: string;
      bootstrap: string;
      pendingRestart: string;
    };
    type: {
      regular: string;
      sandbox: string;
    };
    filter: {
      all: string;
    };
    col: {
      name: string;
      type: string;
      location: string;
      size: string;
      created: string;
      actions: string;
    };
    loc: {
      envs: string;
    };
    importedFrom: string;
    action: {
      switch: string;
      create: string;
      import: string;
      export: string;
      rename: string;
      delete: string;
      reset: string;
    };
    create: {
      title: string;
      nameLabel: string;
      namePlaceholder: string;
      nameHint: string;
      typeLabel: string;
      templateLabel: string;
      template: {
        blank: string;
        copyCurrent: string;
        copyDefault: string;
      };
      descLabel: string;
      descPlaceholder: string;
      submit: string;
    };
    rename: {
      title: string;
      nameLabel: string;
      descLabel: string;
      hint: string;
      submit: string;
    };
    switch: {
      confirmTitle: string;
      confirmBody: string;
      reloginWarning: string;
      portChangeNotice: string;
      confirmLabel: string;
      restarting: string;
      alreadyRunning: string;
      failed: string;
    };
    export: {
      title: string;
      includeSecrets: string;
      secretsWarning: string;
      formatNote: string;
      payloadSection: string;
      payloadOverrides: string;
      payloadHint: string;
      encrypt: string;
      encryptHint: string;
      password: string;
      passwordConfirm: string;
      passwordMismatch: string;
      passwordRequired: string;
      submit: string;
    };
    import: {
      title: string;
      pickFile: string;
      summary: string;
      source: string;
      appVersion: string;
      secrets: string;
      secretsRedacted: string;
      secretsIncluded: string;
      redactedCount: string;
      payloadFiles: string;
      nameLabel: string;
      nameConflict: string;
      useSuggestion: string;
      overwrite: string;
      overwriteTitle: string;
      overwriteBody: string;
      submit: string;
      success: string;
      encrypted: string;
      password: string;
      decryptFailed: string;
      tooLarge: string;
    };
    delete: {
      confirmTitle: string;
      confirmBody: string;
      confirmLabel: string;
    };
    reset: {
      confirmTitle: string;
      confirmBody: string;
      confirmLabel: string;
    };
    error: {
      nameTaken: string;
      nameInvalid: string;
      cannotModifyDefault: string;
      cannotModifyRunning: string;
      switchInProgress: string;
      versionUnsupported: string;
      archiveInvalid: string;
    };
  };
  mcpBrowser: {
    title: string;
    subtitle: string;
    modeHost: string;
    modeCustom: string;
    host: string;
    hostDetected: string;
    scope: string;
    scopeGlobal: string;
    scopeProject: string;
    project: string;
    server: string;
    selectServerPlaceholder: string;
    noServersFound: string;
    transport: string;
    transportStdio: string;
    transportAuto: string;
    transportStreamableHttp: string;
    transportSse: string;
    command: string;
    commandPlaceholder: string;
    args: string;
    argsPlaceholder: string;
    cwd: string;
    cwdPlaceholder: string;
    envVars: string;
    headers: string;
    url: string;
    urlPlaceholder: string;
    keyPlaceholder: string;
    valuePlaceholder: string;
    addRow: string;
    connect: string;
    connecting: string;
    reconnect: string;
    disconnect: string;
    connected: string;
    disconnected: string;
    instructions: string;
    estTokens: string;
    tabTools: string;
    tabResources: string;
    tabPrompts: string;
    tabLogs: string;
    searchPlaceholder: string;
    noTools: string;
    noResources: string;
    noPrompts: string;
    noLogs: string;
    selectItemHint: string;
    inputModeForm: string;
    inputModeJson: string;
    fillDefaults: string;
    formatJson: string;
    invalidJson: string;
    required: string;
    runTool: string;
    running: string;
    readResource: string;
    getPrompt: string;
    templateUriHint: string;
    result: string;
    statusOk: string;
    statusToolError: string;
    durationMs: string;
    history: string;
    clearHistory: string;
    applyHistory: string;
    noHistory: string;
    schemaChars: string;
    inspectAction: string;
    clearLogs: string;
    timeoutMs: string;
    noParams: string;
    resourceTemplates: string;
    importJson: string;
    importJsonPlaceholder: string;
    importJsonApply: string;
    importJsonSuccess: string;
    importJsonFailed: string;
    cancel: string;
    installToHost: string;
    installTitle: string;
    installName: string;
    installNamePlaceholder: string;
    installTargets: string;
    installPreview: string;
    installConfirm: string;
    installPlanTitle: string;
    installSuccess: string;
    installNoHosts: string;
    paramCount: string;
  };
  /** Console-wide right-click menu (components/GlobalContextMenu.tsx). */
  contextMenu: {
    /** Accessible name of the menu. */
    label: string;
    /** Menu item: return to the previous console page. */
    back: string;
    /** Menu item: reload the console page. */
    reload: string;
    /** Menu item: print the current page. */
    print: string;
    /** Menu item: copy the selected text to the clipboard. */
    copy: string;
  };
}
