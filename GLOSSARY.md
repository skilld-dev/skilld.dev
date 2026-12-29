# Glossary

Canonical vocabulary for skilld.dev. Every user-visible string, public API name, doc heading, and route segment uses these terms and no synonyms.

Shared terms match the skilld CLI glossary (`skilld-dev/skilld/GLOSSARY.md`). That file wins for CLI commands, protocol types, and source status values. This file owns what a concept is called. [`COPY.md`](COPY.md) owns how a sentence says it, including the register per context and the banned language. The URL canonicals these terms resolve to, and the layer that owns each one, live in [`docs/arch/README.md`](docs/arch/README.md).

## Map

| Term | Owner | Relation | Customer word |
| --- | --- | --- | --- |
| Skill | GitHub Repository, `layers/registry` | Repository 1—N Skill | "skill" |
| Agent | the user's tool | Agent 1—N Agent target | "your agent" |
| Repository | GitHub | Repository 1—N Skill | "repository" |
| repository purpose | `repository_purpose`, `layers/registry` | Repository 1—1 current machine finding, enforced by primary key | not shown |
| repository admission | `repository_admissions`, `layers/registry` | Repository 1—1 current human decision, enforced by primary key | "waiting for review" while undecided |
| Artifact | skilld.dev API | Skill commit 1—1 Artifact | not shown |
| linked file | Artifact attestation | Artifact 1—N linked file | not shown |
| symbolic link | Skill folder, `symbolic-links` check result | Skill folder 1—N symbolic link | not shown |
| source status | lockfile, skilld.dev API | Artifact 1—1 source status | "Verified", "Unverified", "Local" |
| run | skilld CLI | Skill 1—1 run command | "run" |
| demo | Skill page, homepage | Skill 1—N demo | "demo" |
| preview | lifecycle step, launch and pitch copy | demo 1—1 preview step | "Preview" |
| install | skilld CLI | Skill 1—1 install command | "install" |
| fork | Agent, Skill page | Skill 1—N local copy | "fork" |
| lockfile | skilld CLI | project 1—1 lockfile | "lockfile" |
| curator | `layers/collections`, `/@login` | curator 1—N collection | "curator" |
| collection | `layers/collections`, `/@login/slug` | collection N—N Skill | "collection" |
| watch | `layers/identity` | account N—N Repository or collection | "watch" |
| Skill updates | `layers/identity` email | account 1—1 monthly email schedule | "Skill updates" |
| track | `/skills/<slug>`, `layers/registry`, MCP `list_tracks` and `get_track` | track 1—N Skill | "track" |
| comparison | `/compare/<slug>`, `layers/marketing` | comparison N—N Skill | "comparison" |
| trending | `/skills/trending`, ADR-0004 | Repository 1—N social mention | "trending" |
| trending award | `skill_trending_awards`, ADR-0011 | Skill 1—N trending award | "#3 trending" |
| registry | skilld.dev | one | "skilld" |
| skilld token | `cli_tokens`, `layers/identity` | Author 1—N token | "skilld token" |
| provenance | Skill detail, cards | Skill 1—1 author and source link | "written by", "source" |
| behavior | `skilld-protocol/behaviors`, Skill page | Skill 1—N behavior | "Skill behaviors" |
| behavior reading | `behavior-review` check result, Skill page, skilld CLI | behavior match 1—1 behavior reading | "model reading" |
| Skillgen | `workers/skill-harness`, `/skillgen` | Repository 1—N pull request | "Skillgen" |
| bootstrap run | `workers/skill-harness`, `/skillgen` | package 1—1 bootstrap run | "bootstrap run" |
| task search | search box, `layers/registry` | sentence 1—N Skill | "Find skills for this task" |

Collisions

- "Verified" names a source status only. Never a safety claim, never a sync time.
- "curator" and "author" both surface on profile pages. A curator assembles collections. An author writes a Skill.
- "Preview" names watching a demo. "Preview the weekly" names an email preview. Neither is ever a run.

## Terms

### Skill

**Is:** a directory with a `SKILL.md` that follows the Agent Skills specification, written by a maintainer in their own Repository.

**Never:** prompt, plugin, extension, module, guide.

**Casing:** `Skill` in new product prose. Existing UI uses lowercase `skill`; see Open questions.

### Agent

**Is:** the coding tool that reads Skills: Claude Code, Codex, Cursor, Gemini CLI, and the rest of the CLI's targets.

**Never:** client, tool, editor, IDE.

**Casing:** `Agent` in prose, "your agent" in UI.

### Repository

**Is:** a GitHub repository that contains one or more Skills. The source of truth.

**Never:** package host, registry entry. `repo` stays in identifiers and existing UI labels.

### repository purpose

**Is:** a model's reading of what a Repository primarily publishes, with source evidence at one commit.

**Values:** `skill-pack`, `software`, `directory`, `mirror`, `uncertain`. File counts do not decide these values.

**Use for:** recorded machine evidence and holding new directory or mirror admissions for human review.
It grants no trust or search indexing. Existing Skills retain source refresh.

**Never:** indexing repository, indexing report, repository quality, admission decision.

**Casing:** lowercase in prose. Internal identifiers use `repositoryPurpose` or `repository_purpose`.

### repository admission

**Is:** a person's decision to admit or reject a Repository that its repository purpose holds.

**Values:** `admitted`, `rejected`.

**Use for:** letting a held Repository into the registry. It grants no trust tier and no search indexing.

**Never:** approval, trust override, verification.

**Casing:** lowercase in prose. Internal identifiers use `repositoryAdmission` or `repository_admissions`.

### Artifact

**Is:** immutable Skill bytes resolved from one exact source commit, delivered by the skilld.dev API to the skilld CLI.

**Never:** hosted Skill, registry package, upload.

### source status

**Is:** the recorded provenance state for an installed Skill: `verified`, `local`, or `unverified`.

**Use for:** the receipts panel and lockfile values. "Verified" means the Artifact attestation checked out.

**Never:** safety state, trust score, "verified safe", a sync timestamp.

### run

**Is:** `skilld run`. The Agent reads the Skill for the current session and nothing lands on disk. The default command on every Skill surface.

**Marketing phrase:** "run once off", in pitch copy such as "No more skill bloat: run once off, fork, or install". It names the same path. UI labels and commands keep "run".

**Never:** try, use once, ephemeral. Preview is the demo step, never a run.

### demo

**Is:** one recorded run of a Skill: a fixed prompt, the output an Agent made with the Skill, and how it was recorded (Agent, model, Skill commit, date). A human approves each one before it ships.

**Use for:** the Demo panel on the Skill page, the homepage demo section, a demo page at `/skills/demos/<owner>/<repo>/<name>`, and "live demo" for the sandboxed output page.

**Never:** example output, showcase, sample. Preview names the step of watching a demo, never the demo itself.

**Rule:** a demo shows the Agent's output, never the Skill author's work. It always names how it was recorded.

**Placement:** a demo shows on its Skill page, the homepage, `/skills/demos`, and its own demo page. A Skill page only demo shows on its Skill page alone.

**Groups:** demos group by what the Skill makes, on `/skills/demos`: films and launch videos, landing pages, UI components, and diagrams and explainers. A group is not a track: tracks sort Skills by kind of work.

**Writing:** a demo can show Markdown documents. Each document keeps its original, the rewrite without a Skill, and the Skill output.
UI fixtures are labelled Example data. They are not recorded runs or evaluation results.

### preview

**Is:** the step of watching a Skill's demo before running it. A preview never executes a Skill.

**Use for:** the lifecycle step label (Find, Preview, Run, Watch) in launch, pitch, and social copy. UI panels keep "Demo".

**Never:** a synonym for run, try, or dry run.

**Collides with:** demo and the weekly email preview. A demo is the recorded run. Preview is the step of watching it. "Preview the weekly" links to `/weekly/preview`, an email preview. That route is frozen.

### install

**Is:** `skilld install`. Skill files land in the project and the lockfile records them. The opt-in second step.

**Never:** add, download.

### fork

**Is:** copying a Skill at one source commit into editable local files, with author credit and licence preserved.

**Use for:** an Agent request followed by a local Skill install. Upstream updates do not replace the local copy.

**Never:** run, remote install, GitHub repository fork unless explicitly requested.

**Casing:** `fork` in prose. It is an Agent workflow, not a CLI command.

### lockfile

**Is:** the file the skilld CLI writes to record installed Skills, their commits, and source status.

**Never:** manifest, registry file.

### curator

**Is:** a developer who assembles one or more collections. Identity is their GitHub login at `/@login`.

**Use for:** collection pages, the `/community` directory, "Browse curators".

**Never:** creator, publisher (for a person), "the Community" as a proper noun.

### track

**Is:** a page of Skills for one kind of work a developer wants done, at `/skills/<slug>`. A person writes its label, its second-person line and its pinned Skills; a classifier category fills in the depth beneath them.

**Use for:** "hand-picked" names a track's pinned Skills in UI copy. "Pinned" stays in the code.

**Never:** cluster, category, outcome, topic, use case (in UI). `CLUSTERS` and `abstractness_category` are the internal names and stay in the code.

**Frozen identifiers:** the MCP tools `list_tracks` and `get_track`. Agents and directory listings call them by name, so a rename breaks every connected app.

**Collides with:** collection. A track is ours, permanent, and one per kind of work. A collection belongs to a curator, at `/@login/slug`, and any number can exist.

### collection

**Is:** a curated set of Skills assembled by a curator, with a reason per Skill, at `/@login/slug`.

**Never:** preset, pack, bundle, kit, stack (in UI).

### comparison

**Is:** an editorial article comparing Skills for one concrete task, at `/compare/<slug>`.

**Use for:** dated, source-backed tradeoffs and conditional recommendations.

**Never:** versus page, alternatives page (as pillar names), ranking, benchmark (without measured output evidence).

**Collides with:** track and collection. A comparison explains a choice; a track lists Skills; a collection belongs to a curator.

### watch

**Is:** subscribing to a Repository or collection so the Skill updates email reports its changes. The Loop 2 verb.

**Never:** follow, star, subscribe, sync.

### Skill updates

**Is:** the monthly email showing commits affecting Skills in watched Repositories. The user can turn it off.

**Use for:** the email, its preview, and account email settings. Add "monthly" when stating its schedule.

**Never:** digest, newsletter, notification, alert as names for this email. "The weekly" is the separate weekly email.

**Identifiers:** existing `digest` routes, database fields, and API values keep their technical names. Cryptographic digests name a separate concept.

### trending

**Is:** Skills ranked by devs talking about them on X and Bluesky (ADR-0004). Never by installs.

**Marketing phrase:** "hyped", as in the "Stay hyped" pitch line. It names the same social signal.

**Never:** popular, hot, top, leaderboard.

### trending award

**Is:** the best rank a Skill reached on the `week` or `month` trending board in one calendar period (ADR-0011). It stays after the Skill leaves the board. Only a row with a post or a star surge earns one.

**Format:** `#3 trending · Sep 2026` on a chip or a README badge. `#3 trending, week of 29 Sep 2026` in full.

**Never:** trophy, medal, achievement, honor, top pick.

### registry

**Is:** skilld.dev, the curated index of Skills and the discovery MCP server.

**Never:** marketplace, store, hub, catalog (in UI).

### skilld token

**Is:** a credential for account operations, used by the skilld CLI or a script.
Created through sign-in or the token form. Public operations need no token.

**Never:** CLI token, API token, API key (for this credential).
Existing route paths, table names, and protocol fields keep their identifiers.

**Casing:** lowercase in prose.

### provenance

**Is:** who wrote a Skill and the exact `SKILL.md` in their Repository. The quality signal.

**Use for:** "written by {user}" on user pages, "published by {org}" on organization pages, source links.

**Never:** trust score, verification tier, "curated by" for an author.

### behavior

**Is:** one thing a Skill's files ask an Agent to do, found by a fixed text pattern from `skilld-protocol/behaviors`. The skilld CLI applies the same rules.

**Use for:** the "Skill behaviors" panel and rail. A behavior marked "Needs approval" stops `skilld run` until the user approves it. The Skill page reads only SKILL.md and file names.

**Never:** permission, capability, risk, threat, scan result, "safe", "secure". No match never means the Skill does nothing.

### behavior reading

**Is:** a language model's reading of one match of a behavior marked "Needs approval": what the matched line does where it stands, as one of five verdicts, with a reason of at most 20 words. The `behavior-review` check result carries the readings of one Artifact. See ADR-0016.

**Verdicts:** Instruction, Quoted example, Prohibition, Documentation, Unclear.

**Use for:** the line under a match in the Skill behaviors panel, and the CLI approval message. Always say a language model wrote it, and that it changes no approval.

**Never:** review result, AI review, verdict (as the noun in UI), clearance, scan, audit, "safe", "cleared", "false positive". A reading never removes the approval a behavior needs.

**Collides with:** behavior. A behavior is the pattern match, and it decides the approval. A reading only annotates one match.

### Owner

**Is:** the GitHub organization or user that hosts Skill Repositories. A proxied entity, never a row skilld.dev owns. Lives at `/gh/[owner]`.

**Never:** author (that is skilld's own namespace), org (bare), account, publisher.

**Casing:** `Owner` in prose, `owner` in identifiers and route segments.

### Author

**Is:** a person with a GitHub login who publishes collections on skilld.dev. Native to this site, backed by D1, identity from GitHub OAuth. Lives at `/@<github-login>`.

**Use for:** the entity behind a collection. `curator` is the customer word for the same person when the sentence is about the collections they built.

**Never:** user, creator, publisher, profile.

**Casing:** `Author` in prose, `author` in identifiers.

### Harness

**Is:** the `@skilld/harness` package that runs skilld-maintained Skills with strict output checks.

**Never:** runner, executor, sandbox.

### skilld-maintained Skill

**Is:** a Skill the skilld project maintains for generation, review, search, or install guidance.

**Use for:** those Skills only. It is not a registry admission and confers nothing on a third-party Skill.

**Never:** official Skill, first-party Skill, verified Skill (`verified` is a source status).

### Artifact attestation

**Is:** a signed claim linking an Artifact to its Repository, commit, contents, and check results.

**Never:** signature (bare), certificate, receipt.

### trusted root

**Is:** the list of signing keys an Artifact attestation may use, each signed by an offline root key. Each skilld CLI release pins one root key and fetches that root by its id.

**Never:** keyring, trust store, certificate chain.

### linked file

**Is:** a Skill file the Artifact attestation lists by path, size, and Git blob SHA, without packing its bytes. The skilld CLI reads it from GitHub at the attested commit and checks it against that SHA. Only a CLI that sends `Skilld-Capabilities: linked-files` gets one. See ADR-0013.

**Never:** external file, remote asset, download, attachment.

### omitted file

**Is:** a Skill file left out of an Artifact for a size limit. The `omitted-files` check result names each one. A CLI that reads linked files gets a large file as a linked file instead.

**Never:** skipped file, excluded file, dropped file.

### symbolic link

**Is:** a Git tree entry of mode `120000` whose blob holds a path. A build packs the files a link in the Skill folder names at the link path, or leaves the link out. The `symbolic-links` check result lists each one. See ADR-0014.

**Never:** linked file (that is a file the CLI reads from GitHub), alias, shortcut, symlink in prose.

### check result

**Is:** one named check, its version, its finding, and its outcome for one Artifact.

**Never:** test result, scan, audit.

### package skill

**Is:** a Skill tied to one npm package, drafted with the skilld-maintained `generate-package-skill` Skill and owned, edited, and published by its maintainer in their own Repository.

**Never:** platform-authored. The platform publishes no Skills; `VISION.md` anti-scope 1 fixes that.

**Casing:** lowercase in prose and UI.

### Skillgen

**Is:** the `skilld-skillgen` GitHub App. After each release tag, it opens a pull request that updates a package skill. The maintainer reviews it and decides what merges.

**Use for:** the App and its per-repository switch. A maintainer turns Skillgen on for each repository on their account page, and it runs nowhere else. It supports npm packages only.

**Never:** bot (in UI copy), skill generator, auto-update.

**Casing:** `Skillgen` in prose and UI. `skilld-skillgen` only where GitHub shows the App's name.

### bootstrap run

**Is:** the first Skillgen run for an npm package that has no Skill. A separate review must accept the Skill. Then Skillgen opens a pull request that adds it, lists it in the package's `files`, and adds the skilld.dev badge to the README. If the review confirms package bugs, Skillgen also opens one issue that lists them.

**Use for:** that first run only. Each later release tag updates the Skill.

**Never:** onboarding, scaffold, first-time setup.

**Status:** planned. `docs/work/EXECUTE-skillgen-bootstrap.md` owns the work.

### guide skill

**Is:** a curation tag for a Skill not tied to a package. Distributed as a git Skill, tagged for filtering in browse views.

**Never:** tutorial, article, doc.

**Casing:** lowercase in prose and UI.

### project install

**Is:** installing into the current repository. The default.

**Use for:** the UI label `Project`.

**Never:** local.

### global install

**Is:** installing into the Agent's home directory, so every project sees the Skill.

**Use for:** the UI label `Global`. "Teach your agent skilld" is the promo label for `npx skilld install skilld --global`, which installs the skilld Skill globally. "Teach" appears only in that label and never replaces "install".

**Never:** system-wide.

### weekly

**Is:** the weekly email with distinct trending Skills. New accounts choose during onboarding; both recurring email choices start unchecked.
Existing accounts keep their saved choices.

**Use for:** "the weekly", lowercase. It sits beside **Skill updates**, which is the separate watched-Repository email. They are not the same send.

**Never:** newsletter, roundup, trending Skill updates.

### task search

**Is:** the search box action for a sentence. A language model runs a few registry searches for the task and keeps the Skills that fit. It only filters and orders search results; it never adds a Skill. It runs only when a visitor selects "Find skills for this task".

**Use for:** that action, its status messages in the search panel, and the privacy page. The route is `POST /api/skills/task-search`.

**Never:** AI search, smart search, deep search, agent search, ask skilld. Those sell the model as the product, and VISION.md says skilld is not AI-powered.

## Naming new things

- Name a feature descriptively, not cleverly. "Stack selector", never "StackMatch".
- No trademark-style capitalisation for a feature. Never "Smart Collections".
- A CLI command is lowercase: `skilld run`, `skilld install`, `skilld update`.

## Banned

| Never | Use instead | Why |
| --- | --- | --- |
| follow | watch | One Loop 2 verb |
| sync (user-facing) | import (stars), "Checked GitHub {ago}" (freshness) | Internal jargon; say what happened |
| use once, try | run ("run once off" in pitch copy) | One name for the transient path |
| showcase, sample, example output | demo | One name for a recorded run |
| add (CLI verb) | run or install | v2 grammar |
| popular, install count | starred, stars | Installs never rank or trust |
| verified safe, secure, scanned | name the exact check | An attestation cannot guarantee safety |
| people (audience) | devs | Brand guidelines |
| Community (proper noun) | curators, `/community` route | Unglossed; the route stays |
| named, naming (user copy) | talked about, mentioned | Internal word for the social route |
| AI-powered | (cut) | skilld is not an AI product |

## Open questions

Naming calls this file does not settle. Resolve one, fold the answer in, delete the entry.

1. **`Skill` or `skill` in site UI?**
   The CLI glossary and new v3 copy use `Skill`. Most existing site UI, COPY.md, and meta descriptions use lowercase `skill`.
   - Recase the site to `Skill`, one sweep, touches hundreds of strings.
   - Keep lowercase on the site, record the split as deliberate.
2. **`repo` or `repository` in site UI?**
   The CLI glossary bans `repo`. The site uses `repo` in labels, props, and routes (`/gh/owner/repo`).
   - Ban in new prose only, keep identifiers and routes.
