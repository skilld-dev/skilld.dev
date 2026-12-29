import type { H3Event } from 'h3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  countMissingGeneratedSkills,
  selectMissingGeneratedSkills,
} from '../../layers/registry/server/utils/ai-generation-work'
import { clusterMembersSql } from '../../layers/registry/server/utils/cluster-membership'
import { getGeneratedBatch } from '../../layers/registry/server/utils/skill-generated'
import { SKILLS_LEADERBOARD_COUNT_SQL, SKILLS_LEADERBOARD_PAGE_SQL } from '../../layers/registry/server/utils/skills-leaderboard'
import { queryAllSkillsForSitemap, querySkills } from '../../layers/registry/server/utils/skills-registry'
import { COMMUNITY_DIRECTORY_SQL } from '../../server/utils/community'
import { RECENT_UPDATES_SQL } from '../../server/utils/recent-updates-query'
import { allMigrations, createSqliteD1 } from './helpers/d1-sqlite'

/**
 * Each of these statements scanned a whole table in production until
 * migration 0123 gave it an index. A plan that falls back to `SCAN` on the
 * table reads every row again, on every call.
 */

const COLUMNS = 'owner, name, repo, display_name, stars, category, is_abstract'

// Retrieval supplies candidates. Hydration, ranking, and duplicate collapse use real code and SQLite.
const retrieve = vi.hoisted(() => vi.fn())
vi.mock('../../layers/registry/server/utils/skill-search', async importOriginal => ({
  ...await importOriginal<typeof import('../../layers/registry/server/utils/skill-search')>(),
  hybridSkillSearch: retrieve,
}))

let h: ReturnType<typeof createSqliteD1>

afterEach(() => h.close())

function plan(sql: string, bindings: unknown[]): string {
  const expanded: unknown[] = []
  const normalized = sql.replace(/\?(\d+)/g, (_, raw: string) => {
    expanded.push(bindings[Number(raw) - 1])
    return '?'
  })
  const rows = h.raw.prepare(`EXPLAIN QUERY PLAN ${normalized}`).all(...(expanded.length ? expanded : bindings) as never[]) as { detail: string }[]
  return rows.map(row => row.detail).join('\n')
}

describe('d1 read query plans', () => {
  it.each([false, true])('counts search Repository siblings once with dependencies=%s', async (includeDependencies) => {
    h = createSqliteD1(allMigrations())
    h.raw.exec(`INSERT INTO repos (owner, repo, stars) VALUES ('acme', 'tools', 100), ('unrelated', 'tools', 10)`)
    const insert = h.raw.prepare(`INSERT INTO skills
      (owner, repo, name, display_name, slug, source_resolved, rendered_raw)
      VALUES (?, 'tools', ?, ?, ?, 1, 'Use /skill-001.')`)
    const keys: string[] = []
    for (let index = 0; index < 600; index++) {
      const owner = index < 200 ? 'acme' : 'unrelated'
      const name = `skill-${String(index).padStart(3, '0')}`
      insert.run(owner, name, name, `${owner}/tools/${name}`)
      if (index < 24)
        keys.push(`${owner}/tools/${name}`)
    }
    retrieve.mockResolvedValue({ keys, scoreByKey: new Map(keys.map((key, index) => [key, 1 - index / 100])), mode: 'lexical' })

    // A temporary view makes sibling reads observable without changing the production schema.
    let resolutionReads = 0
    h.raw.function('tracked_resolution', (value: unknown) => {
      resolutionReads++
      return Number(value)
    })
    const columns = (h.raw.prepare('PRAGMA table_info(skills)').all() as { name: string }[])
      .filter(column => column.name !== 'source_resolved')
      .map(column => `"${column.name}"`)
      .join(', ')
    h.raw.exec(`CREATE TEMP VIEW skills AS
      SELECT ${columns}, tracked_resolution(source_resolved) AS source_resolved FROM main.skills`)

    const event = { context: { platform: { db: h.db } } } as unknown as H3Event
    const result = await querySkills(event, { search: 'needle', includeDependencies })

    expect(result.total).toBe(24)
    expect(result.items.map(skill => skill.registryPath)).toEqual(keys.map(key => `/gh/${key}`))
    expect(result.items[0]?.dependencies).toEqual(includeDependencies ? ['skill-001'] : undefined)
    // One eligibility read per candidate plus one pass over its 200 siblings suffices.
    expect(resolutionReads).toBeLessThanOrEqual(250)
  })

  it.each([false, true])('preserves search links, groups, and pages with dependencies=%s', async (includeDependencies) => {
    h = createSqliteD1(allMigrations())
    h.raw.exec(`
      INSERT INTO repos (owner, repo, stars) VALUES
        ('acme', 'tools', 100), ('acme', 'solo', 100), ('mirror', 'tools', 10);
      INSERT INTO skills (owner, repo, name, display_name, slug, source_resolved, rendered_raw_sha256, rendered_raw)
      VALUES
        ('acme', 'tools', 'deploy', 'Deploy', 'acme/tools/deploy', 1, '${'a'.repeat(64)}', 'Use /review.'),
        ('acme', 'tools', 'review', 'Review', 'acme/tools/review', 1, '${'b'.repeat(64)}', ''),
        ('acme', 'tools', 'unmatched', 'Unmatched', 'acme/tools/unmatched', 1, NULL, ''),
        ('acme', 'solo', 'only', 'Only', 'acme/solo/only', 1, '${'c'.repeat(64)}', ''),
        ('acme', 'solo', 'gone', 'Gone', 'acme/solo/gone', 0, NULL, ''),
        ('mirror', 'tools', 'deploy', 'Deploy', 'mirror/tools/deploy', 1, '${'a'.repeat(64)}', 'Use /review.');
      UPDATE skills SET abstractness_category = 'testing' WHERE name = 'review';
    `)
    const keys = ['acme/tools/deploy', 'acme/tools/review', 'acme/solo/only', 'acme/solo/gone', 'mirror/tools/deploy']
    retrieve.mockResolvedValue({ keys, scoreByKey: new Map(keys.map((key, index) => [key, 1 - index / 10])), mode: 'lexical' })
    const plans: string[] = []
    const db = new Proxy(h.db, {
      get(target, property, receiver) {
        if (property !== 'prepare')
          return Reflect.get(target, property, receiver)
        return (sql: string) => {
          const statement = target.prepare(sql)
          return {
            ...statement,
            bind(...values: unknown[]) {
              plans.push(plan(sql, values))
              return statement.bind(...values)
            },
          }
        }
      },
    })
    const event = { context: { platform: { db } } } as unknown as H3Event
    const opts = { search: 'needle', includeDependencies, limit: 2 }
    const first = await querySkills(event, opts)
    const second = await querySkills(event, { ...opts, page: 2 })
    const unique = await querySkills(event, { ...opts, uniqueOwners: true })
    const scoped = await querySkills(event, { ...opts, owner: 'acme', repo: 'solo' })
    const filtered = await querySkills(event, { ...opts, category: 'testing' })

    expect(first.items.map(skill => skill.registryPath)).toEqual(['/gh/acme/tools/deploy', '/gh/acme/tools/review'])
    expect(first.items[0]).toMatchObject({ sourceCount: 2, alternateSources: [{ owner: 'mirror', repo: 'tools', slug: 'mirror/tools/deploy' }] })
    expect(first.items[0]?.dependencies).toEqual(includeDependencies ? ['review'] : undefined)
    expect(first).toMatchObject({ total: 3, page: 1, pages: 2, facets: [{ owner: 'acme', count: 3 }], mode: 'lexical' })
    expect(second.items.map(skill => skill.registryPath)).toEqual(['/gh/acme/solo'])
    expect(second).toMatchObject({ total: 3, page: 2, pages: 2, facets: first.facets })
    expect(unique.items.map(skill => skill.registryPath)).toEqual(['/gh/acme/tools/deploy'])
    expect(unique).toMatchObject({ total: 1, facets: [{ owner: 'acme', count: 1 }] })
    expect(scoped.items.map(skill => skill.registryPath)).toEqual(['/gh/acme/solo'])
    expect(scoped.total).toBe(1)
    expect(filtered.items.map(skill => skill.registryPath)).toEqual(['/gh/acme/tools/review'])
    expect(filtered.total).toBe(1)
    expect(plans.join('\n')).toContain('idx_skills_identity_path')
    expect(plans.join('\n')).not.toMatch(/SCAN (?:s|repo_skills)\b/)
  })

  it('finds category members through the partial category index', () => {
    h = createSqliteD1(allMigrations())
    const { sql, params } = clusterMembersSql(COLUMNS, ['testing', 'ci-cd'], [])

    const detail = plan(sql, params)

    expect(detail).toContain('idx_skills_category_members')
    expect(detail).not.toMatch(/SCAN (s|r)\b/)
  })

  it('finds pinned skills through the owner, repo and name expression index', () => {
    h = createSqliteD1(allMigrations())
    const { sql, params } = clusterMembersSql(COLUMNS, [], ['acme/skills/deploy', 'acme/skills/review'])

    const detail = plan(sql, params)

    expect(detail).toContain('idx_skills_identity_path')
    expect(detail).not.toMatch(/SCAN s\b/)
  })

  it('joins community users to their skills without a skills scan', () => {
    h = createSqliteD1(allMigrations())

    const detail = plan(COMMUNITY_DIRECTORY_SQL, [])

    expect(detail).toContain('idx_skills_owner_nocase')
    expect(detail).not.toMatch(/SCAN s\b/)
  })

  it('seeks the newest update of each skill for the recent updates feed', () => {
    h = createSqliteD1(allMigrations())

    const detail = plan(RECENT_UPDATES_SQL, [0, 6, 72])

    expect(detail).toContain('idx_activity_skill_latest')
    expect(detail).not.toMatch(/SCAN (activity|latest)\b/)
  })

  it('covers loadLinkableRepoSkillNames via idx_skills_repo_resolved_name without table lookups or sort', () => {
    h = createSqliteD1(allMigrations())

    const detail = plan(
      'SELECT name FROM skills WHERE owner = ? AND repo = ? AND source_resolved = 1 ORDER BY name',
      ['acme', 'skills'],
    )

    expect(detail).toContain('COVERING INDEX idx_skills_repo_resolved_name')
    expect(detail).not.toContain('TEMP B-TREE')
  })

  it('seeks repo_star_surges by detected_at via idx_repo_star_surges_detected', () => {
    h = createSqliteD1(allMigrations())

    const detail = plan(
      `WITH surged_repos AS (
         SELECT DISTINCT owner, repo
         FROM repo_star_surges INDEXED BY idx_repo_star_surges_detected
         WHERE detected_at >= ?1
       ),
       single_skill_repos AS (
         SELECT s.owner, s.repo, MIN(s.name) AS slug, MIN(s.display_name) AS display_name
         FROM surged_repos
         CROSS JOIN skills s ON s.owner = surged_repos.owner AND s.repo = surged_repos.repo
         WHERE s.source_resolved = 1
         GROUP BY s.owner, s.repo
         HAVING COUNT(*) = 1
       )
       SELECT r.owner, r.repo, r.slug, g.latest_gain
       FROM repo_star_surges g
       JOIN single_skill_repos r ON r.owner = g.owner AND r.repo = g.repo
       WHERE g.detected_at >= ?1`,
      [1_700_000_000],
    )

    expect(detail).toContain('idx_repo_star_surges_detected')
    expect(detail).not.toContain('SCAN repo_star_surges')
  })

  it('drives recent-publishes from idx_activity_home_feed without sorting all official history', () => {
    h = createSqliteD1(allMigrations())

    const detail = plan(
      `SELECT a.owner, a.name, a.occurred_at
       FROM activity a
       CROSS JOIN skills s ON s.owner = a.owner AND s.repo = a.repo AND s.name = a.name
       CROSS JOIN repos r ON r.owner = a.owner AND r.repo = a.repo
       WHERE a.type = 'skill_published'
         AND a.owner IN (SELECT value FROM json_each(?))
       ORDER BY a.occurred_at DESC
       LIMIT 12`,
      ['["anthropics","nuxt"]'],
    )

    expect(detail).toContain('idx_activity_home_feed')
    expect(detail).not.toContain('TEMP B-TREE FOR ORDER BY')
  })

  it('drives leaderboard page and count queries from skill_repo_eligibility without scanning repos', () => {
    h = createSqliteD1(allMigrations())

    const pagePlan = plan(SKILLS_LEADERBOARD_PAGE_SQL, [50, 0])
    expect(pagePlan).toContain('idx_skill_repo_eligibility_status')
    expect(pagePlan).not.toContain('repos_broken_idx')

    const countPlan = plan(SKILLS_LEADERBOARD_COUNT_SQL, [])
    expect(countPlan).toContain('idx_skill_repo_eligibility_status')
    expect(countPlan).not.toContain('repos_broken_idx')
    expect(countPlan).not.toContain('TEMP B-TREE FOR ORDER BY')
  })

  it('seeks skill_generated primary key in getGeneratedBatch instead of scanning all rows of a kind', async () => {
    h = createSqliteD1(allMigrations())
    h.raw.prepare(`
      INSERT INTO skill_generated (owner, repo, name, kind, sha, payload, generated_at)
      VALUES ('acme', 'tools', 'one', 'tags', 'sha1', '{"tags":["vue"]}', '2026-10-01T00:00:00Z'),
             ('acme', 'tools', 'two', 'tags', 'sha2', '{"tags":["nuxt"]}', '2026-10-01T00:00:00Z')
    `).run()

    const detail = plan(
      `SELECT * FROM skill_generated WHERE (owner, repo, name) IN (VALUES (?, ?, ?), (?, ?, ?)) AND kind = ?`,
      ['acme', 'tools', 'one', 'acme', 'tools', 'two', 'tags'],
    )
    expect(detail).toContain('sqlite_autoindex_skill_generated_1')
    expect(detail).not.toContain('idx_skill_generated_kind')

    const map = await getGeneratedBatch<{ tags: string[] }>(
      h.db,
      [{ owner: 'acme', repo: 'tools', name: 'one' }],
      'tags',
    )
    expect(map.get('acme/tools/one')?.payload).toEqual({ tags: ['vue'] })
    expect(map.size).toBe(1)
  })

  it('counts active X refresh tiers via partial index idx_x_posts_refresh', () => {
    h = createSqliteD1(allMigrations())

    const detail = plan(
      `SELECT refresh_tier, COUNT(*) AS n FROM x_posts WHERE platform = 'x' AND refresh_tier != 'frozen' GROUP BY refresh_tier`,
      [],
    )

    expect(detail).toContain('idx_x_posts_refresh')
    expect(detail).not.toContain('SCAN x_posts')
  })

  it('returns admitted and probe-exception skills from queryAllSkillsForSitemap when admissions are populated', async () => {
    h = createSqliteD1(allMigrations())
    h.raw.exec(`
      INSERT INTO repos (owner, repo, stars, repo_kind) VALUES ('acme', 'tools', 100, 'creator'), ('agg', 'dump', 500, 'aggregator');
      INSERT INTO skills (owner, repo, name, display_name, slug, seo_indexable, source_resolved, current_sha)
      VALUES
        ('acme', 'tools', 'admitted', 'Admitted', 'acme/admitted', 1, 1, 'sha-1'),
        ('acme', 'tools', 'unadmitted', 'Unadmitted', 'acme/unadmitted', 1, 1, 'sha-2'),
        ('acme', 'tools', 'probe-only', 'Probe Only', 'acme/probe-only', 0, 1, 'sha-3'),
        ('agg', 'dump', 'agg-skill', 'Agg', 'agg/agg-skill', 1, 1, 'sha-4');
      INSERT INTO skill_trending_admissions (owner, repo, name, admitted_at, first_board)
      VALUES
        ('acme', 'tools', 'admitted', 1000, 'week'),
        ('acme', 'tools', 'probe-only', 1000, 'probe'),
        ('agg', 'dump', 'agg-skill', 1000, 'week');
    `)

    const entries = await queryAllSkillsForSitemap(h.db)
    expect(entries).toEqual([
      { name: 'admitted', owner: 'acme', repo: 'tools', repoSkillCount: 3, revision: 'sha-1' },
      { name: 'probe-only', owner: 'acme', repo: 'tools', repoSkillCount: 3, revision: 'sha-3' },
    ])
  })

  it('checks AI generation backlog via covering partial indexes without scanning all skills', async () => {
    h = createSqliteD1(allMigrations())
    const plans: string[] = []
    const db = new Proxy(h.db, {
      get(target, property, receiver) {
        if (property !== 'prepare')
          return Reflect.get(target, property, receiver)
        return (sql: string) => {
          const statement = target.prepare(sql)
          return {
            ...statement,
            bind(...values: unknown[]) {
              plans.push(plan(sql, values))
              return statement.bind(...values)
            },
          }
        }
      },
    })

    expect(await countMissingGeneratedSkills(db, 'embedding')).toBe(0)
    expect(await countMissingGeneratedSkills(db, 'abstractness')).toBe(0)
    expect(await selectMissingGeneratedSkills(db, 'embedding', 20)).toEqual([])
    expect(await selectMissingGeneratedSkills(db, 'abstractness', 20)).toEqual([])

    expect(plans).toHaveLength(4)
    for (const detail of plans) {
      expect(detail).toContain('COVERING INDEX idx_skills_ai_eligible')
      expect(detail).toContain('COVERING INDEX idx_skill_generated_runtime_freshness')
      expect(detail).not.toContain('repos_broken_idx')
      expect(detail).not.toMatch(/SCAN (?:s|generated)\b/)
    }
  })

  it('defers owner name lookups in querySkills until after LIMIT paging', async () => {
    h = createSqliteD1(allMigrations())
    h.raw.exec(`
      INSERT INTO owners (owner, name) VALUES ('acme', 'Acme Corp');
      INSERT INTO repos (owner, repo, stars, repo_kind) VALUES ('acme', 'tools', 100, 'creator');
    `)
    const insert = h.raw.prepare(`INSERT INTO skills
      (owner, repo, name, display_name, slug, source_resolved, modified_at, rendered_raw)
      VALUES ('acme', 'tools', ?, ?, ?, 1, ?, '# Body')`)
    for (let index = 0; index < 40; index++) {
      const name = `skill-${String(index).padStart(2, '0')}`
      insert.run(name, name, `acme/tools/${name}`, 1_700_000_000 + index)
    }

    let ownerReads = 0
    h.raw.function('tracked_owner_name', (value: unknown) => {
      ownerReads++
      return value
    })
    h.raw.exec(`CREATE TEMP VIEW owners AS
      SELECT owner, tracked_owner_name(name) AS name FROM main.owners`)

    const event = { context: { platform: { db: h.db } } } as unknown as H3Event
    const result = await querySkills(event, { sort: 'updated', limit: 5, page: 1 })

    expect(result.total).toBe(40)
    expect(result.items).toHaveLength(5)
    expect(result.items[0]?.name).toBe('skill-39')
    expect(result.items[0]?.authorName).toBe('Acme Corp')
    // Only the 5 returned rows should hydrate author_name, not all 40 sorted candidates.
    expect(ownerReads).toBeLessThanOrEqual(5)
  })
})
