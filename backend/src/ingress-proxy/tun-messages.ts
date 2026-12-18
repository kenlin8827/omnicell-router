/**
 * TUN ownership refusal messages (ADR-0060).
 *
 * Leaf module with no imports: both `global-tun.ts` (dial-safety decisions) and
 * `egress.ts` (proxy error messages) need these strings at module-evaluation
 * time, and the two modules sit in opposite positions of an import cycle
 * (`global-tun` → mihomo-binary → github → utils/proxy → proxy-node → egress →
 * global-tun). Keeping the literals in a leaf avoids a TDZ crash when
 * `global-tun` is the first module evaluated.
 */
export const TUN_DIRECT_UNAVAILABLE_MESSAGE =
  'TUN capture is still owned by a Clash core, but its sealed direct bypass is unavailable — ' +
  'restore the core/controller credential or disable TUN; OCR will not make a raw direct dial that could loop.';

export const TUN_UPSTREAM_UNAVAILABLE_MESSAGE =
  'TUN capture requires the sealed upstream listener for a remote manual proxy, but it is unavailable — ' +
  'restore the core/controller credential or restart TUN to upgrade its ownership marker; OCR will not dial the remote proxy directly.';
