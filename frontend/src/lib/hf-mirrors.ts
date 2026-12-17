/**
 * Built-in HuggingFace endpoint presets: latency-probed in one click on the
 * local-settings page and offered directly in the model market's mirror
 * picker. Only endpoints that serve the real Hub API surface (search +
 * resolve/main) are listed. The regional badge states the country NAME, never
 * a preference — the row that wins is whichever answers fastest on this
 * machine, which is what the probe measures.
 */
export interface HfMirrorBuiltinPreset {
  url: string;
  badgeKey?: 'mirrorOfficial' | 'mirrorChina';
}

export const HF_MIRROR_PRESETS: readonly HfMirrorBuiltinPreset[] = [
  { url: 'https://huggingface.co', badgeKey: 'mirrorOfficial' },
  { url: 'https://hf-mirror.com', badgeKey: 'mirrorChina' },
  { url: 'https://hf-mirror.net', badgeKey: 'mirrorChina' },
];
