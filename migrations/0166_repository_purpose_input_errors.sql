-- A purpose classification the AI gateway rejects as a user input error
-- reproduces for the same evidence, so re-enqueueing it daily only burned the
-- job's five attempts (boshi-xixixi/traeskill, seven consecutive days). The
-- recorded rejection blocks scheduling until the repository pushes, the
-- prompt changes, or the model changes. Transient gateway errors, such as the
-- 7005 billing error, never write a row and keep their normal retry clock.
CREATE TABLE repository_purpose_input_errors (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  code INTEGER NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  prompt_version TEXT NOT NULL,
  model_id TEXT NOT NULL,
  failed_at INTEGER NOT NULL,
  PRIMARY KEY (owner, repo)
);
