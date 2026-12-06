-- Accept SHA-1 and SHA-256 commit IDs without changing stored findings.
CREATE TABLE repository_purpose_next (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('skill-pack','software','directory','mirror','uncertain')),
  probability REAL NOT NULL CHECK (probability BETWEEN 0 AND 1),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  model TEXT NOT NULL,
  model_id TEXT NOT NULL,
  source_commit TEXT NOT NULL CHECK (length(source_commit) IN (40,64) AND source_commit NOT GLOB '*[^0-9a-f]*'),
  prompt_version TEXT NOT NULL,
  evidence TEXT NOT NULL CHECK (json_valid(evidence)),
  answer TEXT NOT NULL CHECK (json_valid(answer)),
  evaluated_at INTEGER NOT NULL,
  PRIMARY KEY (owner,repo)
);

INSERT INTO repository_purpose_next
  (owner,repo,purpose,probability,reason,model,model_id,source_commit,prompt_version,evidence,answer,evaluated_at)
SELECT owner,repo,purpose,probability,reason,model,model_id,source_commit,prompt_version,evidence,answer,evaluated_at
FROM repository_purpose;

DROP TABLE repository_purpose;
ALTER TABLE repository_purpose_next RENAME TO repository_purpose;
CREATE INDEX repository_purpose_due_idx ON repository_purpose(evaluated_at);
