import { afterEach, expect, it, vi } from 'vitest'

const { init, useRuntimeConfig } = vi.hoisted(() => ({
  init: vi.fn(),
  useRuntimeConfig: vi.fn(),
}))

vi.mock('@sentry/nuxt', () => ({ SDK_VERSION: '11.1.0', init }))
vi.mock('#app', () => ({ useRuntimeConfig }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  vi.resetModules()
})

it.each([
  ['test-deploy', 'test-deploy'],
  ['', undefined],
])('initializes browser reports with the release from Nuxt runtime config (%s)', async (release, expected) => {
  vi.stubGlobal('window', { location: { protocol: 'https:', hostname: 'skilld.dev' } })
  useRuntimeConfig.mockReturnValue({ public: { sentryRelease: release } })

  await import('../../sentry.client.config')

  expect(init).toHaveBeenCalledWith(expect.objectContaining({ release: expected }))
})
