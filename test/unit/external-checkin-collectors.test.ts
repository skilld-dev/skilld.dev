import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runExternalChecks } from '@harlan-zw/nuxt-checkin/external'
import Database from 'better-sqlite3'
import { afterEach, expect, it, vi } from 'vitest'
import analyticsCheck from '../../checks/external/analytics'
import ciCheck from '../../checks/external/ci'
import databaseCheck from '../../checks/external/database'
import deployCheck from '../../checks/external/deploy'
import gitCheck from '../../checks/external/git'
import workersCheck from '../../checks/external/workers'

const boundary = vi.hoisted(() => ({ command: vi.fn() }))
vi.mock('@harlan-zw/nuxt-checkin/external', async (original) => {
  const actual = await original<typeof import('@harlan-zw/nuxt-checkin/external')>()
  return { ...actual, runCheckCommand: boundary.command }
})
const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true })))
  boundary.command.mockReset()
  vi.unstubAllGlobals()
})

it.each([
  [10, false, true],
  [390, false, true],
  [391, true, true],
  [400, true, true],
  [10, null, false],
])('reports discovery exhaustion after %i returned reads', async (readsToday, exhausted, hasMinimum) => {
  const now = new Date('2026-09-14T00:00:00Z')
  const root = await mkdtemp(join(tmpdir(), 'skilld-checkin-'))
  roots.push(root)
  await mkdir(join(root, 'shared/server'), { recursive: true })
  await mkdir(join(root, 'migrations'))
  await writeFile(join(root, 'shared/server/x-ingest.ts'), `export const DAILY_DISCOVERY_READ_BUDGET = 400${hasMinimum ? '\nconst MIN_SEARCH_PAGE_SIZE = 10' : ''}`)
  await writeFile(join(root, 'migrations/001.sql'), '')
  boundary.command.mockImplementation(async (_context, command: string, args: string[]) => {
    let output: unknown = ''
    if (command === 'git') {
      output = args[0] === 'ls-tree' ? 'migrations/001.sql' : args[0] === 'branch' ? 'main' : args[0] === 'rev-parse' ? 'abc' : ''
      return { _tag: 'Ok', stdout: output, stderr: '' }
    }
    if (args[1] === 'deployments') {
      output = { deployments: [{ id: 'deployment', created_on: now.toISOString(), versions: [{ percentage: 100, version_id: 'release-1' }] }] }
    }
    else {
      const sql = args[args.indexOf('--sql') + 1]!
      let rows: unknown[] = []
      if (sql.includes('sqlite_master'))
        rows = ['skills', 'repos', 'owners', 'users', 'activity', 'install_events', 'sync_jobs', 'jobs', 'failed_jobs', 'daily_health_checks', 'd1_migrations'].map(name => ({ name }))
      else if (sql.includes('MAX(name)'))
        rows = [{ name: '001.sql' }]
      else if (sql.includes('summary_json'))
        rows = [{ report_date: '2026-09-14', delivery_status: 'sent', summary_json: JSON.stringify({ window: {}, reasons: [], warnings: [], checkin: health }) }]
      else if (sql.includes('AS skills'))
        rows = [{ skills: 23, broken_repos: 99 }]
      else if (sql.includes('AS new_skills'))
        rows = [{ new_skills: 2, digests_failed: 0 }]
      else if (sql.includes('AS newly_broken_repos_total'))
        rows = [{ newly_broken_repos_total: 0, stale_reserved_jobs: 0 }]
      else if (sql.includes('AS ai_cost_usd'))
        rows = [{ x_discovery_reads_today: readsToday, x_hot_posts: 0 }]
      output = [{ success: true, results: rows }]
    }
    return { _tag: 'Ok', stdout: JSON.stringify(output), stderr: '' }
  })
  const checks = [gitCheck, deployCheck, databaseCheck]
  const result = await runExternalChecks(checks, { required: checks.map(check => check.id), timeoutMs: 1000, totalTimeoutMs: 1500 }, { rootDir: root, env: {}, clock: () => now })
  expect(result.report.coverage).toBe(hasMinimum ? 'complete' : 'incomplete')
  expect(result.report.results.find(check => check.id === 'skilld.database')?.result).toMatchObject({ evidence: { inventory: { skills: 23 } } })
  expect(result.report.results.find(check => check.id === 'skilld.database')?.result).toMatchObject({ evidence: { cost: { x_falling_behind: exhausted } } })
  if (!hasMinimum)
    expect(result.report.results.find(check => check.id === 'skilld.database')?.result).toMatchObject({ evidence: { cost: { x_over_budget: null, x_budget_target: null } } })
  expect(boundary.command.mock.calls.filter(([, command, args]) => command === 'git' && args[0] === 'fetch')).toHaveLength(1)
  expect(boundary.command.mock.calls.filter(([, , args]) => args.includes('SELECT name FROM sqlite_master WHERE type = \'table\' ORDER BY name'))).toHaveLength(1)
})

it('counts terminal Repository outcomes apart from failed jobs', async () => {
  const now = new Date('2026-12-12T10:00:00Z')
  const since = new Date('2026-12-11T10:00:00Z')
  const root = await mkdtemp(join(tmpdir(), 'skilld-checkin-failed-jobs-'))
  roots.push(root)
  await mkdir(join(root, 'shared/server'), { recursive: true })
  await mkdir(join(root, 'migrations'))
  await writeFile(join(root, 'shared/server/x-ingest.ts'), 'export const DAILY_DISCOVERY_READ_BUDGET = 400\nconst MIN_SEARCH_PAGE_SIZE = 10')
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE failed_jobs (queue TEXT, job_type TEXT, exception TEXT, failed_at INTEGER);
    INSERT INTO failed_jobs VALUES
      ('repo-review-sync', 'registry/repository-submission', 'repository_purpose_review_required', unixepoch('2026-12-12T08:00:00Z')),
      ('repo-review-sync', 'registry/repository-submission', 'skill_parse_rejected:skills/one/SKILL.md', unixepoch('2026-12-12T08:00:00Z')),
      ('repo-sync', 'registry/repo-maintenance', 'repo fetch 404', unixepoch('2026-12-12T08:00:00Z')),
      ('repo-review-sync', 'registry/repository-purpose', 'Error: invalid_answer', unixepoch('2026-12-12T09:00:00Z')),
      ('repo-review-sync', 'registry/repository-purpose', 'Error: invalid_answer', unixepoch('2026-12-11T09:59:59Z'));
  `)
  boundary.command.mockImplementation(async (_context, command: string, args: string[]) => {
    if (command === 'git')
      return { _tag: 'Ok', stdout: '', stderr: '' }
    const sql = args[args.indexOf('--sql') + 1]!
    return { _tag: 'Ok', stdout: JSON.stringify([{ success: true, results: db.prepare(sql).all() }]), stderr: '' }
  })

  const { report } = await runExternalChecks([databaseCheck], { required: [databaseCheck.id] }, { rootDir: root, env: {}, clock: () => now, since })
  db.close()

  expect(report.results[0]?.result).toMatchObject({
    evidence: {
      pipeline: { failed_jobs: 1, rejected_jobs: 3 },
      failedJobFingerprints: [{ exception: 'Error: invalid_answer', count: 1 }],
    },
  })
})

it('counts only X Posts observed within the UTC day at the check time', async () => {
  const now = new Date('2026-10-05T10:00:00Z')
  const root = await mkdtemp(join(tmpdir(), 'skilld-checkin-x-observed-'))
  roots.push(root)
  await mkdir(join(root, 'shared/server'), { recursive: true })
  await mkdir(join(root, 'migrations'))
  await writeFile(join(root, 'shared/server/x-ingest.ts'), 'export const DAILY_DISCOVERY_READ_BUDGET = 400\nconst MIN_SEARCH_PAGE_SIZE = 10')
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE x_posts (post_id TEXT, platform TEXT, refresh_tier TEXT, first_seen_at INTEGER, posted_at INTEGER);
    CREATE TABLE x_post_metrics (post_id TEXT, observed_at INTEGER);
    INSERT INTO x_posts VALUES ('x-one', 'x', 'frozen', 0, 0), ('bsky-one', 'bsky', 'frozen', 0, 0), ('x-future', 'x', 'frozen', 0, 0), ('x-old', 'x', 'frozen', 0, 0);
    INSERT INTO x_post_metrics VALUES
      ('x-one', unixepoch('2026-10-05T08:00:00Z')),
      ('x-one', unixepoch('2026-10-05T09:00:00Z')),
      ('bsky-one', unixepoch('2026-10-05T09:00:00Z')),
      ('x-future', unixepoch('2026-10-05T11:00:00Z')),
      ('x-old', unixepoch('2026-10-04T23:59:59Z'));
  `)
  boundary.command.mockImplementation(async (_context, command: string, args: string[]) => {
    if (command === 'git')
      return { _tag: 'Ok', stdout: args[0] === 'rev-parse' ? 'abc' : '', stderr: '' }
    const sql = args[args.indexOf('--sql') + 1]!
    const rows = db.prepare(sql).all()
    return { _tag: 'Ok', stdout: JSON.stringify([{ success: true, results: rows }]), stderr: '' }
  })
  const { report } = await runExternalChecks([databaseCheck], { required: [databaseCheck.id] }, { rootDir: root, env: {}, clock: () => now })
  db.close()
  expect(report.results[0]?.result).toMatchObject({ evidence: { cost: { x_observed_posts_today: 1 } } })
})

it.each(['2026-10-05T09:00:00Z', '2026-10-03T10:00:00Z'])('keeps rolling X day totals independent of baseline %s', async (since) => {
  const now = new Date('2026-10-05T10:00:00Z')
  const root = await mkdtemp(join(tmpdir(), 'skilld-checkin-x-day-'))
  roots.push(root)
  await mkdir(join(root, 'shared/server'), { recursive: true })
  await mkdir(join(root, 'migrations'))
  await writeFile(join(root, 'shared/server/x-ingest.ts'), 'export const DAILY_DISCOVERY_READ_BUDGET = 400\nconst MIN_SEARCH_PAGE_SIZE = 10')
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE x_posts (post_id TEXT, platform TEXT, refresh_tier TEXT, first_seen_at INTEGER, posted_at INTEGER);
    CREATE TABLE x_post_skills (verified_at INTEGER);
    INSERT INTO x_posts VALUES
      ('older', 'x', 'frozen', unixepoch('2026-10-04T09:59:59Z'), 0),
      ('boundary', 'x', 'frozen', unixepoch('2026-10-04T10:00:00Z'), 0),
      ('middle', 'x', 'frozen', unixepoch('2026-10-04T12:00:00Z'), 0),
      ('recent', 'x', 'frozen', unixepoch('2026-10-05T09:30:00Z'), 0),
      ('future', 'x', 'frozen', unixepoch('2026-10-05T10:00:01Z'), 0);
    INSERT INTO x_post_skills VALUES
      (unixepoch('2026-10-04T09:59:59Z')),
      (unixepoch('2026-10-04T10:00:00Z')),
      (unixepoch('2026-10-04T12:00:00Z')),
      (unixepoch('2026-10-05T09:30:00Z')),
      (unixepoch('2026-10-05T10:00:01Z'));
  `)
  boundary.command.mockImplementation(async (_context, command: string, args: string[]) => {
    if (command === 'git')
      return { _tag: 'Ok', stdout: args[0] === 'rev-parse' ? 'abc' : '', stderr: '' }
    const sql = args[args.indexOf('--sql') + 1]!
    return { _tag: 'Ok', stdout: JSON.stringify([{ success: true, results: db.prepare(sql).all() }]), stderr: '' }
  })

  const { report } = await runExternalChecks([databaseCheck], { required: [databaseCheck.id] }, { rootDir: root, env: {}, clock: () => now, since: new Date(since) })

  db.close()
  expect(report.results[0]?.result).toMatchObject({ evidence: { cost: { x_posts_24h: 3, x_verified_skills_24h: 3 } } })
})

it.each([
  { scenario: 'later matching completion', recovery: {}, expected: 0 },
  { scenario: 'no later attempt', recovery: null, expected: 1 },
  { scenario: 'different owner', recovery: { owner: 'other' }, expected: 1 },
  { scenario: 'different repo', recovery: { repo: 'other' }, expected: 1 },
  { scenario: 'different name', recovery: { name: 'other' }, expected: 1 },
  { scenario: 'different SHA', recovery: { content_sha: 'other' }, expected: 1 },
  { scenario: 'earlier completion', recovery: { started_at: -10800, finished_at: -10799 }, expected: 1 },
  { scenario: 'same start time', recovery: { started_at: -7200, finished_at: -7199 }, expected: 1 },
  { scenario: 'later unfinished attempt', recovery: { state: 'started', finished_at: null }, expected: 1 },
  ...['provider_failed', 'rejected', 'vector_succeeded_marker_failed'].map(state => ({
    scenario: `later ${state} attempt`,
    recovery: { state, provider_stage: 'ai', error_code: 'failed', error_message: 'Failed.' },
    expected: 1,
  })),
  { scenario: 'exactly one hour old', age: 3600, recovery: null, expected: 0 },
  { scenario: 'just over one hour old', age: 3601, recovery: null, expected: 1 },
  { scenario: 'exactly seven days old', age: 604800, recovery: null, expected: 1 },
  { scenario: 'over seven days old', age: 604801, recovery: null, expected: 0 },
])('counts stuck embeddings with $scenario', async ({ recovery, expected, ...fixture }) => {
  const now = new Date('2026-10-26T12:00:00Z')
  const nowSec = now.getTime() / 1000
  const root = await mkdtemp(join(tmpdir(), 'skilld-checkin-embeddings-'))
  roots.push(root)
  await mkdir(join(root, 'shared/server'), { recursive: true })
  await mkdir(join(root, 'migrations'))
  await writeFile(join(root, 'shared/server/x-ingest.ts'), 'export const DAILY_DISCOVERY_READ_BUDGET = 400\nconst MIN_SEARCH_PAGE_SIZE = 10')
  const db = new Database(':memory:')
  db.exec(await readFile(new URL('../../migrations/0071_embedding_attempts.sql', import.meta.url), 'utf8'))
  const insert = db.prepare(`INSERT INTO embedding_attempts (
    attempt_id, owner, repo, name, vector_id, content_sha, state, started_at,
    finished_at, provider_stage, error_code, error_message
  ) VALUES (
    @attempt_id, @owner, @repo, @name, @vector_id, @content_sha, @state, @started_at,
    @finished_at, @provider_stage, @error_code, @error_message
  )`)
  const attempt = {
    attempt_id: 'original',
    owner: 'owner',
    repo: 'repo',
    name: 'skill',
    vector_id: 'vector',
    content_sha: 'sha',
    state: 'started',
    started_at: nowSec - ('age' in fixture ? fixture.age! : 7200),
    finished_at: null,
    provider_stage: null,
    error_code: null,
    error_message: null,
  }
  insert.run(attempt)
  if (recovery !== null) {
    const completed = { ...attempt, attempt_id: 'retry', state: 'completed', started_at: -1800, finished_at: -1799, ...recovery }
    insert.run({ ...completed, started_at: nowSec + completed.started_at, finished_at: completed.finished_at === null ? null : nowSec + completed.finished_at })
  }
  boundary.command.mockImplementation(async (_context, command: string, args: string[]) => {
    if (command === 'git')
      return { _tag: 'Ok', stdout: args[0] === 'rev-parse' ? 'abc' : '', stderr: '' }
    const sql = args[args.indexOf('--sql') + 1]!
    return { _tag: 'Ok', stdout: JSON.stringify([{ success: true, results: db.prepare(sql).all() }]), stderr: '' }
  })

  const { report } = await runExternalChecks([databaseCheck], { required: [databaseCheck.id] }, { rootDir: root, env: {}, clock: () => now })

  db.close()
  expect(report.results[0]?.result).toMatchObject({ evidence: { pipeline: { embeddings_stuck: expected } } })
})

// A repository `.env` can carry a deploy-time CLOUDFLARE_API_TOKEN, and `cf`
// loads `.env` from its working directory. Run inside the checkout, a stale
// token there shadowed the operator's valid `cf` login (2026-11-24).
// The binary is the checkout's own: the scheduled Agent sandbox mounts the
// workspace but not the operator's global pnpm bin, where `cf` was a symlink.
it('reads Cloudflare through the checkout’s cf from the home directory', async () => {
  const now = new Date('2026-11-24T00:00:00Z')
  const root = await mkdtemp(join(tmpdir(), 'skilld-checkin-cf-'))
  roots.push(root)
  await mkdir(join(root, 'shared/server'), { recursive: true })
  await mkdir(join(root, 'migrations'))
  await writeFile(join(root, 'shared/server/x-ingest.ts'), 'export const DAILY_DISCOVERY_READ_BUDGET = 400\nconst MIN_SEARCH_PAGE_SIZE = 10')
  const cloudflareCalls: { command: string, cwd: string }[] = []
  boundary.command.mockImplementation(async (context: { rootDir: string }, command: string, args: string[]) => {
    if (command === 'git')
      return { _tag: 'Ok', stdout: args[0] === 'rev-parse' ? 'abc' : '', stderr: '' }
    cloudflareCalls.push({ command, cwd: context.rootDir })
    if (args[1] === 'deployments')
      return { _tag: 'Ok', stdout: JSON.stringify({ deployments: [{ id: 'deployment', created_on: now.toISOString(), versions: [{ percentage: 100, version_id: 'release-1' }] }] }), stderr: '' }
    return { _tag: 'Ok', stdout: JSON.stringify([{ success: true, results: [] }]), stderr: '' }
  })

  const { report } = await runExternalChecks([deployCheck, databaseCheck], { required: [deployCheck.id, databaseCheck.id] }, { rootDir: root, env: { HOME: '/home/operator' }, clock: () => now })

  expect(report.results.find(check => check.id === 'skilld.deploy')?.result).toMatchObject({ evidence: { latest: { versionId: 'release-1' } } })
  expect(cloudflareCalls.length).toBeGreaterThan(1)
  expect(cloudflareCalls.every(call => call.command === join(root, 'node_modules/.bin/cf') && call.cwd === '/home/operator')).toBe(true)
})

it('names the missing Worker analytics token instead of falling back to another CLI', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)

  const { report } = await runExternalChecks([workersCheck], { required: [workersCheck.id] }, { env: {} })

  expect(report.results[0]?.result).toMatchObject({ _tag: 'Unavailable', reason: expect.stringContaining('CLOUDFLARE_USAGE_TOKEN') })
  expect(boundary.command).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it('rejects oversized Worker analytics evidence', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: [] }] } }, padding: 'x'.repeat(2_097_153) })))
  const { report } = await runExternalChecks([workersCheck], { required: [workersCheck.id] }, { env: { CLOUDFLARE_USAGE_TOKEN: 'test-token' } })
  expect(report.coverage).toBe('incomplete')
  expect(report.results[0]?.result._tag).toBe('Unavailable')
})

// The published runOne archives every thrown error as the generic
// 'Check threw an exception.' and the CLI passes no onError callback, so the
// 2026-09-29 run's five Cloudflare failures reached the archive with no cause.
it('archives the collector failure cause instead of the generic throw message', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Cloudflare API is unreachable.')))
  const { report } = await runExternalChecks([workersCheck], { required: [workersCheck.id] }, { env: { CLOUDFLARE_USAGE_TOKEN: 'test-token' } })
  expect(report.results[0]?.result).toEqual({ _tag: 'Unavailable', reason: 'Cloudflare API is unreachable.' })
})

// The ranked top page caps at 50 groups, so totals summed from that page
// silently undercount once a day holds more groups than the cap. The totals
// must come from their own untruncated rollup.
it('totals command copies from an untruncated rollup, not the capped top page', async () => {
  const topRows = Array.from({ length: 50 }, (_, index) => ({ mode: 'run', kind: 'skill', slug: `owner/skill-${index}`, copies: 1 }))
  const totalsRows = [{ mode: 'run', copies: 50 }, { mode: 'install', copies: 10 }]
  boundary.command.mockImplementation(async (_context, command: string, args: string[]) => {
    if (!command.endsWith('/node_modules/.bin/cf') || args.slice(0, 3).join(' ') !== 'analytics-engine sql query')
      return { _tag: 'Err', reason: 'Unexpected command.' }
    const body = args[args.indexOf('--body') + 1]!
    return { _tag: 'Ok', stdout: JSON.stringify({ data: body.includes('blob3 = \'signup\'')
      ? [{ stage: 'email', outcome: 'failed', entry: 'onboarding', choice: '', events: '2' }]
      : body.includes('LIMIT 50') ? topRows : totalsRows }), stderr: '' }
  })

  const { report } = await runExternalChecks([analyticsCheck], { required: [analyticsCheck.id] }, { env: { HOME: '/home/operator' } })

  expect(report.results.find(check => check.id === 'skilld.analytics')?.result).toMatchObject({
    _tag: 'Pass',
    evidence: { commandCopies: { total: 60, run: 50, install: 10 }, signup: { unit: 'events', stages: [{ stage: 'email', outcome: 'failed', entry: 'onboarding', choice: '', events: 2 }] } },
  })
})

it('reads production CI verdicts from main only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'skilld-checkin-ci-'))
  roots.push(root)
  await mkdir(join(root, '.github/workflows'), { recursive: true })
  await writeFile(join(root, '.github/workflows/test.yml'), 'name: Test')
  boundary.command.mockResolvedValue({ _tag: 'Ok', stdout: '[]', stderr: '' })
  await runExternalChecks([ciCheck], { required: [ciCheck.id] }, { rootDir: root, env: {} })
  expect(boundary.command.mock.calls.length).toBeGreaterThan(0)
  for (const [, command, args] of boundary.command.mock.calls) {
    expect(command).toBe('gh')
    expect(args[args.indexOf('--branch') + 1]).toBe('main')
  }
})

it.each([
  { source: 'page', eventConclusion: 'success', mainConclusion: 'success' },
  { source: 'feed', eventConclusion: 'success', mainConclusion: 'failure' },
  { source: 'feed', eventConclusion: 'failure', mainConclusion: 'success' },
  { source: 'deep', eventConclusion: 'success', mainConclusion: 'success' },
])('collects $eventConclusion event verdicts from the $source without mixing production evidence', async ({ source, eventConclusion, mainConclusion }) => {
  const root = await mkdtemp(join(tmpdir(), 'skilld-checkin-ci-scopes-'))
  roots.push(root)
  await mkdir(join(root, '.github/workflows'), { recursive: true })
  await writeFile(join(root, '.github/workflows/test.yml'), 'name: Test\non: [push, pull_request]')
  await writeFile(join(root, '.github/workflows/pulld.yml'), 'name: Pulld\non:\n  pull_request:\n  issues:\n  issue_comment:')
  const row = (workflowName: string, databaseId: number, conclusion: string, headBranch: string) => ({
    workflowName,
    databaseId,
    conclusion,
    headBranch,
    status: 'completed',
  })
  const productionSuccess = row('Test', 1, 'success', 'main')
  const productionLatest = row('Test', 4, mainConclusion, 'main')
  const prRun = row('Test', 5, mainConclusion === 'success' ? 'failure' : 'success', 'feature')
  const eventLatest = row('Pulld', 3, eventConclusion, 'feature')
  const eventPrevious = row('Pulld', 2, eventConclusion === 'success' ? 'failure' : 'success', 'feature')
  const skipped = Array.from({ length: 10 }, (_, index) => row('Pulld', 20 - index, 'skipped', 'feature'))
  boundary.command.mockImplementation(async (_context, _command: string, args: string[]) => {
    const mainOnly = args.includes('--branch')
    const workflow = args.includes('--workflow') ? args[args.indexOf('--workflow') + 1] : null
    let rows
    if (workflow === 'Test')
      rows = mainOnly ? [productionSuccess] : [prRun, productionLatest, productionSuccess]
    else if (workflow === 'Pulld')
      rows = mainOnly ? [] : source === 'feed' ? [eventPrevious] : source === 'deep' ? [...skipped, eventLatest] : [eventLatest]
    else
      rows = mainOnly ? [productionLatest] : source === 'feed' ? [prRun, eventLatest] : [prRun]
    const limit = Number(args[args.indexOf('--limit') + 1])
    return { _tag: 'Ok', stdout: JSON.stringify(rows.slice(0, limit)), stderr: '' }
  })

  const { report } = await runExternalChecks([ciCheck], { required: [ciCheck.id] }, { rootDir: root, env: {} })

  expect(report.results.find(check => check.id === 'skilld.ci')?.result).toMatchObject({
    _tag: eventConclusion === 'failure' || mainConclusion === 'failure' ? 'Fail' : 'Pass',
    evidence: { workflows: [
      { name: 'Pulld', latestCompletedRun: { databaseId: 3 }, state: { _tag: eventConclusion } },
      { name: 'Test', latestCompletedRun: { databaseId: 4 }, state: { _tag: mainConclusion } },
    ] },
  })
})

// GitHub's per-workflow `gh run list` intermittently serves a day-stale
// snapshot: on 2026-09-30 the archive read the Deploy gate success while the
// live gate had failed at 16:55Z on run 36747725607, and the same command
// reproduced rows from three different days. The unscoped recent feed answers
// from separate evidence, so a verdict-carrying run it shows that the
// per-workflow page lacks must decide the gate, not the stale page.
it('does not archive a stale per-workflow page as a passing gate', async () => {
  const root = await mkdtemp(join(tmpdir(), 'skilld-checkin-ci-stale-'))
  roots.push(root)
  await mkdir(join(root, '.github/workflows'), { recursive: true })
  await writeFile(join(root, '.github/workflows/deploy.yml'), 'name: Deploy to Cloudflare')

  const staleSuccess = {
    workflowName: 'Deploy to Cloudflare',
    status: 'completed',
    conclusion: 'success',
    databaseId: 36740000000,
    displayTitle: 'chore: bump',
    headSha: 'abc123',
    createdAt: '2026-09-30T02:00:00Z',
    updatedAt: '2026-09-30T02:20:00Z',
    url: 'https://example.com/runs/36740000000',
  }
  const failedRun = {
    workflowName: 'Deploy to Cloudflare',
    status: 'completed',
    conclusion: 'failure',
    databaseId: 36747725607,
    displayTitle: 'chore: bump',
    headSha: 'def456',
    createdAt: '2026-09-30T16:55:00Z',
    updatedAt: '2026-09-30T17:15:00Z',
    url: 'https://example.com/runs/36747725607',
  }
  boundary.command.mockImplementation(async (_context, command: string, args: string[]) => {
    if (command !== 'gh')
      throw new Error(`unexpected command: ${command}`)
    const rows = args.includes('--workflow') ? [staleSuccess] : [failedRun]
    return { _tag: 'Ok', stdout: JSON.stringify(rows), stderr: '' }
  })

  const { report } = await runExternalChecks([ciCheck], { required: [ciCheck.id] }, { rootDir: root, env: {} })

  expect(report.results.find(check => check.id === 'skilld.ci')?.result).toMatchObject({
    _tag: 'Fail',
    evidence: {
      workflows: [{
        name: 'Deploy to Cloudflare',
        latestRun: { databaseId: 36747725607 },
        state: { _tag: 'failure', consecutiveFailures: 1 },
      }],
    },
  })
})

// A page of cancelled queue-mates satisfied the collector's old `conclusion !==
// 'skipped'` re-fetch predicate, so the deeper 100-run page was never paid for
// and a verdict ten runs deep read as an observability gap.
it('pages past a full head sample of cancelled runs to the verdict it hid', async () => {
  const root = await mkdtemp(join(tmpdir(), 'skilld-checkin-ci-cancelled-'))
  roots.push(root)
  await mkdir(join(root, '.github/workflows'), { recursive: true })
  await writeFile(join(root, '.github/workflows/deploy.yml'), 'name: Deploy to Cloudflare')

  const cancelled = Array.from({ length: 10 }, (_, index) => ({
    workflowName: 'Deploy to Cloudflare',
    status: 'completed',
    conclusion: 'cancelled',
    databaseId: 20 - index,
    displayTitle: 'chore: bump',
    headSha: 'abc123',
    createdAt: `2026-09-21T02:${String(index).padStart(2, '0')}:00Z`,
    updatedAt: `2026-09-21T02:${String(index).padStart(2, '0')}:30Z`,
    url: `https://example.com/runs/${20 - index}`,
  }))
  const success = { ...cancelled[0]!, conclusion: 'success', databaseId: 10, createdAt: '2026-09-20T02:00:00Z' }
  boundary.command.mockImplementation(async (_context, command: string, args: string[]) => {
    if (command !== 'gh')
      throw new Error(`unexpected command: ${command}`)
    const rows = args.includes('--workflow') && args[args.indexOf('--limit') + 1] === '10' ? cancelled : [...cancelled, success]
    return { _tag: 'Ok', stdout: JSON.stringify(rows), stderr: '' }
  })

  const { report } = await runExternalChecks([ciCheck], { required: [ciCheck.id] }, { rootDir: root, env: {} })

  const requestedLimits = boundary.command.mock.calls
    .filter(([, , args]) => args.includes('--workflow'))
    .map(([, , args]) => args[args.indexOf('--limit') + 1])
  expect(requestedLimits).toEqual(['10', '100'])
  expect(report.results.find(check => check.id === 'skilld.ci')?.result).toMatchObject({
    _tag: 'Pass',
    evidence: { workflows: [{ name: 'Deploy to Cloudflare', state: { _tag: 'success' } }] },
  })
})

it('excludes re-verified already-broken repos from new skill sync failures', async () => {
  const now = new Date('2026-12-06T00:00:00Z')
  const since = new Date('2026-12-05T00:00:00Z')
  const nowSec = Math.floor(now.getTime() / 1000)
  const root = await mkdtemp(join(tmpdir(), 'skilld-checkin-dead-recheck-'))
  roots.push(root)
  await mkdir(join(root, 'shared/server'), { recursive: true })
  await mkdir(join(root, 'migrations'))
  await writeFile(join(root, 'shared/server/x-ingest.ts'), 'export const DAILY_DISCOVERY_READ_BUDGET = 400\nconst MIN_SEARCH_PAGE_SIZE = 10')
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE repos (owner TEXT, repo TEXT, broken_since INTEGER);
    CREATE TABLE skills (owner TEXT, repo TEXT, name TEXT, first_seen_at INTEGER, sync_status TEXT, last_synced_at INTEGER);
    INSERT INTO repos VALUES
      ('old-dead', 'repo', ${nowSec - 14 * 86_400}),
      ('fresh-dead', 'repo', ${nowSec - 600}),
      ('live', 'repo', NULL);
    INSERT INTO skills VALUES
      ('old-dead', 'repo', 'rechecked', 0, 'repo_missing', ${nowSec - 300}),
      ('fresh-dead', 'repo', 'newly-gone', 0, 'repo_missing', ${nowSec - 600}),
      ('live', 'repo', 'dropped-file', 0, 'path_missing', ${nowSec - 300});
  `)
  boundary.command.mockImplementation(async (_context, command: string, args: string[]) => {
    if (command === 'git')
      return { _tag: 'Ok', stdout: args[0] === 'rev-parse' ? 'abc' : '', stderr: '' }
    const sql = args[args.indexOf('--sql') + 1]!
    return { _tag: 'Ok', stdout: JSON.stringify([{ success: true, results: db.prepare(sql).all() }]), stderr: '' }
  })

  const { report } = await runExternalChecks([databaseCheck], { required: [databaseCheck.id] }, { rootDir: root, env: {}, clock: () => now, since })

  db.close()
  expect(report.results[0]?.result).toMatchObject({
    evidence: {
      pipeline: {
        skill_sync_failures: 2,
        skill_sync_failure_identities: [
          { owner: 'live', repo: 'repo', name: 'dropped-file' },
          { owner: 'fresh-dead', repo: 'repo', name: 'newly-gone' },
        ],
      },
    },
  })
})
