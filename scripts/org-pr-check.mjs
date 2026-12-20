// Read-only PR standard check that an organization ruleset requires on every
// repository. It runs this repository's trusted validator against the PR's
// current metadata, explains every problem in the job summary, and fails the
// check so GitHub blocks the merge. It never writes to the repository.
import { appendFile, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createGitHubApi, GitHubUnavailableError } from "./github-api.mjs";
import { validatePullRequestWithNotices } from "./pr-standard.mjs";

const STANDARD =
  "https://github.com/FantasticDevHQ/.github/blob/main/docs/pull-request-standard.md";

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

export async function checkPullRequest({
  api,
  number,
  pr: existingPr,
  requireUiEvidence = true,
}) {
  const pr = existingPr ?? (await api(`/pulls/${number}`));
  const files = [];
  for (let page = 1; ; page++) {
    const batch = await api(`/pulls/${number}/files?per_page=100&page=${page}`);
    files.push(...batch.map((file) => file.filename));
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
      })),
    );
    if (batch.length < 100) break;
    if (page === 3)
      throw new Error("PR commit listing reached GitHub's 250-commit limit; split the PR");
  }
  const { errors, notices } = validatePullRequestWithNotices(pr, files, commits, {
    requireUiEvidence,
  });
  return { pr, errors, notices };
}

export async function checkEvent({ api, eventName, event }) {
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
        await checkPullRequest({ api, number, pr, requireUiEvidence: true }),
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

  const number = event.pull_request.number;
  const pr = await api(`/pulls/${number}`);
  const baseBranch = pr?.base?.ref ?? event.pull_request.base?.ref;
  const mq = await hasMergeQueue({ api, branch: baseBranch });
  const result = await checkPullRequest({
    api,
    number,
    pr,
    requireUiEvidence: !mq.enabled,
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
    .join("\n")}\n\nEdit the PR title or description (this check re-runs within a minute or two), or reword and push commits. See the [PR standard](${STANDARD}) and use the repository's PR template. Check a fix locally first with \`node scripts/pr-preflight.mjs --repo <this repository> --pr ${pr.number ?? "<number>"}\` from a checkout of FantasticDevHQ/.github.\n${formatNotices(notices)}`;
}

async function main() {
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
  const eventName = process.env.GITHUB_EVENT_NAME;
  const root = `${process.env.GITHUB_API_URL}/repos/${process.env.GITHUB_REPOSITORY}`;
  const request = createGitHubApi({ root, token: process.env.GITHUB_TOKEN });
  const api = (path) => request("GET", path);
  let result;
  try {
    result = await checkEvent({ api, eventName, event });
  } catch (error) {
    if (!(error instanceof GitHubUnavailableError)) throw error;
    if (process.env.GITHUB_STEP_SUMMARY)
      await appendFile(process.env.GITHUB_STEP_SUMMARY, `## GitHub did not answer\n\n${error.message}\n`);
    console.log(`::error title=GitHub did not answer::${error.message}`);
    process.exitCode = 1;
    return;
  }
  if (result.skipped) {
    console.log("Not a pull_request or merge_group event; nothing to check.");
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
