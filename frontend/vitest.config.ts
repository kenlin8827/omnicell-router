import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Mirrors vite.config.ts: `__APP_VERSION__` is injected at build time, so a
  // module that reads it at import (e.g. lib/playground-client.ts) would throw
  // in the test environment without it.
  define: {
    __APP_VERSION__: JSON.stringify('0.0.0-test'),
  },
  test: {
    environment: 'jsdom',
    globals: true,
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
