import { describe, expect, it } from 'vitest'
import { ABSTRACTNESS_PROMPT_VERSION } from '../../layers/registry/server/utils/ai-generation-work'
import {
  parseRegistryConvergence,
  REGISTRY_CONVERGENCE_SQL,
  registryConvergenceSummary,
} from '../../scripts/lib/registry-convergence'
import { allMigrations, createSqliteD1 } from './helpers/d1-sqlite'

function result(results: Record<string, number>[]) {
  return {
    success: true,
    results,
    meta: {},
  }
}

describe('registry convergence audit', () => {
  it('reports completion when only a repository without Skills remains unstaged', () => {
    const sqlite = createSqliteD1(allMigrations())
    try {
      sqlite.raw.exec(`
        INSERT INTO repos (owner, repo, source_owner, source_repo)
        VALUES ('org', 'active', 'org', 'active'), ('org', 'empty', NULL, NULL);
        INSERT INTO skills (owner, repo, name, slug, display_name, current_sha, rendered_raw, rendered_status, seo_indexable)
        VALUES ('org', 'active', 'example', 'example', 'Example', 'abc', 'content', 'ok', 1);
        INSERT INTO skill_generated (owner, repo, name, kind, sha, payload, generated_at)
        VALUES ('org', 'active', 'example', 'abstractness', 'abc', '{"promptVersion":"${ABSTRACTNESS_PROMPT_VERSION}"}', 1);
      `)
      const rows = REGISTRY_CONVERGENCE_SQL.split(';').filter(sql => sql.trim()).map(sql => ({
        success: true,
        results: sqlite.raw.prepare(sql).all(),
      }))
      const parsed = parseRegistryConvergence(JSON.stringify(rows))
      if (parsed._tag === 'error')
        throw new Error(parsed.reason)
      expect(registryConvergenceSummary(parsed.snapshot)).toEqual({
        _tag: 'complete',
        complete: ['sourceIdentity', 'abstractnessV3'],
        incomplete: [],
      })
    }
    finally { sqlite.close() }
  })

  it('keeps fixed mechanisms separate from unfinished production convergence', () => {
    const parsed = parseRegistryConvergence(JSON.stringify([
      result([{ total_repos: 274, source_identified: 1 }]),
      result([{ eligible: 2771, classifier_v3: 844 }]),
    ]))

    expect(parsed).toEqual({
      _tag: 'ok',
      snapshot: {
        sourceIdentity: { total: 274, current: 1, remaining: 273 },
        abstractnessV3: { total: 2771, current: 844, remaining: 1927 },
      },
    })
  })

  it('returns malformed remote output as an explicit error', () => {
    expect(parseRegistryConvergence('{}')).toEqual({
      _tag: 'error',
      reason: 'malformed_d1_output',
    })
  })

  it('summarizes progress without treating an incomplete backlog as failure', () => {
    expect(registryConvergenceSummary({
      sourceIdentity: { total: 10, current: 4, remaining: 6 },
      abstractnessV3: { total: 8, current: 8, remaining: 0 },
    })).toEqual({
      _tag: 'converging',
      complete: ['abstractnessV3'],
      incomplete: ['sourceIdentity'],
    })
  })
})
