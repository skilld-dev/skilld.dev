import { describe, expect, it } from 'vitest'
import { CLUSTERS } from '../../layers/registry/server/data/clusters'
import { listOutcomeSitemapEntries } from '../../layers/registry/server/utils/outcome-sitemap'
import { resolveSkillsRoute } from '../../layers/registry/server/utils/skills-route-policy'

/**
 * The static editorial routes share a prefix with `[cluster]`. They need to
 * pass the route policy and appear in the skills sitemap.
 */
describe('editorial skill pages', () => {
  it.each(['/skills/best', '/skills/stats'])('lets %s through the route policy', (path) => {
    expect(resolveSkillsRoute(path, '')).toEqual({ _tag: 'pass' })
  })

  it.each(['/skills/best', '/skills/stats'])('lists %s once in the sitemap', (path) => {
    const matches = listOutcomeSitemapEntries().filter(entry => entry.loc === path)
    expect(matches).toHaveLength(1)
  })

  it('still lists every category alongside it', () => {
    const locations = listOutcomeSitemapEntries().map(entry => entry.loc)

    for (const cluster of CLUSTERS)
      expect(locations, cluster.slug).toContain(`/skills/${cluster.slug}`)
  })

  it('does not collide with a category slug', () => {
    // A category named `best` would shadow the static route and make the
    // editorial page unreachable.
    expect(CLUSTERS.map(cluster => cluster.slug)).not.toContain('best')
  })
})
