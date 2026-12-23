import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    clearMocks: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'text-summary'],
      include: ['src/lib/**/*.ts', 'src/core/services/**/*.ts', 'src/plugins/shared/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
    },
  },
})
