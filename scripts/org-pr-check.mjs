// Read-only PR standard check that an organization ruleset requires on every
// repository. It runs this repository's trusted validator against the PR's
// current metadata, explains every problem in the job summary, and fails the
// check so GitHub blocks the merge. It never writes to the repository.
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { appendFile, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createGitHubApi, GitHubUnavailableError } from "./github-api.mjs";
import { isVerifiedDependabotPullRequest, validatePullRequestWithNotices } from "./pr-standard.mjs";

const STANDARD =
  "https://github.com/FantasticDevHQ/.github/blob/main/docs/pull-request-standard.md";

export const LOCAL_VALIDATOR_REPOSITORIES = [
  "FantasticDevHQ/pi-fleet",
  "FantasticDevHQ/convex-sandbox",
  "FantasticDevHQ/t3-linear-fleet",
];

export function usesLocalValidator(repository, visibility) {
  return visibility === "public" && LOCAL_VALIDATOR_REPOSITORIES.some(
    (name) => name.toLowerCase() === repository?.toLowerCase(),
  );
}

export function assertAdapterEvent(event, repository) {
  if (usesLocalValidator(repository, event?.repository?.visibility) && event?.merge_group)
    throw new Error("Merge-group metadata validation is not supported for these legacy contexts; this adapter cannot approve a queue entry");
  return Boolean(event?.pull_request);
}

function metadataKey(pr) {
  return JSON.stringify({
    title: pr.title, body: pr.body, state: pr.state, draft: pr.draft,
    head: pr.head?.sha, base: pr.base?.sha, ref: pr.base?.ref,
    repository: pr.base?.repo?.full_name, files: pr.changed_files, commits: pr.commits,
  });
}

function requireCurrentMetadata(pr, { head, ref, repository }) {
  if (pr.state !== "open" || !/^[a-f0-9]{40}$/.test(head ?? "") ||
      pr.head?.sha !== head || !/^[a-f0-9]{40}$/.test(pr.base?.sha ?? "") ||
      !ref || pr.base?.ref !== ref || pr.base?.repo?.full_name !== repository)
    throw new Error("PR head, base or state differs from the required workflow event");
  for (const [name, limit] of [["changed_files", 3000], ["commits", 250]]) {
    if (!Number.isSafeInteger(pr[name]) || pr[name] < 0 || pr[name] > limit)
      throw new Error(`PR ${name} count is missing or exceeds GitHub's complete listing limit`);
  }
}

export async function loadProtectedValidator({ api, repository, defaultBranch, directory,
  readHead = async (path) => (await promisify(execFile)("git", ["-C", path, "rev-parse", "HEAD"])).stdout.trim(),
}) {
  if (!defaultBranch) throw new Error("The protected default branch must be identified");
  const sha = await readHead(directory);
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Invalid local validator checkout SHA");
  const recheck = async () => {
    const info = await api("");
    const branch = await api(`/branches/${encodeURIComponent(defaultBranch)}`);
    if (info.full_name !== repository || info.private !== false || info.default_branch !== defaultBranch ||
        branch.protected !== true || branch.commit?.sha !== sha)
      throw new Error("Local validator checkout does not match the protected default branch");
  };
  await recheck();
  const module = await import(pathToFileURL(resolve(directory, "scripts/pr-standard.mjs")).href);
  if (typeof module.validatePullRequest !== "function")
    throw new Error("Protected repository validator is missing or incompatible");
  return { validate: module.validatePullRequest, recheck, source: { repository, branch: defaultBranch, sha } };
}

function addPrNumber(set, value) {
  const number = Number(value);
  if (Number.isSafeInteger(number) && number > 0) set.add(number);
}

export async function hasMergeQueue({ api, branch }) {
  if (!branch) {
    return {
      enabled: false,
      fallbackReason:
        "Could not determine the pull request base branch; failing closed and requiring UI screenshots/video on pull_request.",
    };
  }
  const encoded = branch
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  try {
    for (let page = 1; page <= 10; page++) {
      const rules = await api(`/rules/branches/${encoded}?per_page=100&page=${page}`);
      if (!Array.isArray(rules)) {
        return {
          enabled: false,
          fallbackReason: `Unexpected branch rules response for \`${branch}\`; failing closed and requiring UI screenshots/video on pull_request.`,
        };
      }
      if (rules.some((rule) => rule?.type === "merge_queue")) {
        return { enabled: true };
      }
      if (rules.length < 100) return { enabled: false };
    }
    return {
      enabled: false,
      fallbackReason: `Branch rules pagination limit reached for \`${branch}\`; failing closed and requiring UI screenshots/video on pull_request.`,
    };
  } catch (error) {
    // Requiring screenshots here would blame the PR for GitHub's own trouble.
    if (error instanceof GitHubUnavailableError) throw error;
    return {
      enabled: false,
      fallbackReason: `Could not read branch rules for \`${branch}\` (${error.message}); failing closed and requiring UI screenshots/video on pull_request.`,
    };
  }
}

export async function resolveMergeGroupPullRequests({ api, mergeGroup }) {
  const numbers = new Set();
  const refMatch = mergeGroup?.head_ref?.match(/\/pr-(\d+)(?:-|$)/);
  const primaryNumber = refMatch ? Number(refMatch[1]) : undefined;
  if (primaryNumber) addPrNumber(numbers, primaryNumber);

  if (mergeGroup?.base_sha && mergeGroup?.head_sha) {
    const compare = await api(
      `/compare/${mergeGroup.base_sha}...${mergeGroup.head_sha}`,
    );
    const commits = Array.isArray(compare?.commits) ? compare.commits : [];
    let sawMergeCommit = false;
    for (const commit of commits) {
      const subject = (commit?.commit?.message ?? "").split(/\r?\n/, 1)[0];
      const mergeMatch = subject.match(/^Merge pull request #(\d+)\b/);
      if (mergeMatch) {
        sawMergeCommit = true;
        addPrNumber(numbers, mergeMatch[1]);
        continue;
      }
      if (Array.isArray(commit?.parents) && commit.parents.length >= 2) {
        sawMergeCommit = true;
        const pulls = await api(`/commits/${commit.parents[1].sha}/pulls`);
        for (const pr of Array.isArray(pulls) ? pulls : []) {
          if (pr?.state === "open") addPrNumber(numbers, pr.number);
        }
      }
    }
    if (!sawMergeCommit) {
      for (const commit of commits) {
        const subject = (commit?.commit?.message ?? "").split(/\r?\n/, 1)[0];
        const squashMatch = subject.match(/\(#(\d+)\)\s*$/);
        if (squashMatch) {
          addPrNumber(numbers, squashMatch[1]);
          continue;
        }
        if (commit?.sha) {
          const pulls = await api(`/commits/${commit.sha}/pulls`);
          for (const pr of Array.isArray(pulls) ? pulls : []) {
            if (pr?.state === "open") addPrNumber(numbers, pr.number);
          }
        }
      }
    }
  }

  if (!numbers.size && mergeGroup?.head_commit?.message) {
    const subject = mergeGroup.head_commit.message.split(/\r?\n/, 1)[0];
    const mergeMatch = subject.match(/^Merge pull request #(\d+)\b/);
    const squashMatch = subject.match(/\(#(\d+)\)\s*$/);
    if (mergeMatch) addPrNumber(numbers, mergeMatch[1]);
    if (squashMatch) addPrNumber(numbers, squashMatch[1]);
  }

  const resolved = [...numbers].sort((a, b) => a - b);
  if (!resolved.length) {
    throw new Error(
      "Could not resolve any pull request numbers from the merge_group event.",
    );
  }
  return { primaryNumber, numbers: resolved };
}

// A merge group does not name the PR heads it was built from. Removing someone
// else's commit from a queued branch takes a force-push, so without one since
// the PR was queued, the queued head had only Dependabot's commits too.
async function requireUnchangedSinceQueued({ api, number }) {
  let queued = false;
  for (let page = 1; ; page++) {
    const events = await api(`/issues/${number}/timeline?per_page=100&page=${page}`);
    for (const { event } of events) {
      if (event === "added_to_merge_queue") queued = true;
      else if (event === "head_ref_force_pushed") queued = false;
    }
    if (events.length < 100) break;
  }
  if (!queued)
    throw new Error(`Cannot confirm that Dependabot PR #${number} is unchanged since it was queued; queue it again`);
}

export async function checkPullRequest({
  api,
  number,
  pr: existingPr,
  requireUiEvidence = true,
  localValidator, expected, eventHead, queued = false,
}) {
  const pr = existingPr ?? (await api(`/pulls/${number}`));
  if (localValidator) requireCurrentMetadata(pr, expected);
  const files = [];
  for (let page = 1; ; page++) {
    const batch = await api(`/pulls/${number}/files?per_page=100&page=${page}`);
    files.push(...batch.map((file) => file.filename));
    if (localValidator && files.length >= pr.changed_files) break;
    if (batch.length < 100) break;
    if (page === 30)
      throw new Error("PR file listing reached GitHub's 3,000-file limit; split the PR");
  }
  const commits = [];
  for (let page = 1; ; page++) {
    const batch = await api(`/pulls/${number}/commits?per_page=100&page=${page}`);
    commits.push(
      ...batch.map((item) => ({
        sha: item.sha,
        message: item.commit?.message ?? "",
        merge: (item.parents?.length ?? 0) > 1,
        author: item.author,
        committer: item.committer,
        verified: item.commit?.verification?.verified,
      })),
    );
    if (localValidator && commits.length >= pr.commits) break;
    if (batch.length < 100) break;
    if (page === 3)
      throw new Error("PR commit listing reached GitHub's 250-commit limit; split the PR");
  }
  const verifiedDependabot = isVerifiedDependabotPullRequest(pr, commits);
  // Never let a run for one head pass because of a different, later head.
  if (verifiedDependabot && eventHead && pr.head.sha !== eventHead)
    throw new Error("Dependabot changed the PR head after this event; the new head has its own run");
  if (verifiedDependabot && queued) await requireUnchangedSinceQueued({ api, number });
  const { errors, notices } = validatePullRequestWithNotices(pr, files, commits, {
    requireUiEvidence,
  });
  if (localValidator) {
    if (files.length !== pr.changed_files || commits.length !== pr.commits)
      throw new Error("PR file or commit listing is incomplete");
    // The repositories' own validators predate the Dependabot rule.
    const localErrors = verifiedDependabot
      ? []
      : localValidator(pr, files, commits);
    if (!Array.isArray(localErrors) || localErrors.some((error) => typeof error !== "string"))
      throw new Error("Protected repository validator returned an incompatible result");
    errors.push(...localErrors);
    const current = await api(`/pulls/${number}`);
    requireCurrentMetadata(current, expected);
    if (metadataKey(current) !== metadataKey(pr))
      throw new Error("PR metadata changed during validation; rerun the current-head workflow");
  }
  return { pr, errors: [...new Set(errors)], notices };
}

export async function checkEvent({ api, eventName, event, repository, localValidator, expected }) {
  assertAdapterEvent(event, repository);
  if (eventName === "merge_group" || (!event?.pull_request && event?.merge_group)) {
    const { primaryNumber, numbers } = await resolveMergeGroupPullRequests({
      api,
      mergeGroup: event?.merge_group,
    });
    const results = [];
    for (const number of numbers) {
      let pr;
      try {
        pr = await api(`/pulls/${number}`);
      } catch (error) {
        if (
          number !== primaryNumber &&
          !(error instanceof GitHubUnavailableError) &&
          /\b404\b/.test(String(error?.message))
        )
          continue;
        throw error;
      }
      if (pr?.state !== "open" && number !== primaryNumber) continue;
      results.push(
        await checkPullRequest({ api, number, pr, requireUiEvidence: true, queued: true }),
      );
    }
    if (!results.length) {
      throw new Error(
        "No open pull requests were found to validate for this merge_group event.",
      );
    }
    const errors = results.flatMap((item) =>
      item.errors.map((error) => `PR #${item.pr.number ?? "?"}: ${error}`),
    );
    const notices = results.flatMap((item) =>
      item.notices.map((notice) => `PR #${item.pr.number ?? "?"}: ${notice}`),
    );
    return { eventType: "merge_group", results, errors, notices };
  }

  if (!event?.pull_request) {
    return { eventType: "other", skipped: true, errors: [], notices: [] };
  }

  if (event.pull_request.draft === true) {
    return {
      eventType: "pull_request",
      skipped: true,
      reason: "draft",
      errors: [],
      notices: [],
    };
  }

  const number = event.pull_request.number;
  const pr = await api(`/pulls/${number}`);
  const baseBranch = pr?.base?.ref ?? event.pull_request.base?.ref;
  const mq = await hasMergeQueue({ api, branch: baseBranch });
  const result = await checkPullRequest({
    api,
    number,
    pr,
    requireUiEvidence: !mq.enabled,
    localValidator, expected, eventHead: event.pull_request.head?.sha,
  });
  const notices = [
    ...result.notices,
    ...(mq.fallbackReason ? [mq.fallbackReason] : []),
  ];
  return {
    eventType: "pull_request",
    mergeQueueEnabled: mq.enabled,
    ...result,
    notices,
  };
}

function formatNotices(notices) {
  if (!notices?.length) return "";
  return `\n### Notices\n\n${notices.map((notice) => `- ${notice}`).join("\n")}\n`;
}

export function report(result) {
  if (result.eventType === "merge_group") {
    const checked = result.results
      .map((item) => `#${item.pr.number ?? "?"}`)
      .join(", ");
    const failing = result.results.filter((item) => item.errors.length);
    if (!failing.length) {
      return `## PR standard passed (merge queue)\n\nChecked ${checked}. The title, required sections, UI evidence, and commit ticket references meet the [PR standard](${STANDARD}).\n${formatNotices(result.notices)}`;
    }
    const sections = failing
      .map(
        ({ pr, errors }) =>
          `### PR #${pr.number ?? "?"} (@${pr.user?.login ?? "author"})\n\n${errors
            .map((error) => `- ${error}`)
            .join("\n")}\n\nCheck a fix locally first with \`node scripts/pr-preflight.mjs --repo <this repository> --pr ${pr.number ?? "<number>"}\` from a checkout of FantasticDevHQ/.github.`,
      )
      .join("\n\n");
    return `## PR standard failed (merge queue)\n\nMerge queue validation failed for ${failing
      .map(({ pr }) => `#${pr.number ?? "?"}`)
      .join(", ")}. Fix the items below before re-queueing:\n\n${sections}\n\nSee the [PR standard](${STANDARD}) and use the repository's PR template.\n${formatNotices(result.notices)}`;
  }

  const { pr, errors, notices = [] } = result;
  if (!errors.length)
    return `## PR standard passed\n\nThe title, required sections, evidence, and commit ticket references meet the [PR standard](${STANDARD}).\n${formatNotices(notices)}`;
  return `## PR standard failed\n\n@${pr.user?.login ?? "author"}, this pull request cannot merge until these items are fixed:\n\n${errors
    .map((error) => `- ${error}`)
    .join("\n")}\n\nCorrect the metadata or commits, then ask a maintainer to rerun the current-head required workflow. A title or description edit alone does not trigger a ruleset workflow. See the [PR standard](${STANDARD}) and use the repository's PR template. Check a fix locally first with \`node scripts/pr-preflight.mjs --repo <this repository> --pr ${pr.number ?? "<number>"}\` from a checkout of FantasticDevHQ/.github.\n${formatNotices(notices)}`;
}

async function main() {
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
  const eventName = process.env.GITHUB_EVENT_NAME;
  const root = `${process.env.GITHUB_API_URL}/repos/${process.env.GITHUB_REPOSITORY}`;
  const request = createGitHubApi({ root, token: process.env.GITHUB_TOKEN });
  const api = (path) => request("GET", path);
  let result;
  try {
    const repository = process.env.GITHUB_REPOSITORY;
    assertAdapterEvent(event, repository);
  let local;
  if (usesLocalValidator(repository, event.repository?.visibility)) {
    local = await loadProtectedValidator({ api, repository, defaultBranch: event.repository.default_branch,
      directory: resolve(process.env.GITHUB_WORKSPACE ?? process.cwd(), "local-validator") });
    console.log(`Protected validator: ${local.source.repository}@${local.source.sha}`);
  }
    result = await checkEvent({ api, eventName, event, repository, localValidator: local?.validate,
      expected: local && { head: event.pull_request.head.sha, ref: event.pull_request.base.ref, repository } });
    if (local) await local.recheck();
  } catch (error) {
    if (!(error instanceof GitHubUnavailableError)) throw error;
    if (process.env.GITHUB_STEP_SUMMARY)
      await appendFile(process.env.GITHUB_STEP_SUMMARY, `## GitHub did not answer\n\n${error.message}\n`);
    console.log(`::error title=GitHub did not answer::${error.message}`);
    process.exitCode = 1;
    return;
  }
  if (result.skipped) {
    console.log(
      result.reason === "draft"
        ? "Pull request is a draft; skipping PR standard check until ready for review."
        : "Not a pull_request or merge_group event; nothing to check.",
    );
    return;
  }
  const text = report(result);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, text);
  for (const notice of result.notices)
    console.log(`::notice title=PR standard::${notice.replace(/\n/g, " ")}`);
  for (const error of result.errors)
    console.log(`::error title=PR standard::${error.replace(/\n/g, " ")}`);
  console.log(text);
  if (result.errors.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
