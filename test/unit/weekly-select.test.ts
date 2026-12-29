import { expect, it } from 'vitest'
import { recordWeeklySkillsSent } from '../../layers/identity/server/utils/weekly-history'
import { loadWeeklyTrending } from '../../layers/identity/server/utils/weekly-select'
import { allMigrations, createSqliteD1 } from './helpers/d1-sqlite'

it('fills the weekly with seven fresh GitHub picks without any social posts', async ({ onTestFinished }) => {
  const fixture = createSqliteD1(allMigrations())
  onTestFinished(() => fixture.close())
  const now = 1_760_000_000
  const lastWeek = now - 7 * 86400
  for (let i = 0; i < 8; i++) {
    fixture.raw.prepare('INSERT INTO repos (owner, repo, stars) VALUES (?, ?, ?)').run('owner', `repo-${i}`, 500 - i)
    fixture.raw.prepare(`
      INSERT INTO skills (owner, repo, name, slug, display_name, source_resolved, rendered_skill_path, current_sha)
      VALUES ('owner', ?, 'example', 'example', 'Example', 1, 'example/SKILL.md', ?)
    `).run(`repo-${i}`, 'a'.repeat(40))
  }
  await recordWeeklySkillsSent(fixture.db, {
    windowEnd: lastWeek,
    sentAt: lastWeek,
    skills: [{ owner: 'owner', repo: 'repo-0', slug: 'example' }],
  })

  const picks = await loadWeeklyTrending(fixture.db, now)

  expect(picks.map(pick => pick.repo).sort()).toEqual(['repo-1', 'repo-2', 'repo-3', 'repo-4', 'repo-5', 'repo-6', 'repo-7'])
  for (const pick of picks) {
    expect(pick.reason._tag).toBe('popular')
    expect(pick.sourceUrl).toContain(`github.com/owner/${pick.repo}/`)
  }
})
