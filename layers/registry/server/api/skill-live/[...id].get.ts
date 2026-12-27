import type { AuditEntry } from 'skilld-protocol/wire'

import type { SkillAuditResponse } from '../../schemas/skill-responses'
import { AuditEntrySchema } from 'skilld-protocol/wire'
import { z } from 'zod'
import { dependencyOutageError } from '#shared/server/dependency-outage'
import { $fetch } from '#shared/server/fetch'
import { SkillAuditResponseSchema } from '../../schemas/skill-responses'

const SkillsShAuditResponseSchema = z.object({
  id: z.string(),
  audits: z.array(AuditEntrySchema),
})

// Bounded so a stalled skills.sh response with one retry settles well inside ocache's 30 s limit.
const SKILL_LIVE_FETCH_TIMEOUT_MS = 5_000

function canonicalSkillId(value: string): string | null {
  const segments = value.trim().split('/')
  if (segments.length !== 3 || segments.some(segment => !segment || segment === '.' || segment === '..'))
    return null
  return segments.join('/').toLowerCase()
}

function isUpstreamNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null)
    return false
  const record = error as { status?: unknown, statusCode?: unknown, response?: { status?: unknown } }
  return record.status === 404 || record.statusCode === 404 || record.response?.status === 404
}

async function fetchAuditsFromApi(expectedId: string, upstreamPath: string): Promise<AuditEntry[]> {
  // 404 means "no audits yet for this skill"; timeouts and 5xx raise a 503
  // outage so ocache keeps stale audits instead of caching [] for 24 hours.
  let data: unknown
  try {
    data = await $fetch<unknown>(`https://skills.sh/api/v1/skills/audit/${upstreamPath}`, {
      headers: {
        'User-Agent': 'skilld.dev SWR proxy (+https://skilld.dev)',
        'Accept': 'application/json',
      },
      retry: 1,
      timeout: SKILL_LIVE_FETCH_TIMEOUT_MS,
    })
  }
  catch (error) {
    if (isUpstreamNotFound(error))
      return []
    emitOperationalEvent(createWideEvent({ operation: 'skill-live-fetch', outcome: 'failed' }))
    throw dependencyOutageError({ dependency: 'skills.sh', message: 'Skill audits are unavailable upstream' })
  }

  const parsed = SkillsShAuditResponseSchema.safeParse(data)
  if (!parsed.success || canonicalSkillId(parsed.data.id) !== expectedId) {
    emitOperationalEvent(createWideEvent({ operation: 'skill-live-fetch', outcome: 'invalid-response' }))
    throw dependencyOutageError({ dependency: 'skills.sh', message: 'Skill audits are unavailable upstream' })
  }

  return parsed.data.audits
}

export default defineCachedEventHandler(async (event): Promise<SkillAuditResponse> => {
  const idParam = getRouterParam(event, 'id')
  if (!idParam)
    throw createError({ statusCode: 400, message: 'Missing id parameter' })

  const segments = idParam.split('/').filter(Boolean)
  if (segments.length !== 3 || segments.some(segment => segment === '.' || segment === '..'))
    throw createError({ statusCode: 400, message: 'id must be {owner}/{repo}/{name}' })

  const id = segments.join('/')
  const upstreamPath = segments.map(encodeURIComponent).join('/')
  const audits = await fetchAuditsFromApi(id.toLowerCase(), upstreamPath)

  return SkillAuditResponseSchema.parse({
    id,
    audits,
    source: 'skills.sh',
    fetchedAt: new Date().toISOString(),
  })
}, {
  // One refresh a day. Every skill page render calls this route during SSR,
  // and crawlers revisit the same skills several times a day, so an hourly
  // refresh rewrote the cache entry and refetched skills.sh on most renders.
  maxAge: 60 * 60 * 24,
  staleMaxAge: 60 * 60 * 24 * 7, // 1 week stale-while-revalidate window
  swr: true,
  group: 'skill-live',
  // One key per skill, so it lives in the per-colo edge cache, not KV.
  // See server/runtime/edge-cache-storage.ts.
  base: '/edge-cache',
  getKey: (event) => {
    const id = getRouterParam(event, 'id') ?? ''
    return id.split('/').filter(Boolean).join('/').toLowerCase()
  },
  shouldBypassCache: () => false,
})
