import type { H3Event } from 'h3'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { isDependencyOutageError } from '#shared/server/dependency-outage'

interface CacheEntry {
  value?: unknown
  mtime?: number
}

interface CapturedCacheOptions {
  maxAge: number
  swr?: boolean
}

let clockSec = 0
let upstreamFetches = 0
let cacheWrites = 0
let lastFetchOptions: Record<string, unknown> | undefined
let nextFetchError: Error | null = null

/**
 * Serving model of nitropack 2.13.4's cached handler
 * (dist/runtime/internal/cache.mjs): an entry older than maxAge is expired;
 * with `swr` the stale entry is served while one background refresh runs,
 * and every completed resolve writes the entry back to KV.
 */
function cacheModel(handler: (event: H3Event) => Promise<unknown>, options: CapturedCacheOptions) {
  let entry: CacheEntry = {}
  const resolve = async (event: H3Event) => {
    const value = await handler(event)
    entry = { value, mtime: clockSec * 1000 }
    cacheWrites++
    return value
  }
  return async (event: H3Event) => {
    const expired = entry.value === undefined || clockSec * 1000 - (entry.mtime ?? 0) > options.maxAge * 1000
    if (!expired)
      return entry.value
    if (options.swr && entry.value !== undefined) {
      await resolve(event)
      return entry.value
    }
    return await resolve(event)
  }
}

vi.stubGlobal('defineCachedEventHandler', cacheModel)
vi.stubGlobal('getRouterParam', (_event: unknown, key: string) => (key === 'id' ? 'acme/skills/deploy' : undefined))
vi.stubGlobal('createError', (input: Record<string, unknown>) => Object.assign(new Error(String(input.message)), input))
vi.stubGlobal('emitOperationalEvent', () => {})
vi.stubGlobal('createWideEvent', (fields: unknown) => fields)
vi.stubGlobal('$fetch', async (_url: string, options?: Record<string, unknown>) => {
  upstreamFetches++
  lastFetchOptions = options
  if (nextFetchError) {
    const err = nextFetchError
    nextFetchError = null
    throw err
  }
  return { id: 'acme/skills/deploy', audits: [] }
})

let handler: (event: H3Event) => Promise<unknown>

beforeEach(async () => {
  vi.resetModules()
  clockSec = 1_800_000_000
  upstreamFetches = 0
  cacheWrites = 0
  lastFetchOptions = undefined
  nextFetchError = null
  handler = (await import('../../layers/registry/server/api/skill-live/[...id].get')).default as (event: H3Event) => Promise<unknown>
})

// Every skill page render calls this route during SSR. Crawlers revisit the
// same skills several times a day, so an hourly refresh rewrote the KV entry
// and refetched skills.sh on most renders: about 1 in 7 skilld-cache writes
// (7.8k/day measured 2026-09-14). Audits change on skills.sh's schedule, not
// ours, so one refresh a day is enough.
describe('skill live audit cache', () => {
  it('serves renders within a day from one upstream fetch and one KV write', async () => {
    const start = clockSec
    await handler(event())
    for (const hoursLater of [2, 6, 12, 23]) {
      clockSec = start + hoursLater * 3600
      await handler(event())
    }

    expect(upstreamFetches).toBe(1)
    expect(cacheWrites).toBe(1)
  })

  it('refreshes the audits once the day has passed', async () => {
    await handler(event())
    clockSec += 25 * 3600
    await handler(event())

    expect(upstreamFetches).toBe(2)
    expect(cacheWrites).toBe(2)
  })

  it('bounds the upstream audit fetch timeout well inside the 30 s cache resolver limit', async () => {
    await handler(event())

    const timeout = lastFetchOptions?.timeout
    expect(typeof timeout).toBe('number')
    expect(timeout as number).toBeGreaterThan(0)
    expect(timeout as number).toBeLessThanOrEqual(10_000)
  })

  it('caches an empty audit list when skills.sh answers 404', async () => {
    nextFetchError = Object.assign(new Error('Not Found'), { statusCode: 404 })

    const result = await handler(event()) as { id: string, audits: unknown[], source: string }

    expect(result.id).toBe('acme/skills/deploy')
    expect(result.audits).toEqual([])
    expect(result.source).toBe('skills.sh')
    expect(cacheWrites).toBe(1)
  })

  it('raises an uncached dependency outage when the upstream fetch times out', async () => {
    nextFetchError = Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' })

    const error = await handler(event()).catch((caught: unknown) => caught)

    expect(error).toMatchObject({ statusCode: 503 })
    expect(isDependencyOutageError(error)).toBe(true)
    expect(cacheWrites).toBe(0)
  })
})

function event(): H3Event {
  return { context: {}, node: { req: { headers: {} } } } as unknown as H3Event
}
