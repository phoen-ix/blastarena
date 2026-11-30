// .mts because backend/package.json is CommonJS (no "type": "module") and this config is ESM.
import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  resolve: {
    alias: {
      '@blast-arena/shared': path.resolve(import.meta.dirname, '../shared/src'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/db/globalSetup.ts'],
  },
});
