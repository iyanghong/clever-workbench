import os from 'node:os';
import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['tests/*.test.ts'],
    maxWorkers: Math.min(Math.max(os.availableParallelism(), 2), 6),
    testTimeout: 15000,
  },
});
