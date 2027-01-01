/**
 * Worker entrypoint for rule-set decoding (ADR-0022 content viewer).
 *
 * Runs `parseRuleSetContent` off the gateway's event loop so a large `.mrs`
 * set never stalls in-flight proxied requests. Reads the file itself when
 * given a `filePath`; previews pass the already-fetched bytes as `buffer`.
 */
import fs from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import type { MihomoRuleProviderFormat } from '../config/types.js';
import { parseRuleSetContent } from './mihomo-ruleset-content.js';

export interface RuleSetDecodeRequest {
  filePath?: string;
  buffer?: Uint8Array;
  format: MihomoRuleProviderFormat;
}

export interface RuleSetDecodeResponse {
  ok: boolean;
  entries?: string[];
  message?: string;
}

const request = workerData as RuleSetDecodeRequest;
let response: RuleSetDecodeResponse;
try {
  const buf = request.filePath !== undefined ? fs.readFileSync(request.filePath) : request.buffer;
  if (!buf) throw new Error('rule-set decode worker requires a filePath or buffer');
  const { entries } = parseRuleSetContent(buf, request.format);
  response = { ok: true, entries };
} catch (err) {
  response = { ok: false, message: err instanceof Error ? err.message : String(err) };
}
parentPort!.postMessage(response);
