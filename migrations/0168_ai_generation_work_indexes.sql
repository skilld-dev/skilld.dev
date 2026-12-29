-- Partial covering indexes for hourly AI generation backlog discovery.
--
-- Production D1 insights (2026-12-13) measured:
--   - `selectMissingGeneratedSkills`: 86.8 s/24h (1,378 ms avg, 3.27M rows)
--   - `countMissingGeneratedSkills`: 2,504 ms single query at :15:33 UTC
-- Both drove from `repos_broken_idx` across all ~30.8k skills rows (2.08 GB)
-- and probed `skill_generated` table rows, saturating D1's 10 s resource window
-- (SKILLD-68, SKILLD-6B).

CREATE INDEX IF NOT EXISTS idx_skills_ai_eligible
  ON skills (seo_indexable, rendered_status, owner, repo, name, current_sha)
  WHERE seo_indexable = 1
    AND rendered_status = 'ok'
    AND current_sha IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_skill_generated_runtime_freshness
  ON skill_generated (
    kind,
    owner,
    repo,
    name,
    sha,
    json_extract(payload, '$.promptVersion')
  )
  WHERE kind IN ('embedding', 'abstractness');

PRAGMA optimize;
