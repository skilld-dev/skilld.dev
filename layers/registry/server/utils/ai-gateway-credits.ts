/**
 * Cooldown after Cloudflare AI Gateway returns `2021: Insufficient unified billing credits`.
 * Pausing hourly classification batches avoids dead-lettering 25 jobs per hour while credits
 * are exhausted, and lets the schedule resume automatically once credits are restored.
 */
export const AI_GATEWAY_CREDITS_COOLDOWN_SECONDS = 6 * 60 * 60

export async function hasRecentAiGatewayCreditFailure(
  db: D1Database,
  now: number,
  cooldownSeconds = AI_GATEWAY_CREDITS_COOLDOWN_SECONDS,
): Promise<boolean> {
  const row = await db.prepare(`
    SELECT 1 AS hit
    FROM failed_jobs INDEXED BY idx_failed_jobs_failed_at
    WHERE job_type IN ('registry/repository-purpose', 'registry/repository-submission')
      AND failed_at > ?1
      AND exception LIKE '%AiGatewayError: 2021:%'
    LIMIT 1
  `).bind(now - cooldownSeconds).first<{ hit: number }>()
  return row?.hit === 1
}
