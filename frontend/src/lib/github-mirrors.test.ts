import { describe, expect, it } from 'vitest';
import { GITHUB_MIRROR_PRESETS, normalizeGithubMirrorInput } from './github-mirrors';

describe('normalizeGithubMirrorInput', () => {
  it('normalizes a prefix with or without a trailing slash', () => {
    expect(normalizeGithubMirrorInput('https://gh-proxy.com')).toBe('https://gh-proxy.com/');
    expect(normalizeGithubMirrorInput('https://gh-proxy.com/')).toBe('https://gh-proxy.com/');
    expect(normalizeGithubMirrorInput('  https://ghfast.top/  ')).toBe('https://ghfast.top/');
  });

  it('accepts a single {url} template and keeps it verbatim', () => {
    expect(normalizeGithubMirrorInput('https://mirror.example/{url}')).toBe('https://mirror.example/{url}');
    expect(normalizeGithubMirrorInput('https://mirror.example/proxy?u={url}')).toBeNull();
  });

  it('rejects non-HTTPS, credentialed, query/hash and bare-github entries', () => {
    expect(normalizeGithubMirrorInput('http://gh-proxy.com/')).toBeNull();
    expect(normalizeGithubMirrorInput('https://user:pass@gh-proxy.com/')).toBeNull();
    expect(normalizeGithubMirrorInput('https://gh-proxy.com/?token=x')).toBeNull();
    expect(normalizeGithubMirrorInput('https://gh-proxy.com/#x')).toBeNull();
    expect(normalizeGithubMirrorInput('https://github.com/')).toBeNull();
    expect(normalizeGithubMirrorInput('https://mirror.example/{url}/{url}')).toBeNull();
    expect(normalizeGithubMirrorInput('   ')).toBeNull();
  });

  it('ships presets as normalized prefixes only', () => {
    expect(GITHUB_MIRROR_PRESETS.length).toBeGreaterThan(0);
    for (const preset of GITHUB_MIRROR_PRESETS) {
      expect(normalizeGithubMirrorInput(preset)).toBe(preset);
    }
  });
});
