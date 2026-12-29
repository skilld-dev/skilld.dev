import type { RepositoryIdentity } from './repository-purpose-effect'
import { enqueueRegistryRepoJob } from '~~/server/utils/registry-jobs-runtime'
import { decideRepositoryPurposeAdmission } from './repository-purpose'

export interface HeldRepository extends RepositoryIdentity {
  description: string | null
  skillCount: number | null
  /** What the model leaned towards, and how strongly. Null when it never ran. */
  lean: { purpose: string, probability: number } | null
  /** Somebody asked for this Repository. The rest came from discovery. */
  requested: boolean
  evaluatedAt: number
}

export interface RepositoryAdmission extends RepositoryIdentity {
  decision: 'admitted' | 'rejected'
  reason: string
  reviewedBy: string
}

interface HeldRow {
  owner: string
  repo: string
  description: string | null
  skill_count: number | null
  answer: string
  requested: number
  evaluated_at: number
}

/**
 * Repositories the purpose gate holds and nobody has decided yet. Requests come
 * first, because a person is waiting for the answer.
 */
export async function listHeldRepositories(
  db: D1Database,
  limit: number,
): Promise<{ total: number, repositories: HeldRepository[] }> {
  const rows = await db.prepare(`
    SELECT p.owner, p.repo, p.answer, p.evaluated_at,
      json_extract(p.evidence, '$.description') AS description,
      json_extract(p.evidence, '$.skillCount') AS skill_count,
      NOT EXISTS (
        SELECT 1 FROM discovery_ledger l
        WHERE l.source IN ('x', 'hn', 'bsky') AND l.owner = p.owner AND l.repo = p.repo
      ) AS requested
    FROM repository_purpose p
    WHERE p.purpose IN ('directory', 'mirror', 'uncertain')
      AND NOT EXISTS (SELECT 1 FROM skills s WHERE s.owner = p.owner AND s.repo = p.repo)
      AND NOT EXISTS (SELECT 1 FROM repository_admissions a WHERE a.owner = p.owner AND a.repo = p.repo)
      AND NOT EXISTS (
        SELECT 1 FROM skill_repo_eligibility e
        WHERE e.owner = p.owner AND e.repo = p.repo AND e.status = 'eligible'
      )
      AND NOT EXISTS (
        SELECT 1 FROM repo_trust_overrides t
        WHERE t.owner = p.owner AND t.repo = p.repo
          AND t.tier IN ('official', 'trusted-author', 'trusted-curator')
      )
    ORDER BY requested DESC, p.evaluated_at DESC, p.owner, p.repo
  `).all<HeldRow>()

  // An `uncertain` finding can still pass the gate, so the gate itself decides
  // which rows wait for a person.
  const held = rows.results.flatMap((row) => {
    const answer = JSON.parse(row.answer) as { choice: string, probabilities: unknown } | null
    const gate = decideRepositoryPurposeAdmission({ answer, hasStoredSkills: false, humanEligible: false, ownerVerified: false })
    return gate._tag === 'held' ? [{ row, answer }] : []
  })

  return {
    total: held.length,
    repositories: held.slice(0, limit).map(({ row, answer }) => ({
      owner: row.owner,
      repo: row.repo,
      description: row.description,
      skillCount: row.skill_count,
      lean: answer && { purpose: answer.choice, probability: choiceProbability(answer) },
      requested: row.requested === 1,
      evaluatedAt: row.evaluated_at,
    })),
  }
}

/** Jev stored a map of probabilities. The later models store a list. */
function choiceProbability(answer: { choice: string, probabilities: unknown }): number {
  const { choice, probabilities } = answer
  return Array.isArray(probabilities)
    ? (probabilities as { value: string, probability: number }[]).find(entry => entry.value === choice)?.probability ?? 0
    : (probabilities as Record<string, number>)[choice] ?? 0
}

/**
 * Store the decision, then index an admitted Repository. The decision is stored
 * first, because the job reads it. Discovery rows follow in `reconcileLedger`.
 */
export async function recordRepositoryAdmission(
  platform: { db: D1Database, env: Cloudflare.Env & Record<string, unknown> },
  input: RepositoryAdmission,
  now: number,
): Promise<void> {
  await platform.db.prepare(`
    INSERT INTO repository_admissions (owner, repo, decision, reason, reviewed_by, reviewed_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner, repo) DO UPDATE SET
      decision = excluded.decision,
      reason = excluded.reason,
      reviewed_by = excluded.reviewed_by,
      reviewed_at = excluded.reviewed_at
  `).bind(input.owner, input.repo, input.decision, input.reason, input.reviewedBy, now).run()

  if (input.decision === 'admitted')
    await enqueueRegistryRepoJob(platform.env, { operation: 'submit', owner: input.owner, repo: input.repo })
}
