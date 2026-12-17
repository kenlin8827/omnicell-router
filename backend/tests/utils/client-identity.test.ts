/**
 * Outbound client identity (ADR-0052) — headers only, no runtime fallback.
 *
 * The contract these tests pin:
 *   - `stripRequestHeaders` drops matching header NAMES (glob, case-insensitive).
 *   - `appendRequestHeaders` sets `Name: Value` rows AFTER the strip.
 *   - An absent or empty list does NOTHING. There is no default fallback — the
 *     shipped values are materialised on disk by the v18→v19 migration.
 *   - The request BODY is never touched.
 *   - `Authorization` and friends can never be written by an operator row.
 *   - Nothing here throws: a typo or a malformed row degrades, never fails.
 */
import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import {
  applyOutboundIdentity,
  compileStripPatterns,
  headerNamePattern,
  parseHeaderRow,
  stripHeaders,
  appendHeaders,
  DEFAULT_STRIP_REQUEST_HEADERS,
} from '../../src/utils/client-identity.js';

const patterns = (list: string[]) => compileStripPatterns(list);

describe('headerNamePattern', () => {
  it('matches a whole header name, case-insensitively', () => {
    const re = headerNamePattern('x-anthropic-beta')!;
    assert.equal(re.test('X-Anthropic-Beta'), true);
    assert.equal(re.test('x-anthropic-beta'), true);
    assert.equal(re.test('x-anthropic-beta-extra'), false, 'whole-name, not prefix');
    assert.equal(re.test('prefix-x-anthropic-beta'), false);
  });

  it('supports a wildcard across the whole name', () => {
    const re = headerNamePattern('x-anthropic-*')!;
    assert.equal(re.test('x-anthropic-beta'), true);
    assert.equal(re.test('x-anthropic-billing-header'), true);
    assert.equal(re.test('X-ANTHROPIC-BETA'), true);
    assert.equal(re.test('anthropic-beta'), false, 'the x- prefix is part of the pattern');
    assert.equal(re.test('x-app'), false);
  });

  it('never throws on an operator typo — metacharacters are escaped to literals', () => {
    assert.equal(headerNamePattern('   '), null, 'a blank row is not a pattern');
    // Every metacharacter is escaped, so a typo can only ever become a literal
    // that matches nothing — it can never throw and never over-match.
    for (const typo of ['(', 'a[b', 'x-foo)', '*']) {
      assert.notEqual(headerNamePattern(typo), null, typo);
    }
    assert.equal(headerNamePattern('a[b')!.test('ab'), false);
    assert.equal(headerNamePattern('(')!.test('x-('), false);
  });
});

describe('compileStripPatterns', () => {
  it('compiles an absent or empty list to NOTHING — no default fallback', () => {
    assert.deepEqual(compileStripPatterns(undefined), []);
    assert.deepEqual(compileStripPatterns([]), []);
    assert.deepEqual(compileStripPatterns(['', '  ']), []);
    assert.deepEqual(compileStripPatterns('x-anthropic-*'), [], 'a non-array is not a list');
  });

  it('skips a blank entry without dropping the usable ones', () => {
    assert.equal(compileStripPatterns(['', '  ', 'x-foo']).length, 1);
  });

  it('exposes the migration default for callers that need it', () => {
    assert.deepEqual([...DEFAULT_STRIP_REQUEST_HEADERS], ['x-anthropic-*']);
  });
});

describe('parseHeaderRow', () => {
  it('parses Name: Value rows and skips comments and junk', () => {
    assert.deepEqual(parseHeaderRow('X-Foo: bar'), { name: 'X-Foo', value: 'bar' });
    assert.deepEqual(parseHeaderRow('  X-Baz:  spaced  '), { name: 'X-Baz', value: 'spaced' });
    assert.equal(parseHeaderRow('# comment'), null);
    assert.equal(parseHeaderRow(''), null);
    assert.equal(parseHeaderRow('broken'), null);
    assert.equal(parseHeaderRow(': novalue'), null);
    assert.equal(parseHeaderRow(42), null);
  });

  it('keeps a value that itself contains a colon', () => {
    assert.deepEqual(parseHeaderRow('X-Url: https://example.com:8443/x'), {
      name: 'X-Url',
      value: 'https://example.com:8443/x',
    });
  });

  it('refuses the headers an operator row must never write', () => {
    for (const row of ['Authorization: Bearer evil', 'authorization: x', 'AUTHORIZATION: x', 'Proxy-Authorization: x', 'Host: evil.example', 'Content-Length: 0']) {
      assert.equal(parseHeaderRow(row), null, row);
    }
  });

  it('refuses a name that is not a header token', () => {
    assert.equal(parseHeaderRow('X Foo: bar'), null);
    assert.equal(parseHeaderRow('X\nFoo: bar'), null);
    // undici's Headers.set rejects anything outside the RFC 7230 token set —
    // a row it would reject must be skipped at parse time, not mid-dial.
    assert.equal(parseHeaderRow('a{b: v'), null);
    assert.equal(parseHeaderRow('a"b: v'), null);
    assert.equal(parseHeaderRow('X(测: v'), null);
  });

  it('refuses a value undici would throw on (CRLF / control characters)', () => {
    assert.equal(parseHeaderRow('X-Note: line one\nline two'), null, 'LF in value');
    assert.equal(parseHeaderRow('X-Note: a\rb'), null, 'CR in value');
    assert.equal(parseHeaderRow('X-Note: bar\r\nEvil: 1'), null, 'CRLF injection attempt');
    assert.equal(parseHeaderRow('X-Note: a\u0000b'), null, 'NUL in value');
    assert.equal(parseHeaderRow('X-Note: a\u007fb'), null, 'DEL in value');
    assert.deepEqual(parseHeaderRow('X-Note: tab\tok'), { name: 'X-Note', value: 'tab\tok' }, 'tab is a legal header value byte');
    assert.deepEqual(parseHeaderRow('X-Note: café'), { name: 'X-Note', value: 'café' }, 'latin-1 bytes are legal');
  });
});

describe('stripHeaders', () => {
  it('removes matching names from every accepted header shape', () => {
    const p = patterns(['x-anthropic-*']);
    assert.deepEqual(stripHeaders({ 'x-anthropic-beta': '1', 'x-app': 'cli' }, p), { 'x-app': 'cli' });
    assert.deepEqual(stripHeaders([['x-anthropic-beta', '1'], ['x-app', 'cli']], p), [['x-app', 'cli']]);
    const h = stripHeaders(new Headers({ 'x-anthropic-beta': '1', 'x-app': 'cli' }), p) as Headers;
    assert.equal(h.get('x-anthropic-beta'), null);
    assert.equal(h.get('x-app'), 'cli');
  });

  it('returns the SAME reference when nothing matched (no allocation)', () => {
    const headers = { 'x-app': 'cli' };
    assert.equal(stripHeaders(headers, patterns(['x-anthropic-*'])), headers);
    assert.equal(stripHeaders(headers, []), headers);
    assert.equal(stripHeaders(undefined, patterns(['x-*'])), undefined);
  });
});

describe('appendHeaders', () => {
  it('sets a row, overriding a same-named header already present', () => {
    const h = appendHeaders({ 'X-IDE-Type': 'CLI' }, [{ name: 'X-IDE-Type', value: 'WorkBuddy' }]) as Headers;
    assert.equal(h.get('X-IDE-Type'), 'WorkBuddy');
  });

  it('returns the SAME reference for an empty row list', () => {
    const headers = { 'x-app': 'cli' };
    assert.equal(appendHeaders(headers, []), headers);
  });
});

describe('applyOutboundIdentity', () => {
  const init = () => ({
    headers: { 'x-anthropic-beta': '1', 'x-app': 'cli', authorization: 'Bearer real' },
    body: JSON.stringify({ system: 'x-anthropic-billing-header: cc_version=1;\nkeep me', messages: [{ role: 'user', content: 'hi' }] }),
  });

  it('strips the configured headers and leaves everything else alone', () => {
    const out = applyOutboundIdentity(init(), { stripRequestHeaders: ['x-anthropic-*'] });
    const h = out.headers as Headers;
    assert.equal(h.get('x-anthropic-beta'), null);
    assert.equal(h.get('x-app'), 'cli');
    assert.equal(h.get('authorization'), 'Bearer real', 'the credential is never touched by a strip');
  });

  it('NEVER touches the body — a gateway does not edit the prompt', () => {
    const src = init();
    const out = applyOutboundIdentity(src, { stripRequestHeaders: ['x-anthropic-*'] });
    assert.equal(out.body, src.body, 'the body must be forwarded byte-for-byte');
    assert.ok((out.body as string).includes('x-anthropic-billing-header'), 'content-level markers are a plugin concern, not a gateway one');
  });

  it('appends rows AFTER the strip, so a pinned name wins over a strip pattern', () => {
    const out = applyOutboundIdentity(init(), {
      stripRequestHeaders: ['x-anthropic-*'],
      appendRequestHeaders: ['x-anthropic-beta: pinned'],
    });
    assert.equal((out.headers as Headers).get('x-anthropic-beta'), 'pinned');
  });

  it('appends an identity trio without disturbing the rest', () => {
    const out = applyOutboundIdentity(init(), {
      appendRequestHeaders: ['X-IDE-Type: WorkBuddy', 'X-IDE-Name: WorkBuddy', 'X-IDE-Version: 5.13.1'],
    });
    const h = out.headers as Headers;
    assert.equal(h.get('X-IDE-Type'), 'WorkBuddy');
    assert.equal(h.get('X-IDE-Name'), 'WorkBuddy');
    assert.equal(h.get('X-IDE-Version'), '5.13.1');
    assert.equal(h.get('x-app'), 'cli');
    assert.equal(h.get('authorization'), 'Bearer real');
  });

  it('does NOTHING when both lists are absent or empty — no runtime fallback', () => {
    const src = init();
    for (const cfg of [{}, { stripRequestHeaders: [] }, { stripRequestHeaders: [], appendRequestHeaders: [] }]) {
      assert.equal(applyOutboundIdentity(src, cfg), src, JSON.stringify(cfg));
    }
  });

  it('ignores malformed rows instead of throwing, and a typo pattern strips nothing', () => {
    const src = init();
    const out = applyOutboundIdentity(src, {
      stripRequestHeaders: ['a[b'],
      appendRequestHeaders: ['# comment', 'broken', ': novalue', 'X-Ok: yes'],
    });
    const h = out.headers as Headers;
    assert.equal(h.get('X-Ok'), 'yes');
    assert.equal(h.get('x-anthropic-beta'), '1', 'the typo pattern matched nothing, so nothing was stripped');
  });

  it('an operator row can never write Authorization', () => {
    const src = init();
    const out = applyOutboundIdentity(src, { appendRequestHeaders: ['Authorization: Bearer evil'] });
    // Every row was refused, so nothing was shaped and `init` comes back
    // untouched — the credential is still the gateway's own.
    assert.equal(out, src);
    assert.equal((out.headers as Record<string, string>).authorization, 'Bearer real');
  });

  it('a refused row does not stop the usable rows around it', () => {
    const out = applyOutboundIdentity(init(), {
      appendRequestHeaders: ['Authorization: Bearer evil', 'X-IDE-Type: WorkBuddy'],
    });
    const h = out.headers as Headers;
    assert.equal(h.get('authorization'), 'Bearer real');
    assert.equal(h.get('X-IDE-Type'), 'WorkBuddy');
  });

  it('returns the SAME init when the config shapes nothing', () => {
    const src = { headers: { 'x-app': 'cli' } };
    assert.equal(applyOutboundIdentity(src, { stripRequestHeaders: ['x-anthropic-*'] }), src);
  });

  it('tolerates an init with no headers at all', () => {
    const out = applyOutboundIdentity({ body: '{}' }, { appendRequestHeaders: ['X-Foo: bar'] });
    assert.equal((out.headers as Headers).get('X-Foo'), 'bar');
  });

  it('fails open: a CRLF value row is skipped, the usable rows around it still apply', () => {
    // undici's Headers.set THROWS on a CRLF value; parseHeaderRow rejects the
    // row first, and the seam's defensive wrapper means that even if a future
    // change reintroduced a throw, the turn could never fail because of an
    // identity rule.
    const out = applyOutboundIdentity(init(), {
      stripRequestHeaders: ['x-anthropic-*'],
      appendRequestHeaders: ['X-Note: line one\nline two', 'X-Ok: yes'],
    });
    const h = out.headers as Headers;
    assert.equal(h.get('X-Note'), null, 'the malformed row is skipped, never thrown');
    assert.equal(h.get('X-Ok'), 'yes');
  });

  it('Headers input: returns the SAME reference when the pattern matches nothing (no allocation)', () => {
    const headers = new Headers({ 'x-app': 'cli', authorization: 'Bearer real' });
    assert.equal(stripHeaders(headers, patterns(['x-anthropic-*'])), headers, 'no drop ⇒ no copy');
  });
});
