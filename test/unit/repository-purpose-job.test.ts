import { afterEach, describe, expect, it, vi } from 'vitest'
import { listRepositoryPurposeCandidates } from '../../layers/registry/server/utils/repository-purpose-effect'
import job from '../../server/jobs/registry/repository-purpose'
import { allMigrations, createSqliteD1 } from './helpers/d1-sqlite'

vi.hoisted(() => vi.stubGlobal('defineJob', <T>(definition: T) => definition))

const headCommitSha = 'c'.repeat(40)
const headTreeSha = 'd'.repeat(40)

/**
 * GitHub answers for one repository with a README, so the purpose evidence
 * read succeeds and the failure can only come from the AI call.
 */
function stubGithubSource(): void {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith('https://api.github.com/graphql')) {
      return Response.json({ data: { repository: {
        databaseId: 1,
        name: 'gone',
        nameWithOwner: 'org/gone',
        url: 'https://github.com/org/gone',
        owner: { login: 'org' },
        description: 'A repository of skills',
        stargazerCount: 1,
        forkCount: 0,
        pushedAt: '2026-01-01T00:00:00Z',
        createdAt: '2026-01-01T00:00:00Z',
        isArchived: false,
        isFork: false,
        isPrivate: false,
        defaultBranchRef: { name: 'main', target: { oid: headCommitSha, tree: { oid: headTreeSha } } },
      } } })
    }
    if (url.includes('/git/trees/'))
      return Response.json({ sha: headTreeSha, tree: [{ path: 'README.md', type: 'blob', sha: 'e'.repeat(40) }], truncated: false })
    return new Response('A repository of skills.', { status: 200 })
  }))
}

describe('repository purpose job', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('ends a missing source on its first attempt without calling AI', async () => {
    const sqlite = createSqliteD1(allMigrations())
    const fail = vi.fn()
    const run = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: { repository: null } })))
    try {
      sqlite.raw.exec('INSERT INTO repos(owner,repo,repo_skill_count) VALUES (\'org\',\'gone\',3)')
      const ctx = { db: sqlite.db, env: { AI: { run } }, fail } as unknown as Parameters<typeof job.handle>[1]
      await job.handle({ owner: 'org', repo: 'gone' }, ctx)
      expect(fail).toHaveBeenCalledExactlyOnceWith('repo fetch 404')
      expect(run).not.toHaveBeenCalled()
      expect(await listRepositoryPurposeCandidates(sqlite.db, Math.floor(Date.now() / 1000) + 2 * 86400)).toEqual([])
    }
    finally { sqlite.close() }
  })

  it('leaves temporary source failures retryable without quarantining the source', async () => {
    const sqlite = createSqliteD1(allMigrations())
    const fail = vi.fn()
    const run = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Unavailable', { status: 503 })))
    try {
      sqlite.raw.exec('INSERT INTO repos(owner,repo,repo_skill_count) VALUES (\'org\',\'busy\',3)')
      const ctx = { db: sqlite.db, env: { AI: { run } }, fail } as unknown as Parameters<typeof job.handle>[1]
      await expect(job.handle({ owner: 'org', repo: 'busy' }, ctx)).rejects.toThrow('Repository purpose source unavailable: 503')
      expect(fail).not.toHaveBeenCalled()
      expect(run).not.toHaveBeenCalled()
      expect(sqlite.raw.prepare('SELECT broken_since FROM repos').get()).toEqual({ broken_since: null })
      expect(await listRepositoryPurposeCandidates(sqlite.db, 200000)).toEqual([{ owner: 'org', repo: 'busy' }])
    }
    finally { sqlite.close() }
  })

  /**
   * The gateway rejects the classification input deterministically, so the
   * job must end on its first attempt and its recorded rejection must stop
   * the scheduler re-enqueueing it the next hour.
   */
  it('ends a permanent gateway input rejection on its first attempt and stops scheduling it', async () => {
    const sqlite = createSqliteD1(allMigrations())
    const fail = vi.fn()
    stubGithubSource()
    const run = vi.fn(() => {
      throw new Error('AiGatewayError: 7003: User Input Error')
    })
    try {
      sqlite.raw.exec('INSERT INTO repos(owner,repo,repo_skill_count) VALUES (\'org\',\'gone\',3)')
      const ctx = { db: sqlite.db, env: { AI: { run } }, fail } as unknown as Parameters<typeof job.handle>[1]
      await job.handle({ owner: 'org', repo: 'gone' }, ctx)
      expect(fail).toHaveBeenCalledExactlyOnceWith('ai gateway 7003: user input error')
      expect(run).toHaveBeenCalledTimes(1)
      expect(sqlite.raw.prepare(`SELECT code FROM repository_purpose_input_errors WHERE owner='org' AND repo='gone'`).get())
        .toEqual({ code: 7003 })
      expect(await listRepositoryPurposeCandidates(sqlite.db, Math.floor(Date.now() / 1000) + 2 * 86400)).toEqual([])
    }
    finally { sqlite.close() }
  })
})
