import { defineConfig } from 'vitest/config'

// A production build needs the Node environment, without Nuxt's runtime test app.
export default defineConfig({
  test: {
    include: ['test/e2e/sentry-startup.vitest.ts'],
    environment: 'node',
    maxWorkers: 1,
    fileParallelism: false,
  },
})
