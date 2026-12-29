import { expect, test } from '@playwright/test'

function expectPreviewRobots(header: string | undefined) {
  const directives = header?.split(',').map(value => value.trim())
  expect(directives).toEqual(expect.arrayContaining(['noindex', 'follow']))
  expect(directives).not.toContain('index')
  expect(directives).not.toContain('nofollow')
}

for (const preview of ['/weekly/preview', '/digest/preview', '/welcome/preview']) {
  for (const suffix of ['', '.md', '/.md', '/index.md', '/%69ndex.md']) {
    const path = preview + suffix
    test(`${path} sends noindex while staying publicly readable`, async ({ request }) => {
      const response = await request.get(path)
      expect(response.status()).toBe(200)
      expect(response.headers()['content-type']).toContain(suffix ? 'text/markdown' : 'text/html')
      expectPreviewRobots(response.headers()['x-robots-tag'])
    })
  }
}

for (const path of ['/weekly/preview', '/digest/preview']) {
  test(`${path} keeps noindex on a conditional response`, async ({ request }) => {
    const response = await request.get(path)
    expect(response.status()).toBe(200)
    const etag = response.headers().etag
    expect(etag).toBeTruthy()

    const revalidated = await request.get(path, { headers: { 'if-none-match': etag! } })
    expect(revalidated.status()).toBe(304)
    expectPreviewRobots(revalidated.headers()['x-robots-tag'])
  })
}
