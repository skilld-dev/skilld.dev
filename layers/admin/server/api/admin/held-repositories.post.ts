import { z } from 'zod'
import { recordRepositoryAdmission } from '#layers/registry/server/utils/repository-admission'
import { defineApiHandler } from '#shared/server/handler'

const repositorySegment = z.string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[\w.-]+$/, 'Use a GitHub repository segment')

const input = z.object({
  owner: repositorySegment,
  repo: repositorySegment,
  decision: z.enum(['admitted', 'rejected']),
  reason: z.string().trim().min(10, 'Say why in at least 10 characters.').max(300),
})

export default defineApiHandler({
  schema: input,
  handler: async ({ body, event, platform }) => {
    const admin = await requireAdmin(event)
    await recordRepositoryAdmission({
      db: platform.db,
      env: platform.env as Cloudflare.Env & Record<string, unknown>,
    }, { ...body, reviewedBy: admin.email }, Math.floor(Date.now() / 1000))
    return { owner: body.owner, repo: body.repo, decision: body.decision }
  },
})
