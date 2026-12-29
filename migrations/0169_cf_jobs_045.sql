-- Align durable jobs indexes with @harlan-zw/nuxt-cf-jobs 0.4.5.
--
-- Add partial expression indexes backing `findPendingSettlements`. The
-- reconcile task reads terminal rows whose settlement is still open
-- (`json_extract(payload, '$._cfJobsSettlement.done') = 0`) inside a
-- terminal timestamp window. Plain standalone jobs never carry the marker,
-- so ordinary inserts and completions add no index writes.
CREATE INDEX IF NOT EXISTS idx_jobs_pending_settlement
  ON jobs(completed_at)
  WHERE completed_at IS NOT NULL AND json_extract(payload, '$._cfJobsSettlement.done') = 0;

CREATE INDEX IF NOT EXISTS idx_failed_jobs_pending_settlement
  ON failed_jobs(failed_at)
  WHERE json_extract(payload, '$._cfJobsSettlement.done') = 0;

PRAGMA optimize;
