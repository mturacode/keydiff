import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/**/*.scale.test.ts'],
    testTimeout: 30_000,
  },
});
