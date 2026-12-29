import { clearLastRouterError, recordLastRouterError } from '#shared/sentry'

export default defineNuxtPlugin({
  name: 'router-error-context',
  hooks: {
    // Runs before `nuxt:router` setup, catching preload errors during initial `router.isReady()`.
    'app:chunkError': ({ error }) => {
      recordLastRouterError(error)
    },
  },
  setup() {
    const router = useRouter()
    // Vue Router calls `onError` synchronously before `router.replace` rejects into `createErrorFromThrown`.
    router.onError((error) => {
      recordLastRouterError(error)
    })
    router.afterEach((_to, _from, failure) => {
      if (!failure)
        clearLastRouterError()
    })
  },
})
