import path from 'node:path';
import { defineConfig } from 'vitest/config';
import { loadTestEnv } from './lib/dbGuard';

loadTestEnv();

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, '.'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 20000,
    hookTimeout: 20000,
  },
});
