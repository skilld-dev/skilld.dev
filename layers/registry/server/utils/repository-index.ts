import type { GitHubRepository } from '~~/shared/github-repository'
import type {
  IndexedRepositorySkill,
  RepositoryIndexProgress,
  RepositoryIndexStatusResponse,
  SubmitRepositoryIndexResponse,
} from '~~/shared/repository-index'
import type { Platform } from '#shared/server/platform'
import { enqueueRegistryRepoJob } from '~~/server/utils/registry-jobs-runtime'
import { canonicalRepoSkillPath } from '#shared/skill-routes'

interface RepositoryJobRow {
  payload: string
  completed_at: number | null
  failed_at: number | null
  last_error: string | null
  progress_job_id: string | null
  tree_sha: string | null
  next_offset: number | null
  total_skills: number | null
}

interface FailedRepositoryJobRow {
  payload: string
  exception: string
}

export async function findIndexedRepositorySkills(
  db: D1Database,
  repository: Pick<GitHubRepository, 'owner' | 'repo'>,
): Promise<IndexedRepositorySkill[]> {
  type IndexedRepositorySkillRow = Omit<IndexedRepositorySkill, 'registryPath'>
  const result = await db.prepare(
    `SELECT
       name,
       slug,
       rendered_skill_path AS path,
       description,
       COALESCE(like_count, 0) AS likeCount
     FROM skills
     WHERE owner = ? AND repo = ? AND source_resolved = 1
     ORDER BY name`,
  ).bind(repository.owner, repository.repo).all<IndexedRepositorySkillRow>()
  const skills = result.results ?? []
  return skills.map(skill => ({
    ...skill,
    registryPath: canonicalRepoSkillPath({
      owner: repository.owner,
      repo: repository.repo,
      name: skill.name,
      repoSkillCount: skills.length,
    }),
  }))
}

/**
 * A request for an indexed Repository rechecks it at most this often. The
 * scheduled sync never admits Skills added to a submitted Repository, so the
 * owner's request is the path that brings them in. The wait keeps repeated
 * requests from spending GitHub quota.
 */
export const RESUBMISSION_INTERVAL_SECONDS = 15 * 60

async function repositoryLastCheckedAt(
  db: D1Database,
  repository: Pick<GitHubRepository, 'owner' | 'repo'>,
): Promise<number | null> {
  const row = await db.prepare(
    `SELECT repo_meta_synced_at FROM repos WHERE owner = ? AND repo = ?`,
  ).bind(repository.owner, repository.repo).first<{ repo_meta_synced_at: number | null }>()
  return row?.repo_meta_synced_at ?? null
}

/**
 * Ask the registry to index one Repository. If it already holds Skills from
 * the Repository, the answer lists them, and a stale Repository is resubmitted
 * in the background so Skills added since then can enter. If not, the answer
 * is the queued job to poll. The skilld.dev search box and the public API both
 * send requests through here, so the two cannot disagree on when a Repository
 * counts as in.
 */
export async function submitRepositoryIndex(
  platform: Pick<Platform, 'db' | 'env'>,
  repository: GitHubRepository,
  now: number = Math.floor(Date.now() / 1000),
): Promise<SubmitRepositoryIndexResponse> {
  const env = platform.env as Cloudflare.Env & Record<string, unknown>
  const submission = { operation: 'submit', owner: repository.owner, repo: repository.repo } as const
  const skills = await findIndexedRepositorySkills(platform.db, repository)
  if (skills.length) {
    const lastCheckedAt = await repositoryLastCheckedAt(platform.db, repository)
    if (lastCheckedAt === null || now - lastCheckedAt >= RESUBMISSION_INTERVAL_SECONDS)
      await enqueueRegistryRepoJob(env, submission)
    return { _tag: 'indexed', repository, skills }
  }

  const queued = await enqueueRegistryRepoJob(env, submission)
  return {
    _tag: 'queued',
    repository,
    jobId: queued.jobId,
    progress: { _tag: 'queued' },
  }
}

/**
 * The state of one index job. A job that completed but left no Skill behind
 * failed, from the requester's side, whatever the queue recorded.
 */
export async function readRepositoryIndexStatus(
  db: D1Database,
  jobId: string,
): Promise<RepositoryIndexStatusResponse | { _tag: 'missing' }> {
  const state = await readRepositoryJobState(db, jobId)
  if (state._tag !== 'complete')
    return state

  const skills = await findIndexedRepositorySkills(db, state.repository)
  return skills.length
    ? { _tag: 'indexed', repository: state.repository, skills }
    : {
        _tag: 'failed',
        repository: state.repository,
        reason: 'No supported SKILL.md files were found.',
      }
}

export type RepositoryJobState
  = | { _tag: 'missing' }
    | { _tag: 'queued', repository: GitHubRepository, progress: RepositoryIndexProgress }
    | { _tag: 'complete', repository: GitHubRepository }
    | { _tag: 'held' | 'declined', repository: GitHubRepository, reason: string }
    | { _tag: 'failed', repository: GitHubRepository, reason: string }

export async function readRepositoryJobState(
  db: D1Database,
  jobId: string,
): Promise<RepositoryJobState> {
  const active = await db.prepare(
    `SELECT
       j.payload,
       j.completed_at,
       j.failed_at,
       j.last_error,
       p.job_id AS progress_job_id,
       p.tree_sha,
       p.next_offset,
       p.total_skills
     FROM jobs j
     LEFT JOIN repo_sync_progress p ON p.job_id = j.id
     WHERE j.id = ? AND j.job_type = 'registry/repository-submission'`,
  ).bind(jobId).first<RepositoryJobRow>()

  if (active) {
    const repository = repositoryFromJobPayload(active.payload)
    if (!repository)
      return { _tag: 'missing' }
    if (active.failed_at != null)
      return stoppedRepositoryJobState(repository, active.last_error)
    return active.completed_at == null
      ? { _tag: 'queued', repository, progress: repositoryJobProgress(active) }
      : { _tag: 'complete', repository }
  }

  const failed = await db.prepare(
    `SELECT payload, exception
     FROM failed_jobs
     WHERE id = ? AND job_type = 'registry/repository-submission'`,
  ).bind(jobId).first<FailedRepositoryJobRow>()
  if (!failed)
    return { _tag: 'missing' }
  const repository = repositoryFromJobPayload(failed.payload)
  return repository
    ? stoppedRepositoryJobState(repository, failed.exception)
    : { _tag: 'missing' }
}

/**
 * The purpose gate stops the job the same way a failure does, but it asks for
 * a person. Reported as a failure, it told owners to try again, and every
 * retry met the same hold.
 */
function stoppedRepositoryJobState(
  repository: GitHubRepository,
  reason: string | null,
): Exclude<RepositoryJobState, { _tag: 'missing' | 'queued' | 'complete' }> {
  if (reason === 'repository_purpose_review_required')
    return { _tag: 'held', repository, reason: REPOSITORY_HELD_MESSAGE }
  if (reason === 'repository_admission_rejected')
    return { _tag: 'declined', repository, reason: REPOSITORY_DECLINED_MESSAGE }
  return { _tag: 'failed', repository, reason: repositoryIndexFailureMessage(reason) }
}

function repositoryJobProgress(row: RepositoryJobRow): RepositoryIndexProgress {
  if (row.progress_job_id == null)
    return { _tag: 'queued' }
  if (row.tree_sha == null || row.total_skills == null)
    return { _tag: 'checking' }
  return {
    _tag: 'indexing',
    indexed: Math.min(row.next_offset ?? 0, row.total_skills),
    total: row.total_skills,
  }
}

function repositoryFromJobPayload(payload: string): GitHubRepository | null {
  const value = JSON.parse(payload) as Record<string, unknown>
  if (
    value._task !== 'registry/repository-submission'
    || value.operation !== 'submit'
    || typeof value.owner !== 'string'
    || typeof value.repo !== 'string'
  ) {
    return null
  }
  return {
    _tag: 'repository',
    owner: value.owner,
    repo: value.repo,
    url: `https://github.com/${value.owner}/${value.repo}`,
  }
}

const REPOSITORY_DECLINED_MESSAGE = 'A person reviewed this repository and decided not to index it.'
const REPOSITORY_HELD_MESSAGE = 'A person needs to review this repository before skilld can index it. Trying again will not change that.'

export function repositoryIndexFailureMessage(reason: string | null | undefined): string {
  if (reason?.includes('repo fetch 404') || reason?.includes('repo fetch 410'))
    return 'GitHub repository was not found.'
  if (reason?.includes('no_supported_skill_paths') || reason?.includes('root_skill_unsupported'))
    return 'No supported SKILL.md files were found.'
  if (reason?.includes('skill_parse_rejected:'))
    return 'A SKILL.md file could not be indexed.'
  if (reason?.includes('tree_truncated') || reason?.includes('repo_too_large_to_index'))
    return 'This repository is too large to index safely.'
  return 'Repository indexing failed. Try again.'
}
