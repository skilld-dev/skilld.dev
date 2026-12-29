import type { SQLInputValue } from 'node:sqlite'
import type { SqliteD1 } from './helpers/d1-sqlite'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { classifyRepositoryPurpose, REPOSITORY_PURPOSE_FALLBACK_MODEL, REPOSITORY_PURPOSE_MODEL, REPOSITORY_PURPOSE_PROMPT_VERSION, REPOSITORY_PURPOSE_REFRESH_SECONDS } from '../../layers/registry/server/utils/repository-purpose'
import { checkRepositoryPurposeAdmission, listRepositoryPurposeCandidates, persistRepositoryPurpose, refreshRepositoryPurpose } from '../../layers/registry/server/utils/repository-purpose-effect'
import { allMigrations, createSqliteD1 } from './helpers/d1-sqlite'

const sourceCommit = 'a'.repeat(40)
const evidence = { owner: 'org', repo: 'directory', sourceCommit, description: 'A directory of software resources', readme: { path: 'README.md', content: 'Links to tools.' }, treeComplete: true, fileCount: 50, skillCount: 3, paths: ['README.md'], skills: [] }
const evidenceFixture = evidence
function judge() {
  return Promise.resolve({
    model: 'gpt-6-luna',
    answers: [{
      name: 'purpose',
      type: 'choice',
      choice: 'directory',
      confidence: 0.99,
      probabilities: [
        { value: 'directory', probability: 0.99 },
        { value: 'uncertain', probability: 0.01 },
        { value: 'software', probability: 0 },
        { value: 'skill-pack', probability: 0 },
        { value: 'mirror', probability: 0 },
      ],
    }],
  })
}

describe('purpose records', () => {
  it('preserves stored findings, constraints, and the due index when widening commit IDs', async () => {
    const cutoff = 'migrations/0167_'
    const sqlite = createSqliteD1(allMigrations().filter(path => path < cutoff))
    try {
      const finding = await classifyRepositoryPurpose(evidence, judge)
      if (finding._tag !== 'classified')
        throw new Error('Unexpected invalid fixture')
      await persistRepositoryPurpose(sqlite.db, finding, 1000)
      const before = sqlite.raw.prepare('SELECT * FROM repository_purpose').all()
      for (const path of allMigrations().filter(path => path >= cutoff))
        sqlite.raw.exec(readFileSync(path, 'utf8'))
      expect(sqlite.raw.prepare('SELECT * FROM repository_purpose').all()).toEqual(before)
      expect(sqlite.raw.prepare('SELECT source_commit FROM repository_purpose INDEXED BY repository_purpose_due_idx WHERE evaluated_at < 2000').all())
        .toEqual([{ source_commit: sourceCommit }])
      await persistRepositoryPurpose(sqlite.db, { ...finding, sourceCommit: 'b'.repeat(64) }, 2000)
      expect(sqlite.raw.prepare('SELECT source_commit FROM repository_purpose').get()).toEqual({ source_commit: 'b'.repeat(64) })
      for (const sourceCommit of ['', ...[39, 41, 63, 65].map(length => 'a'.repeat(length)), 'A'.repeat(40), 'A'.repeat(64), `${'a'.repeat(63)}g`, `${'a'.repeat(40)}\n`, `${'a'.repeat(64)}\n`])
        await expect(persistRepositoryPurpose(sqlite.db, { ...finding, sourceCommit }, 3000)).rejects.toThrow(/CHECK constraint failed/)
      for (const assignment of ['purpose=\'invalid\'', 'probability=2', 'reason=\' \'', 'evidence=\'invalid\'', 'answer=\'invalid\''])
        expect(() => sqlite.raw.exec(`UPDATE repository_purpose SET ${assignment}`)).toThrow(/CHECK constraint failed/)
      expect(() => sqlite.raw.exec('INSERT INTO repository_purpose SELECT * FROM repository_purpose')).toThrow(/UNIQUE constraint failed/)
      expect(() => sqlite.raw.exec('UPDATE repository_purpose SET model=NULL')).toThrow(/NOT NULL constraint failed/)
    }
    finally { sqlite.close() }
  })

  it.each([404, 410] as const)('quarantines a missing source (%s) and stops scheduling its purpose', async (status) => {
    const sqlite = createSqliteD1(allMigrations())
    const missing = { _tag: 'source_missing' as const, status }
    const judgeMock = vi.fn(judge)
    try {
      sqlite.raw.exec(`
        INSERT INTO repos(owner,repo,repo_skill_count) VALUES ('org','directory',101);
        INSERT INTO skills(owner,repo,name,slug,display_name) VALUES
          ('org','directory','review','org/review','Review'),
          ('org','directory','gone','org/gone','Gone');
        UPDATE skills SET sync_status='path_missing' WHERE name='gone';
      `)
      expect(await refreshRepositoryPurpose({ db: sqlite.db, readEvidence: async () => missing, judge: judgeMock }, evidence, 1000)).toEqual(missing)
      expect(judgeMock).not.toHaveBeenCalled()
      expect(sqlite.raw.prepare('SELECT broken_since FROM repos').get()).toEqual({ broken_since: 1000 })
      expect(sqlite.raw.prepare('SELECT sync_status,source_resolved,seo_indexable FROM skills WHERE name=\'review\'').get())
        .toEqual({ sync_status: 'repo_missing', source_resolved: 0, seo_indexable: 0 })
      expect(sqlite.raw.prepare('SELECT sync_status FROM skills WHERE name=\'gone\'').get()).toEqual({ sync_status: 'path_missing' })
      expect(await listRepositoryPurposeCandidates(sqlite.db, 200000)).toEqual([])
    }
    finally { sqlite.close() }
  })

  it('returns a terminal admission rejection for a missing new source', async () => {
    const sqlite = createSqliteD1(allMigrations())
    try {
      expect(await checkRepositoryPurposeAdmission(sqlite.db, { ...evidence, ownerVerified: false }, async () => ({ _tag: 'source_missing', status: 404 })))
        .toEqual({ _tag: 'held', reason: 'repo fetch 404' })
    }
    finally { sqlite.close() }
  })

  /**
   * The gateway rejects the same evidence with 7003 on every attempt, so the
   * daily scheduler re-enqueued the job and dead-lettered its five attempts
   * each day. The recorded rejection must outlast the one day failed_jobs
   * wait and lift when the source pushes new evidence.
   */
  it.each([REPOSITORY_PURPOSE_MODEL, REPOSITORY_PURPOSE_FALLBACK_MODEL])('records a permanent gateway input rejection for %s and stops scheduling its purpose', async (modelId) => {
    const sqlite = createSqliteD1(allMigrations())
    const judgeMock = vi.fn(() => {
      throw new Error('AiGatewayError: 7003: User Input Error')
    })
    const deps = { db: sqlite.db, readEvidence: async () => evidence, judge: judgeMock, modelId }
    try {
      sqlite.raw.exec(`
        INSERT INTO repos(owner,repo,repo_skill_count) VALUES ('org','directory',101);
        INSERT INTO skills(owner,repo,name,slug,display_name) VALUES ('org','directory','review','org/review','Review');
      `)
      await expect(refreshRepositoryPurpose(deps, evidence, 1000))
        .resolves
        .toEqual({ _tag: 'input_rejected', reason: 'ai gateway 7003: user input error' })
      expect(judgeMock).toHaveBeenCalledTimes(1)
      expect(sqlite.raw.prepare(`SELECT code,reason,prompt_version,model_id,failed_at FROM repository_purpose_input_errors WHERE owner='org' AND repo='directory'`).get())
        .toEqual({ code: 7003, reason: 'ai gateway 7003: user input error', prompt_version: REPOSITORY_PURPOSE_PROMPT_VERSION, model_id: modelId, failed_at: 1000 })
      expect(sqlite.raw.prepare('SELECT broken_since FROM repos').get()).toEqual({ broken_since: null })
      expect(sqlite.raw.prepare('SELECT sync_status FROM skills').get()).toEqual({ sync_status: null })
      expect(await listRepositoryPurposeCandidates(sqlite.db, 200000, modelId)).toEqual([])
      const otherModelId = modelId === REPOSITORY_PURPOSE_MODEL ? REPOSITORY_PURPOSE_FALLBACK_MODEL : REPOSITORY_PURPOSE_MODEL
      expect(await listRepositoryPurposeCandidates(sqlite.db, 200000, otherModelId)).toEqual([{ owner: 'org', repo: 'directory' }])
      sqlite.raw.exec('UPDATE repository_purpose_input_errors SET prompt_version=\'old\'')
      expect(await listRepositoryPurposeCandidates(sqlite.db, 200000, modelId)).toEqual([{ owner: 'org', repo: 'directory' }])
      sqlite.raw.prepare('UPDATE repository_purpose_input_errors SET prompt_version=?').run(REPOSITORY_PURPOSE_PROMPT_VERSION)

      // A push means new evidence, so the repository becomes a candidate
      // again, and a successful classification clears the rejection.
      sqlite.raw.exec('UPDATE repos SET pushed_at=2000')
      expect(await listRepositoryPurposeCandidates(sqlite.db, 100000, modelId)).toEqual([{ owner: 'org', repo: 'directory' }])
      await expect(refreshRepositoryPurpose({ ...deps, judge }, evidence, 3000))
        .resolves
        .toMatchObject({ _tag: 'classified', purpose: 'directory' })
      expect(sqlite.raw.prepare(`SELECT COUNT(*) AS n FROM repository_purpose_input_errors WHERE owner='org' AND repo='directory'`).get())
        .toEqual({ n: 0 })
    }
    finally { sqlite.close() }
  })

  it('keeps a transient gateway error retryable without recording a rejection', async () => {
    const sqlite = createSqliteD1(allMigrations())
    const deps = {
      db: sqlite.db,
      readEvidence: async () => evidence,
      judge: () => { throw new Error('AiGatewayError: 7005: Billing Error') },
    }
    try {
      sqlite.raw.exec('INSERT INTO repos(owner,repo,repo_skill_count) VALUES (\'org\',\'directory\',101)')
      await expect(refreshRepositoryPurpose(deps, evidence, 1000)).rejects.toThrow('AiGatewayError: 7005: Billing Error')
      expect(sqlite.raw.prepare('SELECT COUNT(*) AS n FROM repository_purpose_input_errors').get()).toEqual({ n: 0 })
      expect(await listRepositoryPurposeCandidates(sqlite.db, 200000)).toEqual([{ owner: 'org', repo: 'directory' }])
    }
    finally { sqlite.close() }
  })

  it('holds an admission while the gateway rejects the classification input', async () => {
    const sqlite = createSqliteD1(allMigrations())
    try {
      expect(await checkRepositoryPurposeAdmission(sqlite.db, { ...evidence, ownerVerified: false }, async () => ({ _tag: 'input_rejected', reason: 'ai gateway 7003: user input error' })))
        .toEqual({ _tag: 'held', reason: 'ai gateway 7003: user input error' })
    }
    finally { sqlite.close() }
  })

  it.each(['official', 'trusted-author', 'trusted-curator'])('retains a named %s decision for an organization', async (tier) => {
    const sqlite = createSqliteD1(allMigrations())
    const classify = vi.fn()
    try {
      sqlite.raw.prepare(`INSERT INTO repo_trust_overrides(owner,repo,tier,source,reason,reviewed_by,reviewed_at)
        VALUES ('org','directory',?,'manual','Reviewed original Skills within this directory','human',1000)`).run(tier)
      expect(await checkRepositoryPurposeAdmission(sqlite.db, { ...evidence, ownerVerified: false }, classify))
        .toEqual({ _tag: 'continue' })
      expect(classify).not.toHaveBeenCalled()
    }
    finally { sqlite.close() }
  })

  it.each([
    ['candidate', 'human', 'Reviewed source'],
    ['untrusted', 'human', 'Reviewed source'],
    ['quarantined', 'human', 'Reviewed source'],
    ['trusted-curator', ' ', 'Reviewed source'],
    ['trusted-curator', 'human', ' '],
  ])('keeps %s decisions with reviewer %s and reason %s held', async (tier, reviewer, reason) => {
    const sqlite = createSqliteD1(allMigrations())
    const classify = vi.fn(async () => {
      const finding = await classifyRepositoryPurpose(evidence, judge)
      if (finding._tag !== 'classified')
        throw new Error('Unexpected invalid fixture')
      return finding
    })
    try {
      sqlite.raw.prepare(`INSERT INTO repo_trust_overrides(owner,repo,tier,source,reason,reviewed_by,reviewed_at)
        VALUES ('org','directory',?,'manual',?,?,1000)`).run(tier, reason, reviewer)
      expect(await checkRepositoryPurposeAdmission(sqlite.db, { ...evidence, ownerVerified: false }, classify))
        .toEqual({ _tag: 'held', reason: 'repository_purpose_review_required' })
      expect(classify).toHaveBeenCalledTimes(1)
    }
    finally { sqlite.close() }
  })

  /**
   * The runtime holds active jobs in `jobs` and moves terminal failures to
   * `failed_jobs`, deleting them from `jobs`. A dead-lettered classification
   * leaves no `jobs` row at all, so the one day retry wait has to read
   * `failed_jobs` or it never applies to a real failure.
   */
  it('skips ordinary inventories and avoids active or recently failed jobs', async () => {
    const sqlite = createSqliteD1(allMigrations())
    try {
      sqlite.raw.exec(`
        INSERT INTO repos(owner,repo,repo_skill_count) VALUES ('org','small',100),('org','large',400),('org','busy',200),('org','retry',150);
        INSERT INTO jobs(id,queue,job_type,payload,available_at)
          VALUES ('busy','repo-review-sync','registry/repository-purpose','{"owner":"org","repo":"busy"}',0);
        INSERT INTO failed_jobs(id,queue,job_type,payload,exception,attempts,max_attempts,failed_at)
          VALUES ('retry','repo-review-sync','registry/repository-purpose','{"owner":"org","repo":"retry"}','AI binding unavailable',5,5,99999);
      `)
      expect(await listRepositoryPurposeCandidates(sqlite.db, 100000))
        .toEqual([{ owner: 'org', repo: 'large' }])
      sqlite.raw.exec('UPDATE failed_jobs SET failed_at=1 WHERE id=\'retry\'')
      expect(await listRepositoryPurposeCandidates(sqlite.db, 100000))
        .toEqual([{ owner: 'org', repo: 'large' }, { owner: 'org', repo: 'retry' }])
    }
    finally { sqlite.close() }
  })

  /**
   * Completed classification jobs stay in `jobs` forever, so a candidate read
   * that ranges over that table walks every finished job for every outer row.
   * Blocking reads must reach `jobs` only through the partial active index and
   * `failed_jobs` only through the failed_at window.
   */
  it('never ranges over retained job history when blocking candidates', async () => {
    const sqlite = createSqliteD1(allMigrations())
    try {
      sqlite.raw.exec(`
        INSERT INTO repos(owner,repo,repo_skill_count) VALUES ('org','small',3);
        INSERT INTO jobs(id,queue,job_type,payload,available_at,completed_at) VALUES
          ('done-1','repo-review-sync','registry/repository-purpose','{"owner":"other","repo":"past"}',0,5000),
          ('done-2','repo-review-sync','registry/repository-purpose','{"owner":"other","repo":"older"}',0,4000);
      `)
      const { db, statements } = recordingDb(sqlite)
      await listRepositoryPurposeCandidates(db, 100000)
      expect(statements.length).toBeGreaterThan(0)
      const details = statements.flatMap(({ sql, values }) => planDetails(sqlite, sql, values))
      const text = details.join('\n')
      expect(text).not.toContain('idx_jobs_type')
      expect(details.some(detail => detail.includes('idx_jobs_active'))).toBe(true)
      expect(details.some(detail => detail.includes('idx_failed_jobs_failed_at'))).toBe(true)
      expect(details.filter(detail => /^SCAN jobs(?! USING)/.test(detail))).toEqual([])
    }
    finally { sqlite.close() }
  })

  it('excludes blocked identities without a correlated JSON scan across a large inventory', async () => {
    const sqlite = createSqliteD1(allMigrations())
    try {
      const insertRepo = sqlite.raw.prepare('INSERT INTO repos(owner,repo,repo_skill_count) VALUES (?,?,101)')
      const insertJob = sqlite.raw.prepare(`INSERT INTO jobs(id,queue,job_type,payload,available_at)
        VALUES (?,'repo-review-sync','registry/repository-purpose',?,0)`)
      for (let i = 0; i < 80; i++) {
        const repo = `repo-${String(i).padStart(3, '0')}`
        insertRepo.run('org', repo)
        if (i < 40)
          insertJob.run(repo, JSON.stringify({ owner: 'org', repo }))
      }
      // Duplicate and incomplete payloads must not exclude unrelated repositories.
      insertJob.run('duplicate', JSON.stringify({ owner: 'org', repo: 'repo-000' }))
      insertJob.run('incomplete', '{}')
      sqlite.raw.exec(`INSERT INTO failed_jobs(id,queue,job_type,payload,exception,attempts,max_attempts,failed_at)
        VALUES ('recent','repo-review-sync','registry/repository-purpose','{"owner":"org","repo":"repo-040"}','Unavailable',5,5,99999),
          ('boundary','repo-review-sync','registry/repository-purpose','{"owner":"org","repo":"repo-041"}','Unavailable',5,5,13600)`)
      const { db, statements } = recordingDb(sqlite)
      expect(await listRepositoryPurposeCandidates(db, 100000)).toEqual(
        Array.from({ length: 15 }, (_, i) => ({ owner: 'org', repo: `repo-${String(i + 41).padStart(3, '0')}` })),
      )

      for (const { sql, values } of statements) {
        const plan = queryPlan(sqlite, sql, values)
        const correlatedScans = plan.filter((step) => {
          if (!step.detail.includes('VIRTUAL TABLE'))
            return false
          let parent = plan.find(row => row.id === step.parent)
          while (parent) {
            if (parent.detail.includes('CORRELATED'))
              return true
            const parentId = parent.parent
            parent = plan.find(row => row.id === parentId)
          }
          return false
        })
        expect(correlatedScans).toEqual([])
      }
    }
    finally { sqlite.close() }
  })

  it.each([40, 64])('persists %s character commits and reuses only the same source and prompt', async (length) => {
    const sourceCommit = 'a'.repeat(length)
    const evidence = { ...evidenceFixture, sourceCommit }
    const sqlite = createSqliteD1(allMigrations())
    const judgeMock = vi.fn(judge)
    const deps = { db: sqlite.db, readEvidence: async () => evidence, judge: judgeMock }
    try {
      const first = await refreshRepositoryPurpose(deps, evidence, 1000)
      expect(await refreshRepositoryPurpose(deps, evidence, 1001)).toEqual(first)
      expect(judgeMock).toHaveBeenCalledTimes(1)
      expect(sqlite.raw.prepare('SELECT source_commit,model,prompt_version,evidence FROM repository_purpose').get())
        .toMatchObject({ source_commit: sourceCommit, model: 'gpt-6-luna', evidence: JSON.stringify(evidence) })

      await refreshRepositoryPurpose({ ...deps, readEvidence: async () => ({ ...evidence, sourceCommit: 'b'.repeat(length) }) }, evidence, 1002)
      expect(judgeMock).toHaveBeenCalledTimes(2)
      sqlite.raw.exec('UPDATE repository_purpose SET prompt_version=\'old\'')
      await refreshRepositoryPurpose(deps, evidence, 1003)
      expect(judgeMock).toHaveBeenCalledTimes(3)
      await refreshRepositoryPurpose(deps, evidence, 1003 + REPOSITORY_PURPOSE_REFRESH_SECONDS)
      expect(judgeMock).toHaveBeenCalledTimes(4)
    }
    finally { sqlite.close() }
  })

  it('spaces out background checks without delaying new model or prompt decisions', async () => {
    const sqlite = createSqliteD1(allMigrations())
    const day = 86400
    const candidate = { owner: 'org', repo: 'directory' }
    try {
      sqlite.raw.exec('INSERT INTO repos(owner,repo,repo_skill_count) VALUES (\'org\',\'directory\',101)')
      await refreshRepositoryPurpose({ db: sqlite.db, readEvidence: async () => evidence, judge }, candidate, 1000)
      const due = (age: number) => listRepositoryPurposeCandidates(sqlite.db, 1000 + age)
      expect(await due(29 * day)).toEqual([])
      expect(await due(30 * day)).toEqual([candidate])
      sqlite.raw.exec('UPDATE repos SET pushed_at=1001')
      expect(await due(day - 1)).toEqual([])
      expect(await due(day)).toEqual([candidate])
      sqlite.raw.exec('UPDATE repository_purpose SET prompt_version=\'old\'')
      expect(await due(1)).toEqual([candidate])
    }
    finally { sqlite.close() }
  })

  it('queues at most fifteen background classifications and keeps truncated trees first', async () => {
    const sqlite = createSqliteD1(allMigrations())
    try {
      const add = sqlite.raw.prepare('INSERT INTO repos(owner,repo,repo_skill_count) VALUES (\'org\',?,?)')
      for (let i = 0; i < 16; i++)
        add.run(`large-${i}`, 101)
      sqlite.raw.exec(`INSERT INTO repos(owner,repo,repo_skill_count,tree_truncated_at) VALUES ('org','truncated',2,100)`)
      const queue = await listRepositoryPurposeCandidates(sqlite.db, 1000)
      expect(queue).toHaveLength(15)
      expect(queue[0]?.repo).toBe('truncated')
    }
    finally { sqlite.close() }
  })

  it('reuses fallback Claude findings until the active model switches to OpenAI', async () => {
    const sqlite = createSqliteD1(allMigrations())
    const judgeMock = vi.fn(async () => ({ ...await judge(), model: 'claude-haiku-5-5' }))
    try {
      sqlite.raw.exec(`INSERT INTO repos(owner,repo,repo_skill_count) VALUES ('org','directory',101)`)
      const first = await refreshRepositoryPurpose({
        db: sqlite.db,
        readEvidence: async () => evidence,
        judge: judgeMock,
        modelId: REPOSITORY_PURPOSE_FALLBACK_MODEL,
      }, evidence, 1000)
      expect(first).toMatchObject({ _tag: 'classified', model: 'claude-haiku-5-5' })
      expect(await listRepositoryPurposeCandidates(sqlite.db, 1001, REPOSITORY_PURPOSE_FALLBACK_MODEL)).toEqual([])
      expect(await refreshRepositoryPurpose({
        db: sqlite.db,
        readEvidence: async () => evidence,
        judge: judgeMock,
        modelId: REPOSITORY_PURPOSE_FALLBACK_MODEL,
      }, evidence, 1001)).toEqual(first)
      expect(judgeMock).toHaveBeenCalledTimes(1)

      expect(await listRepositoryPurposeCandidates(sqlite.db, 1001, REPOSITORY_PURPOSE_MODEL))
        .toEqual([{ owner: 'org', repo: 'directory' }])
    }
    finally { sqlite.close() }
  })

  it('keeps a newer finding when an older invocation finishes late', async () => {
    const sqlite = createSqliteD1(allMigrations())
    try {
      const result = await classifyRepositoryPurpose(evidence, judge)
      if (result._tag !== 'classified')
        throw new Error('Unexpected invalid fixture')
      await persistRepositoryPurpose(sqlite.db, result, 2000)
      await persistRepositoryPurpose(sqlite.db, { ...result, sourceCommit: 'b'.repeat(40) }, 1000)
      expect(sqlite.raw.prepare('SELECT source_commit FROM repository_purpose').get())
        .toMatchObject({ source_commit: sourceCommit })
    }
    finally { sqlite.close() }
  })

  it('holds a new directory but permits an existing Skill to recover without calling the model', async () => {
    const sqlite = createSqliteD1(allMigrations())
    const deps = { db: sqlite.db, readEvidence: async () => evidence, judge }
    const classify = vi.fn(() => refreshRepositoryPurpose(deps, evidence, 1000))
    try {
      expect(await checkRepositoryPurposeAdmission(sqlite.db, { ...evidence, ownerVerified: false }, classify))
        .toEqual({ _tag: 'held', reason: 'repository_purpose_review_required' })
      sqlite.raw.prepare('INSERT INTO skills(owner,repo,name,slug,display_name) VALUES (\'org\',\'directory\',\'review\',\'org/review\',\'Review\')').run()
      expect(await checkRepositoryPurposeAdmission(sqlite.db, { ...evidence, ownerVerified: false }, classify))
        .toEqual({ _tag: 'continue' })
      expect(classify).toHaveBeenCalledTimes(1)
    }
    finally { sqlite.close() }
  })

  it('retains a named human admission without replacing its decision', async () => {
    const sqlite = createSqliteD1(allMigrations())
    const classify = vi.fn()
    try {
      sqlite.raw.prepare('INSERT INTO skill_repo_eligibility(owner,repo,status,reason,reviewed_by) VALUES (\'org\',\'directory\',\'eligible\',\'Original maintained Skills\',\'human\')').run()
      expect(await checkRepositoryPurposeAdmission(sqlite.db, { ...evidence, ownerVerified: false }, classify))
        .toEqual({ _tag: 'continue' })
      expect(classify).not.toHaveBeenCalled()
      expect(sqlite.raw.prepare('SELECT reason,reviewed_by FROM skill_repo_eligibility WHERE owner=\'org\' AND repo=\'directory\'').get())
        .toMatchObject({ reason: 'Original maintained Skills', reviewed_by: 'human' })
    }
    finally { sqlite.close() }
  })
})

/** Wraps the D1 facade so every bound statement can be explained after the call. */
function recordingDb(sqlite: SqliteD1): { db: D1Database, statements: Array<{ sql: string, values: SQLInputValue[] }> } {
  const statements: Array<{ sql: string, values: SQLInputValue[] }> = []
  const prepare = sqlite.db.prepare.bind(sqlite.db)
  const db = {
    prepare(sql: string) {
      const statement = prepare(sql)
      return {
        ...statement,
        bind: (...values: SQLInputValue[]) => {
          statements.push({ sql, values })
          return statement.bind(...values)
        },
      }
    },
  } as unknown as D1Database
  return { db, statements }
}

function planDetails(sqlite: SqliteD1, sql: string, values: SQLInputValue[]): string[] {
  return queryPlan(sqlite, sql, values).map(row => row.detail)
}

function queryPlan(sqlite: SqliteD1, sql: string, values: SQLInputValue[]): Array<{ id: number, parent: number, detail: string }> {
  const expanded: SQLInputValue[] = []
  const normalized = sql.replace(/\?(\d+)/g, (_, raw: string) => {
    expanded.push(values[Number(raw) - 1]!)
    return '?'
  })
  return sqlite.raw.prepare(`EXPLAIN QUERY PLAN ${normalized}`).all(...expanded) as Array<{ id: number, parent: number, detail: string }>
}
