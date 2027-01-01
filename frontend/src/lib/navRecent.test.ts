import { describe, expect, it } from 'vitest';
import { NAV_RECENT_LIMIT, nextRecentRoutes, registryPathFor } from './navRecent';

// A trimmed nav table with the shapes that matter: the root, a page whose tabs
// are routes, another routed-tab page, two rows sharing a prefix, and a page
// with parameterised detail routes.
const NAV = ['/', '/clients', '/model-market', '/proxy/ingress', '/proxy/egress', '/proxy/model-egress-rules', '/harness/plugins'];

describe('registryPathFor', () => {
  it('folds a routed tab back to its nav row', () => {
    expect(registryPathFor('/clients/proxy', NAV)).toBe('/clients');
    expect(registryPathFor('/clients/manual', NAV)).toBe('/clients');
    expect(registryPathFor('/model-market/catalog', NAV)).toBe('/model-market');
    expect(registryPathFor('/proxy/ingress/log', NAV)).toBe('/proxy/ingress');
    expect(registryPathFor('/proxy/ingress/hosts', NAV)).toBe('/proxy/ingress');
  });

  it('prefers an exact nav row over a shorter prefix', () => {
    expect(registryPathFor('/proxy/model-egress-rules', NAV)).toBe('/proxy/model-egress-rules');
    expect(registryPathFor('/clients', NAV)).toBe('/clients');
  });

  it('treats the root as exact-match only', () => {
    expect(registryPathFor('/', NAV)).toBe('/');
    expect(registryPathFor('/unknown/page', NAV)).toBeUndefined();
  });

  it('folds a detail URL to its row (the caller gates by ROUTE_META_KEYS)', () => {
    expect(registryPathFor('/harness/plugins/some-client', NAV)).toBe('/harness/plugins');
  });
});

describe('nextRecentRoutes', () => {
  it('moves the folded row to the front without duplicating it', () => {
    expect(nextRecentRoutes(['/model-market', '/clients', '/'], '/clients'))
      .toEqual(['/clients', '/model-market', '/']);
  });

  it(`caps the list at ${NAV_RECENT_LIMIT}`, () => {
    const full = Array.from({ length: NAV_RECENT_LIMIT }, (_, i) => `/row-${i}`);
    expect(nextRecentRoutes(full, '/fresh')).toEqual(['/fresh', ...full.slice(0, NAV_RECENT_LIMIT - 1)]);
  });
});
