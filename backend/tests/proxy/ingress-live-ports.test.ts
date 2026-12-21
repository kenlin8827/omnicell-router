/**
 * Capture modes must target the ports the ingress listeners actually bound.
 * A save can change `port` / `socksPort` without moving the bind until Apply
 * now; pointing the OS proxy or TUN at the saved values would black-hole
 * traffic.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { liveIngressListenPorts } from '../../src/ingress-proxy/ports.js';
import { setIngressProxyStatus } from '../../src/ingress-proxy/status.js';

afterEach(() => {
  setIngressProxyStatus({ running: false });
});

describe('liveIngressListenPorts', () => {
  it('falls back to the saved config when nothing is listening', () => {
    setIngressProxyStatus({ running: false });
    assert.deepEqual(liveIngressListenPorts({ port: 4701, socksPort: 4702 }), { port: 4701, socksPort: 4702 });
  });

  it('prefers the bound ports while the listener is running', () => {
    setIngressProxyStatus({ running: true, port: 4601, socksPort: 4602 });
    assert.deepEqual(liveIngressListenPorts({ port: 4701, socksPort: 4702 }), { port: 4601, socksPort: 4602 });
  });
});
