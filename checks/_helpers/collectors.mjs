import { existsSync, readFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { readBoundedResponseText, runCheckCommand } from '@harlan-zw/nuxt-checkin/external'
import { REGISTRY_JOB_DECISION_SQL } from '../../shared/server/registry-job-decisions.ts'
import { readCheckinGitHubSnapshot } from './github-snapshot.ts'
import { ANALYTICS_ACCOUNT_TAG, buildCopyQuery, buildCopyTotalsQuery, buildWorkersQuery, collectWorkflowRuns, parseAnalyticsEngineResponse, parseD1Response, parseDeploymentsResponse, parseWorkersResponse, parseWorkflowName, parseWorkflowScope, runListArgs, summarizeCopies, summarizeWorkflowRuns, workersWindow } from './observability.mjs'
import { buildSignupQuery, summarizeSignupEvents } from './signup-analytics.ts'

const resources = Object.fromEntries(['github-auth', 'github-snapshot', 'production-ref', 'git', 'deploy', 'ci', 'd1', 'workers', 'analytics'].map(key => [key, {}]))

function collect(context, key, load) {
  return context.collect(resources[key], `skilld.${key}`, async signal => ({ value: await load({ ...context, signal }) }))
}

async function run(context, command, args) {
  const baseEnv = { ...context.env, NO_COLOR: '1' }
  const env = command === 'git' || command === 'gh'
    ? await collect(context, 'github-auth', async (context) => {
        if (!(baseEnv.GITHUB_TOKEN || baseEnv.GH_TOKEN))
          return baseEnv
        const probe = await runCheckCommand({ ...context, env: baseEnv }, 'gh', ['api', 'user'])
        if (probe._tag === 'Ok')
          return baseEnv
        // A stale environment token overrides a valid keyring login.
        const { GITHUB_TOKEN: _token, GH_TOKEN: _altToken, ...keyringEnv } = baseEnv
        return keyringEnv
      })
    : baseEnv
  const result = await runCheckCommand({ ...context, env }, command, args, { maxBytes: 20 * 1024 * 1024 })
  if (result._tag === 'Err') {
    // The shared CLI's Err carries no stderr, so name the failing command:
    // the archive then says which probe broke, not just that a command did.
    throw new Error(`${basename(command)} ${args[0] ?? ''} failed: ${result.reason}`.trim())
  }
  return result.stdout.trim()
}
async function commandJson(context, command, args) {
  return JSON.parse(await run(context, command, args))
}

// Production identities, as `wrangler.jsonc` names them.
const PRODUCTION_WORKER = 'skilld-dev'
const PRODUCTION_D1_DATABASE_ID = 'a5e53f35-f5e5-4987-8c67-c0175addc7cc'

/**
 * Read Cloudflare through the `cf` CLI, pinned to the production account.
 *
 * `cf` loads `.env` from its working directory, and this checkout's `.env`
 * carries a deploy-time CLOUDFLARE_API_TOKEN. On 2026-11-24 a stale one there
 * shadowed a valid `cf` login and blinded five checks, so `cf` runs from the
 * home directory. A check-in token still reaches it through the environment.
 *
 * The binary is the checkout's own pinned `cf`, as wrangler was. The scheduled
 * Agent sandbox mounts the workspace but not the operator's global pnpm bin,
 * where a global `cf` lives behind a symlink.
 */
function cloudflare(context, args) {
  const binary = join(context.rootDir, 'node_modules/.bin/cf')
  return run({ ...context, rootDir: context.env.HOME || homedir(), env: { ...context.env, CLOUDFLARE_ACCOUNT_ID: ANALYTICS_ACCOUNT_TAG } }, binary, args)
}
function collectGitHubSnapshot(context) {
  return collect(context, 'github-snapshot', async context => readCheckinGitHubSnapshot(context.now, context.env))
}

function isStagedPulldCheckout(context) {
  return context.env.PULLD_GITHUB_RUNS_SNAPSHOT_PATH !== undefined && !existsSync(join(context.rootDir, '.git'))
}

function uniqueTokens(values) {
  return values
    .map(value => typeof value === 'string' ? value.trim() : '')
    .filter((value, index, all) => value.length > 0 && all.indexOf(value) === index)
}

async function listWorkerDeployments(context) {
  const token = uniqueTokens([context.env.CLOUDFLARE_API_TOKEN, context.env.CF_API_TOKEN])[0]
  if (!token)
    return JSON.parse(await cloudflare(context, ['workers', 'deployments', 'list', '--worker', PRODUCTION_WORKER])).deployments
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ANALYTICS_ACCOUNT_TAG}/workers/scripts/${PRODUCTION_WORKER}/deployments`, {
    method: 'GET',
    redirect: 'error',
    signal: context.signal,
    headers: { Authorization: `Bearer ${token}` },
  })
  const parsed = parseDeploymentsResponse(response.status, await readBoundedResponseText(response, 2_097_152))
  if (parsed._tag === 'Err')
    throw new Error(parsed.reason)
  return parsed.deployments
}

export function collectProduction(context) {
  return collect(context, 'production-ref', async (context) => {
    await run(context, 'git', ['fetch', 'origin', 'main'])
    return { ref: 'origin/main' }
  })
}
export function collectGit(context) {
  return collect(context, 'git', async (context) => {
    if (isStagedPulldCheckout(context)) {
      const snapshot = await collectGitHubSnapshot(context)
      if (snapshot._tag !== 'Available')
        throw new Error(snapshot._tag === 'Unavailable' ? snapshot.reason : 'Pulld GitHub workflow runs snapshot is unavailable.')
      const head = snapshot.branchHeadSha ?? snapshot.runs[0]?.headSha ?? null
      if (!head)
        throw new Error('Main branch head SHA is unavailable in the Pulld GitHub snapshot.')
      return {
        branch: 'main',
        head,
        dirtyFiles: [],
        commitsSinceLastRun: [],
        productionRef: { ref: 'origin/main', source: 'pulld-snapshot', headSha: head },
      }
    }
    const production = await collectProduction(context)
    const commits = (await run(context, 'git', ['log', `--since=${context.since.toISOString()}`, '--pretty=format:%H%x09%aI%x09%s'])).split('\n').filter(Boolean).map((line) => {
      const [sha, authoredAt, ...subject] = line.split('\t')
      return { sha, authoredAt, subject: subject.join('\t') }
    })
    return { branch: await run(context, 'git', ['branch', '--show-current']), head: await run(context, 'git', ['rev-parse', 'HEAD']), dirtyFiles: (await run(context, 'git', ['status', '--short'])).split('\n').filter(Boolean), commitsSinceLastRun: commits, productionRef: production }
  })
}
export function collectDeploy(context) {
  return collect(context, 'deploy', async (context) => {
    const staged = isStagedPulldCheckout(context)
    const production = staged ? null : await collectProduction(context)
    const deployments = await listWorkerDeployments(context)
    const latest = [...deployments].sort((a, b) => String(b.created_on).localeCompare(String(a.created_on)))[0]
    let approxDeployedSha = null
    if (latest) {
      if (staged) {
        const tag = typeof latest.annotations?.['workers/tag'] === 'string' ? latest.annotations['workers/tag'].trim() : ''
        approxDeployedSha = /^[a-f\d]{40}$/i.test(tag) ? tag : null
      }
      else if (latest.created_on) {
        approxDeployedSha = await run(context, 'git', ['rev-list', '-1', `--before=${latest.created_on}`, production.ref])
      }
    }
    return { latest: latest ? { id: latest.id, createdOn: latest.created_on, versionId: latest.versions?.find(version => version.percentage === 100)?.version_id ?? latest.versions?.[0]?.version_id ?? null, message: latest.annotations?.['workers/message'] ?? null, approxDeployedSha } : null }
  })
}
async function readStagedMigrations(context) {
  const working = (await readdir(join(context.rootDir, 'migrations'))).filter(file => /^\d.*\.sql$/.test(file)).sort()
  return { localHead: working.at(-1) ?? null, uncommitted: [], source: 'staged-checkout' }
}
async function readMigrations(context, production) {
  const migrationFiles = text => text.split('\n').map(path => path.slice('migrations/'.length)).filter(file => /^\d.*\.sql$/.test(file)).sort()
  const productionFiles = migrationFiles(await run(context, 'git', ['ls-tree', '--name-only', production.ref, 'migrations/']))
  const current = migrationFiles(await run(context, 'git', ['ls-tree', '--name-only', 'HEAD', 'migrations/']))
  const working = (await readdir(join(context.rootDir, 'migrations'))).filter(file => /^\d.*\.sql$/.test(file)).sort()
  return { localHead: productionFiles.at(-1) ?? null, uncommitted: working.filter(file => !current.includes(file)) }
}
export function collectCI(context) {
  return collect(context, 'ci', async (context) => {
    const snapshot = await collectGitHubSnapshot(context)
    if (snapshot._tag === 'Unavailable')
      throw new Error(snapshot.reason)
    const directory = join(context.rootDir, '.github/workflows')
    const definitions = (await Promise.all((await readdir(directory)).filter(file => /\.ya?ml$/.test(file)).map(async (file) => {
      const source = await readFile(join(directory, file), 'utf8')
      return { name: parseWorkflowName(source), path: `.github/workflows/${file}`, scope: parseWorkflowScope(source) }
    }))).filter(workflow => workflow.name)
    const workflowsByName = new Map(definitions.map(workflow => [workflow.name, workflow]))
    const scopes = new Map(definitions.map(workflow => [workflow.name, workflow.scope]))
    const names = [...scopes.keys()].sort()
    if (snapshot._tag === 'Available') {
      // Preserve every observed run (including failures for event-only workflows),
      // fold in multi-branch latestByWorkflow verdicts for all-scoped workflows
      // and main-branch fallbacks for older main-scoped workflows, and keep
      // coverage incomplete whenever latestByWorkflow is unavailable, truncated,
      // or omits a defined all-scoped workflow.
      const unscopedWorkflows = names.filter(name => scopes.get(name) === 'all')
      const latestVerdicts = snapshot.latestByWorkflow
      const byPath = latestVerdicts._tag === 'Available'
        ? new Map(latestVerdicts.entries.map(entry => [entry.path, entry]))
        : new Map()
      const byName = latestVerdicts._tag === 'Available'
        ? new Map(latestVerdicts.entries.map(entry => [entry.name, entry]))
        : new Map()

      const matchedUnscoped = new Set()
      const runs = []
      for (const name of names) {
        const workflow = workflowsByName.get(name)
        const candidates = new Map()
        for (const run of snapshot.runs) {
          if (run.workflowName === name)
            candidates.set(run.databaseId, run)
        }
        const verdict = latestVerdicts._tag === 'Available'
          ? (byPath.get(workflow.path) ?? byName.get(name) ?? null)
          : null
        if (verdict) {
          if (workflow.scope === 'all')
            matchedUnscoped.add(name)
          for (const run of [verdict.latestNonSkipped, verdict.latest]) {
            if (!run)
              continue
            if (workflow.scope === 'main' && run.headBranch !== 'main')
              continue
            const existing = candidates.get(run.databaseId)
            if (!existing || Date.parse(run.updatedAt) > Date.parse(existing.updatedAt))
              candidates.set(run.databaseId, { ...run, workflowName: name })
          }
        }
        const sorted = [...candidates.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.databaseId - a.databaseId)
        runs.push(...sorted)
      }

      const missingUnscoped = unscopedWorkflows.filter(name => !matchedUnscoped.has(name))
      const incompleteReason = latestVerdicts._tag === 'Unavailable'
        ? `Multi-branch workflow verdicts are unavailable: ${latestVerdicts.reason}`
        : missingUnscoped.length
          ? `Main-branch snapshot omits non-main runs for: ${missingUnscoped.join(', ')}.`
          : undefined
      const truncated = snapshot.truncated || (latestVerdicts._tag === 'Available' && latestVerdicts.truncated)

      return {
        workflows: summarizeWorkflowRuns(runs, names),
        recent: snapshot.runs.slice(0, 10),
        source: 'pulld-snapshot',
        truncated,
        ...(incompleteReason ? { incompleteReason } : {}),
      }
    }
    // Paging goes through collectWorkflowRuns so the re-fetch decision shares
    // carriesVerdict with the classifier. An inline predicate here had drifted
    // from it: a full page of cancelled queue-mates satisfied
    // `conclusion !== 'skipped'`, hid a verdict ten runs deep, and the gate read
    // `missing` while a healthy deploy sat at index 10.
    //
    // The recent feed doubles as the staleness witness: a per-workflow page can
    // serve a day-stale snapshot, so the summary cross-checks every page against
    // the feed and folds in any newer run the page is missing (2026-09-30).
    const feeds = new Map()
    for (const scope of new Set(scopes.values()))
      feeds.set(scope, await commandJson(context, 'gh', runListArgs(null, 20, scope)))
    // Only the feed with the same scope can corroborate a workflow page.
    const feed = names.flatMap(name => feeds.get(scopes.get(name)).filter(row => row.workflowName === name))
      .sort((a, b) => b.databaseId - a.databaseId)
    const rows = await collectWorkflowRuns(
      (name, limit) => commandJson(context, 'gh', runListArgs(name, limit, scopes.get(name))),
      names,
    )
    return { workflows: summarizeWorkflowRuns(rows, names, feed), recent: feed.slice(0, 10) }
  })
}
function readDailyBudget(root) {
  try {
    const src = readFileSync(join(root, 'shared/server/x-ingest.ts'), 'utf8')
    const match = src.match(/DAILY_DISCOVERY_READ_BUDGET\s*=\s*(\d+)/)
    const minimum = src.match(/MIN_SEARCH_PAGE_SIZE\s*=\s*(\d+)/)
    return {
      target: match ? Number(match[1]) : null,
      minimum: minimum ? Number(minimum[1]) : null,
    }
  }
  catch (error) {
    throw new Error('X discovery budget source is unavailable.', { cause: error })
  }
}
export function collectD1(context) {
  return collect(context, 'd1', async (context) => {
    const root = context.rootDir
    const now = context.now
    const sinceSec = Math.floor(context.since.getTime() / 1000)
    const nowSec = Math.floor(now.getTime() / 1000)
    const dayAgoSec = nowSec - 24 * 60 * 60
    const utcDay = now.toISOString().slice(0, 10)
    const d1Tokens = uniqueTokens([context.env.CLOUDFLARE_D1_API_TOKEN, context.env.CLOUDFLARE_API_TOKEN, context.env.CF_API_TOKEN])
    let activeD1Token = null
    async function d1Query(sql) {
      if (d1Tokens.length === 0) {
        const output = JSON.parse(await cloudflare(context, ['d1', 'query', PRODUCTION_D1_DATABASE_ID, '--sql', sql]))
        if (!output[0]?.success)
          throw new Error('D1 query did not succeed.')
        return output[0].results ?? []
      }
      const candidates = activeD1Token ? [activeD1Token] : d1Tokens
      let lastReason = 'Cloudflare D1 query did not succeed.'
      for (const token of candidates) {
        const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ANALYTICS_ACCOUNT_TAG}/d1/database/${PRODUCTION_D1_DATABASE_ID}/query`, {
          method: 'POST',
          redirect: 'error',
          signal: context.signal,
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ sql }),
        })
        const parsed = parseD1Response(response.status, await readBoundedResponseText(response, 4 * 1024 * 1024))
        if (parsed._tag === 'Ok') {
          activeD1Token = token
          return parsed.rows
        }
        lastReason = parsed.reason
        if (response.status !== 401 && response.status !== 403)
          break
      }
      throw new Error(lastReason)
    }
    const tableRows = (await d1Query(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`))
    const tables = new Set(tableRows.map(row => row.name))
    const has = table => tables.has(table)
    /**
     * Column-level guard. `has(table)` is not enough: a migration that adds a
     * column ships in the code before it is applied to production, and a query
     * naming the new column fails the whole d1 probe. That silently blanked the
     * entire checkin the first time `skills_scanned_at` was referenced, which is
     * the worst possible failure for the tool that reports failures.
     */
    const columnCache = new Map()
    const hasColumn = async (table, column) => {
      if (!tables.has(table))
        return false
      if (!columnCache.has(table)) {
        columnCache.set(table, new Set((await d1Query(`SELECT name FROM pragma_table_info('${table}')`)).map(row => row.name)))
      }
      return columnCache.get(table).has(column)
    }
    const inventoryParts = [
      has('skills') ? `(SELECT COUNT(*) FROM skills) AS skills` : 'NULL AS skills',
      has('repos') ? `(SELECT COUNT(*) FROM repos) AS repos` : 'NULL AS repos',
      has('owners') ? `(SELECT COUNT(*) FROM owners) AS owners` : 'NULL AS owners',
      has('users') ? `(SELECT COUNT(*) FROM users) AS users` : 'NULL AS users',
      has('collections_v2') ? `(SELECT COUNT(*) FROM collections_v2 WHERE deleted_at IS NULL) AS collections` : 'NULL AS collections',
      has('repos') ? `(SELECT COUNT(*) FROM repos WHERE broken_since IS NOT NULL) AS broken_repos` : 'NULL AS broken_repos',
    ]
    const activityParts = [
      has('skills') ? `(SELECT COUNT(*) FROM skills WHERE first_seen_at >= ${sinceSec}) AS new_skills` : 'NULL AS new_skills',
      has('activity') ? `(SELECT COUNT(DISTINCT owner || '/' || repo) FROM activity WHERE occurred_at >= ${sinceSec}) AS changed_repos` : 'NULL AS changed_repos',
      has('users') ? `(SELECT COUNT(*) FROM users WHERE created_at >= ${sinceSec}) AS new_users` : 'NULL AS new_users',
      has('digest_runs') ? `(SELECT COUNT(*) FROM digest_runs WHERE status = 'sent' AND sent_at >= ${sinceSec}) AS digests_sent` : 'NULL AS digests_sent',
      has('digest_runs') ? `(SELECT COUNT(*) FROM digest_runs WHERE status = 'failed' AND window_end >= ${sinceSec}) AS digests_failed` : 'NULL AS digests_failed',
    ]
    // A count alone gives the 3-repo AMBER gate nothing to repair or prune, so
    // the identities behind `newly_broken_repos_impacted` are archived too: one
    // row per impacted repo with the reasons it still backs. The filter is shared
    // with the count so the number and the rows can never disagree.
    const impactedBrokenReposGuarded = has('repos') && has('skills') && has('user_starred_repos') && has('skill_subscriptions') && has('collection_skills_v2')
    const impactedBrokenReposWhere = `r.broken_since >= ${sinceSec} AND (EXISTS (SELECT 1 FROM skills s WHERE s.owner = r.owner AND s.repo = r.repo) OR EXISTS (SELECT 1 FROM user_starred_repos usr WHERE usr.owner = r.owner AND usr.repo = r.repo) OR EXISTS (SELECT 1 FROM skill_subscriptions sub WHERE sub.owner = r.owner AND sub.repo = r.repo) OR EXISTS (SELECT 1 FROM collection_skills_v2 cs WHERE cs.owner = r.owner AND cs.repo = r.repo))`
    const skillSyncFailuresFrom = has('repos')
      ? `FROM skills s LEFT JOIN repos r ON r.owner = s.owner AND r.repo = s.repo WHERE s.sync_status IS NOT NULL AND s.sync_status != 'ok' AND s.last_synced_at >= ${sinceSec} AND NOT (s.sync_status = 'repo_missing' AND r.broken_since IS NOT NULL AND r.broken_since < ${sinceSec})`
      : `FROM skills s WHERE s.sync_status IS NOT NULL AND s.sync_status != 'ok' AND s.last_synced_at >= ${sinceSec}`
    const pipelineParts = [
      has('repos') ? `(SELECT COUNT(*) FROM repos WHERE broken_since >= ${sinceSec}) AS newly_broken_repos_total` : 'NULL AS newly_broken_repos_total',
      impactedBrokenReposGuarded ? `(SELECT COUNT(*) FROM repos r WHERE ${impactedBrokenReposWhere}) AS newly_broken_repos_impacted` : 'NULL AS newly_broken_repos_impacted',
      has('skills') ? `(SELECT COUNT(*) ${skillSyncFailuresFrom}) AS skill_sync_failures` : 'NULL AS skill_sync_failures',
      has('skill_dirty') ? `(SELECT COUNT(*) FROM skill_dirty WHERE queued_at < ${Math.floor(now.getTime() / 1000) - 3600}) AS stale_dirty_skills` : 'NULL AS stale_dirty_skills',
      // `ai_batches` covers the Anthropic batch pipeline only, and embeddings never
      // touch it, so these three read 0 while `HAIKU_GENERATION_PAUSED` holds. The
      // embedding counters below are the ones that move; reading an AI-pipeline
      // verdict off `ai_submitted` alone produced a wrong diagnosis on 2026-08-03.
      has('ai_batches') ? `(SELECT COUNT(*) FROM ai_batches WHERE status = 'submitted') AS ai_submitted` : 'NULL AS ai_submitted',
      has('ai_batches') ? `(SELECT COUNT(*) FROM ai_batches WHERE status = 'submitted' AND submitted_at < ${Math.floor(now.getTime() / 1000) - 10800}) AS ai_stuck` : 'NULL AS ai_stuck',
      has('ai_batches') ? `(SELECT COUNT(*) FROM ai_batches WHERE status IN ('failed','expired') AND COALESCE(completed_at, submitted_at) >= ${sinceSec}) AS ai_failed` : 'NULL AS ai_failed',
      has('embedding_attempts') ? `(SELECT COUNT(*) FROM embedding_attempts WHERE state = 'completed' AND started_at >= ${sinceSec}) AS embeddings_completed` : 'NULL AS embeddings_completed',
      has('embedding_attempts') ? `(SELECT COUNT(*) FROM embedding_attempts WHERE state IN ('provider_failed','rejected','vector_succeeded_marker_failed') AND started_at >= ${sinceSec}) AS embeddings_failed` : 'NULL AS embeddings_failed',
      // Bounded below at 7 days: `started` rows abandoned by a closed incident
      // otherwise read as a live fault forever (6 rows from Jul 23/29 did exactly
      // that on 2026-08-04). A row stuck past 7 days is history, not an incident.
      // A later successful retry covers the same Skill content, even when
      // the abandoned attempt remains started.
      has('embedding_attempts')
        ? `(SELECT COUNT(*) FROM embedding_attempts pending
        WHERE pending.state = 'started'
          AND pending.started_at < ${Math.floor(now.getTime() / 1000) - 3600}
          AND pending.started_at >= ${Math.floor(now.getTime() / 1000) - 604800}
          AND NOT EXISTS (
            SELECT 1 FROM embedding_attempts recovered
            WHERE recovered.owner = pending.owner
              AND recovered.repo = pending.repo
              AND recovered.name = pending.name
              AND recovered.content_sha = pending.content_sha
              AND recovered.state = 'completed'
              AND recovered.started_at > pending.started_at
          )) AS embeddings_stuck`
        : 'NULL AS embeddings_stuck',
      has('failed_jobs') ? `(SELECT COUNT(*) FROM failed_jobs WHERE failed_at >= ${sinceSec} AND NOT ${REGISTRY_JOB_DECISION_SQL}) AS failed_jobs` : 'NULL AS failed_jobs',
      has('failed_jobs') ? `(SELECT COUNT(*) FROM failed_jobs WHERE failed_at >= ${sinceSec} AND ${REGISTRY_JOB_DECISION_SQL}) AS rejected_jobs` : 'NULL AS rejected_jobs',
      has('jobs') ? `(SELECT COUNT(*) FROM jobs WHERE reserved_at IS NOT NULL AND reserved_at < ${Math.floor(now.getTime() / 1000) - 900} AND completed_at IS NULL AND failed_at IS NULL) AS stale_reserved_jobs` : 'NULL AS stale_reserved_jobs',
    ]
    /**
     * Estimate Post-only spend from returned reads, not an invoice.
     * X usually charges repeated resources once per UTC day. The request
     * ceiling includes repeats, while stored observations show distinct posts.
     * User expansions and billing receipts are not recorded here.
     *
     * The budget is read out of shared/server/x-ingest.ts rather than copied.
     * This script is plain node and cannot import the app's module graph, and a
     * hand-copied constant had already gone stale once, reporting 22 while the
     * real budget was 400 and so claiming the ingest was massively over budget.
     */
    function withXSpend(costRow) {
      const USD_PER_READ = 0.005
      const budget = readDailyBudget(root)
      const budgetTarget = budget.minimum === null ? null : budget.target
      const row = costRow ?? {}
      const discoveryToday = Number(row.x_discovery_reads_today ?? 0)
      const hot = Number(row.x_hot_posts ?? 0)
      // Treat every returned post and remaining hot post as another charge.
      // This conservative post-only projection does not prove actual spend.
      const projectedDaily = discoveryToday + hot
      return {
        ...row,
        x_budget_target: budgetTarget,
        x_budget_used_pct: budgetTarget > 0 ? Math.round((discoveryToday / budgetTarget) * 100) : null,
        x_projected_daily_reads: projectedDaily,
        x_projected_monthly_usd: Math.round(projectedDaily * 30 * USD_PER_READ * 100) / 100,
        x_over_budget: budgetTarget === null ? null : discoveryToday > budgetTarget,
        // The value question: reads bought per skill actually verified. Rising
        // means the query is getting less precise or the stream is noisier.
        x_reads_per_verified_skill: Number(row.x_verified_skills ?? 0) > 0
          ? Math.round(Number(row.x_discovery_reads_total ?? 0) / Number(row.x_verified_skills))
          : null,
        // Exhaustion can leave unread results. This historical field is a
        // warning heuristic; returned reads alone cannot prove a backlog.
        x_falling_behind: budgetTarget === null ? null : budgetTarget - discoveryToday < budget.minimum,
      }
    }
    const costParts = [
      has('ai_batch_costs') ? `(SELECT COALESCE(SUM(est_cost_usd), 0) FROM ai_batch_costs WHERE submitted_at >= ${sinceSec}) AS ai_cost_usd` : 'NULL AS ai_cost_usd',
      // Returned reads consume the local ceiling. They can include repeat IDs
      // that X normally deduplicates for billing within the UTC day.
      // A stale budget day reads as 0, matching the ingest's reset.
      has('x_ingest_cursor') ? `(SELECT COALESCE(SUM(CASE WHEN budget_day = '${utcDay}' THEN budget_spent ELSE 0 END), 0) FROM x_ingest_cursor) AS x_discovery_reads_today` : 'NULL AS x_discovery_reads_today',
      has('x_ingest_cursor') ? `(SELECT COALESCE(SUM(posts_read_total), 0) FROM x_ingest_cursor) AS x_discovery_reads_total` : 'NULL AS x_discovery_reads_total',
      // Discovery and refresh share snapshots. Count their distinct observed
      // post IDs separately from returned reads. This is not billed usage.
      has('x_post_metrics') && has('x_posts') ? `(SELECT COUNT(DISTINCT m.post_id) FROM x_post_metrics m JOIN x_posts p ON p.post_id = m.post_id WHERE p.platform = 'x' AND m.observed_at >= strftime('%s', '${utcDay}') AND m.observed_at <= ${Math.floor(now.getTime() / 1000)}) AS x_observed_posts_today` : 'NULL AS x_observed_posts_today',
      // Hot posts are refresh's remaining exposure: each can cost at most one
      // more read, when its window crosses midnight UTC.
      has('x_posts') ? `(SELECT COUNT(*) FROM x_posts WHERE refresh_tier = 'hot') AS x_hot_posts` : 'NULL AS x_hot_posts',
      has('x_posts') ? `(SELECT COUNT(*) FROM x_posts WHERE first_seen_at BETWEEN ${dayAgoSec} AND ${nowSec}) AS x_posts_24h` : 'NULL AS x_posts_24h',
      // How stale the freshest ingested post is. Climbs when discovery lags.
      has('x_posts') ? `(SELECT CAST((${Math.floor(now.getTime() / 1000)} - MAX(posted_at)) / 3600 AS INTEGER) FROM x_posts) AS x_newest_post_age_hours` : 'NULL AS x_newest_post_age_hours',
      has('x_post_skills') ? `(SELECT COUNT(*) FROM x_post_skills) AS x_verified_skills` : 'NULL AS x_verified_skills',
      has('x_post_skills') ? `(SELECT COUNT(*) FROM x_post_skills WHERE verified_at BETWEEN ${dayAgoSec} AND ${nowSec}) AS x_verified_skills_24h` : 'NULL AS x_verified_skills_24h',
      (await hasColumn('x_posts', 'skills_scanned_at')) ? `(SELECT COUNT(*) FROM x_posts WHERE skills_scanned_at IS NULL) AS x_posts_unscanned` : 'NULL AS x_posts_unscanned',
      (await hasColumn('discovery_ledger', 'held_reason')) ? `(SELECT COUNT(*) FROM discovery_ledger WHERE status = 'pending' AND held_reason IS NULL) AS x_ledger_pending` : 'NULL AS x_ledger_pending',
      (await hasColumn('discovery_ledger', 'held_reason')) ? `(SELECT COUNT(*) FROM discovery_ledger WHERE held_reason IS NOT NULL) AS x_ledger_held` : 'NULL AS x_ledger_held',
      has('discovery_ledger') ? `(SELECT COUNT(*) FROM discovery_ledger WHERE status = 'submitted' AND submitted_at IS NOT NULL AND submitted_at < ${Math.floor(now.getTime() / 1000) - 21600}) AS x_ledger_stalled` : 'NULL AS x_ledger_stalled',
      has('discovery_ledger') ? `(SELECT COUNT(*) FROM discovery_ledger WHERE status = 'indexed') AS x_ledger_indexed` : 'NULL AS x_ledger_indexed',
    ]
    const impactedBrokenRepos = impactedBrokenReposGuarded
      ? (await d1Query(`SELECT r.owner, r.repo, rtrim((CASE WHEN EXISTS (SELECT 1 FROM skills s WHERE s.owner = r.owner AND s.repo = r.repo) THEN 'skill ' ELSE '' END) || (CASE WHEN EXISTS (SELECT 1 FROM user_starred_repos usr WHERE usr.owner = r.owner AND usr.repo = r.repo) THEN 'star ' ELSE '' END) || (CASE WHEN EXISTS (SELECT 1 FROM skill_subscriptions sub WHERE sub.owner = r.owner AND sub.repo = r.repo) THEN 'subscription ' ELSE '' END) || (CASE WHEN EXISTS (SELECT 1 FROM collection_skills_v2 cs WHERE cs.owner = r.owner AND cs.repo = r.repo) THEN 'collection ' ELSE '' END)) AS reason FROM repos r WHERE ${impactedBrokenReposWhere} ORDER BY r.broken_since DESC`))
      : null
    // A bare `skill_sync_failures` count made a RED night name no Skills, so
    // triage needed a hand-run D1 query two days running (2026-09-23). The
    // identities behind the count are archived too, with the same filter so the
    // number and the rows can never disagree.
    const skillSyncFailures = has('skills')
      ? (await d1Query(`SELECT s.owner, s.repo, s.name ${skillSyncFailuresFrom} ORDER BY s.last_synced_at DESC`))
      : null
    const syncJobs = has('sync_jobs')
      ? (await d1Query(`SELECT name, cron, stale_after_seconds, last_run_at, last_status, last_error FROM sync_jobs WHERE enabled = 1 AND name != 'daily-health-check' ORDER BY name`))
      : null
    const failedJobFingerprints = has('failed_jobs')
      ? (await d1Query(`SELECT queue, job_type, substr(exception, 1, 160) exception, COUNT(*) count, MIN(failed_at) first_failed_at, MAX(failed_at) last_failed_at FROM failed_jobs WHERE failed_at >= ${sinceSec} AND NOT ${REGISTRY_JOB_DECISION_SQL} GROUP BY queue, job_type, substr(exception, 1, 160) ORDER BY count DESC LIMIT 10`))
      : null
    const recentJobBatches = has('job_batches')
      ? (await d1Query(`SELECT id, name, total_jobs, pending_jobs, failed_jobs, created_at, updated_at, finished_at FROM job_batches ORDER BY updated_at DESC LIMIT 10`))
      : null
    const registryMaintenance = has('registry_maintenance')
      ? (await d1Query(`SELECT name, status, batch_id, updated_at, last_error FROM registry_maintenance ORDER BY updated_at DESC`))
      : null
    const prodMigrationHead = has('d1_migrations')
      ? (await d1Query(`SELECT MAX(name) name FROM d1_migrations`))[0]?.name ?? null
      : null
    // Production can be checked from a feature worktree. Compare D1 with the
    // production branch, while keeping worktree-only migrations visible.
    //
    // A failed `git fetch` leaves `migrations` as `{ error }` with neither
    // `localHead` nor `prodHead`, so the drift gate cannot misread a fetch
    // failure as drift. A 2026-09-03 silently failed fetch archived drift that
    // did not exist.
    const migrations = isStagedPulldCheckout(context)
      ? await readStagedMigrations(context).then(state => ({ ...state, prodHead: prodMigrationHead })).catch(error => ({ error: error.message }))
      : await collectProduction(context).then(async production => ({ ...(await readMigrations(context, production)), prodHead: prodMigrationHead })).catch(error => ({ error: error.message }))
    return {
      tables: [...tables],
      inventory: (await d1Query(`SELECT ${inventoryParts.join(', ')}`))[0],
      activity: (await d1Query(`SELECT ${activityParts.join(', ')}`))[0],
      pipeline: {
        ...(await d1Query(`SELECT ${pipelineParts.join(', ')}`))[0],
        newly_broken_repos_impacted_identities: impactedBrokenRepos,
        skill_sync_failure_identities: skillSyncFailures,
      },
      cost: withXSpend((await d1Query(`SELECT ${costParts.join(', ')}`))[0]),
      syncJobs,
      failedJobFingerprints,
      recentJobBatches,
      registryMaintenance,
      migrations,
      missingExpectedTables: [
        'skills',
        'repos',
        'owners',
        'users',
        'activity',
        'sync_jobs',
        'jobs',
        'failed_jobs',
      ].filter(table => !has(table)),
    }
  })
}
export function collectWorkers(context) {
  return collect(context, 'workers', async (context) => {
    // The `cf` CLI has no GraphQL command, so Worker outcomes need a token in
    // the environment. The `cf` login cannot stand in for it.
    const token = context.env.CLOUDFLARE_USAGE_TOKEN || context.env.CLOUDFLARE_API_TOKEN || context.env.CF_API_TOKEN
    if (!token)
      throw new Error('Worker analytics needs CLOUDFLARE_USAGE_TOKEN. The cf CLI cannot read GraphQL.')
    const window = workersWindow(context.since.toISOString(), context.now.toISOString())
    const response = await fetch('https://api.cloudflare.com/client/v4/graphql', { method: 'POST', redirect: 'error', signal: context.signal, headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query: buildWorkersQuery(window.since, window.until) }) })
    const parsed = parseWorkersResponse(response.status, await readBoundedResponseText(response, 2_097_152))
    if (parsed._tag === 'Err')
      throw new Error(parsed.reason)
    const outcomes = {}
    for (const row of parsed.rows) {
      if (row.dimensions.scriptName === PRODUCTION_WORKER)
        outcomes[row.dimensions.status] = (outcomes[row.dimensions.status] ?? 0) + row.sum.requests
    }
    return { window, outcomes, nonOk: Object.entries(outcomes).filter(([status]) => !['success', 'clientDisconnected', 'responseStreamDisconnected'].includes(status)).map(([status, requests]) => ({ status, requests })) }
  })
}

/**
 * Command copies from Analytics Engine.
 *
 * The site's activation signal is how often a printed command is copied. It is
 * anonymous by construction: the dataset holds surface, grammar, kind, Skill,
 * and country, and nothing that names a visitor. D1 has no copy table to read,
 * so the count comes over the SQL API. Totals come from their own untruncated
 * rollup, because the ranked page caps at 50 groups and a busier day holds
 * more.
 */
export function collectAnalytics(context) {
  return collect(context, 'analytics', async (context) => {
    const readRows = async (query) => {
      // `cf` exits non-zero on an HTTP failure, so a body that reaches here succeeded.
      const parsed = parseAnalyticsEngineResponse(200, await cloudflare(context, ['analytics-engine', 'sql', 'query', '--body', query]))
      if (parsed._tag === 'Err')
        throw new Error(parsed.reason)
      return parsed.rows
    }
    const [totalsRows, topRows, signupRows] = await Promise.all([
      readRows(buildCopyTotalsQuery(context.since.toISOString(), context.now.toISOString())),
      readRows(buildCopyQuery(context.since.toISOString(), context.now.toISOString())),
      readRows(buildSignupQuery(context.since.toISOString(), context.now.toISOString())),
    ])
    return { commandCopies: summarizeCopies(totalsRows, topRows), signup: summarizeSignupEvents(signupRows) }
  })
}
