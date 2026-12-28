/**
 * Secret inputs — is this browser able to mask an ordinary text input?
 *
 * A field that carries a secret but is NOT a login (an API key, a PAT, a
 * re-auth gate) must not be `type="password"`: Chrome and every manager riding
 * the same heuristic treat it as a credential field, so they prefill a saved
 * site login on mount and drape "save this password?" / "suggest a strong
 * password" over the box — and NO `autoComplete` value suppresses that (not
 * even `new-password`). The only reliable lever is not being a password field
 * at all, with `.secret-mask` (styles/index.css) re-masking the value.
 *
 * Firefox lacks `-webkit-text-security`, so there the caller falls back to a
 * real password input: the popup returns, but the secret is never shown in
 * clear.
 *
 * Declared once — `components/SecretInput.tsx` reads this verdict for every
 * secret field in the console; no call site branches on it itself.
 */
export const canMaskText = (): boolean =>
  typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('-webkit-text-security', 'disc');
