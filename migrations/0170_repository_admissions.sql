-- One human decision per Repository the purpose gate holds.
--
-- `repo_trust_overrides` was the only way past the gate for an organization,
-- and its positive tiers also make Skills eligible for search indexing and the
-- curated lists. An admission lists the Repository and grants no trust.
CREATE TABLE repository_admissions (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('admitted', 'rejected')),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  reviewed_by TEXT NOT NULL CHECK (length(trim(reviewed_by)) > 0),
  reviewed_at INTEGER NOT NULL,
  PRIMARY KEY (owner, repo)
);
