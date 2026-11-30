import { fileURLToPath } from 'node:url'
import { getBrowser, setup, url } from '@nuxt/test-utils/e2e'
import { expect, it } from 'vitest'

const rootDir = fileURLToPath(new URL('../fixtures/sentry-startup', import.meta.url))

await setup({
  rootDir,
  dev: false,
  browser: true,
  browserOptions: { type: 'chromium', launch: { headless: true } },
})

it('hydrates the production HTTPS entry and reports the rendered payload release', async () => {
  const browser = await getBrowser()
  const page = await browser.newPage()
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  try {
    // Serve the local production build under HTTPS to exercise the reporting gate.
    await page.route('https://sentry-startup.test/**', async (route) => {
      const request = new URL(route.request().url())
      const response = await route.fetch({ url: url(request.pathname + request.search) })
      await route.fulfill({ response })
    })
    await page.goto('https://sentry-startup.test/')
    await page.waitForLoadState('networkidle')

    expect(errors).toEqual([])
    expect(await page.locator('html').getAttribute('data-sentry-release')).toBe('startup-regression-release')
    await page.getByRole('button', { name: '0', exact: true }).click()
    await expect.poll(() => page.getByRole('button').textContent()).toBe('1')
  }
  finally {
    await page.close()
  }
}, 30_000)
