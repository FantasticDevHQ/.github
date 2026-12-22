// Read-only PR standard check that an organization ruleset requires on every
// repository. It runs this repository's trusted validator against the PR's
// current metadata, explains every problem in the job summary, and fails the
// check so GitHub blocks the merge. It never writes to the repository.
import { appendFile, readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { validatePullRequest } from "./pr-standard.mjs";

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

export function checkEvent(event, repository) {
  if (usesLocalValidator(repository, event.repository?.visibility) && event.merge_group)
    throw new Error("Merge-group metadata validation is not supported for these legacy contexts; this adapter cannot approve a queue entry");
  return Boolean(event.pull_request);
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

export async function checkPullRequest({ api, number, localValidator, expected }) {
  const pr = await api(`/pulls/${number}`);
  if (localValidator) requireCurrentMetadata(pr, expected);
  const files = [];
  for (let page = 1; ; page++) {
    const batch = await api(`/pulls/${number}/files?per_page=100&page=${page}`);
    files.push(...batch.map((file) => file.filename));
    if (localValidator && files.length >= pr.changed_files) break;
    if (batch.length < 100) break;
    if (page === 30 && (!localValidator || files.length !== pr.changed_files))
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
    if (localValidator && commits.length >= pr.commits) break;
    if (batch.length < 100) break;
    if (page === 3 && (!localValidator || commits.length !== pr.commits))
      throw new Error("PR commit listing reached GitHub's 250-commit limit; split the PR");
  }
  const errors = validatePullRequest(pr, files, commits);
  if (localValidator) {
    if (files.length !== pr.changed_files || commits.length !== pr.commits)
      throw new Error("PR file or commit listing is incomplete");
    const localErrors = localValidator(pr, files, commits);
    if (!Array.isArray(localErrors) || localErrors.some((error) => typeof error !== "string"))
      throw new Error("Protected repository validator returned an incompatible result");
    errors.push(...localErrors);
    const current = await api(`/pulls/${number}`);
    requireCurrentMetadata(current, expected);
    if (metadataKey(current) !== metadataKey(pr))
      throw new Error("PR metadata changed during validation; rerun the current-head workflow");
  }
  return { pr, errors: [...new Set(errors)] };
}

export function report({ pr, errors }) {
  if (!errors.length)
    return `## PR standard passed\n\nThe title, required sections, evidence, and commit ticket references meet the [PR standard](${STANDARD}).\n`;
  return `## PR standard failed\n\n@${pr.user?.login ?? "author"}, this pull request cannot merge until these items are fixed:\n\n${errors
    .map((error) => `- ${error}`)
    .join("\n")}\n\nCorrect the metadata or commits, then ask a maintainer to rerun the current-head required workflow. A title or description edit alone does not trigger a ruleset workflow. See the [PR standard](${STANDARD}) and use the repository's PR template. Check a fix locally first with \`node scripts/pr-preflight.mjs --repo <this repository> --pr ${pr.number ?? "<number>"}\` from a checkout of FantasticDevHQ/.github.\n`;
}

async function main() {
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
  const repository = process.env.GITHUB_REPOSITORY;
  if (!checkEvent(event, repository)) {
    console.log("Not a pull request event (for example a merge queue run); nothing to check.");
    return;
  }
  const root = `${process.env.GITHUB_API_URL}/repos/${process.env.GITHUB_REPOSITORY}`;
  const api = async (path) => {
    const response = await fetch(`${root}${path}`, {
      headers: {
        authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!response.ok) throw new Error(`GitHub GET ${path} failed: ${response.status}`);
    return response.json();
  };
  let local;
  if (usesLocalValidator(repository, event.repository?.visibility)) {
    local = await loadProtectedValidator({ api, repository, defaultBranch: event.repository.default_branch,
      directory: resolve(process.env.GITHUB_WORKSPACE ?? process.cwd(), "local-validator") });
    console.log(`Protected validator: ${local.source.repository}@${local.source.sha}`);
  }
  const result = await checkPullRequest({ api, number: event.pull_request.number,
    localValidator: local?.validate, expected: local && { head: event.pull_request.head.sha,
      ref: event.pull_request.base.ref, repository } });
  if (local) await local.recheck();
  const text = report(result);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, text);
  for (const error of result.errors) console.log(`::error title=PR standard::${error.replace(/\n/g, " ")}`);
  console.log(text);
  if (result.errors.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
