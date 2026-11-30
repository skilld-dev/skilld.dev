import { afterEach, expect, it, vi } from 'vitest'

const { init, tryUseNuxtApp } = vi.hoisted(() => ({
  init: vi.fn(),
  tryUseNuxtApp: vi.fn(),
}))

vi.mock('@sentry/nuxt', () => ({ SDK_VERSION: '11.1.0', init }))
vi.mock('#app', () => ({ tryUseNuxtApp }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
  vi.resetModules()
})

it.each([
  ['test-deploy', 'test-deploy'],
  ['', undefined],
  [undefined, undefined],
])('initializes reports before Nuxt creates an app context (%s)', async (release, expected) => {
  vi.stubGlobal('window', {
    location: { protocol: 'https:', hostname: 'skilld.dev' },
    __NUXT__: { config: { public: { sentryRelease: release } } },
  })

  await import('../../sentry.client.config')

  expect(init).toHaveBeenCalledWith(expect.objectContaining({ release: expected }))
})

it('initializes reports after Nuxt consumes the window payload', async () => {
  vi.stubGlobal('window', { location: { protocol: 'https:', hostname: 'skilld.dev' } })
  tryUseNuxtApp.mockReturnValue({ $config: { public: { sentryRelease: 'active-deploy' } } })

  await import('../../sentry.client.config')

  expect(init).toHaveBeenCalledWith(expect.objectContaining({ release: 'active-deploy' }))
})
