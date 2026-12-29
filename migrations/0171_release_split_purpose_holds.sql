-- The purpose gate held a repository when neither `software` nor `skill-pack`
-- reached 0.8 alone, although both continue through the same admission rules.
-- It now reads their combined probability. Discovery does not resubmit a
-- parked row, so rows held only by the old rule return to the submit queue.
-- Rows that indexed after they were parked return too, and close as `indexed`.
-- An answer lists its probabilities as entries, or as a map from Jev.
UPDATE discovery_ledger
SET held_reason = NULL
WHERE status = 'pending'
  AND held_reason = 'repository_purpose_review_required'
  AND (
    EXISTS (
      SELECT 1 FROM skills s
      WHERE s.owner = discovery_ledger.owner AND s.repo = discovery_ledger.repo
    )
    OR (
      SELECT ROUND(SUM(CASE WHEN entry.type = 'object' THEN json_extract(entry.value, '$.probability') ELSE entry.value END), 6)
      FROM repository_purpose p, json_each(p.answer, '$.probabilities') entry
      WHERE p.owner = discovery_ledger.owner
        AND p.repo = discovery_ledger.repo
        AND (CASE WHEN entry.type = 'object' THEN json_extract(entry.value, '$.value') ELSE entry.key END) IN ('software', 'skill-pack')
    ) >= 0.8
  );
