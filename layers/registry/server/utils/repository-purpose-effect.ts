import type { GithubBindings } from './github-client'
import type { RepositoryPurposeEvidence, RepositoryPurposeFinding } from './repository-purpose'
import { isRegistrySkillPath } from '#shared/skill-path'
import { getRawFile, getRepoSummary, getTree } from './github-client'
import {
  classifyRepositoryPurpose,
  decideRepositoryPurposeAdmission,
  parseAiGatewayUserInputError,
  REPOSITORY_PURPOSE_MODEL,
  REPOSITORY_PURPOSE_PROMPT_VERSION,
  REPOSITORY_PURPOSE_REFRESH_SECONDS,
} from './repository-purpose'
import { markRepoMissing } from './sync-repo'

export type RepositoryPurposeJudge = (state: RepositoryPurposeEvidence) => Promise<unknown>
export interface RepositoryIdentity { owner: string, repo: string }
export interface RepositoryPurposeSourceMissing { _tag: 'source_missing', status: 404 | 410 }
export interface RepositoryPurposeInputRejected { _tag: 'input_rejected', reason: string }
export type RepositoryPurposeRefresh = RepositoryPurposeFinding | RepositoryPurposeSourceMissing | RepositoryPurposeInputRejected

// Only the scheduled sweep waits. Admission still checks the exact commit on demand.
const BACKGROUND_REFRESH_SECONDS = 30 * 86400
const PUSH_REFRESH_SECONDS = 86400
const BACKGROUND_BATCH_SIZE = 15

export async function listRepositoryPurposeCandidates(
  db: D1Database,
  now: number,
  modelId: string = REPOSITORY_PURPOSE_MODEL,
): Promise<RepositoryIdentity[]> {
  // Completed jobs are retained in `jobs` forever, so a correlated read over
  // that table walks every finished classification for every candidate. Active
  // jobs are bounded by in-flight work and reachable through the partial
  // idx_jobs_active index, and terminal failures are moved to `failed_jobs`,
  // where the one day retry wait is a failed_at index seek. A gateway user
  // input error never clears by retrying the same evidence, so its recorded
  // rejection in `repository_purpose_input_errors` blocks until the source
  // pushes, the prompt changes, or the model changes.
  const blocking = await db.prepare(`
    SELECT json_extract(payload,'$.owner') AS owner, json_extract(payload,'$.repo') AS repo
    FROM jobs INDEXED BY idx_jobs_active
    WHERE job_type='registry/repository-purpose' AND completed_at IS NULL AND failed_at IS NULL
    UNION ALL
    SELECT json_extract(payload,'$.owner') AS owner, json_extract(payload,'$.repo') AS repo
    FROM failed_jobs INDEXED BY idx_failed_jobs_failed_at
    WHERE job_type='registry/repository-purpose' AND failed_at>?1
  `).bind(now - 86400).all<RepositoryIdentity>()
  const blocked = JSON.stringify([...new Set(blocking.results.map(row => `${row.owner}/${row.repo}`))])
  const result = await db.prepare(`
    SELECT r.owner,r.repo FROM repos r
    LEFT JOIN repository_purpose p ON p.owner=r.owner AND p.repo=r.repo
    WHERE r.broken_since IS NULL AND r.repo_skill_count>0
      AND (r.tree_truncated_at IS NOT NULL OR r.repo_skill_count>100)
      AND (p.owner IS NULL OR p.prompt_version!=?1 OR p.model_id!=?3 OR p.evaluated_at<=?2
        OR (r.pushed_at>p.evaluated_at AND p.evaluated_at<=?5))
      -- An uncorrelated list builds membership once instead of scanning JSON for each Repository.
      AND r.owner||'/'||r.repo NOT IN (SELECT value FROM json_each(?4))
      AND NOT EXISTS (
        SELECT 1 FROM repository_purpose_input_errors e
        WHERE e.owner=r.owner AND e.repo=r.repo
          AND e.prompt_version=?1 AND e.model_id=?3
          AND COALESCE(r.pushed_at,0)<=e.failed_at
      )
    ORDER BY r.tree_truncated_at IS NOT NULL DESC, r.repo_skill_count>100 DESC,
      EXISTS(SELECT 1 FROM skills s WHERE s.owner=r.owner AND s.repo=r.repo) DESC,
      COALESCE(p.evaluated_at,0),r.owner,r.repo LIMIT ?6
  `).bind(
    REPOSITORY_PURPOSE_PROMPT_VERSION,
    now - BACKGROUND_REFRESH_SECONDS,
    modelId,
    blocked,
    now - PUSH_REFRESH_SECONDS,
    BACKGROUND_BATCH_SIZE,
  ).all<RepositoryIdentity>()
  return result.results
}

export async function readRepositoryPurposeEvidence(
  input: RepositoryIdentity,
  bindings: GithubBindings,
  repositoryId?: number | null,
): Promise<RepositoryPurposeEvidence | RepositoryPurposeSourceMissing> {
  const summary = await getRepoSummary(input.owner, input.repo, bindings, repositoryId)
  if (summary.status === 404 || summary.status === 410)
    return { _tag: 'source_missing', status: summary.status }
  if (!summary.data?.headCommitSha || !summary.data.headTreeSha || summary.data.meta.private)
    throw new Error(`Repository purpose source unavailable: ${summary.status}`)
  const { meta, headCommitSha, headTreeSha } = summary.data
  const tree = await getTree(meta.owner.login, meta.name, headTreeSha, bindings)
  if (!tree.data)
    throw new Error(`Repository purpose tree unavailable: ${tree.status}`)
  const blobs = tree.data.tree.filter(entry => entry.type === 'blob')
  const readme = blobs.find(entry => /^readme(?:\.md|\.markdown|\.rst|\.txt)?$/i.test(entry.path))
  const skillFiles = blobs.filter(entry => isRegistrySkillPath(entry.path))
    .sort((a, b) => a.path.localeCompare(b.path))
  const read = async (file: typeof readme, limit: number) => {
    if (!file)
      return null
    const content = await getRawFile(meta.owner.login, meta.name, headCommitSha, file.path, bindings, { maxBytes: limit * 4, timeoutMs: 10_000 })
    if (content === null)
      throw new Error(`Repository purpose file unavailable: ${file.path}`)
    return { path: file.path, content: content.slice(0, limit) }
  }
  const skills = await Promise.all(skillFiles.slice(0, 2).map(file => read(file, 2000)))
  return {
    ...input,
    sourceCommit: headCommitSha,
    description: meta.description?.slice(0, 1000) ?? null,
    readme: await read(readme, 6000),
    treeComplete: !tree.data.truncated,
    fileCount: tree.data.truncated ? null : blobs.length,
    skillCount: tree.data.truncated ? null : skillFiles.length,
    paths: [...blobs.slice(0, 40), ...skillFiles.slice(0, 40)].map(entry => entry.path.slice(0, 200)),
    skills: skills.filter((file): file is NonNullable<typeof file> => file !== null),
  }
}

export async function persistRepositoryPurpose(
  db: D1Database,
  finding: RepositoryPurposeFinding,
  now: number,
  modelId: string = REPOSITORY_PURPOSE_MODEL,
): Promise<void> {
  await db.prepare(`
    INSERT INTO repository_purpose (owner,repo,purpose,probability,reason,model,model_id,
      source_commit,prompt_version,evidence,answer,evaluated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(owner,repo) DO UPDATE SET
      purpose=excluded.purpose,probability=excluded.probability,reason=excluded.reason,
      model=excluded.model,model_id=excluded.model_id,source_commit=excluded.source_commit,
      prompt_version=excluded.prompt_version,evidence=excluded.evidence,answer=excluded.answer,
      evaluated_at=excluded.evaluated_at
    WHERE excluded.evaluated_at >= repository_purpose.evaluated_at
  `).bind(finding.evidence.owner, finding.evidence.repo, finding.purpose, finding.probability, finding.reason, finding.model, modelId, finding.sourceCommit, finding.promptVersion, JSON.stringify(finding.evidence), JSON.stringify(finding.answer), now).run()
  // A recorded gateway rejection describes evidence the next finding replaced,
  // so the classification succeeding clears it instead of leaving a stale block.
  await db.prepare('DELETE FROM repository_purpose_input_errors WHERE owner=? AND repo=?')
    .bind(finding.evidence.owner, finding.evidence.repo)
    .run()
}

/**
 * A recorded gateway rejection outlives the failed job row, which retention
 * prunes after thirty days. It blocks scheduling until the repository pushes,
 * the prompt changes, or the model changes.
 */
export async function persistRepositoryPurposeInputError(
  db: D1Database,
  input: RepositoryIdentity,
  outcome: { code: number, reason: string },
  now: number,
  modelId: string = REPOSITORY_PURPOSE_MODEL,
): Promise<void> {
  await db.prepare(`
    INSERT INTO repository_purpose_input_errors (owner,repo,code,reason,prompt_version,model_id,failed_at)
    VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(owner,repo) DO UPDATE SET
      code=excluded.code,reason=excluded.reason,prompt_version=excluded.prompt_version,
      model_id=excluded.model_id,failed_at=excluded.failed_at
  `).bind(input.owner, input.repo, outcome.code, outcome.reason, REPOSITORY_PURPOSE_PROMPT_VERSION, modelId, now).run()
}

export async function refreshRepositoryPurpose(deps: {
  db: D1Database
  readEvidence: (input: RepositoryIdentity, repositoryId?: number | null) => Promise<RepositoryPurposeEvidence | RepositoryPurposeSourceMissing>
  judge: RepositoryPurposeJudge
  modelId?: string
}, input: RepositoryIdentity, now: number): Promise<RepositoryPurposeRefresh> {
  const modelId = deps.modelId ?? REPOSITORY_PURPOSE_MODEL
  const existing = await deps.db.prepare('SELECT repository_id FROM repos WHERE owner=? AND repo=?')
    .bind(input.owner, input.repo)
    .first<{ repository_id: number | null }>()
  const evidence = await deps.readEvidence(input, existing?.repository_id)
  if ('_tag' in evidence) {
    await markRepoMissing(deps.db, input.owner, input.repo, now)
    return evidence
  }
  const cached = await deps.db.prepare(`
    SELECT purpose,probability,reason,model,source_commit,prompt_version,evidence,answer
    FROM repository_purpose WHERE owner=? AND repo=? AND source_commit=?
      AND prompt_version=? AND model_id=? AND evaluated_at>?
  `).bind(input.owner, input.repo, evidence.sourceCommit, REPOSITORY_PURPOSE_PROMPT_VERSION, modelId, now - REPOSITORY_PURPOSE_REFRESH_SECONDS).first<{ purpose: RepositoryPurposeFinding['purpose'], probability: number, reason: string, model: string, source_commit: string, prompt_version: string, evidence: string, answer: string }>()
  if (cached) {
    return { _tag: 'classified', purpose: cached.purpose, probability: cached.probability, reason: cached.reason, model: cached.model, sourceCommit: cached.source_commit, promptVersion: cached.prompt_version, evidence: JSON.parse(cached.evidence), answer: JSON.parse(cached.answer) }
  }
  let classified: RepositoryPurposeFinding | { _tag: 'rejected', reason: 'invalid_answer' }
  try {
    classified = await classifyRepositoryPurpose(evidence, deps.judge)
  }
  catch (error) {
    const rejected = parseAiGatewayUserInputError(error)
    if (!rejected)
      throw error
    const reason = `ai gateway ${rejected.code}: user input error`
    await persistRepositoryPurposeInputError(deps.db, input, { code: rejected.code, reason }, now, modelId)
    return { _tag: 'input_rejected', reason }
  }
  if (classified._tag === 'rejected')
    throw new Error(`Repository purpose classification failed: ${classified.reason}`)
  await persistRepositoryPurpose(deps.db, classified, now, modelId)
  return classified
}

export async function checkRepositoryPurposeAdmission(
  db: D1Database,
  input: RepositoryIdentity & { ownerVerified: boolean },
  classify: () => Promise<RepositoryPurposeRefresh>,
) {
  const row = await db.prepare(`
    SELECT EXISTS(SELECT 1 FROM skills WHERE owner=?1 AND repo=?2) AS stored,
      EXISTS(SELECT 1 FROM skill_repo_eligibility WHERE owner=?1 AND repo=?2 AND status='eligible') AS eligible,
      EXISTS(SELECT 1 FROM repo_trust_overrides WHERE owner=?1 AND repo=?2
        AND tier IN ('official','trusted-author','trusted-curator')
        AND length(trim(reviewed_by))>0 AND length(trim(reason))>0) AS reviewed,
      (SELECT decision FROM repository_admissions WHERE owner=LOWER(?1) AND repo=LOWER(?2)) AS admission
  `).bind(input.owner, input.repo).first<{ stored: number, eligible: number, reviewed: number, admission: 'admitted' | 'rejected' | null }>()
  if (row?.stored || row?.eligible || row?.reviewed || row?.admission === 'admitted')
    return { _tag: 'continue' as const }
  if (row?.admission === 'rejected')
    return { _tag: 'held' as const, reason: 'repository_admission_rejected' }
  if (input.ownerVerified)
    return { _tag: 'continue' as const }
  const finding = await classify()
  if (finding._tag === 'source_missing')
    return { _tag: 'held' as const, reason: `repo fetch ${finding.status}` }
  if (finding._tag === 'input_rejected')
    return { _tag: 'held' as const, reason: finding.reason }
  return decideRepositoryPurposeAdmission({ answer: finding.answer, hasStoredSkills: false, humanEligible: false, ownerVerified: false })
}
