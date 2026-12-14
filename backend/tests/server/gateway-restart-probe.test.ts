import { expect, test } from 'bun:test';
import { checkGatewayCompaction } from '../../../scripts/test-live-gateway-restart.js';

const config = { baseUrl: 'http://localhost:3000', key: 'synthetic-key', model: 'pinned-responses' };
const replies = {
  prepare: { id: 'resp_checkpoint', status: 'completed', output: [{ type: 'compaction', encrypted_content: 'synthetic-opaque' }] },
  resume: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'OCR_RESTART_BLUE_4729' }] }] },
};

test('restart probe keeps encrypted replay upstream and sends only the checkpoint', async () => {
  const calls: unknown[] = [];
  const fetcher = (async (url, init) => {
    expect(String(url)).toBe('http://localhost:3000/v1/responses');
    calls.push(JSON.parse(String(init?.body)));
    return Response.json(calls.length === 1 ? replies.prepare : replies.resume);
  }) as typeof fetch;
  const prepared = await checkGatewayCompaction('prepare', config, fetcher);
  expect(prepared.checkpoint).toBe('resp_checkpoint');
  await checkGatewayCompaction('resume', { ...config, checkpoint: prepared.checkpoint }, fetcher);
  expect(calls[0]).toMatchObject({ store: true, input: [{ type: 'message' }, { type: 'compaction_trigger' }] });
  expect(calls[1]).toMatchObject({ previous_response_id: 'resp_checkpoint', store: false });
  expect(JSON.stringify(calls[1])).not.toContain('synthetic-opaque');
});

test('restart probe fails if the gateway resumes with an unrelated answer', async () => {
  const fetcher = (async () => Response.json({
    status: 'completed', output: [{ type: 'message', content: [{ text: 'Unknown.' }] }],
  })) as typeof fetch;
  await expect(checkGatewayCompaction('resume', { ...config, checkpoint: 'resp_checkpoint' }, fetcher))
    .rejects.toThrow(/did not survive/);
});
