import { useEffect, useState } from 'react';

/**
 * Subscribe to a CSS media query. The initial value is read synchronously so
 * the narrow layout never flashes the wide one on the first paint. Environments
 * without `matchMedia` (jsdom) resolve to `false`.
 */
export const useMediaQuery = (query: string): boolean => {
  const supported = typeof window !== 'undefined' && typeof window.matchMedia === 'function';
  const [matches, setMatches] = useState(() => (supported ? window.matchMedia(query).matches : false));

  useEffect(() => {
    if (!supported) return;
    const media = window.matchMedia(query);
    const onChange = () => setMatches(media.matches);
    onChange();
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [query, supported]);

  return matches;
};
