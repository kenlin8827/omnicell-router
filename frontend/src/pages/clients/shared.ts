/** Access-mode tabs are ROUTES, not view state: `/clients/config` (setup
 *  adapters writing tokens/models into the client's own config file),
 *  `/clients/proxy` (ingress-proxy hooks: service env or launcher scripts) and
 *  `/clients/manual` (the hookup guide for everything the gateway cannot
 *  auto-hook). A tab is a URL, so a refresh, Back and a deep link all name the
 *  same view; the bare `/clients` redirects to `config` (`replace`, so Back
 *  never bounces through the redirect). */
export const CLIENTS_TABS = ['config', 'proxy', 'manual'] as const;
export type ClientsTab = (typeof CLIENTS_TABS)[number];

/** Canonical path of one tab — the tab strip navigates here. */
export const clientsTabPath = (tab: ClientsTab): string => `/clients/${tab}`;

/** The tab that owns a client's roster. `manual` has NO roster of its own;
 *  everything the gateway cannot auto-hook is documented there instead. */
export const clientsRosterTab = (hookKind: string | undefined): 'config' | 'proxy' =>
  hookKind === 'config' || hookKind === undefined ? 'config' : 'proxy';

/** Canonical deep link for a drilled-in client. Client ids are adapter ids:
 *  core ones are slugs, but a package may register ANY string (ADR-0027), so
 *  the segment is always encoded. `useParams` decodes it back. */
export const clientsDetailPath = (tab: 'config' | 'proxy', name: string): string =>
  `${clientsTabPath(tab)}/${encodeURIComponent(name)}`;

/** Roster search predicate shared by the Clients page and the Overview
 *  roster card: case-insensitive substring over display name, adapter id and
 *  config path. Whitespace is ignored on both sides, so `minimaxcode` finds
 *  `MiniMax Code`; an empty (or blank) query matches every client. */
export const clientMatchesFilter = (
  c: { displayName: string; name: string; configPath?: string },
  filter: string,
): boolean => {
  const normalize = (value: string) => value.toLowerCase().replace(/\s+/g, '');
  const q = normalize(filter);
  return q === '' || [c.displayName, c.name, c.configPath].some(v => normalize(v || '').includes(q));
};

/** True for a valid `:tab` segment (anything else lands on `config`). */
export const isClientsTab = (value: string | undefined): value is ClientsTab =>
  value !== undefined && (CLIENTS_TABS as readonly string[]).includes(value);
