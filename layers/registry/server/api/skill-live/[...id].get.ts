import type { AuditEntry } from 'skilld-protocol/wire'

import type { SkillAuditResponse } from '../../schemas/skill-responses'
import { dependencyOutageError } from '#shared/server/dependency-outage'
import { $fetch } from '#shared/server/fetch'
import { SkillAuditResponseSchema } from '../../schemas/skill-responses'

interface SkillsShAuditResponse {
  id?: string
  audits?: AuditEntry[]
}

// Bounded so a stalled skills.sh response with one retry settles well inside ocache's 30 s limit.
const SKILL_LIVE_FETCH_TIMEOUT_MS = 5_000

function isUpstreamNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null)
    return false
  const record = error as { status?: unknown, statusCode?: unknown, response?: { status?: unknown } }
  return record.status === 404 || record.statusCode === 404 || record.response?.status === 404
}

async function fetchAuditsFromApi(id: string): Promise<AuditEntry[]> {
  // 404 means "no audits yet for this skill"; timeouts and 5xx raise a 503
  // outage so ocache keeps stale audits instead of caching [] for 24 hours.
  try {
    const data = await $fetch<SkillsShAuditResponse>(`https://skills.sh/api/v1/skills/audit/${id}`, {
      headers: {
        'User-Agent': 'skilld.dev SWR proxy (+https://skilld.dev)',
        'Accept': 'application/json',
      },
      retry: 1,
      timeout: SKILL_LIVE_FETCH_TIMEOUT_MS,
    })
    return Array.isArray(data?.audits) ? data.audits : []
  }
  catch (error) {
    if (isUpstreamNotFound(error))
      return []
    emitOperationalEvent(createWideEvent({ operation: 'skill-live-fetch', outcome: 'failed' }))
    throw dependencyOutageError({ dependency: 'skills.sh', message: 'Skill audits are unavailable upstream' })
  }
}

export default defineCachedEventHandler(async (event): Promise<SkillAuditResponse> => {
  const idParam = getRouterParam(event, 'id')
  if (!idParam)
    throw createError({ statusCode: 400, message: 'Missing id parameter' })

  const segments = idParam.split('/').filter(Boolean)
  if (segments.length !== 3)
    throw createError({ statusCode: 400, message: 'id must be {owner}/{repo}/{name}' })

  const id = segments.join('/')
  const audits = await fetchAuditsFromApi(id)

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
    return id.toLowerCase()
  },
  shouldBypassCache: () => false,
})
