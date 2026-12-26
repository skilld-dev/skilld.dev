import type { QueueBatch } from '#cf-jobs/server'
import type { GithubCredentialEnv, GithubCredentialReport, GithubCredentialRuntime } from '#shared/server/github-app-credential'
import type { BehaviorReviewReport } from './behavior-reviewer'
import type { ArtifactBuildDependencies } from './build'
import type { GithubObjectCache, GithubReadFailure, PublicGithubSourceClient } from './github-source'
import { createWideEvent } from '@harlan-zw/nuxt-wide-events/standalone'
import { z } from 'zod'
import { decodeGithubTreeCacheValue, putGithubTreeCacheValue } from '#server/utils/github-tree-cache'
import { emitOperationalEvent } from '#server/utils/operational-event'
import { ANTHROPIC_HAIKU_MODEL, createAnthropicChatModel } from '#shared/server/ai-gateway'
import { createGithubCredential, isolateInstallationTokenCache } from '#shared/server/github-app-credential'
import { createArtifactSigner } from './attestation'
import { BEHAVIOR_REVIEW_TIMEOUT_MS, createBehaviorReviewer } from './behavior-reviewer'
import { failResolution, processArtifactBuild } from './build'
import {
  createGithubAppClientFromEnv,
  githubAppUserTokenDependenciesFromEnv,
  loadAccountGithubAppUserToken,
} from './github-app'
import { parseArtifactGithubCredentialConfig, withGithubCredential } from './github-read-credential'
import { createGithubSourceClient, createPublicGithubSourceClient } from './github-source'
import { createD1PrivateArtifactKeyProvider, privateArtifactWrappingKeysFromEnv } from './private-crypto'
import { privateArtifactAccessEnabled } from './private-feature'
import { putPrivateArtifact } from './private-storage'
import { createRequesterGithubSource, forgetResolutionRequester } from './requester-github'
import { getResolution } from './state'
import { siteTrustedRoot } from './trusted-root'

export const ARTIFACT_BUILD_QUEUE_NAME = 'skilld-artifact-build'

const artifactBuildMessageSchema = z.object({
  version: z.literal(1),
  resolutionId: z.string().uuid(),
}).strict()

/**
 * The wait before each retry of a build attempt that threw. A fifth failed
 * attempt fails the Resolution as SERVICE_UNAVAILABLE.
 *
 * The CLI waits 60 seconds for a Resolution, so the first retry comes within
 * that window: one transient GitHub or signer error no longer fails the run.
 * It used to wait 60 seconds. The later waits still ride out a long GitHub
 * network fault, such as the one on 2026-09-30.
 */
export const ARTIFACT_BUILD_RETRY_DELAYS_SECONDS: readonly number[] = [5, 30, 120, 480]

export async function enqueueArtifactBuild(env: Cloudflare.Env, resolutionId: string, delaySeconds?: number): Promise<void> {
  const message = { version: 1, resolutionId }
  if (delaySeconds === undefined)
    await env.ARTIFACT_BUILD_QUEUE.send(message)
  else
    await env.ARTIFACT_BUILD_QUEUE.send(message, { delaySeconds })
}

export async function consumeArtifactBuildBatch(
  env: Cloudflare.Env,
  batch: QueueBatch,
  createDependencies: (env: Cloudflare.Env) => ArtifactBuildDependencies = createArtifactBuildDependencies,
): Promise<void> {
  if (batch.queue !== ARTIFACT_BUILD_QUEUE_NAME)
    return
  const dependencies = createDependencies(env)
  for (const message of batch.messages) {
    const parsed = artifactBuildMessageSchema.safeParse(message.body)
    if (!parsed.success) {
      console.error(JSON.stringify({ operation: 'artifact-build', outcome: 'invalid-message' }))
      message.ack()
      continue
    }
    const outcome = await processArtifactBuild(dependencies, parsed.data.resolutionId)
      .then(value => ({ _tag: 'ok' as const, value }))
      .catch(error => ({ _tag: 'error' as const, error }))
    if (outcome._tag === 'ok' && outcome.value._tag === 'deferred') {
      // A wait is no failure, so it goes back as a new message rather than a
      // retry. A retry would spend the delivery budget that real failures need.
      const requeued = await enqueueArtifactBuild(env, parsed.data.resolutionId, outcome.value.delaySeconds)
        .then(() => true, (error: unknown) => {
          console.error(JSON.stringify({
            operation: 'artifact-build',
            outcome: 'requeue-failed',
            resolutionId: parsed.data.resolutionId,
            error: error instanceof Error ? error.message : String(error),
          }))
          return false
        })
      if (requeued)
        message.ack()
      else
        message.retry({ delaySeconds: outcome.value.delaySeconds })
      continue
    }
    if (outcome._tag === 'ok') {
      // A settled build never reads GitHub again, so it no longer needs to
      // know who asked. A superseded one leaves that to the build that won.
      if (outcome.value._tag !== 'superseded')
        await forgetResolutionRequester(dependencies.db, parsed.data.resolutionId)
      message.ack()
      continue
    }

    console.error(JSON.stringify({
      operation: 'artifact-build',
      outcome: 'failed',
      resolutionId: parsed.data.resolutionId,
      attempt: message.attempts,
      error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
    }))
    const delaySeconds = ARTIFACT_BUILD_RETRY_DELAYS_SECONDS[message.attempts - 1]
    if (delaySeconds !== undefined) {
      message.retry({ delaySeconds })
      continue
    }
    const row = await getResolution(dependencies.db, parsed.data.resolutionId)
    if (row)
      await failResolution(dependencies, row, 'SERVICE_UNAVAILABLE', true)
    await forgetResolutionRequester(dependencies.db, parsed.data.resolutionId)
    message.ack()
  }
}

/**
 * A failed GitHub read names its step and endpoint path. Without them the log
 * said only "The operation was aborted due to timeout" (2026-09-30).
 */
export function reportGithubReadFailure(failure: GithubReadFailure): void {
  emitOperationalEvent(createWideEvent({
    'operation': 'artifact-github-read',
    'outcome': 'failed',
    'github.step': failure.step,
    'github.endpoint': failure.endpoint,
    'upstream.status': failure.status ?? 0,
    'reason': failure.reason,
    'attempt': failure.attempts,
  }))
}

const GITHUB_OBJECT_CACHE_PREFIX = 'artifact-github:v1:'
/** Commits and trees never change. The TTL only bounds what idle Repositories keep. */
const GITHUB_OBJECT_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60

/**
 * Immutable GitHub answers in KV, shared by every build in every location.
 * A KV failure is reported and reads GitHub instead, so it never fails a build.
 */
export function createKvGithubObjectCache(kv: KVNamespace): GithubObjectCache {
  const report = (outcome: 'read-failed' | 'write-failed', error: unknown) => emitOperationalEvent(createWideEvent({
    operation: 'artifact-github-cache',
    outcome,
    reason: error instanceof Error ? error.message : String(error),
  }))
  return {
    get: async (key) => {
      const value = await kv.get(`${GITHUB_OBJECT_CACHE_PREFIX}${key}`, 'json').catch((error: unknown) => {
        report('read-failed', error)
        return null
      })
      if (!key.startsWith('tree:') || value === null)
        return value
      return decodeGithubTreeCacheValue(value).catch(() => {
        report('read-failed', new Error('Invalid cached GitHub tree'))
        return null
      })
    },
    put: async (key, value) => {
      const cacheKey = `${GITHUB_OBJECT_CACHE_PREFIX}${key}`
      const raw = JSON.stringify(value)
      const expirationTtl = GITHUB_OBJECT_CACHE_TTL_SECONDS
      const write = key.startsWith('tree:')
        ? putGithubTreeCacheValue(kv, cacheKey, raw, { source: 'artifact', expirationTtl })
        : kv.put(cacheKey, raw, { expirationTtl })
      await write.catch((error: unknown) => report('write-failed', error))
    },
  }
}

/**
 * The GitHub source public Artifact builds read with.
 *
 * GitHub counts a personal token's quota per account, and the registry sync
 * and `/gh` page views spend `GITHUB_TOKEN` to zero before each hourly
 * reset. Every run that needed GitHub in those minutes failed RATE_LIMITED.
 * Builds read with the read App's installation token, whose bucket no
 * personal tool spends, then `ARTIFACT_GITHUB_TOKEN`, then `GITHUB_TOKEN`.
 */
export function createArtifactGithubSource(
  env: GithubCredentialEnv,
  runtime: GithubCredentialRuntime = defaultGithubSourceRuntime(),
  cache?: GithubObjectCache,
): PublicGithubSourceClient {
  const credential = createGithubCredential(parseArtifactGithubCredentialConfig(env), runtime)
  return withGithubCredential(
    credential,
    runtime.fetch,
    (token, fetch) => createPublicGithubSourceClient({ fetch, token, onReadFailure: reportGithubReadFailure, cache }),
    runtime.report,
  )
}

function defaultGithubSourceRuntime(): GithubCredentialRuntime {
  return {
    fetch: globalThis.fetch.bind(globalThis),
    now: () => Math.floor(Date.now() / 1000),
    // A token lives an hour, so it outlives the queue batch that minted it,
    // and the registry reads in this isolate share it.
    tokenCache: isolateInstallationTokenCache(),
    report: reportGithubCredential,
    random: Math.random,
  }
}

function reportGithubCredential(event: GithubCredentialReport): void {
  emitOperationalEvent(createWideEvent({
    'operation': 'artifact-github-credential',
    'outcome': event.outcome,
    'reason': event.reason,
    'github.credential': event.fallback,
  }))
}

export function createArtifactBuildDependencies(env: Cloudflare.Env): ArtifactBuildDependencies {
  const runtimeFetch = globalThis.fetch.bind(globalThis)
  const privateDependencies = privateArtifactAccessEnabled(env)
    ? createPrivateBuildDependencies(env, runtimeFetch)
    : {}
  const githubObjects = createKvGithubObjectCache(env.KV_CACHE)
  return {
    db: env.DB,
    github: createArtifactGithubSource(env, defaultGithubSourceRuntime(), githubObjects),
    requesterGithub: createRequesterGithubSource({
      db: env.DB,
      tokenKey: () => env.NUXT_TOKEN_KEY,
      fetch: runtimeFetch,
      now: () => Math.floor(Date.now() / 1000),
      cache: githubObjects,
      onReadFailure: reportGithubReadFailure,
      onUnusableToken: reason => emitOperationalEvent(createWideEvent({
        operation: 'artifact-github-credential',
        outcome: 'requester-token-unusable',
        reason,
      })),
    }),
    bucket: env.PUBLIC_ARTIFACTS,
    signer: createArtifactSigner(env.ARTIFACT_SIGNER),
    trustedRoot: siteTrustedRoot(env, Math.floor(Date.now() / 1000)),
    now: () => Math.floor(Date.now() / 1000),
    reviewBehaviors: createBehaviorReviewer({
      db: env.DB,
      model: env.ANTHROPIC_API_KEY
        ? createAnthropicChatModel({ ai: env.AI, apiKey: env.ANTHROPIC_API_KEY, model: ANTHROPIC_HAIKU_MODEL })
        : null,
      nonce: () => crypto.randomUUID().slice(0, 8),
      clock: () => Date.now(),
      timeoutMs: BEHAVIOR_REVIEW_TIMEOUT_MS,
      report: reportBehaviorReview,
    }),
    ...privateDependencies,
  }
}

/**
 * One wide event per review, so the daily check-in can count model calls,
 * tokens, and spend.
 */
function reportBehaviorReview(report: BehaviorReviewReport): void {
  if (report._tag === 'read') {
    emitOperationalEvent(createWideEvent({
      'operation': 'behavior-review',
      'outcome': report.invalid ? 'invalid-reply' : 'read',
      'item.count': report.hits,
      'model.inputTokens': report.usage.inputTokens,
      'model.cachedTokens': report.usage.cachedTokens,
      'model.outputTokens': report.usage.outputTokens,
      'model.costMicros': report.costMicros,
      'model.durationMs': report.latencyMs,
    }), 'info')
    return
  }
  if (report._tag === 'stored') {
    emitOperationalEvent(createWideEvent({ 'operation': 'behavior-review', 'outcome': 'stored', 'reason': report.from, 'item.count': report.hits }), 'info')
    return
  }
  if (report._tag === 'store-failed') {
    emitOperationalEvent(createWideEvent({ operation: 'behavior-review', outcome: 'store-failed', reason: report.reason }))
    return
  }
  emitOperationalEvent(createWideEvent({
    'operation': 'behavior-review',
    'outcome': 'unread',
    'item.count': report.hits,
    'reason': report.detail ? `${report.reason}: ${report.detail}` : report.reason,
  }))
}

function createPrivateBuildDependencies(
  env: Cloudflare.Env,
  runtimeFetch: typeof globalThis.fetch,
): Pick<
  ArtifactBuildDependencies,
  'privateGithub' | 'privateArtifacts'
> {
  const githubApp = createGithubAppClientFromEnv(env, runtimeFetch)
  const privateKeys = createD1PrivateArtifactKeyProvider(env.DB, privateArtifactWrappingKeysFromEnv(env))
  return {
    privateGithub: async (row) => {
      if (!row.account_id || !row.github_installation_id || !row.repository_id)
        return privateSourceNotFound()
      const access = await env.DB.prepare(
        `SELECT u.id AS account_id
         FROM github_app_installations i
         JOIN github_app_repositories r ON r.installation_id = i.installation_id
         JOIN users u ON u.id = i.account_id
         WHERE i.installation_id = ?1
           AND i.account_id = ?2
           AND i.state = 'active'
           AND i.revoked_at IS NULL
           AND r.repository_id = ?3
           AND r.state = 'selected'
           AND r.revoked_at IS NULL
         LIMIT 1`,
      ).bind(row.github_installation_id, row.account_id, row.repository_id).first<{
        account_id: number
      }>()
      if (!access)
        return privateSourceNotFound()
      const userToken = await loadAccountGithubAppUserToken(
        env.DB,
        access.account_id,
        githubAppUserTokenDependenciesFromEnv(env, runtimeFetch),
      )
      if (!userToken)
        return privateSourceNotFound()
      if (!await githubApp.userCanAccessRepository(
        userToken,
        row.github_installation_id,
        row.repository_id,
      )) {
        return privateSourceNotFound()
      }
      const installationToken = await githubApp.createRepositoryToken(
        row.github_installation_id,
        row.repository_id,
      )
      return installationToken._tag === 'created'
        ? createGithubSourceClient({ fetch: runtimeFetch, token: installationToken.token, visibility: 'private', onReadFailure: reportGithubReadFailure })
        : privateSourceNotFound()
    },
    privateArtifacts: {
      put: input => putPrivateArtifact(env.PRIVATE_ARTIFACTS, privateKeys, input),
    },
  }
}

function privateSourceNotFound() {
  return {
    _tag: 'rejected' as const,
    code: 'SOURCE_NOT_FOUND' as const,
    summary: 'The Repository was not found.',
    findings: [],
  }
}
