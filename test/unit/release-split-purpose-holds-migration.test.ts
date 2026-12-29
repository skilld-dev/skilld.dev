import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { allMigrations, createSqliteD1 } from './helpers/d1-sqlite'

const MIGRATION = 'migrations/0171_release_split_purpose_holds.sql'

it('releases only parked rows the combined purpose rule admits', () => {
  const sqlite = createSqliteD1(allMigrations().filter(path => path < MIGRATION))
  try {
    const entries = (software: number, skillPack: number, directory: number) => JSON.stringify({
      probabilities: [
        { value: 'software', probability: software },
        { value: 'skill-pack', probability: skillPack },
        { value: 'directory', probability: directory },
      ],
    })
    const seed = (repo: string, answer: string | null, heldReason = 'repository_purpose_review_required') => {
      sqlite.raw.prepare(
        `INSERT INTO discovery_ledger (source, owner, repo, evidence_url, evidence_text, first_seen_at, last_seen_at, status, held_reason)
         VALUES ('x', 'acme', ?, 'https://x.com/a/status/1', 'evidence', 1, 1, 'pending', ?)`,
      ).run(repo, heldReason)
      if (answer) {
        sqlite.raw.prepare(
          `INSERT INTO repository_purpose (owner, repo, purpose, probability, reason, model, model_id, source_commit, prompt_version, evidence, answer, evaluated_at)
           VALUES ('acme', ?, 'uncertain', 0.6, 'Low probability requires human review.', 'm', 'm', ?, 'v', '{}', ?, 1)`,
        ).run(repo, 'a'.repeat(40), answer)
      }
    }
    seed('split', entries(0.7, 0.1, 0.2))
    seed('split-map', JSON.stringify({ probabilities: { 'software': 0.62, 'skill-pack': 0.33, 'directory': 0.05 } }))
    seed('directory', entries(0.2, 0.12, 0.68))
    seed('no-answer', 'null')
    seed('no-finding', null)
    seed('oversized', entries(0.5, 0.5, 0), 'oversized')
    seed('stored', entries(0, 0, 1))
    sqlite.raw.exec(`INSERT INTO skills (owner, repo, name, slug, display_name) VALUES ('acme', 'stored', 's', 'acme/s', 'S')`)

    sqlite.raw.exec(readFileSync(MIGRATION, 'utf8'))

    expect(sqlite.raw.prepare(`SELECT repo FROM discovery_ledger WHERE held_reason IS NULL ORDER BY repo`).all().map(row => row.repo))
      .toEqual(['split', 'split-map', 'stored'])
    expect(sqlite.raw.prepare(`SELECT DISTINCT status FROM discovery_ledger`).all()).toEqual([{ status: 'pending' }])
  }
  finally { sqlite.close() }
})
