/**
 * Two-phase, opt-in gateway restart canary. Configure Responses persistence on
 * a staging gateway backed by a Responses provider that supports compaction_trigger.
 * Run prepare, restart that gateway using its existing operational procedure,
 * then supply the printed checkpoint as OCR_LIVE_GATEWAY_CHECKPOINT for resume.
 * Both phases use synthetic inputs and make a billable upstream request.
 */
type Phase = 'prepare' | 'resume';
type WireItem = { type?: string; encrypted_content?: string; content?: { text?: string }[] };
type Reply = {
  id?: string;
  status?: string;
  output?: WireItem[];
  usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } };
};

const INCIDENT_CODE = 'OCR_RESTART_BLUE_4729';

export async function checkGatewayCompaction(
  phase: Phase,
  config: { baseUrl: string; key: string; model: string; checkpoint?: string },
  fetcher: typeof fetch = fetch,
): Promise<{ checkpoint?: string; inputTokens?: number; outputTokens?: number; cachedTokens?: number }> {
  const url = new URL(config.baseUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Gateway base URL must be HTTP(S) without embedded credentials, query or fragment.');
  }
  if (phase === 'resume' && !config.checkpoint) throw new Error('Set OCR_LIVE_GATEWAY_CHECKPOINT from the prepare phase.');
  const basePath = url.pathname.replace(/\/+$/, '');
  url.pathname = basePath.endsWith('/v1') ? basePath + '/responses' : basePath + '/v1/responses';
  const payload = phase === 'prepare'
    ? {
      model: config.model, stream: false, store: true,
      input: [
        { type: 'message', role: 'user', content: 'Remember this exact synthetic incident code for our next turn: ' + INCIDENT_CODE },
        { type: 'compaction_trigger' },
      ],
    } : {
      model: config.model, stream: false, store: false, previous_response_id: config.checkpoint,
      input: 'What exact incident code did I ask you to remember? Reply with just that code.',
      max_output_tokens: 1024,
    };
  const result = await fetcher(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(180_000),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.key },
    body: JSON.stringify(payload),
  });
  if (!result.ok) throw new Error('Gateway returned HTTP ' + result.status + ' during ' + phase + '.');
  const body = await result.json() as Reply;
  if (body.status !== 'completed' || !Array.isArray(body.output)) throw new Error('Gateway did not complete the ' + phase + ' turn.');
  if (phase === 'prepare') {
    const item = body.output[0];
    if (!body.id || body.output.length !== 1 || item?.type !== 'compaction' || !item.encrypted_content) {
      throw new Error('Prepare did not yield a gateway checkpoint and one encrypted compaction item.');
    }
  } else {
    const answer = body.output.flatMap(item => item.type === 'message'
      ? (item.content ?? []).map(part => part.text ?? '') : []).join('').trim();
    if (answer !== INCIDENT_CODE) throw new Error('Synthetic incident code did not survive gateway continuation.');
  }
  return {
    ...(phase === 'prepare' ? { checkpoint: body.id } : {}),
    inputTokens: body.usage?.input_tokens,
    outputTokens: body.usage?.output_tokens,
    cachedTokens: body.usage?.input_tokens_details?.cached_tokens,
  };
}

if (import.meta.main) {
  const phase = process.argv[2];
  const { OCR_LIVE_TEST, OCR_LIVE_GATEWAY_BASE_URL, OCR_LIVE_GATEWAY_API_KEY, OCR_LIVE_GATEWAY_MODEL, OCR_LIVE_GATEWAY_CHECKPOINT } = process.env;
  if (OCR_LIVE_TEST !== '1' || (phase !== 'prepare' && phase !== 'resume') ||
      !OCR_LIVE_GATEWAY_BASE_URL || !OCR_LIVE_GATEWAY_API_KEY || !OCR_LIVE_GATEWAY_MODEL) {
    console.error('Usage: enable OCR_LIVE_TEST=1 and set OCR_LIVE_GATEWAY_BASE_URL, OCR_LIVE_GATEWAY_API_KEY and OCR_LIVE_GATEWAY_MODEL, then run prepare or resume.');
    process.exitCode = 2;
  } else {
    try {
      const result = await checkGatewayCompaction(phase, {
        baseUrl: OCR_LIVE_GATEWAY_BASE_URL, key: OCR_LIVE_GATEWAY_API_KEY, model: OCR_LIVE_GATEWAY_MODEL,
        checkpoint: OCR_LIVE_GATEWAY_CHECKPOINT,
      });
      console.log(JSON.stringify({ phase, ...result }));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown gateway probe failure.';
      console.error(message.split(OCR_LIVE_GATEWAY_API_KEY).join('[REDACTED]'));
      process.exitCode = 1;
    }
  }
}
