# How the standards are enforced

Templates alone do not stop anything: GitHub pre-fills a PR description from the template but never rejects a PR for ignoring it. These pieces turn the standards into rules GitHub enforces.

## Pull requests: an organization ruleset

The organization ruleset **PR standard** targets the default branch of every FantasticDevHQ repository. It requires a pull request, and requires the workflow [`org-pr-standard.yml`](../.github/workflows/org-pr-standard.yml) from this repository to pass.

That workflow runs in the target repository with a read-only token, and executes only this repository's validator ([`scripts/org-pr-check.mjs`](../scripts/org-pr-check.mjs)). It checks the title, the five sections, the evidence, and ticket linkage in the PR Summary, including explicit Linear tickets named by commits. When a PR does not conform, the check fails, the merge is blocked, and the job summary tells the author, by name, exactly what to fix. Editing the PR runs it again. For base branches with a GitHub merge queue enabled, `pull_request` runs emit a notice instead of failing solely for missing UI screenshots/video so E2E can produce them first, while `merge_group` runs resolve the queued PR(s) and strictly require UI screenshots/video before merging. Repositories without a merge queue (and any run where branch rules cannot be read) enforce UI screenshots/video directly on `pull_request`.

It is the only PR metadata check. Repositories must not add their own `PR standard` workflow (or require a repository-level metadata status) on top of it: a duplicate starts another UbiCloud VM for every PR event and doubles the failure emails for the same mistake. A newer event for the same PR cancels a run still in progress, and the job runs plain Node.js with no dependency installation. Authors and agents run the same validator locally before opening or editing a PR with [`scripts/pr-preflight.mjs`](../scripts/pr-preflight.mjs); see [Check before you open or edit a PR](pull-request-standard.md#check-before-you-open-or-edit-a-pr).

When GitHub answers with a server error or a rate limit, or the connection is lost, the check tries again for up to 5 minutes. If GitHub still does not answer, the check fails with "GitHub did not answer": the PR text is not the cause, and running the check again is enough.

Organization admins may bypass the ruleset in an emergency, through a pull request only; GitHub logs every bypass. Bot PRs, including release PRs, must comply like any other, with one exception: a verified Dependabot PR needs only a valid title.

The Dependabot exception relies on GitHub API metadata alone. The PR must be opened by the `dependabot[bot]` account (matched by login, numeric ID and `Bot` type) from a branch in the same repository, and every commit must be authored by that account and carry GitHub's own `web-flow` signature. A Dependabot-style title, body, branch name or forged commit author is not enough. As soon as anyone else adds a commit, the full standard applies again. In a merge queue, a Dependabot PR that was force-pushed after it was queued must be queued again.

GitHub does not run ruleset-required workflows when only a PR's title or description changes. Every repository therefore also gets (rolled out per repository, like the Issue standard) the [`PR standard re-run`](../workflow-templates/pr-standard-rerun.yml) workflow. On a title or description edit it re-runs the latest `Org PR standard` check for the PR's head (waiting for a run in progress to finish first), so fixing the description unblocks the PR and breaking it blocks it again. It only re-runs the organization's required workflow (matched by its `required_workflows` URL, so a same-named workflow added by a PR is ignored), skips the re-run when a push has already moved the PR head (that push's own run reads the current metadata, and re-running the old head's run would cancel it), leaves fork runs awaiting approval alone, and tells the author to push a commit or reopen the PR if GitHub refuses a re-run (more than 30 days after the run). It runs [`scripts/rerun-org-pr-standard.mjs`](../scripts/rerun-org-pr-standard.mjs) from this repository with `actions: write` and `pull-requests: read`, and never checks out PR code.

## Issues: forms, plus a check for API-created issues

The issue forms in [`.github/ISSUE_TEMPLATE`](../.github/ISSUE_TEMPLATE) are the organization defaults, and `blank_issues_enabled: false` makes the GitHub UI refuse free-form issues.

Issues created with `gh issue create` or the API skip forms. Every repository with issues enabled runs the [`Issue standard`](../workflow-templates/issue-standard.yml) workflow, which runs [`scripts/enforce-issue-standard.mjs`](../scripts/enforce-issue-standard.mjs) from this repository. It reads the repository's own forms, or the organization defaults if it has none. For an issue that does not follow a form, it:

1. **comments first**: @-mentions the author, says why, lists exactly what is missing, links the forms, and explains how to fix it;
2. adds the `needs-form` label and closes the issue as not planned.

When the author edits the issue to conform, the workflow reopens it and thanks them. It never closes an issue without that comment. Issues opened by GitHub Apps are skipped.

The workflow is also published as an organization workflow template, so new repositories can add it from the **Actions** tab.
