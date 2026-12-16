// Marketing layer: SEO content. Owns /skills (marketing index), /skills/guide,
// /skills/trending, /skills/official, /skills/stats, /frameworks/*,
// /accessibility, /privacy, /terms, /compare/*.
// See docs/adr/0001-url-pillars-and-layers.md
export default defineNuxtConfig({
  modules: ['@harlan-zw/comark-content'],

  content: {
    highlight: true,
  },

  routeRules: {
    '/nuxt': { redirect: { to: '/frameworks/nuxt', status: 301 } },
    // Agents guess /trending when they look for the trending board.
    '/trending': { redirect: { to: '/skills/trending', status: 301 } },
  },
})
