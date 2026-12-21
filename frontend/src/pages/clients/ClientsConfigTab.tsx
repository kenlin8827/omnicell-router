import React from 'react';
import type { ClientsCore } from './useClientsCore';
import { ClientsRoster } from './ClientsRoster';

/**
 * Config hookup tab (`/clients/config`): config-writing clients whose setup
 * adapters write a token and model list into the client's own config file
 * (`hookKind === 'config'`). This tab body is the shared roster filtered to
 * the config roster; the shell owns only the card chrome and the tab strip.
 */
export const ClientsConfigTab: React.FC<{ core: ClientsCore }> = ({ core }) => (
  <ClientsRoster core={core} mode="config" />
);
