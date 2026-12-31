import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clientFamilyOf,
  clientFamiliesOf,
  UNKNOWN_CLIENT_FAMILY_ID,
} from '../../src/utils/client-families.js';

// The family id is the machine key the /admin/sessions `?client=` selector and
// `?q=` match; the label is only a display fallback. `pi` must stay ANCHORED:
// an unanchored `/pi/i` would classify every `Anthropic/...` UA as `pi`.

describe('clientFamilyOf (console client filter — client fingerprint)', () => {
  const cases: [string, string, string][] = [
    // pi agent — detailed and short forms.
    ['pi/1.2.3 (win32; node/v26.3.0; x64)', 'pi', 'pi'],
    ['pi', 'pi', 'pi'],
    // The console playground identifies itself instead of borrowing the
    // webview's UA (which lands in the `unknown` family as `Mozilla/5.0`).
    ['OmniCellRouter-Playground/0.1.2', 'playground', 'Playground'],
    ['omnicellrouter-playground/1.0', 'playground', 'Playground'],
    // The anchored-pi bug this test exists for.
    ['Anthropic/1.0 (Python 3.12)', 'anthropic-sdk', 'Anthropic SDK'],
    ['anthropic-sdk-typescript/0.30.1', 'anthropic-sdk', 'Anthropic SDK'],
    ['opencode/0.4.2', 'opencode', 'OpenCode'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) Antigravity/1.2.3', 'antigravity', 'Antigravity'],
    ['qoder/0.2.5', 'qoder', 'Qoder'],
    // WorkBuddy — its own UA (`WorkBuddy/<ver> ... CLI/<ver>`) and the Electron
    // webview UA (app token inserted by `app.userAgentFallback`).
    ['WorkBuddy/5.14.2 WorkBuddy/5.14.2 CLI/2.191.1', 'workbuddy', 'WorkBuddy'],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) WorkBuddy/5.14.2 Chrome/138.0.7204.251 Electron/37.4.0 Safari/537.36',
      'workbuddy',
      'WorkBuddy',
    ],
    // Legacy product spelling (`.codebuddy` folder) — same client.
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) CodeBuddy/3.0.0 Chrome/130.0.0.0 Electron/32.0.0 Safari/537.36',
      'workbuddy',
      'WorkBuddy',
    ],
    ['claude-cli/1.0.0 (external, cli)', 'claude-code', 'Claude Code'],
    ['omp/19.4.9', 'omp', 'OMP'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0', UNKNOWN_CLIENT_FAMILY_ID, 'Mozilla/5.0'],
  ];
  for (const [ua, id, label] of cases) {
    it(`${JSON.stringify(ua)} → ${id}`, () => {
      const family = clientFamilyOf(ua);
      assert.equal(family.id, id);
      assert.equal(family.label, label);
    });
  }

  it('unknown UA keeps a capped leading token, never invents a client', () => {
    const long = 'X'.repeat(60) + ' something';
    const family = clientFamilyOf(long);
    assert.equal(family.id, UNKNOWN_CLIENT_FAMILY_ID);
    assert.equal(family.label, 'X'.repeat(32) + '…');
  });
});

describe('clientFamiliesOf (per-session distinct families)', () => {
  it('dedupes by id in write order', () => {
    const list = clientFamiliesOf([
      { userAgent: 'opencode/0.4.2' },
      { userAgent: 'opencode/0.5.0' },
      { userAgent: 'pi/1.2.3 (linux; node/v22; x64)' },
      { userAgent: 'Anthropic/1.0' },
    ]);
    assert.deepEqual(
      list.map(f => f.id),
      ['opencode', 'pi', 'anthropic-sdk']
    );
  });

  it('empty / blank fingerprints produce no families', () => {
    assert.deepEqual(clientFamiliesOf([]), []);
    assert.deepEqual(clientFamiliesOf([{}]), []);
    assert.deepEqual(clientFamiliesOf([{ userAgent: '' }]), []);
    assert.deepEqual(clientFamiliesOf([{ hint: '  ' }]), []);
  });

  it('keeps every contributing fingerprint per family, in write order', () => {
    const list = clientFamiliesOf([
      { userAgent: 'opencode/0.4.2' },
      { userAgent: 'opencode/0.5.0' },
      { userAgent: 'pi/1.2.3 (linux; node/v22; x64)' },
    ]);
    assert.deepEqual(list.map(f => f.id), ['opencode', 'pi']);
    assert.deepEqual(list[0].fingerprints, ['opencode/0.4.2', 'opencode/0.5.0']);
    assert.deepEqual(list[1].fingerprints, ['pi/1.2.3 (linux; node/v22; x64)']);
  });

  // The reason the hint channel exists: a browser webview silently drops a
  // script-set `User-Agent` on fetch and sends its own, so the UA alone would
  // classify playground traffic as `unknown` / `Mozilla/5.0`. The custom
  // `x-ocr-client` header survives and must WIN over the browser UA.
  it('a self-declared hint wins over the browser User-Agent', () => {
    const list = clientFamiliesOf([
      {
        hint: 'OmniCellRouter-Playground/0.8.5',
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0',
      },
    ]);
    assert.deepEqual(list.map(f => f.id), ['playground']);
    assert.deepEqual(list[0].fingerprints, ['OmniCellRouter-Playground/0.8.5']);
  });

  it('an unrecognized hint falls back to the User-Agent', () => {
    const list = clientFamiliesOf([{ hint: 'my-homegrown-tool/1.0', userAgent: 'opencode/0.4.2' }]);
    assert.deepEqual(list.map(f => f.id), ['opencode']);
    assert.deepEqual(list[0].fingerprints, ['opencode/0.4.2']);
  });

  // WorkBuddy's agent CLI deletes `user-agent` from its model fetch (Node's
  // fetch then sends a generic `node` UA) and declares its identity through
  // the vendor IDE headers the orchestrator reads as the hint fallback.
  it('a WorkBuddy IDE identity hint classifies despite the generic node UA', () => {
    const list = clientFamiliesOf([
      { hint: 'WorkBuddy', userAgent: 'node' },
      { hint: 'CodeBuddyIDE', userAgent: 'node' },
    ]);
    assert.deepEqual(list.map(f => f.id), ['workbuddy']);
    assert.deepEqual(list[0].fingerprints, ['WorkBuddy', 'CodeBuddyIDE']);
  });

  it('an unrecognized hint with no UA still classifies (unknown family)', () => {
    const list = clientFamiliesOf([{ hint: 'my-homegrown-tool/1.0' }]);
    assert.deepEqual(list.map(f => f.id), [UNKNOWN_CLIENT_FAMILY_ID]);
    assert.deepEqual(list[0].fingerprints, ['my-homegrown-tool/1.0']);
  });

  it('each gateway plugin product hint resolves to its known family', () => {
    const list = clientFamiliesOf([
      { hint: 'Cursor' },
      { hint: 'Antigravity' },
      { hint: 'JetBrains' },
      { hint: 'OpenCode' },
      { hint: 'Qoder' },
    ]);
    assert.deepEqual(list.map(f => f.id), ['cursor', 'antigravity', 'jetbrains', 'opencode', 'qoder']);
  });
});
