import { describe, expect, it } from 'vitest'
import { AI_GATEWAY_CREDITS_COOLDOWN_SECONDS, hasRecentAiGatewayCreditFailure } from '../../layers/registry/server/utils/ai-gateway-credits'
import { allMigrations, createSqliteD1 } from './helpers/d1-sqlite'

describe('hasRecentAiGatewayCreditFailure', () => {
  it('pauses while a repository purpose or submission job hit AI Gateway 2021 within the cooldown', async () => {
    const sqlite = createSqliteD1(allMigrations())
    const now = 1_796_500_000
    try {
      expect(await hasRecentAiGatewayCreditFailure(sqlite.db, now)).toBe(false)

      const insert = sqlite.raw.prepare(`
        INSERT INTO failed_jobs (id, queue, job_type, payload, exception, attempts, max_attempts, failed_at)
        VALUES (?, 'repo-review-sync', ?, '{}', ?, 5, 5, ?)
      `)
      insert.run('j-other', 'registry/repository-purpose', 'AiGatewayError: 7003: User Input Error', now - 60)
      expect(await hasRecentAiGatewayCreditFailure(sqlite.db, now)).toBe(false)

      insert.run('j-old', 'registry/repository-purpose', 'AiGatewayError: 2021: Insufficient unified billing credits', now - AI_GATEWAY_CREDITS_COOLDOWN_SECONDS)
      expect(await hasRecentAiGatewayCreditFailure(sqlite.db, now)).toBe(false)

      insert.run('j-recent', 'registry/repository-submission', 'AiGatewayError: 2021: Insufficient unified billing credits', now - AI_GATEWAY_CREDITS_COOLDOWN_SECONDS + 1)
      expect(await hasRecentAiGatewayCreditFailure(sqlite.db, now)).toBe(true)
    }
    finally {
      sqlite.close()
    }
  })
})
