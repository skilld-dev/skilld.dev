import { expect, test } from '@playwright/test'

for (const preview of ['/weekly/preview', '/digest/preview', '/welcome/preview']) {
  for (const [path, contentType] of [[preview, 'text/html'], [`${preview}.md`, 'text/markdown']] as const) {
    test(`${path} sends noindex while staying publicly readable`, async ({ request }) => {
      const response = await request.get(path)
      expect(response.status()).toBe(200)
      expect(response.headers()['content-type']).toContain(contentType)
      const directives = response.headers()['x-robots-tag']?.split(',').map(value => value.trim())
      expect(directives).toEqual(expect.arrayContaining(['noindex', 'follow']))
      expect(directives).not.toContain('index')
      expect(directives).not.toContain('nofollow')
    })
  }
}
