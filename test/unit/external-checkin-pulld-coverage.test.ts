import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineCheck, pass, runChecks, runExternalChecks } from '@harlan-zw/nuxt-checkin/external'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ciCheck from '../../checks/external/ci'
import databaseCheck from '../../checks/external/database'
import deployCheck from '../../checks/external/deploy'
import gitCheck from '../../checks/external/git'
import reportCheck from '../../checks/external/report'

const boundary = vi.hoisted(() => ({ command: vi.fn() }))
vi.mock('@harlan-zw/nuxt-checkin/external', async (original) => {
  const actual = await original<typeof import('@harlan-zw/nuxt-checkin/external')>()
  return { ...actual, runCheckCommand: boundary.command }
})

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  boundary.command.mockReset()
  vi.unstubAllGlobals()
})

const NOW = new Date('2026-12-12T04:38:41.000Z')
const HEAD_SHA = '6d1ea57cb2d188f29a185205fd59635a8b533b01'
const DEPLOY_SHA = '42292b21d6866082e7909434f26e9ac802a97379'
const ACCOUNT_ID = '5904138d55ca25d5670dca6adf99894e'
const D1_ID = 'a5e53f35-f5e5-4987-8c67-c0175addc7cc'

function snapshotEntry(overrides: Record<string, unknown> = {}) {
  const id = typeof overrides.id === 'number' ? overrides.id : 48920575409
  return {
    id,
    name: 'Test',
    head_branch: 'main',
    head_sha: HEAD_SHA,
    status: 'completed',
    conclusion: 'success',
    created_at: '2026-12-12T02:40:18Z',
    updated_at: '2026-12-12T02:42:00Z',
    html_url: `https://github.com/skilld-dev/skilld.dev/actions/runs/${id}`,
    ...overrides,
  }
}

function verdictRun(overrides: Record<string, unknown> = {}) {
  const id = typeof overrides.id === 'number' ? overrides.id : 48940000001
  return {
    id,
    name: 'Pulld',
    head_branch: 'feat/pr-1',
    head_sha: HEAD_SHA,
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
    created_at: '2026-12-12T04:30:00Z',
    updated_at: '2026-12-12T04:31:00Z',
    html_url: `https://github.com/skilld-dev/skilld.dev/actions/runs/${id}`,
    ...overrides,
  }
}

function verdictEntry(overrides: Record<string, unknown> = {}) {
  const latest = 'latest' in overrides ? overrides.latest : verdictRun()
  const latestNonSkipped = 'latestNonSkipped' in overrides ? overrides.latestNonSkipped : latest
  return {
    workflowId: 1001,
    name: 'Pulld',
    path: '.github/workflows/pulld.yml',
    ...overrides,
    latest,
    latestNonSkipped,
  }
}

function validSnapshot(entries = [
  snapshotEntry({ id: 48931711505, name: 'Pulld Daily Check-in', status: 'in_progress', conclusion: null, created_at: '2026-12-12T04:37:07Z', updated_at: '2026-12-12T04:38:00Z' }),
  snapshotEntry({ id: 48932613729, name: 'Pulld', status: 'completed', conclusion: 'skipped', created_at: '2026-12-12T04:36:00Z', updated_at: '2026-12-12T04:36:10Z' }),
  snapshotEntry({ id: 48920832600, name: 'Post-deploy checks', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:42:49Z', updated_at: '2026-12-12T02:44:00Z' }),
  snapshotEntry({ id: 48920575409, name: 'Test', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:40:18Z', updated_at: '2026-12-12T02:42:00Z' }),
  snapshotEntry({ id: 48920574850, name: 'Deploy to Cloudflare', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:40:17Z', updated_at: '2026-12-12T02:42:40Z' }),
], overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    repository: 'skilld-dev/skilld.dev',
    branch: 'main',
    observedAt: NOW.toISOString(),
    workflowRuns: {
      _tag: 'Available',
      truncated: false,
      entries,
    },
    ...overrides,
  }
}

async function setupStagedRepo() {
  const root = await mkdtemp(join(tmpdir(), 'skilld-pulld-stage-'))
  roots.push(root)
  await mkdir(join(root, '.github/workflows'), { recursive: true })
  await mkdir(join(root, 'shared/server'), { recursive: true })
  await mkdir(join(root, 'migrations'), { recursive: true })
  await writeFile(join(root, 'shared/server/x-ingest.ts'), 'export const DAILY_DISCOVERY_READ_BUDGET = 400\nconst MIN_SEARCH_PAGE_SIZE = 10')
  await writeFile(join(root, 'migrations/0001_init.sql'), '')
  await writeFile(join(root, 'migrations/0002_latest.sql'), '')
  await writeFile(join(root, '.github/workflows/test.yml'), 'name: Test\non:\n  push:\n    branches: [main]\n  pull_request:\n')
  await writeFile(join(root, '.github/workflows/deploy-cloudflare.yml'), 'name: Deploy to Cloudflare\non:\n  push:\n    branches: [main]\n    paths-ignore: [docs/**]\n  workflow_dispatch:\n')
  await writeFile(join(root, '.github/workflows/post-deploy-checks.yml'), 'name: Post-deploy checks\non:\n  workflow_run:\n    workflows: [Deploy to Cloudflare]\n    types: [completed]\n')
  await writeFile(join(root, '.github/workflows/deploy-harness.yml'), 'name: Deploy Harness\non:\n  push:\n    branches: [main]\n    paths: [workers/skill-harness/**]\n')
  await writeFile(join(root, '.github/workflows/pulld.yml'), 'name: Pulld\non:\n  pull_request:\n  issues:\n  issue_comment:\n')
  await writeFile(join(root, '.github/workflows/pulld-daily-checkin.yml'), 'name: Pulld Daily Check-in\non:\n  schedule:\n    - cron: "40 20 * * *"\n  workflow_dispatch:\n')
  await writeFile(join(root, '.github/workflows/weekly-social.yml'), 'name: Weekly social\non:\n  schedule:\n    - cron: "0 9 * * 1"\n')
  return root
}

function mockD1SqlResponse(sql: string) {
  let rows: unknown[] = []
  if (sql.includes('sqlite_master'))
    rows = ['skills', 'repos', 'owners', 'users', 'activity', 'sync_jobs', 'jobs', 'failed_jobs', 'd1_migrations'].map(name => ({ name }))
  else if (sql.includes('MAX(name)'))
    rows = [{ name: '0002_latest.sql' }]
  else if (sql.includes('AS skills'))
    rows = [{ skills: 42, repos: 10, owners: 5, users: 12, collections: 3, broken_repos: 0 }]
  else if (sql.includes('AS new_skills'))
    rows = [{ new_skills: 1, changed_repos: 1, new_users: 0, digests_sent: 0, digests_failed: 0 }]
  else if (sql.includes('AS newly_broken_repos_total'))
    rows = [{ newly_broken_repos_total: 0, newly_broken_repos_impacted: 0, skill_sync_failures: 0, stale_dirty_skills: 0, ai_submitted: 0, ai_stuck: 0, ai_failed: 0, embeddings_completed: 0, embeddings_failed: 0, embeddings_stuck: 0, failed_jobs: 0, stale_reserved_jobs: 0 }]
  else if (sql.includes('AS ai_cost_usd'))
    rows = [{ ai_cost_usd: 0, x_discovery_reads_today: 20, x_hot_posts: 0 }]
  return Response.json({ success: true, errors: [], result: [{ success: true, results: rows }] })
}

describe('pulld daily check-in coverage', () => {
  it('reads CI from PULLD_GITHUB_RUNS_SNAPSHOT_PATH without invoking gh when all defined main workflows have verdicts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skilld-pulld-ci-complete-'))
    roots.push(root)
    await mkdir(join(root, '.github/workflows'), { recursive: true })
    await writeFile(join(root, '.github/workflows/test.yml'), 'name: Test\non:\n  push:\n    branches: [main]\n')
    await writeFile(join(root, '.github/workflows/deploy-cloudflare.yml'), 'name: Deploy to Cloudflare\non:\n  push:\n    branches: [main]\n')
    await writeFile(join(root, '.github/workflows/post-deploy-checks.yml'), 'name: Post-deploy checks\non:\n  workflow_run:\n    workflows: [Deploy to Cloudflare]\n')
    const snapshotPath = join(root, 'pulld-github-runs.json')
    await writeFile(snapshotPath, JSON.stringify(validSnapshot([
      snapshotEntry({ id: 48920832600, name: 'Post-deploy checks', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:42:49Z', updated_at: '2026-12-12T02:44:00Z' }),
      snapshotEntry({ id: 48920575409, name: 'Test', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:40:18Z', updated_at: '2026-12-12T02:42:00Z' }),
      snapshotEntry({ id: 48920574850, name: 'Deploy to Cloudflare', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:40:17Z', updated_at: '2026-12-12T02:42:40Z' }),
    ])))

    const { report } = await runExternalChecks([ciCheck], { required: [ciCheck.id] }, {
      rootDir: root,
      env: { PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(report.coverage).toBe('complete')
    expect(report.results[0]?.result).toMatchObject({
      _tag: 'Pass',
      evidence: {
        source: 'pulld-snapshot',
        truncated: false,
        workflows: [
          { name: 'Deploy to Cloudflare', state: { _tag: 'success' } },
          { name: 'Post-deploy checks', state: { _tag: 'success' } },
          { name: 'Test', state: { _tag: 'success' } },
        ],
      },
    })
  })

  it('keeps CI coverage incomplete when an all-scoped or unobserved defined workflow lacks full branch-scope evidence', async () => {
    const root = await setupStagedRepo()
    const snapshotPath = join(root, 'pulld-github-runs.json')
    // Even a passing main-branch entry for an all-scoped workflow (Pulld) cannot
    // corroborate PR-branch verdicts, and Weekly social / Deploy Harness are absent.
    await writeFile(snapshotPath, JSON.stringify(validSnapshot([
      snapshotEntry({ id: 48932613729, name: 'Pulld', status: 'completed', conclusion: 'success', created_at: '2026-12-12T04:36:00Z', updated_at: '2026-12-12T04:36:10Z' }),
      snapshotEntry({ id: 48920832600, name: 'Post-deploy checks', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:42:49Z', updated_at: '2026-12-12T02:44:00Z' }),
      snapshotEntry({ id: 48920575409, name: 'Test', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:40:18Z', updated_at: '2026-12-12T02:42:00Z' }),
      snapshotEntry({ id: 48920574850, name: 'Deploy to Cloudflare', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:40:17Z', updated_at: '2026-12-12T02:42:40Z' }),
    ])))

    const { report } = await runExternalChecks([ciCheck], { required: [ciCheck.id] }, {
      rootDir: root,
      env: { PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(report.coverage).toBe('incomplete')
    expect(report.results[0]?.result).toMatchObject({
      _tag: 'Warn',
      coverage: 'incomplete',
      evidence: {
        source: 'pulld-snapshot',
        incompleteReason: 'Main-branch snapshot omits non-main runs for: Pulld.',
        workflows: expect.arrayContaining([
          expect.objectContaining({ name: 'Deploy to Cloudflare', state: { _tag: 'success' } }),
          expect.objectContaining({ name: 'Pulld', state: { _tag: 'success' } }),
          expect.objectContaining({ name: 'Weekly social', state: { _tag: 'missing' } }),
        ]),
      },
    })
  })

  it('preserves observed failures for an all-scoped workflow in the Pulld snapshot', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skilld-pulld-ci-event-fail-'))
    roots.push(root)
    await mkdir(join(root, '.github/workflows'), { recursive: true })
    await writeFile(join(root, '.github/workflows/test.yml'), 'name: Test\non:\n  push:\n    branches: [main]\n')
    await writeFile(join(root, '.github/workflows/pulld.yml'), 'name: Pulld\non:\n  pull_request:\n  issues:\n  issue_comment:\n')
    const snapshotPath = join(root, 'pulld-github-runs.json')
    await writeFile(snapshotPath, JSON.stringify(validSnapshot([
      snapshotEntry({ id: 48932613729, name: 'Pulld', status: 'completed', conclusion: 'failure', created_at: '2026-12-12T04:36:00Z', updated_at: '2026-12-12T04:36:10Z' }),
      snapshotEntry({ id: 48920575409, name: 'Test', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:40:18Z', updated_at: '2026-12-12T02:42:00Z' }),
    ])))

    const { report } = await runExternalChecks([ciCheck], { required: [ciCheck.id] }, {
      rootDir: root,
      env: { PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(report.results[0]?.result).toMatchObject({
      _tag: 'Fail',
      coverage: 'incomplete',
      evidence: {
        workflows: [
          expect.objectContaining({ name: 'Pulld', state: { _tag: 'failure', consecutiveFailures: 1 } }),
          expect.objectContaining({ name: 'Test', state: { _tag: 'success' } }),
        ],
      },
    })
  })

  it('surfaces a failing scheduled workflow from the Pulld snapshot', async () => {
    const root = await setupStagedRepo()
    const snapshotPath = join(root, 'pulld-github-runs.json')
    const snapshot = validSnapshot([
      snapshotEntry({ id: 48931000001, name: 'Weekly social', conclusion: 'failure', created_at: '2026-12-12T03:00:00Z', updated_at: '2026-12-12T03:05:00Z' }),
      snapshotEntry({ id: 48920832600, name: 'Post-deploy checks', created_at: '2026-12-12T02:42:49Z' }),
      snapshotEntry({ id: 48920575409, name: 'Test', created_at: '2026-12-12T02:40:18Z' }),
      snapshotEntry({ id: 48920574850, name: 'Deploy to Cloudflare', created_at: '2026-12-12T02:40:17Z' }),
    ])
    await writeFile(snapshotPath, JSON.stringify(snapshot))

    const { report } = await runExternalChecks([ciCheck], { required: [ciCheck.id] }, {
      rootDir: root,
      env: { PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(report.results[0]?.result).toMatchObject({
      _tag: 'Fail',
      coverage: 'incomplete',
      evidence: {
        workflows: expect.arrayContaining([
          expect.objectContaining({ name: 'Weekly social', state: { _tag: 'failure', consecutiveFailures: 1 } }),
        ]),
      },
    })
  })

  it('marks truncated or incomplete snapshots as incomplete coverage', async () => {
    const root = await setupStagedRepo()
    const snapshotPath = join(root, 'pulld-github-runs.json')
    await writeFile(snapshotPath, JSON.stringify(validSnapshot(undefined, {
      workflowRuns: { _tag: 'Available', truncated: true, entries: validSnapshot().workflowRuns.entries },
    })))

    const { report } = await runExternalChecks([ciCheck], { required: [ciCheck.id] }, {
      rootDir: root,
      env: { PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(report.coverage).toBe('incomplete')
    expect(report.results[0]?.result).toMatchObject({ _tag: 'Warn', coverage: 'incomplete' })
  })

  it('achieves complete CI coverage using latestByWorkflow for all-scoped workflows and older main workflows', async () => {
    const root = await setupStagedRepo()
    const snapshotPath = join(root, 'pulld-github-runs.json')
    const prRun = verdictRun({ id: 48940100001, name: 'Pulld review #99', head_branch: 'feat/pr-99', event: 'pull_request', conclusion: 'success' })
    const weeklyRun = verdictRun({ id: 48910000001, name: 'Weekly social', head_branch: 'main', event: 'schedule', conclusion: 'success', created_at: '2026-12-08T09:00:00Z', updated_at: '2026-12-08T09:05:00Z' })
    const harnessRun = verdictRun({ id: 48905000001, name: 'Deploy Harness', head_branch: 'main', event: 'push', conclusion: 'success', created_at: '2026-12-07T02:00:00Z', updated_at: '2026-12-07T02:10:00Z' })
    const prevCheckinRun = verdictRun({ id: 48920000001, name: 'Pulld Daily Check-in', head_branch: 'main', event: 'schedule', conclusion: 'success', created_at: '2026-12-11T20:40:00Z', updated_at: '2026-12-11T20:45:00Z' })
    const currentCheckinRun = verdictRun({ id: 48931711505, name: 'Pulld Daily Check-in', head_branch: 'main', event: 'schedule', status: 'in_progress', conclusion: null, created_at: '2026-12-12T04:37:07Z', updated_at: '2026-12-12T04:38:00Z' })

    await writeFile(snapshotPath, JSON.stringify(validSnapshot([
      snapshotEntry({ id: 48931711505, name: 'Pulld Daily Check-in', status: 'in_progress', conclusion: null, created_at: '2026-12-12T04:37:07Z', updated_at: '2026-12-12T04:38:00Z' }),
      snapshotEntry({ id: 48920832600, name: 'Post-deploy checks', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:42:49Z', updated_at: '2026-12-12T02:44:00Z' }),
      snapshotEntry({ id: 48920575409, name: 'Test', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:40:18Z', updated_at: '2026-12-12T02:42:00Z' }),
      snapshotEntry({ id: 48920574850, name: 'Deploy to Cloudflare', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:40:17Z', updated_at: '2026-12-12T02:42:40Z' }),
    ], {
      latestByWorkflow: {
        _tag: 'Available',
        truncated: false,
        entries: [
          verdictEntry({ workflowId: 1001, name: 'Pulld', path: '.github/workflows/pulld.yml', latest: prRun, latestNonSkipped: prRun }),
          verdictEntry({ workflowId: 1002, name: 'Weekly social', path: '.github/workflows/weekly-social.yml', latest: weeklyRun, latestNonSkipped: weeklyRun }),
          verdictEntry({ workflowId: 1003, name: 'Deploy Harness', path: '.github/workflows/deploy-harness.yml', latest: harnessRun, latestNonSkipped: harnessRun }),
          verdictEntry({ workflowId: 1004, name: 'Pulld Daily Check-in', path: '.github/workflows/pulld-daily-checkin.yml', latest: currentCheckinRun, latestNonSkipped: prevCheckinRun }),
        ],
      },
    })))

    const { report } = await runExternalChecks([ciCheck], { required: [ciCheck.id] }, {
      rootDir: root,
      env: { PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(report.coverage).toBe('complete')
    expect(report.results[0]?.result).toMatchObject({
      _tag: 'Pass',
      evidence: {
        source: 'pulld-snapshot',
        truncated: false,
        workflows: expect.arrayContaining([
          expect.objectContaining({ name: 'Deploy Harness', latestCompletedRun: expect.objectContaining({ databaseId: 48905000001 }), state: { _tag: 'success' } }),
          expect.objectContaining({ name: 'Pulld', latestCompletedRun: expect.objectContaining({ databaseId: 48940100001 }), state: { _tag: 'success' } }),
          expect.objectContaining({ name: 'Pulld Daily Check-in', state: { _tag: 'pending', consecutiveFailures: 0, previousConclusion: 'success' } }),
          expect.objectContaining({ name: 'Weekly social', latestCompletedRun: expect.objectContaining({ databaseId: 48910000001 }), state: { _tag: 'success' } }),
        ]),
      },
    })
  })

  it('surfaces a failing all-scoped workflow verdict from latestByWorkflow with complete coverage', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skilld-pulld-ci-verdict-fail-'))
    roots.push(root)
    await mkdir(join(root, '.github/workflows'), { recursive: true })
    await writeFile(join(root, '.github/workflows/test.yml'), 'name: Test\non:\n  push:\n    branches: [main]\n')
    await writeFile(join(root, '.github/workflows/pulld.yml'), 'name: Pulld\non:\n  pull_request:\n  issues:\n  issue_comment:\n')
    const snapshotPath = join(root, 'pulld-github-runs.json')
    const failedPrRun = verdictRun({ id: 48940200001, head_branch: 'fix/broken', conclusion: 'failure' })
    await writeFile(snapshotPath, JSON.stringify(validSnapshot([
      snapshotEntry({ id: 48920575409, name: 'Test', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:40:18Z', updated_at: '2026-12-12T02:42:00Z' }),
    ], {
      latestByWorkflow: {
        _tag: 'Available',
        truncated: false,
        entries: [
          verdictEntry({ workflowId: 1001, name: 'Pulld', path: '.github/workflows/pulld.yml', latest: failedPrRun, latestNonSkipped: failedPrRun }),
        ],
      },
    })))

    const { report } = await runExternalChecks([ciCheck], { required: [ciCheck.id] }, {
      rootDir: root,
      env: { PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(report.coverage).toBe('complete')
    expect(report.results[0]?.result).toMatchObject({
      _tag: 'Fail',
      evidence: {
        workflows: [
          expect.objectContaining({ name: 'Pulld', latestCompletedRun: expect.objectContaining({ databaseId: 48940200001 }), state: { _tag: 'failure', consecutiveFailures: 1 } }),
          expect.objectContaining({ name: 'Test', state: { _tag: 'success' } }),
        ],
      },
    })
  })

  it.each([
    { verdictConclusion: 'success', expectedTag: 'Pass', expectedState: { _tag: 'success' } },
    { verdictConclusion: 'failure', expectedTag: 'Fail', expectedState: { _tag: 'failure', consecutiveFailures: 1 } },
  ])('reads through a skipped latest run via latestNonSkipped ($verdictConclusion)', async ({ verdictConclusion, expectedTag, expectedState }) => {
    const root = await mkdtemp(join(tmpdir(), 'skilld-pulld-ci-verdict-skip-'))
    roots.push(root)
    await mkdir(join(root, '.github/workflows'), { recursive: true })
    await writeFile(join(root, '.github/workflows/test.yml'), 'name: Test\non:\n  push:\n    branches: [main]\n')
    await writeFile(join(root, '.github/workflows/pulld.yml'), 'name: Pulld\non:\n  pull_request:\n  issues:\n  issue_comment:\n')
    const snapshotPath = join(root, 'pulld-github-runs.json')
    const skippedRun = verdictRun({ id: 48940300002, head_branch: 'feat/pr-2', conclusion: 'skipped', created_at: '2026-12-12T04:35:00Z', updated_at: '2026-12-12T04:35:05Z' })
    const nonSkippedRun = verdictRun({ id: 48940300001, head_branch: 'feat/pr-1', conclusion: verdictConclusion, created_at: '2026-12-12T04:20:00Z', updated_at: '2026-12-12T04:21:00Z' })
    await writeFile(snapshotPath, JSON.stringify(validSnapshot([
      snapshotEntry({ id: 48920575409, name: 'Test', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:40:18Z', updated_at: '2026-12-12T02:42:00Z' }),
    ], {
      latestByWorkflow: {
        _tag: 'Available',
        truncated: false,
        entries: [
          verdictEntry({ workflowId: 1001, name: 'Pulld', path: '.github/workflows/pulld.yml', latest: skippedRun, latestNonSkipped: nonSkippedRun }),
        ],
      },
    })))

    const { report } = await runExternalChecks([ciCheck], { required: [ciCheck.id] }, {
      rootDir: root,
      env: { PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(report.coverage).toBe('complete')
    expect(report.results[0]?.result).toMatchObject({
      _tag: expectedTag,
      evidence: {
        workflows: [
          expect.objectContaining({
            name: 'Pulld',
            latestRun: expect.objectContaining({ databaseId: 48940300002 }),
            latestCompletedRun: expect.objectContaining({ databaseId: 48940300001 }),
            state: expectedState,
          }),
          expect.objectContaining({ name: 'Test', state: { _tag: 'success' } }),
        ],
      },
    })
  })

  it('ignores non-main runs in latestByWorkflow for main-scoped workflows', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skilld-pulld-ci-main-isolation-'))
    roots.push(root)
    await mkdir(join(root, '.github/workflows'), { recursive: true })
    await writeFile(join(root, '.github/workflows/test.yml'), 'name: Test\non:\n  push:\n    branches: [main]\n  pull_request:\n')
    await writeFile(join(root, '.github/workflows/deploy-harness.yml'), 'name: Deploy Harness\non:\n  push:\n    branches: [main]\n')
    const snapshotPath = join(root, 'pulld-github-runs.json')
    const prFailure = verdictRun({ id: 48940400002, name: 'Test', head_branch: 'feat/broken-pr', conclusion: 'failure', created_at: '2026-12-12T04:36:00Z' })
    const nonMainHarness = verdictRun({ id: 48940400001, name: 'Deploy Harness', head_branch: 'feat/harness-pr', conclusion: 'success', created_at: '2026-12-12T04:30:00Z' })
    await writeFile(snapshotPath, JSON.stringify(validSnapshot([
      snapshotEntry({ id: 48920575409, name: 'Test', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:40:18Z', updated_at: '2026-12-12T02:42:00Z' }),
    ], {
      latestByWorkflow: {
        _tag: 'Available',
        truncated: false,
        entries: [
          verdictEntry({ workflowId: 2001, name: 'Test', path: '.github/workflows/test.yml', latest: prFailure, latestNonSkipped: prFailure }),
          verdictEntry({ workflowId: 2002, name: 'Deploy Harness', path: '.github/workflows/deploy-harness.yml', latest: nonMainHarness, latestNonSkipped: nonMainHarness }),
        ],
      },
    })))

    const { report } = await runExternalChecks([ciCheck], { required: [ciCheck.id] }, {
      rootDir: root,
      env: { PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(report.coverage).toBe('incomplete')
    expect(report.results[0]?.result).toMatchObject({
      _tag: 'Warn',
      coverage: 'incomplete',
      evidence: {
        workflows: [
          expect.objectContaining({ name: 'Deploy Harness', state: { _tag: 'missing' } }),
          expect.objectContaining({ name: 'Test', state: { _tag: 'success' } }),
        ],
      },
    })
  })

  it.each([
    {
      label: 'Unavailable latestByWorkflow',
      latestByWorkflow: { _tag: 'Unavailable', reason: 'GitHub workflows API returned HTTP 500.' },
      expectedEvidence: { truncated: false, incompleteReason: 'Multi-branch workflow verdicts are unavailable: GitHub workflows API returned HTTP 500.' },
    },
    {
      label: 'truncated latestByWorkflow',
      latestByWorkflow: {
        _tag: 'Available',
        truncated: true,
        entries: [verdictEntry()],
      },
      expectedEvidence: { truncated: true },
    },
    {
      label: 'missing all-scoped entry in latestByWorkflow',
      latestByWorkflow: {
        _tag: 'Available',
        truncated: false,
        entries: [],
      },
      expectedEvidence: { truncated: false, incompleteReason: 'Main-branch snapshot omits non-main runs for: Pulld.' },
    },
  ])('preserves incomplete CI coverage when snapshot has $label', async ({ latestByWorkflow, expectedEvidence }) => {
    const root = await mkdtemp(join(tmpdir(), 'skilld-pulld-ci-verdict-incomplete-'))
    roots.push(root)
    await mkdir(join(root, '.github/workflows'), { recursive: true })
    await writeFile(join(root, '.github/workflows/test.yml'), 'name: Test\non:\n  push:\n    branches: [main]\n')
    await writeFile(join(root, '.github/workflows/pulld.yml'), 'name: Pulld\non:\n  pull_request:\n  issues:\n  issue_comment:\n')
    const snapshotPath = join(root, 'pulld-github-runs.json')
    await writeFile(snapshotPath, JSON.stringify(validSnapshot([
      snapshotEntry({ id: 48932613729, name: 'Pulld', status: 'completed', conclusion: 'success', created_at: '2026-12-12T04:36:00Z', updated_at: '2026-12-12T04:36:10Z' }),
      snapshotEntry({ id: 48920575409, name: 'Test', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:40:18Z', updated_at: '2026-12-12T02:42:00Z' }),
    ], { latestByWorkflow })))

    const { report } = await runExternalChecks([ciCheck], { required: [ciCheck.id] }, {
      rootDir: root,
      env: { PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(report.coverage).toBe('incomplete')
    expect(report.results[0]?.result).toMatchObject({
      _tag: 'Warn',
      coverage: 'incomplete',
      evidence: expectedEvidence,
    })
  })

  it.each([
    {
      label: 'newer updatedAt in main feed',
      mainRun: { status: 'completed', conclusion: 'failure', updated_at: '2026-12-12T04:05:00Z' },
      verdictRunOverrides: { status: 'completed', conclusion: 'success', updated_at: '2026-12-12T04:00:00Z' },
      expectedTag: 'Fail',
    },
    {
      label: 'tied updatedAt prefers main feed',
      mainRun: { status: 'completed', conclusion: 'failure', updated_at: '2026-12-12T04:05:00Z' },
      verdictRunOverrides: { status: 'completed', conclusion: 'success', updated_at: '2026-12-12T04:05:00Z' },
      expectedTag: 'Fail',
    },
    {
      label: 'newer updatedAt in latestByWorkflow',
      mainRun: { status: 'in_progress', conclusion: null, updated_at: '2026-12-12T04:00:00Z' },
      verdictRunOverrides: { status: 'completed', conclusion: 'failure', updated_at: '2026-12-12T04:05:00Z' },
      expectedTag: 'Fail',
    },
  ])('keeps the newest observation when duplicate run IDs exist ($label)', async ({ mainRun, verdictRunOverrides, expectedTag }) => {
    const root = await mkdtemp(join(tmpdir(), 'skilld-pulld-ci-dup-run-'))
    roots.push(root)
    await mkdir(join(root, '.github/workflows'), { recursive: true })
    await writeFile(join(root, '.github/workflows/test.yml'), 'name: Test\non:\n  push:\n    branches: [main]\n')
    const snapshotPath = join(root, 'pulld-github-runs.json')
    const runId = 48920575409
    const verdict = verdictRun({ id: runId, name: 'Test', head_branch: 'main', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:40:18Z', ...verdictRunOverrides })
    await writeFile(snapshotPath, JSON.stringify(validSnapshot([
      snapshotEntry({ id: runId, name: 'Test', head_sha: DEPLOY_SHA, created_at: '2026-12-12T02:40:18Z', ...mainRun }),
    ], {
      latestByWorkflow: {
        _tag: 'Available',
        truncated: false,
        entries: [
          verdictEntry({ workflowId: 2001, name: 'Test', path: '.github/workflows/test.yml', latest: verdict, latestNonSkipped: verdict }),
        ],
      },
    })))

    const { report } = await runExternalChecks([ciCheck], { required: [ciCheck.id] }, {
      rootDir: root,
      env: { PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(report.results[0]?.result).toMatchObject({
      _tag: expectedTag,
      evidence: {
        workflows: [
          expect.objectContaining({ name: 'Test', state: { _tag: 'failure', consecutiveFailures: 1 } }),
        ],
      },
    })
  })

  it.each([
    { label: 'empty string', setup: async () => '' },
    { label: 'relative path', setup: async () => 'pulld-github-runs.json' },
    { label: 'missing file', setup: async (root: string) => join(root, 'missing.json') },
    { label: 'directory', setup: async (root: string) => root },
    {
      label: 'symlink',
      setup: async (root: string) => {
        const target = join(root, 'real.json')
        const link = join(root, 'link.json')
        await writeFile(target, JSON.stringify(validSnapshot()))
        await symlink(target, link)
        return link
      },
    },
    {
      label: 'oversized file (>64 KiB)',
      setup: async (root: string) => {
        const path = join(root, 'huge.json')
        await writeFile(path, JSON.stringify({ ...validSnapshot(), padding: 'x'.repeat(65 * 1024) }))
        return path
      },
    },
    {
      label: 'invalid JSON',
      setup: async (root: string) => {
        const path = join(root, 'bad.json')
        await writeFile(path, '{not-json')
        return path
      },
    },
    {
      label: 'wrong schemaVersion',
      setup: async (root: string) => {
        const path = join(root, 'schema.json')
        await writeFile(path, JSON.stringify(validSnapshot(undefined, { schemaVersion: 2 })))
        return path
      },
    },
    {
      label: 'wrong repository',
      setup: async (root: string) => {
        const path = join(root, 'repo.json')
        await writeFile(path, JSON.stringify(validSnapshot(undefined, { repository: 'harlan-zw/other' })))
        return path
      },
    },
    {
      label: 'wrong branch',
      setup: async (root: string) => {
        const path = join(root, 'branch.json')
        await writeFile(path, JSON.stringify(validSnapshot(undefined, { branch: 'feat/x' })))
        return path
      },
    },
    {
      label: 'stale observedAt (>15m)',
      setup: async (root: string) => {
        const path = join(root, 'stale.json')
        await writeFile(path, JSON.stringify(validSnapshot(undefined, { observedAt: new Date(NOW.getTime() - 16 * 60_000).toISOString() })))
        return path
      },
    },
    {
      label: 'future observedAt (>60s)',
      setup: async (root: string) => {
        const path = join(root, 'future.json')
        await writeFile(path, JSON.stringify(validSnapshot(undefined, { observedAt: new Date(NOW.getTime() + 61_000).toISOString() })))
        return path
      },
    },
    {
      label: 'Unavailable workflowRuns section',
      setup: async (root: string) => {
        const path = join(root, 'unavail.json')
        await writeFile(path, JSON.stringify(validSnapshot(undefined, { workflowRuns: { _tag: 'Unavailable', reason: 'API down' } })))
        return path
      },
    },
    {
      label: 'wrong html_url',
      setup: async (root: string) => {
        const path = join(root, 'url.json')
        await writeFile(path, JSON.stringify(validSnapshot([snapshotEntry({ html_url: 'https://evil.example/runs/1' })])))
        return path
      },
    },
    {
      label: 'out-of-order entries',
      setup: async (root: string) => {
        const path = join(root, 'order.json')
        await writeFile(path, JSON.stringify(validSnapshot([
          snapshotEntry({ id: 1, created_at: '2026-12-12T01:00:00Z' }),
          snapshotEntry({ id: 2, created_at: '2026-12-12T02:00:00Z' }),
        ])))
        return path
      },
    },
    {
      label: 'too many entries (>20)',
      setup: async (root: string) => {
        const path = join(root, 'count.json')
        const entries = Array.from({ length: 21 }, (_, idx) => snapshotEntry({ id: 100 - idx, created_at: new Date(NOW.getTime() - idx * 60_000).toISOString() }))
        await writeFile(path, JSON.stringify(validSnapshot(entries)))
        return path
      },
    },
    {
      label: 'duplicate entry IDs',
      setup: async (root: string) => {
        const path = join(root, 'dup.json')
        await writeFile(path, JSON.stringify(validSnapshot([
          snapshotEntry({ id: 55, created_at: '2026-12-12T03:00:00Z' }),
          snapshotEntry({ id: 55, created_at: '2026-12-12T02:00:00Z' }),
        ])))
        return path
      },
    },
    {
      label: 'invalid head_sha',
      setup: async (root: string) => {
        const path = join(root, 'sha.json')
        await writeFile(path, JSON.stringify(validSnapshot([snapshotEntry({ head_sha: 'not-a-sha' })])))
        return path
      },
    },
    {
      label: 'non-main head_branch',
      setup: async (root: string) => {
        const path = join(root, 'entry-branch.json')
        await writeFile(path, JSON.stringify(validSnapshot([snapshotEntry({ head_branch: 'feat/other' })])))
        return path
      },
    },
    {
      label: 'invalid branchHeadSha',
      setup: async (root: string) => {
        const path = join(root, 'bad-branch-sha.json')
        await writeFile(path, JSON.stringify(validSnapshot(undefined, { branchHeadSha: 'not-a-sha' })))
        return path
      },
    },
    {
      label: 'latestByWorkflow with wrong html_url',
      setup: async (root: string) => {
        const path = join(root, 'verdict-url.json')
        await writeFile(path, JSON.stringify(validSnapshot(undefined, {
          latestByWorkflow: {
            _tag: 'Available',
            truncated: false,
            entries: [verdictEntry({ latest: verdictRun({ html_url: 'https://evil.example/actions/runs/48940000001' }) })],
          },
        })))
        return path
      },
    },
    {
      label: 'latestByWorkflow with invalid head_sha',
      setup: async (root: string) => {
        const path = join(root, 'verdict-sha.json')
        await writeFile(path, JSON.stringify(validSnapshot(undefined, {
          latestByWorkflow: {
            _tag: 'Available',
            truncated: false,
            entries: [verdictEntry({ latestNonSkipped: verdictRun({ head_sha: 'short' }) })],
          },
        })))
        return path
      },
    },
    {
      label: 'latestByWorkflow with invalid status',
      setup: async (root: string) => {
        const path = join(root, 'verdict-status.json')
        await writeFile(path, JSON.stringify(validSnapshot(undefined, {
          latestByWorkflow: {
            _tag: 'Available',
            truncated: false,
            entries: [verdictEntry({ latest: verdictRun({ status: 'bogus' }) })],
          },
        })))
        return path
      },
    },
    {
      label: 'latestByWorkflow with invalid conclusion',
      setup: async (root: string) => {
        const path = join(root, 'verdict-conclusion.json')
        await writeFile(path, JSON.stringify(validSnapshot(undefined, {
          latestByWorkflow: {
            _tag: 'Available',
            truncated: false,
            entries: [verdictEntry({ latest: verdictRun({ conclusion: 'bogus' }) })],
          },
        })))
        return path
      },
    },
    {
      label: 'latestByWorkflow with non-positive workflowId',
      setup: async (root: string) => {
        const path = join(root, 'verdict-wf-id.json')
        await writeFile(path, JSON.stringify(validSnapshot(undefined, {
          latestByWorkflow: {
            _tag: 'Available',
            truncated: false,
            entries: [verdictEntry({ workflowId: 0 })],
          },
        })))
        return path
      },
    },
    {
      label: 'latestByWorkflow with duplicate workflowId',
      setup: async (root: string) => {
        const path = join(root, 'verdict-dup-id.json')
        await writeFile(path, JSON.stringify(validSnapshot(undefined, {
          latestByWorkflow: {
            _tag: 'Available',
            truncated: false,
            entries: [
              verdictEntry({ workflowId: 1001, path: '.github/workflows/a.yml' }),
              verdictEntry({ workflowId: 1001, path: '.github/workflows/b.yml' }),
            ],
          },
        })))
        return path
      },
    },
    {
      label: 'latestByWorkflow with too many entries (>100)',
      setup: async (root: string) => {
        const path = join(root, 'verdict-many.json')
        const entries = Array.from({ length: 101 }, (_, idx) => verdictEntry({
          workflowId: idx + 1,
          name: `W${idx}`,
          path: `.github/workflows/w${idx}.yml`,
          latest: null,
          latestNonSkipped: null,
        }))
        await writeFile(path, JSON.stringify(validSnapshot(undefined, {
          latestByWorkflow: { _tag: 'Available', truncated: false, entries },
        })))
        return path
      },
    },
  ])('fails closed without calling gh when snapshot is $label', async ({ setup }) => {
    const root = await setupStagedRepo()
    const snapshotPath = await setup(root)

    const { report } = await runExternalChecks([ciCheck], { required: [ciCheck.id] }, {
      rootDir: root,
      env: { PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(report.results[0]?.result._tag).toBe('Unavailable')
  })

  it('collects git, deploy, report, and database without .git or subprocesses in Pulld stage', async () => {
    const root = await setupStagedRepo()
    const snapshotPath = join(root, 'pulld-github-runs.json')
    await writeFile(snapshotPath, JSON.stringify(validSnapshot()))

    const workerVersionId = 'ver-active-123'
    const healthReport = await runChecks([
      defineCheck({ id: 'skilld.daily-health', run: () => pass() }),
      defineCheck({ id: 'skilld.daily-health-coverage', run: () => pass() }),
    ], {
      now: NOW,
      identity: { site: 'skilld.dev', environment: 'production', deployment: workerVersionId },
    })

    const seenAuthHeaders: Record<string, string | null> = {}
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      if (url === 'https://skilld.dev/api/internal/checkin')
        return Response.json(healthReport)
      if (url === `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/scripts/skilld-dev/deployments`) {
        seenAuthHeaders.deployments = headers.get('authorization')
        return Response.json({
          success: true,
          errors: [],
          result: {
            deployments: [{
              id: 'dep-1',
              created_on: '2026-12-12T02:42:30Z',
              versions: [{ percentage: 100, version_id: workerVersionId }],
              annotations: { 'workers/message': 'deploy main', 'workers/tag': DEPLOY_SHA },
            }],
          },
        })
      }
      if (url === `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/d1/database/${D1_ID}/query`) {
        seenAuthHeaders.d1 = headers.get('authorization')
        const body = JSON.parse(String(init?.body)) as { sql: string }
        return mockD1SqlResponse(body.sql)
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    }))

    const checks = [gitCheck, deployCheck, reportCheck, databaseCheck]
    const { report } = await runExternalChecks(checks, { required: checks.map(c => c.id) }, {
      rootDir: root,
      env: {
        PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath,
        CHECKIN_DEPLOYMENT: workerVersionId,
        NUXT_CHECKIN_TOKEN: 'checkin-secret',
        CLOUDFLARE_API_TOKEN: 'read-token',
        CLOUDFLARE_D1_API_TOKEN: 'd1-token',
        // A non-production CLOUDFLARE_ACCOUNT_ID in the environment must not
        // redirect REST collectors away from the pinned production account.
        CLOUDFLARE_ACCOUNT_ID: '00000000000000000000000000000000',
      },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(report.coverage).toBe('complete')
    expect(report.severity).toBe('pass')
    expect(seenAuthHeaders.deployments).toBe('Bearer read-token')
    expect(seenAuthHeaders.d1).toBe('Bearer d1-token')
    expect(report.results.find(c => c.id === 'skilld.git')?.result).toMatchObject({
      _tag: 'Pass',
      evidence: { branch: 'main', head: HEAD_SHA, productionRef: { ref: 'origin/main', source: 'pulld-snapshot' } },
    })
    expect(report.results.find(c => c.id === 'skilld.deploy')?.result).toMatchObject({
      _tag: 'Pass',
      evidence: { latest: { id: 'dep-1', versionId: workerVersionId, approxDeployedSha: DEPLOY_SHA } },
    })
    expect(report.results.find(c => c.id === 'skilld.report')?.result).toMatchObject({ _tag: 'Pass' })
    expect(report.results.find(c => c.id === 'skilld.database')?.result).toMatchObject({
      _tag: 'Pass',
      evidence: { migrations: { localHead: '0002_latest.sql', prodHead: '0002_latest.sql', uncommitted: [] } },
    })
  })

  it('falls back from unauthorized CLOUDFLARE_D1_API_TOKEN to CLOUDFLARE_API_TOKEN and caches the working token', async () => {
    const root = await setupStagedRepo()
    const snapshotPath = join(root, 'pulld-github-runs.json')
    await writeFile(snapshotPath, JSON.stringify(validSnapshot()))

    const authAttempts: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (!url.endsWith(`/d1/database/${D1_ID}/query`))
        throw new Error(`Unexpected fetch URL: ${url}`)
      const auth = new Headers(init?.headers).get('authorization') ?? ''
      authAttempts.push(auth)
      if (auth === 'Bearer d1-token-no-query')
        return Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, { status: 403 })
      const body = JSON.parse(String(init?.body)) as { sql: string }
      return mockD1SqlResponse(body.sql)
    }))

    const { report } = await runExternalChecks([databaseCheck], { required: [databaseCheck.id] }, {
      rootDir: root,
      env: {
        PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath,
        CLOUDFLARE_D1_API_TOKEN: 'd1-token-no-query',
        CLOUDFLARE_API_TOKEN: 'read-token-with-d1',
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
      },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(report.results[0]?.result._tag).toBe('Pass')
    expect(authAttempts.filter(a => a === 'Bearer d1-token-no-query')).toHaveLength(1)
    expect(authAttempts.filter(a => a === 'Bearer read-token-with-d1').length).toBeGreaterThan(1)
  })

  it('archives Cloudflare D1 REST API error details when D1 query is unauthorized', async () => {
    const root = await setupStagedRepo()
    const snapshotPath = join(root, 'pulld-github-runs.json')
    await writeFile(snapshotPath, JSON.stringify(validSnapshot()))

    vi.stubGlobal('fetch', vi.fn(async () =>
      Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, { status: 403 }),
    ))

    const { report } = await runExternalChecks([databaseCheck], { required: [databaseCheck.id] }, {
      rootDir: root,
      env: {
        PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath,
        CLOUDFLARE_API_TOKEN: 'bad-token',
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
      },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(report.results[0]?.result).toEqual({
      _tag: 'Unavailable',
      reason: 'Cloudflare D1 returned HTTP 403: Authentication error',
    })
  })

  it('leaves approxDeployedSha null in staged checkout when the Worker version has no SHA tag', async () => {
    const root = await setupStagedRepo()
    const snapshotPath = join(root, 'pulld-github-runs.json')
    await writeFile(snapshotPath, JSON.stringify(validSnapshot()))

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      if (String(input) !== `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/scripts/skilld-dev/deployments`)
        throw new Error(`Unexpected fetch URL: ${String(input)}`)
      return Response.json({
        success: true,
        errors: [],
        result: {
          deployments: [{
            id: 'dep-2',
            created_on: '2026-12-12T02:42:30Z',
            versions: [{ percentage: 100, version_id: 'ver-untagged' }],
            annotations: {},
          }],
        },
      })
    }))

    const { report } = await runExternalChecks([deployCheck], { required: [deployCheck.id] }, {
      rootDir: root,
      env: { PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath, CLOUDFLARE_API_TOKEN: 'read-token' },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(report.results[0]?.result).toMatchObject({
      _tag: 'Pass',
      evidence: { latest: { id: 'dep-2', versionId: 'ver-untagged', approxDeployedSha: null } },
    })
  })

  it('uses CHECKIN_DEPLOYMENT directly in skilld.report without invoking collectDeploy', async () => {
    const root = await setupStagedRepo()
    const workerVersionId = 'ver-env-direct'
    const healthReport = await runChecks([
      defineCheck({ id: 'skilld.daily-health', run: () => pass() }),
      defineCheck({ id: 'skilld.daily-health-coverage', run: () => pass() }),
    ], {
      now: NOW,
      identity: { site: 'skilld.dev', environment: 'production', deployment: workerVersionId },
    })

    const fetchMock = vi.fn(async (input: string | URL) => {
      if (String(input) === 'https://skilld.dev/api/internal/checkin')
        return Response.json(healthReport)
      throw new Error(`Unexpected fetch URL: ${String(input)}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const { report } = await runExternalChecks([reportCheck], { required: [reportCheck.id] }, {
      rootDir: root,
      env: { CHECKIN_DEPLOYMENT: workerVersionId, NUXT_CHECKIN_TOKEN: 'checkin-secret' },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(report.results[0]?.result._tag).toBe('Pass')
  })

  it('prefers validated branchHeadSha in skilld.git even when workflowRuns is empty or behind', async () => {
    const root = await setupStagedRepo()
    const newerSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const snapshotWithRunsPath = join(root, 'with-branch-sha.json')
    await writeFile(snapshotWithRunsPath, JSON.stringify(validSnapshot(undefined, { branchHeadSha: newerSha })))

    const { report: reportWithRuns } = await runExternalChecks([gitCheck], { required: [gitCheck.id] }, {
      rootDir: root,
      env: { PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotWithRunsPath },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(reportWithRuns.results[0]?.result).toMatchObject({
      _tag: 'Pass',
      evidence: { branch: 'main', head: newerSha, productionRef: { ref: 'origin/main', source: 'pulld-snapshot', headSha: newerSha } },
    })

    const emptyRunsPath = join(root, 'empty-with-branch-sha.json')
    await writeFile(emptyRunsPath, JSON.stringify(validSnapshot([], { branchHeadSha: newerSha })))

    const { report: reportEmptyRuns } = await runExternalChecks([gitCheck], { required: [gitCheck.id] }, {
      rootDir: root,
      env: { PULLD_GITHUB_RUNS_SNAPSHOT_PATH: emptyRunsPath },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(reportEmptyRuns.results[0]?.result).toMatchObject({
      _tag: 'Pass',
      evidence: { branch: 'main', head: newerSha, productionRef: { ref: 'origin/main', source: 'pulld-snapshot', headSha: newerSha } },
    })
  })

  it('fails skilld.git closed when a staged Pulld snapshot contains zero runs', async () => {
    const root = await setupStagedRepo()
    const snapshotPath = join(root, 'empty.json')
    await writeFile(snapshotPath, JSON.stringify(validSnapshot([])))

    const { report } = await runExternalChecks([gitCheck], { required: [gitCheck.id] }, {
      rootDir: root,
      env: { PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath },
      clock: () => NOW,
    })

    expect(boundary.command).not.toHaveBeenCalled()
    expect(report.results[0]?.result._tag).toBe('Unavailable')
  })

  it('still requires git fetch when .git exists even if PULLD_GITHUB_RUNS_SNAPSHOT_PATH is set', async () => {
    const root = await setupStagedRepo()
    await mkdir(join(root, '.git'))
    const snapshotPath = join(root, 'pulld-github-runs.json')
    await writeFile(snapshotPath, JSON.stringify(validSnapshot()))
    boundary.command.mockResolvedValue({ _tag: 'Err', reason: 'git auth failed' })

    const { report } = await runExternalChecks([gitCheck], { required: [gitCheck.id] }, {
      rootDir: root,
      env: { PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath },
      clock: () => NOW,
    })

    expect(boundary.command).toHaveBeenCalledWith(expect.anything(), 'git', ['fetch', 'origin', 'main'], expect.anything())
    expect(report.results[0]?.result._tag).toBe('Unavailable')
  })
})
