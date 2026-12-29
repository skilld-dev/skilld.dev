/// <reference types="@cloudflare/workers-types" />

import { resolveCloudflareBindings } from '@harlan-zw/nuxt-cloudflare/bindings'
import { runObservedScheduledTask } from '~~/server/utils/scheduled-run'
import { reportJobRun } from '~~/server/utils/sync-job-reporter'
import { notifyXCreditDepletionWithEnv } from '~~/server/utils/x-credit-alert'
import { observedSchedulePolicy } from '#shared/schedule-policy'
import { createXClient, describeXError } from '#shared/server/x-client'
import { DEFAULT_MAX_POSTS_PER_RUN, refreshXEngagement } from '#shared/server/x-refresh'
import { DEFAULT_REFRESH_POLICY, estimateDailyRefreshReads } from '#shared/x-refresh-policy'

const CRON = '10 * * * *'

/**
 * Re-read engagement on tracked posts so trending measures velocity.
 *
 * The hourly task checks which linked posts are due. The refresh policy
 * spaces out lookups and retires old posts before another paid read.
 *
 * The run offset (:10) keeps this off the same minute as sync-x-mentions,
 * which fires on the quarter hour.
 */
export default defineScheduledTask({
  name: 'refresh-x-engagement',
  cron: '10 * * * *',
  description: 'Re-read X engagement for tracked posts so trending can measure velocity',
  async run({ context }) {
    const env = resolveCloudflareBindings<Cloudflare.Env>(context)
    const db = env?.DB as D1Database | undefined
    if (!env || !db) {
      emitOperationalEvent(createWideEvent({ operation: 'refresh-x-engagement', outcome: 'binding-missing' }))
      return { result: { error: 'no-db' } }
    }

    return await runObservedScheduledTask({
      db,
      env,
      context,
      policy: observedSchedulePolicy('refresh-x-engagement'),
    }, async () => {
      const startedAt = Date.now()
      const now = Math.floor(startedAt / 1000)

      const bearerToken = (env as unknown as { X_BEARER_KEY?: string }).X_BEARER_KEY
      if (!bearerToken) {
        emitOperationalEvent(createWideEvent({ operation: 'refresh-x-engagement', outcome: 'credential-missing' }))
        await reportJobRun(db, 'refresh-x-engagement', {
          cron: CRON,
          status: 'partial',
          durationMs: Date.now() - startedAt,
          error: 'X_BEARER_KEY not set',
        })
        return { result: { skipped: 'no-bearer-token' } }
      }

      const client = createXClient({ bearerToken })
      const result = await refreshXEngagement({
        db,
        client,
        now,
        maxPostsPerRun: DEFAULT_MAX_POSTS_PER_RUN,
      })

      if (result.error) {
        emitOperationalEvent(createWideEvent({ operation: 'refresh-x-engagement', outcome: 'degraded' }))
      }

      const tiers = await countTiers(db)
      const summary = {
        claimed: result.claimed,
        refreshed: result.refreshed,
        vanished: result.vanished,
        stayedHot: result.promotedToHot,
        frozen: result.frozen,
        frozenUnlinked: result.unlinked,
        postsRead: result.postsRead,
        snapshotsPruned: result.snapshotsPruned,
        trackedHot: tiers.hot,
        trackedWarm: tiers.warm,
        estimatedDailyReads: estimateDailyRefreshReads(tiers, DEFAULT_REFRESH_POLICY),
        error: result.error ? describeXError(result.error) : null,
        elapsedMs: Date.now() - startedAt,
      }

      // Reaching the ceiling every run means the backlog is growing faster
      // than it drains, which silently caps how fresh trending can be.
      if (result.claimed >= DEFAULT_MAX_POSTS_PER_RUN)
        emitOperationalEvent(createWideEvent({ operation: 'refresh-x-engagement', outcome: 'truncated', truncated: true }))

      emitOperationalEvent(createWideEvent({
        'operation': 'refresh-x-engagement',
        'outcome': result.error ? 'partial' : 'completed',
        'scanned.count': result.claimed,
        'processed.count': result.updated,
        'failed.count': result.failed,
        'truncated': result.claimed >= DEFAULT_MAX_POSTS_PER_RUN,
      }))
      await reportJobRun(db, 'refresh-x-engagement', {
        cron: CRON,
        status: result.error ? 'partial' : 'ok',
        durationMs: summary.elapsedMs,
        error: summary.error,
      })
      if (result.error?._tag === 'credits-depleted') {
        await notifyXCreditDepletionWithEnv({
          db,
          env,
          from: useRuntimeConfig().email.from,
          taskName: 'refresh-x-engagement',
          now,
        })
      }
      return { result: summary }
    })
  },
})

/**
 * Count active refresh tiers via the partial index `idx_x_posts_refresh`
 * (`WHERE refresh_tier != 'frozen'`). Counting frozen rows scanned all ~20K
 * `x_posts` rows on every run (~40K rows read), while `estimateDailyRefreshReads`
 * only reads active tiers.
 */
async function countTiers(db: D1Database): Promise<{ hot: number, warm: number }> {
  const rows = (await db
    .prepare(`SELECT refresh_tier, COUNT(*) AS n FROM x_posts WHERE platform = 'x' AND refresh_tier != 'frozen' GROUP BY refresh_tier`)
    .all<{ refresh_tier: 'hot' | 'warm', n: number }>()).results ?? []
  const out = { hot: 0, warm: 0 }
  for (const row of rows)
    out[row.refresh_tier] = row.n
  return out
}
