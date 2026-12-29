import type { SqliteD1 } from './helpers/d1-sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { recordRepositoryAdmission } from '../../layers/registry/server/utils/repository-admission'
import { syncRepo } from '../../layers/registry/server/utils/sync-repo'
import { allMigrations, createSqliteD1 } from './helpers/d1-sqlite'

const github = vi.hoisted(() => ({
  getBlobsBatch: vi.fn(),
  getCommitsBatch: vi.fn(),
  getRepoSummary: vi.fn(),
  getTree: vi.fn(),
  logRateLimit: vi.fn(),
}))
vi.mock('../../layers/registry/server/utils/github-client', () => github)
vi.mock('../../server/utils/registry-jobs-runtime', () => ({ enqueueRegistryRepoJob: vi.fn() }))

let sqlite: SqliteD1

beforeEach(() => {
  vi.clearAllMocks()
  sqlite = createSqliteD1(allMigrations())
  github.getRepoSummary.mockResolvedValue({
    status: 200,
    data: {
      repositoryId: 1,
      headTreeSha: 'tree',
      meta: {
        name: 'Skills',
        full_name: 'Acme/Skills',
        html_url: 'https://github.com/Acme/Skills',
        owner: { login: 'Acme' },
        default_branch: 'main',
        description: 'Skills',
        stargazers_count: 1,
        forks_count: 0,
        pushed_at: '2026-07-12T12:00:00Z',
        created_at: '2025-01-01T00:00:00Z',
      },
    },
    rateLimit: null,
    notModified: false,
  })
  // An empty tree ends the sync after the point these tests care about.
  github.getTree.mockResolvedValue({ status: 200, data: { sha: 'tree', tree: [] }, rateLimit: null, notModified: false })
})
afterEach(() => sqlite.close())

function reject() {
  return recordRepositoryAdmission(
    sqlite.db,
    { owner: 'acme', repo: 'skills', decision: 'rejected', reason: 'A list of links.', reviewedBy: 'human' },
    1,
  )
}
/** What an owner's sign-in scan calls. It never meets the purpose gate. */
const ownerScan = () => syncRepo('Acme', 'Skills', {} as never, sqlite.db, { ownerVerified: true })

describe('syncRepo and a rejected Repository', () => {
  it('keeps a rejected Repository out of an owner scan', async () => {
    await reject()

    expect(await ownerScan()).toMatchObject({ status: 'rejected', reason: 'repository_admission_rejected' })
    expect(github.getTree).not.toHaveBeenCalled()
  })

  it('reads the Repository without a rejection', async () => {
    await ownerScan()

    expect(github.getTree).toHaveBeenCalled()
  })

  it('keeps syncing Skills that were indexed before the rejection', async () => {
    sqlite.raw.exec(`INSERT INTO skills (owner, repo, name, slug, display_name) VALUES ('Acme', 'Skills', 's', 'acme/s', 'S')`)
    await reject()

    await ownerScan()

    expect(github.getTree).toHaveBeenCalled()
  })
})
