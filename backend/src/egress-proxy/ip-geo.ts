/**
 * Best-effort IP geolocation for the console's DNS test dialog.
 *
 * Uses ipwho.is (keyless HTTPS, 1k requests/day per client) only on an explicit
 * operator action. Every failure returns null — a lookup problem must never
 * hide the resolved address itself. Callers pass a fetch bound to the core's
 * node route, so the lookup works on machines where the public endpoint is
 * only reachable through the outbound proxy.
 */
import net from 'node:net';

export interface IpGeoInfo {
  country?: string;
  countryCode?: string;
  region?: string;
  city?: string;
  isp?: string;
  org?: string;
  asn?: number;
}

let fetchOverride: typeof fetch | undefined;

/** Test seam — a CI box's network is not the fixture. */
export function setIpGeoFetchForTests(impl?: typeof fetch): void {
  fetchOverride = impl;
}

const GEO_TIMEOUT_MS = 5000;

/** Console language code → ipwho.is `lang`; locales the endpoint lacks fall back to English. */
const GEO_LANGS: Record<string, string> = {
  zh: 'zh-CN',
  en: 'en',
  es: 'es',
  fr: 'fr',
  de: 'de',
  ja: 'ja',
  pt: 'pt-BR',
};

function textField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export async function lookupIpGeo(
  ip: string,
  opts: { lang?: string; fetchImpl?: typeof fetch } = {},
): Promise<IpGeoInfo | null> {
  const bare = ip.replace(/^\[|\]$/g, '');
  if (!net.isIP(bare)) return null;
  const fetchImpl = fetchOverride ?? opts.fetchImpl ?? fetch;
  const lang = GEO_LANGS[opts.lang ?? ''] ?? 'en';
  try {
    const res = await fetchImpl(`https://ipwho.is/${encodeURIComponent(bare)}?lang=${lang}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'omnicell-router' },
      signal: AbortSignal.timeout(GEO_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = await res.json() as Record<string, unknown>;
    if (body.success !== true) return null;
    const connection = body.connection && typeof body.connection === 'object'
      ? body.connection as Record<string, unknown>
      : {};
    const geo: IpGeoInfo = {};
    const country = textField(body.country);
    if (country) geo.country = country;
    const countryCode = textField(body.country_code);
    if (countryCode) geo.countryCode = countryCode;
    const region = textField(body.region);
    if (region) geo.region = region;
    const city = textField(body.city);
    if (city) geo.city = city;
    const isp = textField(connection.isp);
    if (isp) geo.isp = isp;
    const org = textField(connection.org);
    if (org) geo.org = org;
    if (typeof connection.asn === 'number' && Number.isFinite(connection.asn)) geo.asn = connection.asn;
    return Object.keys(geo).length ? geo : null;
  } catch {
    return null;
  }
}
