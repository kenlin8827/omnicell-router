import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classifyRequestPurpose } from '../../src/session/session-purpose.js';
import type { CanonicalRequest, InputItem } from '../../src/ir/types.js';

function request(parts: {
  instructions?: string;
  users: string[];
  tools?: string[];
  assistantBetween?: string;
}): CanonicalRequest {
  const input: InputItem[] = [];
  parts.users.forEach((text, index) => {
    if (index > 0 && parts.assistantBetween) {
      input.push({ type: 'message', role: 'assistant', content: [{ type: 'text', text: parts.assistantBetween }] });
    }
    input.push({ type: 'message', role: 'user', content: [{ type: 'text', text }] });
  });
  return {
    instructions: parts.instructions,
    input,
    tools: (parts.tools ?? []).map((name) => ({ name, description: '', parameters: {} })),
  } as unknown as CanonicalRequest;
}

const AGENT_TOOLS = ['Read', 'Write', 'Bash', 'Edit', 'Glob', 'Grep'];

function purposeOf(req: CanonicalRequest) {
  return classifyRequestPurpose(req, {}, 'claude-code');
}

describe('request purpose — a helper call is never a turn of the conversation', () => {
  it('names each Claude Code helper family the 2.1.325 client actually emits', () => {
    const title = purposeOf(
      request({
        instructions: 'You are Claude Code.\n\nYou name coding sessions.',
        users: ['<session>fix the parser bug</session>\n\nWrite the title in the predominant language of the session.'],
      }),
    );
    assert.equal(title.purpose, 'title');
    assert.equal(title.stateful, false);

    const monitor = purposeOf(
      request({
        instructions: 'You are a security monitor for autonomous AI coding agents.',
        users: ['<transcript>rm -rf /tmp/x</transcript>'],
      }),
    );
    assert.equal(monitor.purpose, 'classification');
    assert.equal(monitor.stateful, false);

    const compaction = purposeOf(
      request({
        instructions: 'You are Claude Code.',
        users: ['CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\nSummarize the conversation.'],
        tools: AGENT_TOOLS,
      }),
    );
    assert.equal(compaction.purpose, 'compaction');
    assert.equal(compaction.stateful, false);

    const suggestion = purposeOf(
      request({
        instructions: 'You are Claude Code.',
        users: ['fix the parser bug', '[SUGGESTION MODE: Suggest what the user might naturally type next.]'],
        tools: AGENT_TOOLS,
      }),
    );
    assert.equal(suggestion.purpose, 'other');
    assert.equal(suggestion.stateful, false);

    const recap = purposeOf(
      request({
        instructions: 'You are Claude Code.',
        users: ['fix the parser bug', 'The user stepped away and is coming back. Recap in under 40 words.'],
        tools: AGENT_TOOLS,
      }),
    );
    assert.equal(recap.purpose, 'other');
    assert.equal(recap.stateful, false);
  });

  it('names each omp helper family the 19.8 client emits', () => {
    const purposeFor = (req: CanonicalRequest) => classifyRequestPurpose(req, {}, 'omp');

    const zhTitle = purposeFor(
      request({
        instructions: '# 会话标题生成\n\n用中文生成一个简短的会话标题，概括本次会话的主要任务。',
        users: ['<user>\n为什么很多空会话啊\n</user>'],
      }),
    );
    assert.equal(zhTitle.purpose, 'title');
    assert.equal(zhTitle.stateful, false);

    const taskLabel = purposeFor(
      request({
        instructions: '# Task\nLabel the delegated work in the next user message: one short imperative sentence, ≤9 words, naming the concrete change or investigation.',
        users: ['<user>\n# Target\nUncommitted diff\n</user>'],
      }),
    );
    assert.equal(taskLabel.purpose, 'title');
    assert.equal(taskLabel.stateful, false);

    const explainer = purposeFor(
      request({
        instructions: 'You explain one background shell command to a person glancing at a list of running jobs. You are not the agent that started it: do not act, plan, or comment on the command.',
        users: ['<job>\nWhy it was started: Running the full backend test suite\n</job>'],
      }),
    );
    assert.equal(explainer.purpose, 'other');
    assert.equal(explainer.stateful, false);

    // The widget designer offers a `respond` tool; without allowTools the
    // tools veto leaves every call stateful and each mints an empty session.
    const widget = purposeFor(
      request({
        instructions: "You design the live status widget of a coding agent's background job (benchmark, eval, CI, tests, build, training, subagent).",
        users: ['<job>\nbun run test\n</job>'],
        tools: ['respond'],
      }),
    );
    assert.equal(widget.purpose, 'other');
    assert.equal(widget.stateful, false);

    // A tools-bearing agent turn stays a conversation even when its last
    // message quotes a helper instruction, and a real omp turn stays chat.
    const agent = purposeFor(
      request({
        instructions: "You are omp's trusted coding assistant.",
        users: ['You explain one background shell command to a person glancing at a list of running jobs — why is this prompt here?'],
        tools: AGENT_TOOLS,
      }),
    );
    assert.equal(agent.purpose, 'chat');
    assert.equal(agent.stateful, true);
  });

  it('a helper prompt quoted in the history never reclassifies the real agent turn', () => {
    // Claude Code keeps its compaction request and the teammate notices in the
    // transcript it re-sends, so a history-wide match would mark every
    // post-compaction agent request as a helper call and stop allocating turns.
    const agent = purposeOf(
      request({
        instructions: 'You are Claude Code, an interactive CLI tool.',
        users: [
          'fix the parser bug',
          'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.',
          'Summarize the conversation.',
          '[SUGGESTION MODE: Suggest what the user might naturally type next.]',
          'now add a regression test',
        ],
        assistantBetween: 'Working on it.',
        tools: AGENT_TOOLS,
      }),
    );
    assert.equal(agent.purpose, 'chat');
    assert.equal(agent.stateful, true);
  });

  it('keeps the tools-are-present veto for every template that does not declare it', () => {
    // A tool-less-only template must not fire on an agent turn that merely
    // mentions the same words, because those helpers never send tools.
    const agent = purposeOf(
      request({
        instructions: 'You are Claude Code.',
        users: ['You are a security monitor for autonomous AI coding agents — explain why this is safe.'],
        tools: AGENT_TOOLS,
      }),
    );
    assert.equal(agent.purpose, 'chat');
    assert.equal(agent.stateful, true);
  });

  it('still honours an explicit client claim over any template', () => {
    const claimed = classifyRequestPurpose(
      request({ users: ['The user stepped away and is coming back. Recap in under 40 words.'], tools: AGENT_TOOLS }),
      { 'x-ocr-purpose': 'chat' },
      'claude-code',
    );
    assert.equal(claimed.purpose, 'chat');
    assert.equal(claimed.stateful, true);
    assert.equal(claimed.source, 'explicit');
  });

  it('leaves an unknown client family on the stateful default', () => {
    const unknown = classifyRequestPurpose(
      request({ users: ['[SUGGESTION MODE: anything]'], tools: AGENT_TOOLS }),
      {},
      'some-other-cli',
    );
    assert.equal(unknown.purpose, 'chat');
    assert.equal(unknown.stateful, true);
  });
});
