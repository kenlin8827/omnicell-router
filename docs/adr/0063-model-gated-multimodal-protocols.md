# ADR-0063 — Model-Gated Multimodal Protocols & Lossless Attachment Parity

- Status: Accepted (implemented)
- Date: 2026-12-25
- Related: ADR-0033 (vendor-neutral canonical IR), ADR-0035 (one catalog-def contract), ADR-0052 (declared cache breakpoints on Responses), ADR-0054 (unrepresentable shapes are tested decisions), ADR-0055 (host memory safety), ADR-0062 (native-chain snapshot)

## §0 Scope

Separates **protocol-wire expressibility** from **model/deployment capability** for multimodal attachments, tool results, and generated media across all five core protocols (`openai-chat`, `openai-responses`, `anthropic-messages`, `google-gemini`, `systemone`).

## §1 The Defect: Conflating Protocol Limits With Model Limits

Previously, catalog definitions (`modalities.input` / `modalities.output` in `models.dev` format) were never projected onto `ModelRegistration` or read by routing/validation. To prevent legacy or compat upstreams from returning `400`, protocol adapters had to hard-code conservative caps globally:

- `openai-chat` rejected `file` and `input_audio` even when dialing `gpt-4o` / `gpt-audio` models, and silently ignored `message.audio` / `delta.audio` output.
- `openai-responses` rejected `input_audio` and kept `image_generation_call` opaque to non-Responses clients.
- `google-gemini` dropped `functionResponse.parts` on inbound, stripped `fileData.mimeType` on round-trip, degraded all outbound `tool_result` media to `[<kind> omitted]` even on Gemini 3+, and rejected Gemini-to-Gemini `inlineData` image/audio output at `validateOutputPart`.
- `anthropic-messages` dropped `document.context` / `document.citations`, emitted illegal `base64` + `text/plain` for text documents, and left `source.type: "content"` opaque across protocols.
- Single models declaring both a lossless native wire (`openai-responses`) and a text-only wire (`openai-chat`) selected `openai-chat` on turns carrying `tool_result` media, unnecessarily replacing screenshots/PDFs with `[image omitted]`.

## §2 Decision: Two Orthogonal Axes

Effective capabilities are computed by ONE pure resolver:

```
effectiveCapabilities = resolveEffectiveCapabilities(protocol, model?)
```

1. **Un-modeled baseline (`model` absent / undeclared)** keeps `capabilitiesFor(protocol)` conservative so existing protocol-level contracts and the ADR-0054 encodability census stay unchanged.
2. **Model-declared unlocks** activate wire-supported features only when the target model declares them:
   - `openai-chat`: `modalities.input` containing `'pdf'` (or `compatibility.chatFileInput: true`) enables `type: "file"`; `'audio'` (or `compatibility.chatAudioInput: true`) enables `type: "input_audio"`; `compatibility.chatAudioOutput: true` or `modalities.output` containing `'audio'` keeps audio output controls enabled, while `compatibility.chatAudioOutput: false` disables them even when `modalities.output` is omitted.
   - `openai-responses`: `modalities.input` containing `'audio'` enables `input_audio`.
   - `google-gemini`: `compatibility.multimodalToolResult: true` (auto-inferred in `boot-direct.ts` for `gemini-3*` unless explicitly `false`) upgrades `toolResultContent` to `'native'`, emitting `functionResponse.parts` instead of `[<kind> omitted]`.
3. **Model-declared restrictions** gate candidates via `structuralSkips[]` (never burning failover attempts) when `modalities.input` / `modalities.output` explicitly excludes a requested modality (`image`, `pdf`, `audio`, `video`).
4. **Lossless-first wire selection for tool-result media**: when a single model declares both a `toolResultContent: 'native'` wire and a `'text-only'` wire, `pickDialWireDecision` prefers the first admitting native wire on turns that actually carry non-text `tool_result` parts. All other turns retain strict declaration order to preserve prefix-cache stability.

## §3 Canonical IR & Fault-Tolerant Normalization

- **`VideoPart`** carries `video/*` attachments and Gemini `videoMetadata` (`startOffset`, `endOffset`, `fps`) separately from `FilePart`.
- **`FilePart.source`** accepts `{ kind: 'content'; parts: ContentPart[] }` for Anthropic custom content documents (round-tripped natively on Anthropic, expanded deterministically with `context` on Responses, Gemini, and portable Chat).
- **`AudioPart`** carries `source: { kind: 'id'; id }` and `expiresAt` for OpenAI Chat multi-turn audio references, plus `response.audio.delta` streaming parity across Chat and Gemini encoders (empty `base64` shell parts are never emitted prematurely on Gemini, and `ChatEventEncoder` emits `content_part.done` audio once when no `response.audio.delta` preceded it; `assertCanonicalStreamEventSupported` rejects `response.audio.delta` on non-audio output wires).
- **Cross-vendor `file_id` issuer guard**: `fileIssuerOf(protocol)` maps `openai-chat` + `openai-responses` to `'openai'`, `anthropic-messages` to `'anthropic'`, and `google-gemini` to `'google'`. Cross-vendor `file_id` references refuse with `foreign_file_id` so routing skips to a compatible candidate instead of failing `404` upstream.
- **Document citation configuration** remains native to Anthropic; a document carrying it refuses on foreign wires with `document_citations`, including inside tool results and nested content documents, instead of silently disabling citations.
- **Gemini tool-result ordering**: its native response object precedes its media-only parts. A result with text after media refuses with `tool_result_order` rather than moving the text across the media; nested content documents follow the same rule.
- **Output-modality request controls**: `CanonicalRequest.outputModalities` and `audioOutput` bridge OpenAI Chat `modalities`/`audio` and Gemini `generationConfig.responseModalities`/`speechConfig`.
- **Cross-protocol image output**: Gemini `inlineData` image output bridges to Responses `image_generation_call` (buffered + streamed), and Responses `image_generation_call` (including `in_progress` frames with `result: null` during SSE opening) bridges to Gemini `inlineData`.
- **Native-chain multimodal projection**: `PROJECTION_MODEL` in `native-chain/visible.ts` declares full wire-expressible modalities and compatibility unlocks so cross-protocol visible alignment never triggers a spurious fail-closed rebaseline on unlocked multimodal turns.
- **Recoverable wire quirks normalized instead of failing `400`**: multiline RFC 2045 data URLs, parameterised MIME types (stripped to bare IANA tokens for strict carriers), bare base64 `file_data`, string `image_url`, UTF-8 text-like documents mapped to Anthropic `source.type: "text"`, Responses `detail: "original"` mapped to `"high"` on portable Chat, and camelCase/snake_case Gemini fields.
- **Stream memory safety (ADR-0055)**: `createEventAccumulator` charges base64 media payloads, transcripts, and document context against `ACCUMULATE_MAX_CHARS`.
- **System One boundary**: native `systemone` passthrough stays verbatim; chat-converted `state` stays lossless JSON serialization without speculative media sniffing.

## §4 Virtual Model Envelopes

`providers/virtual-meta.ts` computes full intersections across all five input modalities (`text`, `image`, `audio`, `video`, `pdf`) and all three output modalities (`text`, `image`, `audio`).
