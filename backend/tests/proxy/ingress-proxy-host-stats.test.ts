import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ProxyAccessEvent } from '../../src/ingress-proxy/access-log.js';
import { aggregateProxyHosts, type PluginTrafficExchange } from '../../src/ingress-proxy/host-stats.js';

const ev = (over: Partial<ProxyAccessEvent> & { id: string; ts: number; host: string }): ProxyAccessEvent => ({
  kind: 'http',
  port: 443,
  reqBytes: 0,
  respBytes: 0,
  ...over,
});

const ex = (over: Partial<PluginTrafficExchange['ex']> & { ts: string; authority: string }): PluginTrafficExchange => ({
  source: 'gw',
  ex: over,
});

describe('aggregateProxyHosts', () => {
  it('normalizes hostnames and folds http/connect/plugin counts, bytes and seen times', () => {
    const rows = aggregateProxyHosts(
      [
        ev({ id: 'a', ts: 1000, host: ' API.Example.COM. ', reqBytes: 10, respBytes: 20, status: 200 }),
        ev({ id: 'b', ts: 1500, host: 'api.example.com', kind: 'connect' }),
        ev({ id: 'c', ts: 2000, host: 'api.example.com', status: 502, reqBytes: 5, respBytes: 0 }),
        ev({ id: 'd', ts: 1200, host: 'other.test', reqBytes: Number.NaN, respBytes: -3 }),
      ],
      [
        ex({ ts: new Date(2500).toISOString(), authority: 'api.example.com', status: 200, reqBodyBytes: 7, resBodyBytes: 11 }),
        ex({ ts: new Date(1800).toISOString(), authority: 'other.test', status: 404 }),
      ],
    );

    assert.deepEqual(rows.map((r) => r.host), ['api.example.com', 'other.test']);

    const api = rows[0];
    assert.equal(api.requests, 4);
    assert.equal(api.httpRequests, 2);
    assert.equal(api.connectRequests, 1);
    assert.equal(api.pluginRequests, 1);
    assert.equal(api.errors, 1);
    assert.equal(api.reqBytes, 22);
    assert.equal(api.respBytes, 31);
    assert.equal(api.firstSeen, 1000);
    assert.equal(api.lastSeen, 2500);

    const other = rows[1];
    assert.equal(other.requests, 2);
    assert.equal(other.errors, 1);
    assert.equal(other.reqBytes, 0);
    assert.equal(other.respBytes, 0);
    assert.equal(other.firstSeen, 1200);
    assert.equal(other.lastSeen, 1800);
  });

  it('skips empty hosts and the SOCKS5 UDP-associate pseudo-host', () => {
    const rows = aggregateProxyHosts(
      [
        ev({ id: 'u', ts: 1000, host: 'udp', port: 0 }),
        ev({ id: 'e', ts: 1000, host: '   ' }),
        ev({ id: 'k', ts: 1000, host: 'udp', port: 53, kind: 'connect' }),
      ],
      [],
    );
    assert.deepEqual(rows.map((r) => [r.host, r.requests]), [['udp', 1]]);
  });

  it('filters by since and kind', () => {
    const events = [
      ev({ id: 'a', ts: 1000, host: 'a.test', kind: 'http' }),
      ev({ id: 'b', ts: 3000, host: 'a.test', kind: 'connect' }),
      ev({ id: 'c', ts: 4000, host: 'b.test', kind: 'http' }),
    ];
    const exchanges = [
      ex({ ts: new Date(2000).toISOString(), authority: 'p.test' }),
      ex({ ts: new Date(5000).toISOString(), authority: 'p.test' }),
    ];

    const httpOnly = aggregateProxyHosts(events, exchanges, { kind: 'http' });
    assert.deepEqual(httpOnly.map((r) => [r.host, r.requests]), [['b.test', 1], ['a.test', 1]]);

    const connectOnly = aggregateProxyHosts(events, exchanges, { kind: 'connect' });
    assert.deepEqual(connectOnly.map((r) => [r.host, r.requests]), [['a.test', 1]]);

    const pluginOnly = aggregateProxyHosts(events, exchanges, { kind: 'plugin' });
    assert.deepEqual(pluginOnly.map((r) => [r.host, r.requests, r.lastSeen]), [['p.test', 2, 5000]]);

    const recent = aggregateProxyHosts(events, exchanges, { since: 2500 });
    assert.deepEqual(recent.map((r) => [r.host, r.requests]), [
      ['p.test', 1],
      ['b.test', 1],
      ['a.test', 1],
    ]);

    const recentConnect = aggregateProxyHosts(events, exchanges, { since: 2500, kind: 'connect' });
    assert.deepEqual(recentConnect.map((r) => [r.host, r.requests]), [['a.test', 1]]);
  });

  it('sorts by lastSeen desc, then requests desc, then host asc', () => {
    const rows = aggregateProxyHosts(
      [
        ev({ id: '1', ts: 1000, host: 'b.test' }),
        ev({ id: '2', ts: 2000, host: 'a.test' }),
        ev({ id: '3', ts: 2000, host: 'a.test' }),
        ev({ id: '4', ts: 2000, host: 'c.test' }),
      ],
      [],
    );
    assert.deepEqual(rows.map((r) => r.host), ['a.test', 'c.test', 'b.test']);
  });
});
