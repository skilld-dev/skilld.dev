import { defineNuxtPlugin } from '#app'
// Match Sentry's static import before Nuxt creates its app context.
import '../../../../../sentry.client.config'

export default defineNuxtPlugin(() => {})
