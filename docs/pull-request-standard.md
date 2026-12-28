# Pull request standard

The pull request Summary is the source of ticket linkage. Use the owning
ticket in the title for tracked work so it stays visible in squash history.

## Titles

Every pull request, including bot and dependency PRs, uses a Conventional Commit
title:

```text
type(scope): short description
```

Use a lowercase type: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`,
`test`, `build`, `ci`, `chore`, or `revert`. The scope is optional. For a
breaking change, put `!` before the colon. For tracked work, put the uppercase owning ticket ID first in the
description and declare it in Summary. Unticketed or GitHub-issue work can use
the conventional title without a Linear ID. Examples:

```text
fix(auth): correct session expiry
fix(auth): JIF-65 correct session expiry
feat(api)!: require authenticated requests
```

A [verified Dependabot PR](enforcement.md#pull-requests-an-organization-ruleset)
needs only this title; the sections and ticket linkage below do not apply to it.
Set `commit-message.prefix` in `dependabot.yml` so its titles conform.

## Commits

Commits inherit the pull request's ticket linkage. Use the repository's
commit-message convention. A commit may carry a matching subject suffix such as
`(JIF-65)` or an explicit body reference such as `Refs JIF-65`. Declare any
additional Linear ticket explicitly named by either convention in Summary.

Use the PR title and description for the default squash message so trunk history
preserves both the owning ticket and its linkage declaration.

Outside contributors follow the shared
[contributing guide](https://github.com/FantasticDevHQ/.github/blob/main/CONTRIBUTING.md);
keep its Commits and Pull requests sections consistent with this standard.

Use the PR template and fill in these level-two headings exactly once, in order:

| Section  | Required content                                                       |
| -------- | ---------------------------------------------------------------------- |
| Summary  | Resulting behavior and a link to the ticket named in the title.        |
| What     | Concrete changes and scope.                                            |
| Why      | The problem, its impact, and the reason for this approach.             |
| Evidence | Actual verification, results, what they prove, and limitations.        |
| Agent    | Agent name, actual session/thread ID, and session link when available. |

Keep the acceptance checklist after Agent. HTML comments, empty sections, and
placeholders such as `TBD`, `N/A`, and `Pending` do not satisfy the standard.

## Linear linkage

In Summary, declare every ticket the PR works on, on standalone lines outside
comments and code. The validator requires a declaration for every ticket that
any commit references, and for the title ticket when there is one. Several IDs
may follow one word:

```text
Fixes JIF-65, JIF-66
Refs JIF-70
```

| Declaration          | Use                                                                                       |
| -------------------- | ----------------------------------------------------------------------------------------- |
| `Fixes JIF-123`      | The ticket is completed. Linear applies its configured merged status.                     |
| `Refs JIF-123`       | Partial work. Other workflow automation can run, but merge does not apply merged status.  |
| `Relates to JIF-123` | An informational relation with no status automation.                                      |

A raw full Linear issue URL may replace an ID. A GitHub issue reference
(`Fixes #42`, `Refs owner/repo#42` or a full issue URL) satisfies the Summary
declaration for outside contributors; it never substitutes for a Linear ticket
that a commit or the title references. Every target on a declaration line must
be a valid ticket or issue. The validator also accepts
Linear's other documented closing, non-closing, and relation words, such as
`Closes`, `Implements`, `References`, `Part of`, and `Related to`. A PR that works
on no ticket or issue states `No ticket: <reason>` in Summary instead. A feature PR also
links its Linear project.

Linear does not re-detect tickets that were linked by earlier merges into a
feature branch when that branch merges to the default branch. The feature PR's
Summary must list them again; the validator enforces this through the commits.

An ordinary Markdown ticket link is context, not a declaration. Magic words in
PR comments do not create Linear associations. These rules follow
[Linear's GitHub integration documentation](https://linear.app/docs/github).

### One-time Linear setup per team

Native linking requires the correct Linear workspace's GitHub integration with
access to the organization and repository. In Linear, under Settings > Team >
Workflows & automations:

1. Enable **Link commits to issues with magic words**, and add the GitHub push
   webhook that Linear shows. Commit linking works with one GitHub organization.
2. Optionally add branch-specific rules for the PR target branch. For example,
   a merge into `^feat/.*` sets an "Integrated" status and a merge into `main`
   sets Done. Rules apply to target branches only.

Check these when a correctly declared PR or commit does not appear in Linear.
GitHub autolinks, Markdown links, and GitHub issue sync are separate from
Linear's native association.

Evidence must include a reviewer-accessible HTTPS link or fenced test, log, or API
output. Explain which checks passed and what the result demonstrates. A bare
"tests passed" statement, local filesystem path, or promise of future testing does
not count. Keep evidence current after material changes and remove private data.
The automated check validates structure and the presence of proof, not the truth
of a result, ticket existence, link permissions, or whether coverage is sufficient.
Reviewers assess those details.

In Evidence, explicitly declare `UI changes: Yes` or `UI changes: No`.
UI changes require screenshots and/or video of the affected flow, uploaded
through GitHub attachments, published to `https://ci-evidence.fantastic.dev/`,
or published as a GitHub Actions artifact (for example a recording from an
end-to-end job, which agents without a browser can produce). At least one is
required; both are welcome when useful.
Embed screenshots inline and label the proof fields you include:

```markdown
UI changes: Yes

- Screenshot: ![Affected flow](https://github.com/user-attachments/assets/UPLOAD_ID)
- Screenshot: ![Affected flow](https://ci-evidence.fantastic.dev/REPO/PR/screenshot.png)
- Video: https://github.com/user-attachments/assets/RECORDING_ID
- Video: https://ci-evidence.fantastic.dev/REPO/PR/recording.webm
- Video: https://github.com/OWNER/REPO/actions/runs/RUN_ID/artifacts/ARTIFACT_ID
```

Upload attachments with the GitHub CLI rather than a browser: write the local
reference on the labeled line (`- Screenshot: ![Affected flow](./flow.png)`), then
run `gh pr edit <n> --body-file body.md --attach './flow.png#Affected flow'` (also
`gh pr create` and `gh pr comment`). `gh` uploads the file and rewrites the
reference to the attachment URL.

The validator inspects changed frontend files, styles, markup, and image assets,
excluding tests and fixtures. Detected UI files require visual proof even
if the declaration says No. Declare Yes for UI changes in other file types too,
such as server-rendered templates in backend code. Use GitHub upload,
`https://ci-evidence.fantastic.dev/`, or Actions artifact URLs.
Reviewers verify the media actually demonstrate
the affected flow; the validator checks references, not image or video contents.
Backend,
package, and CI changes can use test results, logs, or API output. Do not commit
evidence files to the repository or use them as developer documentation.

When the PR's base branch has a GitHub merge queue enabled (detected via the
branch rules API), `Org PR standard` still validates every other rule on
`pull_request` — including the `UI changes: Yes` / `UI changes: No` declaration
— and emits a notice instead of failing when UI screenshots or video are not
yet attached, so E2E workflows can produce visual evidence first. On
`merge_group` (in the merge queue), `Org PR standard` resolves every pull
request in the queue entry and requires uploaded screenshots and/or video when
UI changes are declared or detected, blocking the merge if visual evidence is
still missing. Repositories without a merge queue (or when branch rules cannot
be read, failing closed) require UI screenshots/video directly on
`pull_request`.

In Agent, use these fields:

```markdown
## Agent

- Agent: Codex
- Session/thread ID: actual-thread-id
- Session link: codex://threads/actual-thread-id
```

Agent and Session/thread ID are required, and placeholders fail validation.
Use the actual creating agent/session, not the session of an unrelated reviewer.
For automation, use the bot name, run ID, and workflow/run URL. For human-only
PRs, identify the author and use `human-authored` as the session/thread ID.
Include a session link when available; model/version, GitHub submitter, and a
parent/delegating thread ID are useful optional fields. Record only known values.

## Check before you open or edit a PR

Run the same validator locally, before `gh pr create` or `gh pr edit`. It needs
only Node.js 22 (and `gh` for an existing PR). A draft is checked with the local
branch's commits and changed files since the freshly fetched base branch; an
existing PR is checked exactly as CI checks it, with its own files and commits:

```bash
node scripts/pr-preflight.mjs --title "chore(ci): ABC-123 short description" --body-file pr-body.md
node scripts/pr-preflight.mjs --pr 42   # current metadata of an existing PR, through gh
node scripts/pr-preflight.mjs           # the current branch's PR, through gh
```

In this repository, `pnpm run pr:check` (or `npm run pr:check --`) is the same
command. From any other repository, run this repository's copy with
`--repo .`, for example
`node ~/code/.github/scripts/pr-preflight.mjs --repo . --title "..." --body-file pr-body.md`.
`--base <ref>` overrides the base branch (default: origin's default branch). It
exits 0 when the PR would pass, 1 with every problem listed, and 2 on a usage
error.

## How the check runs

The organization ruleset requires the `Org PR standard` workflow from
FantasticDevHQ/.github on every repository. It is the only PR metadata check:
repositories do not add their own `PR standard` workflow, so each PR event
starts one UbiCloud VM rather than two or three. It reads the current title,
description, changed files and commits, runs the validator, and fails with
every problem listed in the job summary. It runs plain Node.js with no
dependency installation, never checks out PR code, and has a read-only token.
A newer event for the same PR cancels a run still in progress
(`cancel-in-progress: true`).

GitHub does not start ruleset-required workflows when only a title or
description changes, so each repository also has the `PR standard re-run`
workflow. On such an edit it re-runs the latest `Org PR standard` run for the PR
head; newer edits cancel an older re-run. See
[How the standards are enforced](enforcement.md).

## CI compute

PR metadata jobs use `ubicloud-standard-2-ubuntu-2404`. GitHub Actions
schedules these workflows; repository Actions and the UbiCloud integration's
repository access must both remain enabled. A queued job without a runner
calls for checking integration access, not changing providers. Verify the
actual job's labels, runner name/ID and terminal result through the Actions
jobs API before describing it as a successful UbiCloud run.

Metadata bodies accept LF, CRLF and lone CR line endings.

## Required repository and isolation statuses

The PR bridge invokes the reusable static and test workflows once, then emits
`Repository quality gates`. The aggregate runs even when a dependency fails,
is canceled or is skipped, and succeeds only when both results are `success`.
Deployment callers reuse the same bridge. The Convex lifecycle workflow emits
`Real app backend isolation` only after the real app's two-backend integration
passes; it is not a backend-free placeholder.

The owner coordinates branch settings separately. Preserve existing review and
status rules while requiring the exact contexts
`Repository quality gates` and `Real app backend isolation` on the integration
branch after those contexts are active. Read back the rule and GitHub App identity
through the API; workflow names alone do not prove branch protection. The
organization ruleset already requires `Org PR standard`; do not require a
repository-level PR metadata context as well. No macOS runner
is required; local Mac compatibility remains a separate verification item.

The bridge also preserves the existing required `Static checks` context through
a fail-closed dependency on the genuine reusable static job. This prevents a
workflow composition change from stranding an existing branch requirement.

## Trusted compatibility contexts

The organization-required workflow keeps one read-only UbiCloud job. For public
pi-fleet, convex-sandbox and t3-linear-fleet, its display name is
`Validate PR metadata` to match their existing requirements. It combines the
canonical validator with the unchanged validator checked out from the consuming
repository's protected default branch. Other repositories retain `Org PR standard`.
The organization rule binds the workflow repository/path/ref; a same-named job in
PR-controlled YAML does not substitute for that required workflow. No event-policy
exception or merge-rule change is part of this adapter.

The adapter rejects incomplete inventories, source drift and metadata changes
during its reads. Title/body edits alone do not trigger ruleset workflows; ask a
maintainer to rerun the current-head required workflow after correcting metadata.
These checks do not provide atomic metadata freshness at merge. The three legacy
targets fail closed on merge-group events until queue validation is implemented;
other repositories retain their existing non-PR-event handling. Platform proof
of the exact context, App identity and trusted checkout SHAs is required before
treating the adapter as an unblocker.
