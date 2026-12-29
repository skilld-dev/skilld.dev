import { createError, defineEventHandler, setHeader } from 'h3'
import { afterEach, expect, it, vi } from 'vitest'
import { createTestEvent } from './helpers/event'

const fetchRoute = vi.hoisted(() => vi.fn())
vi.mock('#shared/server/fetch', () => ({ $fetch: fetchRoute }))

afterEach(() => {
  vi.unstubAllGlobals()
  fetchRoute.mockReset()
})

it('renders the public digest while the public API guest allowance is exhausted', async () => {
  vi.stubGlobal('defineEventHandler', defineEventHandler)
  vi.stubGlobal('defineCachedEventHandler', defineEventHandler)
  vi.stubGlobal('setHeader', setHeader)
  const demo = (await import('../../layers/identity/server/api/digest/demo.get')).default
  const preview = (await import('../../layers/identity/server/routes/digest/preview.get')).default
  const occurredAt = Math.floor(Date.now() / 1000) - 60
  const event = (path: string) => createTestEvent({ path, context: { platform: {} } })

  fetchRoute.mockImplementation(async (path: string) => {
    if (path.startsWith('/api/v1/'))
      throw createError({ statusCode: 429 })
    switch (path) {
      case '/api/digest/demo':
        return demo(event(path))
      case '/api/feed/recent-updates':
        return { items: [{ kind: 'skill', owner: 'example', repo: 'skills', name: 'review', occurredAt }] }
      case '/api/skills/example/skills/review':
        return {
          description: 'Review code',
          sourceGone: false,
          provenance: {
            skillFileUrl: 'https://github.com/example/skills/blob/main/review/SKILL.md',
            sourceCommitSha: 'abc',
            modifiedAt: occurredAt,
          },
        }
      case '/api/skill-related/example/skills/review':
        return {
          commits: [{
            sha: 'abc',
            message: 'Improve review checks',
            date: new Date(occurredAt * 1000).toISOString(),
            url: 'https://github.com/example/skills/commit/abc',
          }],
        }
      default:
        throw new Error(`Unexpected route ${path}`)
    }
  })

  const request = event('/digest/preview')
  const html = await preview(request)
  expect(html).toContain('Improve review checks')
  expect(html).toContain('https://skilld.dev/gh/example/skills/review')
  expect(request.res.headers.get('content-type')).toContain('text/html')
})
