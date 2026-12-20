/**
 * Shell env-variable snippets for pointing terminal clients at the ingress
 * proxy. ONE declaration: the ingress wizard's step-3 tab and the Global
 * Proxy shell guide render the same payloads (set + clear per shell), so a
 * port or scheme change can never diverge between the two surfaces.
 */

export type EnvShell = 'PowerShell' | 'cmd' | 'sh';

export const ENV_SHELLS: EnvShell[] = ['PowerShell', 'cmd', 'sh'];
/** Per-shell commands that REMOVE the variables the set block wrote. */
const CLEAR_SNIPPETS: Record<EnvShell, string> = {
  PowerShell: [
    `Remove-Item Env:HTTP_PROXY -ErrorAction SilentlyContinue`,
    `Remove-Item Env:HTTPS_PROXY -ErrorAction SilentlyContinue`,
    `Remove-Item Env:ALL_PROXY -ErrorAction SilentlyContinue`,
    `Remove-Item Env:NO_PROXY -ErrorAction SilentlyContinue`,
    `Remove-Item Env:NODE_EXTRA_CA_CERTS -ErrorAction SilentlyContinue`,
  ].join('\n'),
  cmd: [
    `set HTTP_PROXY=`,
    `set HTTPS_PROXY=`,
    `set ALL_PROXY=`,
    `set NO_PROXY=`,
    `set NODE_EXTRA_CA_CERTS=`,
  ].join('\r\n'),
  sh: [
    `unset HTTP_PROXY`,
    `unset HTTPS_PROXY`,
    `unset ALL_PROXY`,
    `unset NO_PROXY`,
    `unset NODE_EXTRA_CA_CERTS`,
  ].join('\n'),
};
/** Per-shell commands that REMOVE the variables the set block wrote. */
export const clearSnippet = (shell: EnvShell): string => CLEAR_SNIPPETS[shell];
/** Set block: point HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY at the
 *  ingress listeners (plus NODE_EXTRA_CA_CERTS when a CA bundle was exported). */
export const setSnippet = (server: string, socksServer: string, caPath?: string): Record<EnvShell, string> => {
  const ca = caPath?.trim();
  return {
    PowerShell: [
      `$env:HTTP_PROXY='${server}'`,
      `$env:HTTPS_PROXY='${server}'`,
      `$env:ALL_PROXY='${socksServer}'`,
      `$env:NO_PROXY='localhost,127.0.0.1,::1'`,
      ...(ca ? [`$env:NODE_EXTRA_CA_CERTS='${ca}'`] : []),
    ].join('\n'),
    cmd: [
      `set HTTP_PROXY=${server}`,
      `set HTTPS_PROXY=${server}`,
      `set ALL_PROXY=${socksServer}`,
      `set NO_PROXY=localhost,127.0.0.1,::1`,
      ...(ca ? [`set NODE_EXTRA_CA_CERTS=${ca}`] : []),
    ].join('\r\n'),
    sh: [
      `export HTTP_PROXY=${server}`,
      `export HTTPS_PROXY=${server}`,
      `export ALL_PROXY=${socksServer}`,
      `export NO_PROXY=localhost,127.0.0.1,::1`,
      ...(ca ? [`export NODE_EXTRA_CA_CERTS='${ca}'`] : []),
    ].join('\n'),
  };
};
