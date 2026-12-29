import type { SqliteD1 } from './helpers/d1-sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { listHeldRepositories, queueAdmittedRepositories, recordRepositoryAdmission } from '../../layers/registry/server/utils/repository-admission'
import { checkRepositoryPurposeAdmission } from '../../layers/registry/server/utils/repository-purpose-effect'
import { allMigrations, createSqliteD1 } from './helpers/d1-sqlite'

const jobs = vi.hoisted(() => ({
  enqueueRegistryRepoJob: vi.fn(async () => ({ jobId: 'job-1', status: 'queued' as const })),
}))
vi.mock('../../server/utils/registry-jobs-runtime', () => jobs)

const NOW = 1_800_000_000
const env = {} as Cloudflare.Env & Record<string, unknown>
let sqlite: SqliteD1

beforeEach(() => {
  jobs.enqueueRegistryRepoJob.mockClear()
  sqlite = createSqliteD1(allMigrations())
  // A migration records real decisions.
  sqlite.raw.exec('DELETE FROM repository_admissions')
})
afterEach(() => sqlite.close())

function answer(directory: number, software: number) {
  return {
    name: 'purpose',
    type: 'choice',
    choice: directory > software ? 'directory' : 'software',
    probabilities: [
      { value: 'directory', probability: directory },
      { value: 'software', probability: software },
      { value: 'skill-pack', probability: 1 - directory - software },
      { value: 'mirror', probability: 0 },
      { value: 'uncertain', probability: 0 },
    ],
  }
}

function seedFinding(repo: string, input: { answer?: unknown, evaluatedAt?: number } = {}) {
  sqlite.raw.prepare(
    `INSERT INTO repository_purpose (owner, repo, purpose, probability, reason, model, model_id, source_commit, prompt_version, evidence, answer, evaluated_at)
     VALUES ('acme', ?, 'uncertain', 0.5, 'Low probability requires human review.', 'm', 'm', ?, 'v', ?, ?, ?)`,
  ).run(repo, 'a'.repeat(40), JSON.stringify({ description: `About ${repo}`, skillCount: 2 }), JSON.stringify(input.answer === undefined ? answer(0.5, 0.2) : input.answer), input.evaluatedAt ?? NOW)
}

function seedDiscovered(repo: string) {
  sqlite.raw.prepare(
    `INSERT INTO discovery_ledger (source, owner, repo, evidence_url, evidence_text, first_seen_at, last_seen_at, status, held_reason)
     VALUES ('x', 'acme', ?, 'https://x.com/a/status/1', 'evidence', 1, 1, 'pending', 'repository_purpose_review_required')`,
  ).run(repo)
}

describe('listHeldRepositories', () => {
  it('puts requested Repositories before newer discoveries', async () => {
    seedFinding('requested', { evaluatedAt: NOW - 100 })
    seedFinding('discovered', { evaluatedAt: NOW })
    seedDiscovered('discovered')

    expect(await listHeldRepositories(sqlite.db, 10)).toEqual({
      total: 2,
      repositories: [
        { owner: 'acme', repo: 'requested', description: 'About requested', skillCount: 2, lean: { purpose: 'directory', probability: 0.5 }, requested: true, evaluatedAt: NOW - 100 },
        { owner: 'acme', repo: 'discovered', description: 'About discovered', skillCount: 2, lean: { purpose: 'directory', probability: 0.5 }, requested: false, evaluatedAt: NOW },
      ],
    })
  })

  it('counts a Repository the inventory crawl found as discovered', async () => {
    seedFinding('crawled')
    sqlite.raw.exec(`INSERT INTO discovery_candidates (owner, repo, source, first_discovered_at, last_discovered_at) VALUES ('acme', 'crawled', 'historical_inventory', 1, 1)`)

    const held = await listHeldRepositories(sqlite.db, 10)
    expect(held.repositories).toMatchObject([{ repo: 'crawled', requested: false }])
  })

  it('leaves out Repositories that need no decision', async () => {
    seedFinding('passes-the-gate', { answer: answer(0.1, 0.6) })
    seedFinding('indexed')
    seedFinding('decided')
    seedFinding('waiting')
    sqlite.raw.exec(`INSERT INTO skills (owner, repo, name, slug, display_name) VALUES ('acme', 'indexed', 's', 'acme/s', 'S')`)
    await recordRepositoryAdmission(sqlite.db, { owner: 'acme', repo: 'decided', decision: 'rejected', reason: 'A list of links.', reviewedBy: 'human' }, NOW)

    const held = await listHeldRepositories(sqlite.db, 10)
    expect(held.repositories.map(entry => entry.repo)).toEqual(['waiting'])
  })

  it('reads findings without a model answer and findings stored as a map', async () => {
    seedFinding('no-answer', { answer: null, evaluatedAt: NOW })
    seedFinding('from-jev', { answer: { choice: 'directory', probabilities: { directory: 0.9, software: 0.1 } }, evaluatedAt: NOW - 1 })

    const held = await listHeldRepositories(sqlite.db, 10)
    expect(held.repositories.map(entry => entry.lean)).toEqual([null, { purpose: 'directory', probability: 0.9 }])
  })

  it('counts every held Repository beyond the page', async () => {
    for (const repo of ['one', 'two', 'three'])
      seedFinding(repo)

    const held = await listHeldRepositories(sqlite.db, 2)
    expect(held).toMatchObject({ total: 3 })
    expect(held.repositories).toHaveLength(2)
  })
})

describe('recordRepositoryAdmission', () => {
  const decide = (decision: 'admitted' | 'rejected') => recordRepositoryAdmission(
    sqlite.db,
    { owner: 'acme', repo: 'skills', decision, reason: 'Reviewed the source.', reviewedBy: 'human' },
    NOW,
  )
  const gate = (ownerVerified = false) => {
    const classify = vi.fn(async () => ({ _tag: 'source_missing' as const, status: 404 as const }))
    return checkRepositoryPurposeAdmission(sqlite.db, { owner: 'acme', repo: 'skills', ownerVerified }, classify)
      .then(result => ({ result, classified: classify.mock.calls.length }))
  }

  it('opens the gate for an admitted Repository and grants no trust', async () => {
    await decide('admitted')

    expect(await gate()).toEqual({ result: { _tag: 'continue' }, classified: 0 })
    expect(sqlite.raw.prepare(`SELECT COUNT(*) AS n FROM repo_trust_overrides WHERE owner = 'acme'`).get()).toEqual({ n: 0 })
  })

  it('keeps a rejected Repository out, even when its owner is verified', async () => {
    await decide('rejected')

    const refused = { result: { _tag: 'held', reason: 'repository_admission_rejected' }, classified: 0 }
    expect(await gate()).toEqual(refused)
    expect(await gate(true)).toEqual(refused)
  })

  it('lets a later decision replace an earlier one', async () => {
    await decide('rejected')
    await decide('admitted')

    expect((await gate()).result).toEqual({ _tag: 'continue' })
  })
})

describe('queueAdmittedRepositories', () => {
  const platform = () => ({ db: sqlite.db, env })
  const decide = (repo: string, decision: 'admitted' | 'rejected', now = NOW) => recordRepositoryAdmission(
    sqlite.db,
    { owner: 'acme', repo, decision, reason: 'Reviewed the source.', reviewedBy: 'human' },
    now,
  )

  it('queues each admitted Repository once, and never a rejected one', async () => {
    await decide('skills', 'admitted')
    await decide('links', 'rejected')

    expect(await queueAdmittedRepositories(platform(), NOW)).toBe(1)
    expect(await queueAdmittedRepositories(platform(), NOW + 300)).toBe(0)
    expect(jobs.enqueueRegistryRepoJob.mock.calls).toEqual([[env, { operation: 'submit', owner: 'acme', repo: 'skills' }]])
  })

  it('retries an admission whose job could not be queued', async () => {
    await decide('skills', 'admitted')
    jobs.enqueueRegistryRepoJob.mockRejectedValueOnce(new Error('queue unavailable'))

    await expect(queueAdmittedRepositories(platform(), NOW)).rejects.toThrow('queue unavailable')
    expect(await queueAdmittedRepositories(platform(), NOW + 300)).toBe(1)
  })

  it('queues a Repository again after a new admission', async () => {
    await decide('skills', 'admitted')
    await queueAdmittedRepositories(platform(), NOW)
    await decide('skills', 'rejected', NOW + 10)
    await decide('skills', 'admitted', NOW + 20)

    expect(await queueAdmittedRepositories(platform(), NOW + 300)).toBe(1)
  })
})
