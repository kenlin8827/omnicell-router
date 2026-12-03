/**
 * Day-file and body-ref grammars shared by the ingress access-log reader/writer
 * and the background history-delete worker. The worker runs in its own thread
 * (and its own compiled entrypoint in the desktop sidecar), so it cannot reach
 * the runtime state those modules hold — only these pure grammars travel.
 */
export const PROXY_DAY_FILE_RE = /^access-log-\d{8}\.jsonl$/;
export const PLUGIN_DAY_FILE_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
/** `<YYYYMMDD>/<proxy event id>-<side>.bin` — a proxy-log body sidecar ref. */
export const PROXY_BODY_REF_RE = /^(\d{8})\/(pa-[a-z0-9-]+-(?:req|res))\.bin$/;
