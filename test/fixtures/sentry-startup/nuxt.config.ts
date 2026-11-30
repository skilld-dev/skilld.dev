import { fileURLToPath } from 'node:url'
import { defineNuxtConfig } from 'nuxt/config'

export default defineNuxtConfig({
  compatibilityDate: '2026-11-30',
  devtools: { enabled: false },
  alias: {
    '@sentry/nuxt': fileURLToPath(new URL('./sentry.ts', import.meta.url)),
  },
  runtimeConfig: {
    public: { sentryRelease: 'startup-regression-release' },
  },
})
