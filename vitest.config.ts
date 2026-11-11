import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['product/**', 'node_modules/**'],
    testTimeout: 30_000,
    // Tests share ports, the product repo and the model; keep files sequential.
    fileParallelism: false,
  },
});
