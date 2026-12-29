// CommonJS: the repository root has no module type, so this file is written as a CommonJS module.
import vitestConfig = require('vitest/config');

// `vitest run --mode blockers` runs only the tests whose full name names a release blocker.
export = vitestConfig.defineConfig(({ mode }) => ({
  envDir: false,
  test: {
    environment: 'node',
    include: [
      'packages/*/src/**/*.test.ts',
      'packages/*/test/**/*.test.ts',
      'apps/*/src/**/*.test.{ts,tsx}',
      'apps/*/test/**/*.test.ts',
      'tests/integration/**/*.test.ts',
      'tests/support/**/*.test.ts',
    ],
    setupFiles: ['./tests/support/setup.ts'],
    passWithNoTests: true,
    // Stops a test that hangs, also on a busy machine. It is no requirement on the product's speed.
    testTimeout: 40_000,
    ...(mode === 'blockers' ? { runner: './tests/support/blockers-runner.ts' } : {}),
  },
}));
