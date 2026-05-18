import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.js'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['gateway.js', 'tools/**/*.js', 'adapters/**/*.js'],
      thresholds: { lines: 85, branches: 80 }
    },
    // Clear mock call history before each test but keep implementations intact.
    // restoreMocks is intentionally omitted: it would wipe vi.fn().mockImplementation()
    // from the module-level vi.mock() factories between tests.
    clearMocks: true
  }
})
