export const TERMINAL_DISCOVERY_REJECTION_REASONS = [
  'no_supported_skill_paths',
  'root_skill_unsupported',
  'trust_inputs_insufficient',
  'repository_purpose_review_required',
  'repository_admission_rejected',
  'repo fetch 404',
  'repo fetch 410',
  'tree_truncated',
  'repo_too_large_to_index',
] as const

const reasonsSql = TERMINAL_DISCOVERY_REJECTION_REASONS.map(reason => `'${reason.replaceAll('\'', '\'\'')}'`).join(', ')

// Repository jobs record these decisions in failed_jobs for the submission UI.
// A parse rejection includes the Skill path, so it matches by prefix.
export const REGISTRY_JOB_DECISION_SQL = `(
  exception IN (${reasonsSql})
  OR exception LIKE 'skill_parse_rejected:%'
)`
