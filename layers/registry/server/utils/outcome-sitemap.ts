import { CLUSTERS } from '../data/clusters'

export interface OutcomeSitemapEntry {
  loc: string
  changefreq: 'weekly'
}

/**
 * The pages sitemap excludes `/skills/**`. List the directory index and
 * editorial pages here because CLUSTERS only lists categories.
 */
const EDITORIAL_SKILL_PAGES = ['/skills', '/skills/best', '/skills/stats']

export function listOutcomeSitemapEntries(): OutcomeSitemapEntry[] {
  return [
    ...CLUSTERS.map(cluster => `/skills/${cluster.slug}`),
    ...EDITORIAL_SKILL_PAGES,
  ].map(loc => ({ loc, changefreq: 'weekly' as const }))
}
