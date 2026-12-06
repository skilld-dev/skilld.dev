import { afterEach, describe, expect, it, vi } from 'vitest'
import { listRepositoryPurposeCandidates } from '../../layers/registry/server/utils/repository-purpose-effect'
import job from '../../server/jobs/registry/repository-purpose'
import { allMigrations, createSqliteD1 } from './helpers/d1-sqlite'

vi.hoisted(() => vi.stubGlobal('defineJob', <T>(definition: T) => definition))

describe('repository purpose job', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('ends a missing source on its first attempt without calling AI', async () => {
    const sqlite = createSqliteD1(allMigrations())
    const fail = vi.fn()
    const run = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: { repository: null } })))
    try {
      sqlite.raw.exec('INSERT INTO repos(owner,repo,repo_skill_count) VALUES (\'org\',\'gone\',3)')
      const ctx = { db: sqlite.db, env: { AI: { gateway: () => ({ run }) }, OPENAI_API_KEY: 'sk-test' }, fail } as unknown as Parameters<typeof job.handle>[1]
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
      const ctx = { db: sqlite.db, env: { AI: { gateway: () => ({ run }) }, OPENAI_API_KEY: 'sk-test' }, fail } as unknown as Parameters<typeof job.handle>[1]
      await expect(job.handle({ owner: 'org', repo: 'busy' }, ctx)).rejects.toThrow('Repository purpose source unavailable: 503')
      expect(fail).not.toHaveBeenCalled()
      expect(run).not.toHaveBeenCalled()
      expect(sqlite.raw.prepare('SELECT broken_since FROM repos').get()).toEqual({ broken_since: null })
      expect(await listRepositoryPurposeCandidates(sqlite.db, 200000)).toEqual([{ owner: 'org', repo: 'busy' }])
    }
    finally { sqlite.close() }
  })

  it('falls back to Claude Haiku 5.5 via AI Gateway when OPENAI_API_KEY is unset', async () => {
    const sqlite = createSqliteD1(allMigrations())
    const fail = vi.fn()
    const run = vi.fn(async () => Response.json({
      content: [{
        type: 'text',
        text: JSON.stringify({
          choice: 'skill-pack',
          probabilities: {
            'skill-pack': 0.95,
            'software': 0.02,
            'directory': 0.01,
            'mirror': 0.01,
            'uncertain': 0.01,
          },
        }),
      }],
    }))
    const commit = 'a'.repeat(40)
    vi.stubGlobal('emitOperationalEvent', vi.fn())
    vi.stubGlobal('createWideEvent', vi.fn(() => ({})))
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({
        data: {
          repository: {
            databaseId: 42,
            isPrivate: false,
            name: 'skills',
            nameWithOwner: 'org/skills',
            url: 'https://github.com/org/skills',
            owner: { login: 'org' },
            description: 'Curated original Agent Skills',
            stargazerCount: 10,
            forkCount: 1,
            pushedAt: '2026-10-01T00:00:00Z',
            createdAt: '2026-01-01T00:00:00Z',
            isArchived: false,
            isFork: false,
            defaultBranchRef: { name: 'main', target: { oid: commit, tree: { oid: 'tree-1' } } },
          },
        },
      }))
      .mockResolvedValueOnce(Response.json({ sha: 'tree-1', truncated: false, tree: [] })))
    try {
      sqlite.raw.exec('INSERT INTO repos(owner,repo,repo_skill_count) VALUES (\'org\',\'skills\',3)')
      const ctx = {
        db: sqlite.db,
        env: { AI: { gateway: () => ({ run }) }, ANTHROPIC_API_KEY: 'sk-ant-test' },
        fail,
      } as unknown as Parameters<typeof job.handle>[1]
      await job.handle({ owner: 'org', repo: 'skills' }, ctx)
      expect(fail).not.toHaveBeenCalled()
      expect(run).toHaveBeenCalledWith(expect.objectContaining({ provider: 'anthropic', endpoint: 'v1/messages' }))
      expect(sqlite.raw.prepare('SELECT purpose,model,model_id FROM repository_purpose WHERE owner=\'org\' AND repo=\'skills\'').get())
        .toEqual({ purpose: 'skill-pack', model: 'claude-haiku-5-5', model_id: 'anthropic/claude-haiku-5-5' })
    }
    finally { sqlite.close() }
  })
})
