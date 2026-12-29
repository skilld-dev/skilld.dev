# Repository purpose

Jev reads repository purpose from bounded source evidence at one Git commit.
The stored finding covers organizations and individual maintainers.
It records directories, mirrors, original Skill packs, software, and uncertain evidence separately.

## Read a finding

```sql
SELECT owner,repo,purpose,probability,reason,model,source_commit,prompt_version,evaluated_at
FROM repository_purpose
WHERE owner='posthog' AND repo='posthog';
```

The `evidence` column holds description, README excerpt, path samples, Skill excerpts, and measured counts.
Counts are null when GitHub truncates the tree. A partial tree never proves a full count.
The `answer` column preserves the typed model answer and option probabilities.
The reason comes from the selected criterion or an explicit uncertainty rule. Jev does not generate prose.

## Admission

The gate adds the `software` and `skill-pack` probabilities of the stored `answer`.
If the total is below 0.8, the Repository requires human review before the ingestion reads all Skill contents.
An `uncertain` finding can pass, because an answer split between those two purposes needs no review.
Existing Skills, human admissions, eligible human decisions, named positive trust overrides, and verified Owners pass without the check.
Repositories that pass continue through the existing rules. They earn no new trust or SEO indexing.
Do not edit a machine finding as approval.
The requester sees that the Repository is waiting for review. The site offers no Retry, because the same finding holds the next request.

Decide held Repositories at `/admin/held-repositories`. Requests come before discoveries.
The decision is one row in `repository_admissions`, with the reviewer, the reason, and the time.

- **Admit** opens the gate for the whole Repository. `sync-reviewed-skill-repos` queues it within five minutes. It grants no trust tier, so it adds no search indexing and no place in the curated lists.
- **Reject** keeps the Repository out. The requester sees that a person decided not to index it.

A rejection also stops a verified Owner's submission and sign-in scan. It never removes Skills that are already indexed.
`reconcileLedger` applies the decision to parked discovery rows, so the discovery holds page does not list purpose holds.
A positive `repo_trust_overrides` row also opens the gate. Record one only when a human approves that trust tier.
The new job checks the human decision before calling Jev. The decision never changes the machine finding.

The default Skills directory retains its separate `skill_repo_focus` screen.
Repository purpose does not replace that screen or the `repo_kind` field.

## Refresh

The hourly task queues up to 15 classification jobs for Repositories with detected Skills.
It checks truncated trees first, then Repositories with more than 100 Skills.
Smaller Repositories with complete trees keep their on-demand admission checks.
The task avoids active jobs and waits one day after a failed job.

Background checks revisit unchanged findings after 30 days.
After a push, a finding becomes eligible when it is one day old.
A different prompt or model can trigger an earlier check.
On-demand admission checks the source commit and keeps its seven-day cache.
The source reader uses one recursive tree request. It never expands a truncated tree.
It streams bounded prefixes from the README and two representative Skills at the same source commit.
Provider or source failures retry through the durable queue. Missing purpose evidence records `uncertain`.
Missing evidence never becomes permission to admit a repository.

## Evaluate a prompt

Prepare a JSON array with `name`, `expected`, and `evidence` for each case.
The evaluator parses each evidence object against the same source limits.
Use public source snapshots and keep reports outside the repository.

```sh
pnpm exec tsx scripts/evaluate-repository-purpose.ts INPUT.json OUTPUT.json
```

Set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` with Workers AI Read access.
Or pass `--binding` to use Wrangler's authenticated remote Workers AI binding.
The evaluator records answers and source evidence. It writes no database rows.
Include a large application, small directory, original Skill pack, mirror, single root Skill, and uncertain evidence.
Include source text that tries to instruct the model. Check that it stays evidence.
If a prompt changes, update `REPOSITORY_PURPOSE_PROMPT_VERSION` and repeat the eval before delivery.

## Cull

A machine finding never removes existing Skills.
Use existing human admission and Skill indexability procedures to remove an unsuitable surface.
Keep the human reason separate from the machine evidence.
