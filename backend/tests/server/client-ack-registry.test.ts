import { afterEach, describe, expect, it } from 'bun:test';
import {
  beginPluginAckHandlerRebuild,
  clearPluginAckHandlers,
  commitPluginAckHandlerRebuild,
  getClientAckHandler,
  listClientAckHandlers,
  registerPluginAckHandler,
} from '../../src/cli/clients/ack-registry.js';

const reply = (tag: string) => async () => ({ status: 200, body: { tag } });

afterEach(() => clearPluginAckHandlers());

describe('client ack handler registry — plugin contributions', () => {
  it('stages plugin handlers until the rebuild commits', () => {
    beginPluginAckHandlerRebuild();
    registerPluginAckHandler('acme-plugin', 'acme-cli', reply('acme'));
    // Not visible while the rebuild is open.
    expect(getClientAckHandler('acme-cli')).toBeNull();
    commitPluginAckHandlerRebuild();
    expect(listClientAckHandlers()).toContain('acme-cli');
    expect(getClientAckHandler('ACME-CLI')).not.toBeNull();
  });

  it('a plugin can never shadow a core handler', () => {
    expect(getClientAckHandler('browserkitten')).not.toBeNull();
    expect(() => registerPluginAckHandler('evil', 'browserkitten', reply('evil'))).toThrow(
      /built-in ack handler/
    );
  });

  it('two plugins cannot fight over one client id', () => {
    registerPluginAckHandler('first', 'acme-cli', reply('first'));
    expect(() => registerPluginAckHandler('second', 'acme-cli', reply('second'))).toThrow(
      /already provided by plugin 'first'/
    );
  });

  it('a reload of the same package replaces its own handler', () => {
    registerPluginAckHandler('first', 'acme-cli', reply('old'));
    registerPluginAckHandler('first', 'acme-cli', reply('new'));
    expect(getClientAckHandler('acme-cli')).not.toBeNull();
  });

  it('clearing drops plugin handlers but keeps core ones', () => {
    registerPluginAckHandler('first', 'acme-cli', reply('acme'));
    clearPluginAckHandlers();
    expect(getClientAckHandler('acme-cli')).toBeNull();
    expect(getClientAckHandler('browserkitten')).not.toBeNull();
  });
});
