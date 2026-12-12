import { describe, expect, it } from 'vitest'
import {
  approximateDeployedSha,
  buildCopyQuery,
  buildCopyTotalsQuery,
  buildWorkersQuery,
  collectWorkflowRuns,
  deriveBaselineFlag,
  isMainSnapshotRequiredWorkflow,
  parseAnalyticsEngineResponse,
  parseD1Response,
  parseDeploymentsResponse,
  parseWorkersResponse,
  parseWorkflowName,
  parseWorkflowScope,
  readMigrationState,
  refreshProductionRef,
  resolveSnapshotDeployedSha,
  runListArgs,
  summarizeCopies,
  summarizeWorkflowRuns,
  workersWindow,
} from '../../checks/_helpers/observability.mjs'

function run(
  workflowName: string,
  status: 'completed' | 'in_progress',
  conclusion: '' | 'failure' | 'success' | 'skipped' | 'cancelled',
  databaseId: number,
) {
  return {
    workflowName,
    status,
    conclusion,
    databaseId,
    displayTitle: 'chore: bump',
    headSha: 'abc123',
    createdAt: `2026-07-27T02:${databaseId}:00Z`,
    updatedAt: `2026-07-27T02:${databaseId}:30Z`,
    url: `https://example.com/runs/${databaseId}`,
  }
}

describe('daily check-in observability', () => {
  const production = { _tag: 'production' as const, ref: 'origin/main' }

  it('reads deployed state from production instead of the current feature branch', () => {
    const runGit = (args: string[]) => {
      if (args[0] === 'rev-list')
        return args.at(-1) === 'origin/main' ? 'deployed-sha' : 'feature-sha'
      if (args[0] === 'ls-tree' && args[2] === 'origin/main')
        return 'migrations/0111_github_app_delivery.sql\nmigrations/0112_private_artifact_keys.sql'
      if (args[0] === 'ls-tree' && args[2] === 'HEAD')
        return 'migrations/0108_weekly_email.sql\nmigrations/0109_weekly_click_events.sql'
      throw new Error(`unexpected git command: ${args.join(' ')}`)
    }

    expect(approximateDeployedSha(runGit, production, '2026-08-20T17:32:48Z')).toBe('deployed-sha')
    expect(approximateDeployedSha(runGit, production, null)).toBe(null)
    expect(readMigrationState(runGit, production, [
      '0108_weekly_email.sql',
      '0109_weekly_click_events.sql',
    ])).toEqual({
      localHead: '0112_private_artifact_keys.sql',
      uncommitted: [],
    })
  })

  it('keeps worktree-only migrations visible as uncommitted', () => {
    const runGit = (args: string[]) => {
      if (args[0] === 'ls-tree' && args[2] === 'origin/main')
        return 'migrations/0112_private_artifact_keys.sql'
      if (args[0] === 'ls-tree' && args[2] === 'HEAD')
        return 'migrations/0112_private_artifact_keys.sql'
      throw new Error(`unexpected git command: ${args.join(' ')}`)
    }

    expect(readMigrationState(runGit, production, [
      '0112_private_artifact_keys.sql',
      '0113_scratch.sql',
    ])).toEqual({
      localHead: '0112_private_artifact_keys.sql',
      uncommitted: ['0113_scratch.sql'],
    })
  })

  it('returns the production token only after origin/main is fetched', () => {
    const commands: string[] = []
    const runGit = (args: string[]) => {
      commands.push(args.join(' '))
      return ''
    }

    expect(refreshProductionRef(runGit)).toEqual(production)
    expect(commands).toEqual(['fetch origin main'])
  })

  // A silently failed fetch left origin/main stale on 2026-09-03, and both the
  // migration comparison and the deploy SHA read it. Refusing to hand out the
  // token is the point: the caller scopes the throw into a probe error.
  it('throws when the production ref cannot be refreshed instead of handing out the stale one', () => {
    const runGit = (args: string[]) => {
      if (args[0] === 'fetch')
        throw new Error('fatal: Authentication failed for https://github.com/')
      throw new Error(`unexpected git command: ${args.join(' ')}`)
    }

    expect(() => refreshProductionRef(runGit)).toThrow('Authentication failed')
  })

  it('scopes Worker analytics at the API boundary', () => {
    expect(buildWorkersQuery(
      '2026-08-20T02:28:50.987Z',
      '2026-08-21T02:53:53.726Z',
    )).toContain('filter: {scriptName: "skilld-dev"')
  })

  // On 2026-11-18 a run asked for the 38 days since its baseline. Cloudflare
  // refuses a range wider than 32 days, so the check read nothing and said
  // only "Cloudflare GraphQL returned HTTP 200."
  it('reads the newest 32 days of a longer Worker analytics window', () => {
    expect(workersWindow('2026-10-11T00:30:48.064Z', '2026-11-18T03:54:12.024Z')).toEqual({
      _tag: 'clamped',
      since: '2026-10-17T03:54:12.024Z',
      until: '2026-11-18T03:54:12.024Z',
      requestedSince: '2026-10-11T00:30:48.064Z',
    })
  })

  it('reads a Worker analytics window of exactly 32 days whole', () => {
    expect(workersWindow('2026-10-17T03:54:12.024Z', '2026-11-18T03:54:12.024Z')).toEqual({
      _tag: 'whole',
      since: '2026-10-17T03:54:12.024Z',
      until: '2026-11-18T03:54:12.024Z',
    })
  })

  it('names the GraphQL error that a 200 response carries', () => {
    expect(parseWorkersResponse(200, JSON.stringify({ errors: [{ message: 'cannot request a time range wider than 4w4d' }] })))
      .toEqual({ _tag: 'Err', reason: 'Cloudflare GraphQL returned HTTP 200: cannot request a time range wider than 4w4d' })
  })

  it('fails a response whose errors carry no message', () => {
    expect(parseWorkersResponse(200, JSON.stringify({ errors: [{}], data: null })))
      .toEqual({ _tag: 'Err', reason: 'Cloudflare GraphQL returned HTTP 200.' })
  })

  it('keeps the status of a response that is not JSON', () => {
    expect(parseWorkersResponse(502, '<html>Bad gateway</html>'))
      .toEqual({ _tag: 'Err', reason: 'Cloudflare GraphQL returned HTTP 502.' })
  })

  it('bounds the length of a failure reason', () => {
    const result = parseWorkersResponse(200, JSON.stringify({ errors: [{ message: 'x'.repeat(5_000) }] }))
    expect(result._tag === 'Err' && result.reason.length).toBeLessThanOrEqual(400)
  })

  it('returns the Worker rows of a successful response', () => {
    const rows = [{ dimensions: { scriptName: 'skilld-dev', status: 'success' }, sum: { requests: 3 } }]
    expect(parseWorkersResponse(200, JSON.stringify({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: rows }] } } })))
      .toEqual({ _tag: 'Ok', rows })
  })

  // GraphQL sends `errors: null` beside data when a query succeeds.
  it('returns the Worker rows of a response whose errors are null', () => {
    const rows = [{ dimensions: { scriptName: 'skilld-dev', status: 'success' }, sum: { requests: 3 } }]
    expect(parseWorkersResponse(200, JSON.stringify({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: rows }] } }, errors: null })))
      .toEqual({ _tag: 'Ok', rows })
  })

  it('names the Analytics Engine message of a failed query', () => {
    expect(parseAnalyticsEngineResponse(422, 'unknown column: blob9'))
      .toEqual({ _tag: 'Err', reason: 'Analytics Engine returned HTTP 422: unknown column: blob9' })
  })

  it('names the API error message of a rejected Analytics Engine request', () => {
    const body = JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }], messages: [], result: null })
    expect(parseAnalyticsEngineResponse(401, body))
      .toEqual({ _tag: 'Err', reason: 'Analytics Engine returned HTTP 401: Authentication error' })
  })

  it('keeps only the status of an Analytics Engine error page', () => {
    expect(parseAnalyticsEngineResponse(502, '<!DOCTYPE html><html><body>Bad gateway</body></html>'))
      .toEqual({ _tag: 'Err', reason: 'Analytics Engine returned HTTP 502.' })
  })

  it('returns the Analytics Engine rows of a successful query', () => {
    expect(parseAnalyticsEngineResponse(200, JSON.stringify({ data: [{ copies: 2 }] })))
      .toEqual({ _tag: 'Ok', rows: [{ copies: 2 }] })
  })

  it('parses Cloudflare D1 REST responses and surfaces API failures', () => {
    expect(parseD1Response(200, JSON.stringify({ success: true, errors: [], result: [{ success: true, results: [{ skills: 10 }] }] })))
      .toEqual({ _tag: 'Ok', rows: [{ skills: 10 }] })
    expect(parseD1Response(403, JSON.stringify({ success: false, errors: [{ message: 'Authentication error' }] })))
      .toEqual({ _tag: 'Err', reason: 'Cloudflare D1 returned HTTP 403: Authentication error' })
    expect(parseD1Response(200, JSON.stringify({ success: true, errors: [], result: [{ success: false }] })))
      .toEqual({ _tag: 'Err', reason: 'Cloudflare D1 query did not succeed.' })
  })

  it('parses Cloudflare Workers deployments REST responses and surfaces API failures', () => {
    const deployments = [{ id: 'dep-1', created_on: '2026-12-12T00:00:00Z' }]
    expect(parseDeploymentsResponse(200, JSON.stringify({ success: true, errors: [], result: { deployments } })))
      .toEqual({ _tag: 'Ok', deployments })
    expect(parseDeploymentsResponse(401, JSON.stringify({ success: false, errors: [{ message: 'Invalid token' }] })))
      .toEqual({ _tag: 'Err', reason: 'Cloudflare Workers deployments returned HTTP 401: Invalid token' })
  })

  it.each([
    ['on:\n  push:\n    branches: [main]', true],
    ['on:\n  push:\n    branches: [main]\n    paths-ignore: [docs/**]', true],
    ['on:\n  workflow_run:\n    workflows: [Deploy to Cloudflare]', true],
    ['on:\n  push:\n    branches: [main]\n    paths: [workers/skill-harness/**]', false],
    ['on:\n  schedule:\n    - cron: "0 9 * * 1"\n  workflow_dispatch:', false],
    ['on:\n  pull_request:\n  issues:', false],
  ])('classifies snapshot workflow requirement for %s as %s', (source, required) => {
    expect(isMainSnapshotRequiredWorkflow(source)).toBe(required)
  })

  it('resolves deployed SHA from the newest successful deploy run at or before deployment time', () => {
    const runs = [
      { workflowName: 'Test', status: 'completed', conclusion: 'success', headSha: 'newer'.padEnd(40, '0'), createdAt: '2026-12-12T03:00:00Z' },
      { workflowName: 'Deploy to Cloudflare', status: 'completed', conclusion: 'success', headSha: 'deploy'.padEnd(40, '1'), createdAt: '2026-12-12T02:40:00Z' },
      { workflowName: 'Test', status: 'completed', conclusion: 'success', headSha: 'older'.padEnd(40, '2'), createdAt: '2026-12-12T02:00:00Z' },
    ]
    expect(resolveSnapshotDeployedSha(runs, '2026-12-12T02:42:00Z')).toBe('deploy'.padEnd(40, '1'))
    expect(resolveSnapshotDeployedSha(runs, '2026-12-12T02:10:00Z')).toBe('older'.padEnd(40, '2'))
    expect(resolveSnapshotDeployedSha(runs, '2026-12-12T01:00:00Z')).toBe(null)
  })

  // The exact shape from issue #195: the routine ran on 2026-09-09 and not
  // again until the 21:40Z slot six days later, so every "overnight" rate in
  // the archive covered six days while reading as an ordinary window.
  it('flags a six-day skip as a stale baseline and reports the gap hours', () => {
    expect(deriveBaselineFlag(
      '2026-09-09T21:40:00.000Z',
      '2026-09-15T21:40:00.000Z',
    )).toEqual({ _tag: 'stale', gapHours: 144 })
  })

  it('reads the daily cadence and its jitter as fresh, and a skipped slot as stale', () => {
    expect(deriveBaselineFlag(
      '2026-09-09T21:40:00.000Z',
      '2026-09-10T21:40:00.000Z',
    )).toEqual({ _tag: 'fresh', gapHours: 24 })
    expect(deriveBaselineFlag(
      '2026-09-09T21:40:00.000Z',
      '2026-09-11T09:40:00.000Z',
    )).toEqual({ _tag: 'fresh', gapHours: 36 })
    expect(deriveBaselineFlag(
      '2026-09-09T21:40:00.000Z',
      '2026-09-11T09:46:00.000Z',
    )).toEqual({ _tag: 'stale', gapHours: 36.1 })
  })

  it('reports a corrupted or future baseline as invalid instead of a confident wrong gap', () => {
    expect(deriveBaselineFlag('garbage', '2026-09-10T21:40:00.000Z')).toEqual({ _tag: 'invalid' })
    expect(deriveBaselineFlag(
      '2026-09-11T00:00:00.000Z',
      '2026-09-10T00:00:00.000Z',
    )).toEqual({ _tag: 'invalid' })
  })

  // test.yml runs on every pull_request, so on 2026-09-10 four PR branch
  // failures were archived as a broken main gate while main's own Test run on
  // the deployed SHA passed. Production reads must remain scoped to main, including corroborating feeds.
  it('scopes production reads to main so PR failures cannot replace production verdicts', () => {
    expect(runListArgs('Test', 10)).toEqual(expect.arrayContaining(['--workflow', 'Test', '--branch', 'main']))
    expect(runListArgs('Test', 100)).toEqual(expect.arrayContaining(['--limit', '100']))
    expect(runListArgs(null, 20)).toEqual(expect.arrayContaining(['--branch', 'main']))
    expect(runListArgs(null, 20)).not.toContain('--workflow')
  })

  it.each([
    ['on: pull_request', 'all'],
    ['on: [pull_request, issues]', 'all'],
    ['on:\n  issue_comment:\n    types: [created]\n  pull_request_review_comment:', 'all'],
    ['on: [push, pull_request]', 'main'],
    ['on: [workflow_dispatch, pull_request]', 'main'],
    ['on:\n  schedule:\n    - cron: "0 9 * * 1"', 'main'],
    ['on: workflow_run', 'main'],
    ['name: Test', 'main'],
  ])('selects %s workflow scope as %s', (source, scope) => {
    expect(parseWorkflowScope(source)).toBe(scope)
  })

  it('reads event workflow pages and corroborating feeds across branches', () => {
    expect(runListArgs('Pulld', 10, 'all')).not.toContain('--branch')
    expect(runListArgs('Pulld', 100, 'all')).toEqual(expect.arrayContaining(['--workflow', 'Pulld', '--limit', '100']))
    expect(runListArgs(null, 20, 'all')).not.toContain('--branch')
  })

  it('surfaces every required workflow and preserves a failure behind an in-progress run', () => {
    expect(summarizeWorkflowRuns([
      run('Deploy to Cloudflare', 'in_progress', '', 4),
      run('Test', 'in_progress', '', 3),
      run('Deploy to Cloudflare', 'completed', 'success', 2),
      run('Test', 'completed', 'failure', 1),
    ], ['Test', 'Deploy to Cloudflare'])).toEqual([
      {
        name: 'Test',
        latestRun: run('Test', 'in_progress', '', 3),
        latestCompletedRun: run('Test', 'completed', 'failure', 1),
        state: {
          _tag: 'pending',
          consecutiveFailures: 1,
          previousConclusion: 'failure',
        },
      },
      {
        name: 'Deploy to Cloudflare',
        latestRun: run('Deploy to Cloudflare', 'in_progress', '', 4),
        latestCompletedRun: run('Deploy to Cloudflare', 'completed', 'success', 2),
        state: {
          _tag: 'pending',
          consecutiveFailures: 0,
          previousConclusion: 'success',
        },
      },
    ])
  })

  it('uses explicit states for passing, failing, and missing workflows', () => {
    const rows = [
      run('Test', 'completed', 'failure', 4),
      run('Test', 'completed', 'failure', 3),
      run('Deploy to Cloudflare', 'completed', 'success', 2),
    ]

    expect(summarizeWorkflowRuns(rows, ['Test', 'Deploy to Cloudflare', 'Security']))
      .toMatchObject([
        { name: 'Test', state: { _tag: 'failure', consecutiveFailures: 2 } },
        { name: 'Deploy to Cloudflare', state: { _tag: 'success' } },
        { name: 'Security', state: { _tag: 'missing' } },
      ])
  })

  it('reads through a skipped run to the verdict the workflow last reached', () => {
    const rows = [
      run('Deploy to Cloudflare', 'completed', 'skipped', 3),
      run('Deploy to Cloudflare', 'completed', 'success', 2),
    ]

    expect(summarizeWorkflowRuns(rows, ['Deploy to Cloudflare'])).toMatchObject([
      {
        name: 'Deploy to Cloudflare',
        latestCompletedRun: run('Deploy to Cloudflare', 'completed', 'success', 2),
        state: { _tag: 'success' },
      },
    ])
  })

  it('reports a workflow that only ever skipped as missing, not as broken', () => {
    expect(summarizeWorkflowRuns([
      run('Deploy to Cloudflare', 'completed', 'skipped', 1),
    ], ['Deploy to Cloudflare'])).toMatchObject([
      { name: 'Deploy to Cloudflare', state: { _tag: 'missing' } },
    ])
  })

  // The real shape from 2026-09-21: cancelled concurrency queue-mates sat in
  // front of the run that deployed a1b4db6, so the gate archived failure/2 on
  // a healthy deploy. A cancelled run never rendered a verdict.
  it('reads through cancelled queue-mates to the deploy that actually shipped', () => {
    const rows = [
      run('Deploy to Cloudflare', 'completed', 'cancelled', 3),
      run('Deploy to Cloudflare', 'completed', 'cancelled', 2),
      run('Deploy to Cloudflare', 'completed', 'success', 1),
    ]

    expect(summarizeWorkflowRuns(rows, ['Deploy to Cloudflare'])).toMatchObject([
      {
        name: 'Deploy to Cloudflare',
        latestCompletedRun: run('Deploy to Cloudflare', 'completed', 'success', 1),
        state: { _tag: 'success' },
      },
    ])
  })

  it('reports a history of only cancelled runs as missing, not as a broken gate', () => {
    expect(summarizeWorkflowRuns([
      run('Deploy to Cloudflare', 'completed', 'cancelled', 2),
      run('Deploy to Cloudflare', 'completed', 'cancelled', 1),
    ], ['Deploy to Cloudflare'])).toMatchObject([
      { name: 'Deploy to Cloudflare', state: { _tag: 'missing' } },
    ])
  })

  // The real shape from 2026-09-01: eleven skipped guard runs sat in front of the
  // deploy that actually shipped, so a ten-run sample never reached a verdict and
  // a healthy deploy was archived as `missing`.
  it('samples deeper when a page of skipped guard runs hides the last verdict', async () => {
    const history = [
      ...Array.from({ length: 11 }, (_, index) => run('Deploy to Cloudflare', 'completed', 'skipped', 30 - index)),
      run('Deploy to Cloudflare', 'completed', 'success', 19),
      run('Deploy to Cloudflare', 'completed', 'success', 18),
    ]
    const requestedLimits: number[] = []
    const listRuns = (name: string, limit: number) => {
      requestedLimits.push(limit)
      return history.filter(row => row.workflowName === name).slice(0, limit)
    }

    // The gap itself: the ten-run page the collector used to take reaches no
    // verdict, so a shipped deploy was reported as an observability gap.
    expect(summarizeWorkflowRuns(history.slice(0, 10), ['Deploy to Cloudflare']))
      .toMatchObject([{ name: 'Deploy to Cloudflare', state: { _tag: 'missing' } }])

    const rows = await collectWorkflowRuns(listRuns, ['Deploy to Cloudflare'])

    expect(requestedLimits).toEqual([10, 100])
    expect(summarizeWorkflowRuns(rows, ['Deploy to Cloudflare'])).toMatchObject([
      {
        name: 'Deploy to Cloudflare',
        latestRun: run('Deploy to Cloudflare', 'completed', 'skipped', 30),
        latestCompletedRun: run('Deploy to Cloudflare', 'completed', 'success', 19),
        state: { _tag: 'success' },
      },
    ])
  })

  it('stops at one deeper sample so a workflow with no verdict in history stays missing', async () => {
    const history = Array.from({ length: 120 }, (_, index) => run('Security', 'completed', 'skipped', 99 - (index % 80)))
    const requestedLimits: number[] = []
    const listRuns = (name: string, limit: number) => {
      requestedLimits.push(limit)
      return history.filter(row => row.workflowName === name).slice(0, limit)
    }

    const rows = await collectWorkflowRuns(listRuns, ['Security'])

    expect(requestedLimits).toEqual([10, 100])
    expect(summarizeWorkflowRuns(rows, ['Security'])).toMatchObject([
      { name: 'Security', state: { _tag: 'missing' } },
    ])
  })

  it('does not pay for a deeper sample when the head page is the whole history', async () => {
    const requestedLimits: number[] = []
    const listRuns = (_name: string, limit: number) => {
      requestedLimits.push(limit)
      return [run('Test', 'completed', 'skipped', 11)]
    }

    expect(await collectWorkflowRuns(listRuns, ['Test'])).toHaveLength(1)
    expect(requestedLimits).toEqual([10])
  })
})

describe('workflow gate coverage', () => {
  it('reads the declared name so a new workflow joins the gate automatically', () => {
    expect(parseWorkflowName('name: Embedding parity alarm\n\non:\n  schedule:\n    - cron: \'35 20 * * *\'\n'))
      .toBe('Embedding parity alarm')
  })

  it('accepts a quoted name and ignores names nested under other keys', () => {
    expect(parseWorkflowName('name: "Deploy to Cloudflare"\njobs:\n  audit:\n    name: inner\n')).toBe('Deploy to Cloudflare')
  })

  it('returns null when a definition declares no name', () => {
    expect(parseWorkflowName('on:\n  push:\n')).toBe(null)
  })
})

describe('command copy analytics', () => {
  it('reads the window with Analytics Engine timestamps and sampling restored', () => {
    const sql = buildCopyQuery('2026-09-21T00:00:00.000Z', '2026-09-22T00:00:00.000Z')

    expect(sql).toContain('FROM skilld_web_v1')
    expect(sql).toContain(`timestamp >= toDateTime('2026-09-21 00:00:00')`)
    expect(sql).toContain(`timestamp < toDateTime('2026-09-22 00:00:00')`)
    expect(sql).toContain('sum(_sample_interval * double1)')
    expect(sql).not.toContain('T00:00:00.000Z')
  })

  it('refuses a window boundary that is not a date', () => {
    expect(() => buildCopyQuery('yesterday', '2026-09-22T00:00:00.000Z')).toThrow(/not a date/)
    expect(() => buildCopyTotalsQuery('2026-09-21T00:00:00.000Z', 'yesterday')).toThrow(/not a date/)
  })

  it('keeps the ranked page capped and the totals rollup untruncated', () => {
    const top = buildCopyQuery('2026-09-21T00:00:00.000Z', '2026-09-22T00:00:00.000Z')
    const totals = buildCopyTotalsQuery('2026-09-21T00:00:00.000Z', '2026-09-22T00:00:00.000Z')

    expect(top).toContain('GROUP BY mode, kind, slug')
    expect(top).toContain('LIMIT 50')
    expect(totals).toContain('GROUP BY mode')
    expect(totals).toContain('sum(_sample_interval * double1)')
    expect(totals).not.toContain('LIMIT')
  })

  it('splits run copies from install copies and ranks the Skills', () => {
    expect(summarizeCopies(
      [{ mode: 'run', copies: '15' }, { mode: 'install', copies: 30 }],
      [
        { mode: 'run', kind: 'skill', slug: 'antfu/vite', copies: '12' },
        { mode: 'install', kind: 'repo', slug: 'obra/superpowers', copies: 30 },
        { mode: 'run', kind: 'skill', slug: 'harlan-zw/seo', copies: 3 },
      ],
    )).toMatchObject({
      total: 45,
      run: 15,
      install: 30,
      top: [
        { slug: 'obra/superpowers', copies: 30 },
        { slug: 'antfu/vite', copies: 12 },
        { slug: 'harlan-zw/seo', copies: 3 },
      ],
    })
  })

  // Totals come from the untruncated rollup, so they never inherit the ranked
  // page's 50-row cap.
  it('sums the full window when 60 grouped rows feed the totals', () => {
    const grouped = Array.from({ length: 60 }, (_, index) => ({
      mode: index % 2 ? 'install' : 'run',
      kind: 'skill',
      slug: `owner/skill-${index}`,
      copies: 1,
    }))
    expect(summarizeCopies(grouped, grouped.slice(0, 50)))
      .toMatchObject({ total: 60, run: 30, install: 30 })
  })

  it('counts a grammar it does not know in the total only', () => {
    expect(summarizeCopies([{ mode: 'once', copies: 4 }], [{ mode: 'once', kind: 'skill', slug: 'antfu/vite', copies: 4 }]))
      .toMatchObject({ total: 4, run: 0, install: 0 })
  })
})
