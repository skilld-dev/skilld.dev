import type { JobContext } from '#cf-jobs/server'
import { z } from 'zod'
import { resolveGithubBindings } from '../../../layers/registry/server/utils/github-client'
import { createRepositoryPurposeJudge } from '../../../layers/registry/server/utils/repository-purpose'
import { readRepositoryPurposeEvidence, refreshRepositoryPurpose } from '../../../layers/registry/server/utils/repository-purpose-effect'

export default defineJob({
  name: 'registry/repository-purpose',
  queue: 'repo-review-sync',
  input: z.object({ owner: z.string().trim().min(1).max(100), repo: z.string().trim().min(1).max(100) }),
  unique: true,
  uniqueId: input => `${input.owner}/${input.repo}`,
  tries: 5,
  backoff: [60, 300, 900, 3600],
  async handle(input, ctx: JobContext<Cloudflare.Env, D1Database, Console>) {
    const runtime = createRepositoryPurposeJudge({
      ai: ctx.env.AI,
      openAiApiKey: ctx.env.OPENAI_API_KEY,
      anthropicApiKey: ctx.env.ANTHROPIC_API_KEY,
    })
    const bindings = resolveGithubBindings(ctx.env)
    const result = await refreshRepositoryPurpose({
      db: ctx.db,
      readEvidence: (identity, repositoryId) => readRepositoryPurposeEvidence(identity, bindings, repositoryId),
      judge: runtime.judge,
      modelId: runtime.modelId,
    }, input, Math.floor(Date.now() / 1000))
    if (result._tag === 'source_missing') {
      await ctx.fail(`repo fetch ${result.status}`)
      return
    }
    if (result._tag === 'input_rejected') {
      // The gateway rejects this evidence on every attempt, and the recorded
      // rejection stops the scheduler re-enqueueing it until the source
      // pushes, the prompt changes, or the model changes.
      await ctx.fail(result.reason)
      return
    }
    emitOperationalEvent(createWideEvent({ operation: 'repository-purpose', outcome: result.purpose, repo: `${input.owner}/${input.repo}` }))
    ctx.reportStats?.({ rowsFetched: 1, rowsInserted: 1 })
  },
})
