import { afterEach, expect, it, vi } from 'vitest'

const { init } = vi.hoisted(() => ({ init: vi.fn() }))

vi.mock('@sentry/nuxt', () => ({ SDK_VERSION: '11.1.0', init }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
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
