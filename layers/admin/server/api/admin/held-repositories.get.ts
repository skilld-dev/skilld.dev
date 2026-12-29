import { listHeldRepositories } from '#layers/registry/server/utils/repository-admission'
import { defineApiHandler } from '#shared/server/handler'

const HELD_LIMIT = 50

export default defineApiHandler({
  handler: async ({ event, platform }) => {
    await requireAdmin(event)
    return await listHeldRepositories(platform.db, HELD_LIMIT)
  },
})
