import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isFakeIp, resolveRealTargetIps, type RealTargetDnsOptions } from '../../src/egress-proxy/real-target-dns.js';

function dnsResponseFor(query: Buffer, addresses: string[]): Buffer {
  const id = query.readUInt16BE(0);
  let nameEnd = 12;
  while (query[nameEnd] !== 0) nameEnd += 1 + query[nameEnd];
  const question = query.subarray(12, nameEnd + 5);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x8180, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(addresses.length, 6);
  const answers = addresses.map((address) => {
    const rr = Buffer.alloc(16);
    rr.writeUInt16BE(0xc00c, 0);
    rr.writeUInt16BE(1, 2);
    rr.writeUInt16BE(1, 4);
    rr.writeUInt32BE(60, 6);
    rr.writeUInt16BE(4, 10);
    address.split('.').forEach((part, index) => rr.writeUInt8(Number(part), 12 + index));
    return rr;
  });
  return Buffer.concat([header, question, ...answers]);
}

describe('isFakeIp', () => {
  it('matches the mihomo fake-ip ranges only', () => {
    assert.equal(isFakeIp('198.18.0.108'), true);
    assert.equal(isFakeIp('198.18.255.254'), true);
    assert.equal(isFakeIp('198.19.0.1'), false);
    assert.equal(isFakeIp('93.184.216.34'), false);
    assert.equal(isFakeIp('fc00::108'), true);
    assert.equal(isFakeIp('fc00:3fff::1'), true);
    assert.equal(isFakeIp('fc00:4000::1'), false);
    assert.equal(isFakeIp('example.com'), false);
  });
});

describe('resolveRealTargetIps', () => {
  it('queries configured DoH resolvers over the DNS wire format and drops fake-ip answers', async () => {
    const seen: Array<{ url: string; type: number }> = [];
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = Buffer.from(init?.body as Uint8Array);
      // Last two 16-bit fields in the question are QTYPE and QCLASS.
      const qtype = body.readUInt16BE(body.length - 4);
      seen.push({ url, type: qtype });
      const addresses = qtype === 1 ? ['198.18.0.108', '93.184.216.34'] : [];
      return new Response(dnsResponseFor(body, addresses), {
        status: 200,
        headers: { 'Content-Type': 'application/dns-message' },
      });
    }) as typeof fetch;

    const ips = await resolveRealTargetIps('fake.example.com', {
      nameservers: ['https://1.1.1.1/dns-query'],
      fetchImpl,
      timeoutMs: 1000,
    });
    assert.deepEqual(ips, ['93.184.216.34']);
    assert.deepEqual(seen, [{ url: 'https://1.1.1.1/dns-query', type: 1 }]);
  });

  it('falls back to AAAA with the system resolver when A returns only fake-ip answers', async () => {
    const fetchImpl = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const body = Buffer.from(init?.body as Uint8Array);
      const qtype = body.readUInt16BE(body.length - 4);
      return new Response(dnsResponseFor(body, qtype === 1 ? ['198.18.0.108'] : []), { status: 200 });
    }) as typeof fetch;
    const lookupImpl = (async () => [
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]) as unknown as NonNullable<RealTargetDnsOptions['lookupImpl']>;
    const ips = await resolveRealTargetIps('fake.example.com', {
      nameservers: ['https://1.1.1.1/dns-query', 'system'],
      fetchImpl,
      lookupImpl,
      timeoutMs: 1000,
    });
    assert.deepEqual(ips, ['2606:2800:220:1:248:1893:25c8:1946']);
  });
});
