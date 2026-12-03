/** Outbound project links the console renders. Declared once so the star nudge,
 *  an about page and any future footer entry can never drift apart. */
export const GITHUB_REPO_URL = 'https://github.com/kenlin8827/omnicell-router';

/**
 * The plugin-authoring guide, as a browser destination.
 *
 * The console CANNOT link to a local `docs/` path: the npm package's `files`
 * list and the desktop shell's `resources` both ship `frontend/dist` only, so a
 * packaged install has no `docs/` tree at all — a relative link would 404 on
 * exactly the machines a plugin author is most likely to be using.
 *
 * So this is the GitHub blob URL: always resolvable, and the page the operator
 * already needs to open in order to submit a registry pull request anyway. The
 * `#` anchor points at the section they need; GitHub keeps anchors stable while
 * the file's prose changes.
 */
export const PLUGIN_AUTHORING_GUIDE_URL =
  'https://github.com/kenlin8827/omnicell-router/blob/main/docs/design/plugin-authoring.md';
