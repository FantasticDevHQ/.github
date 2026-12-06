// Local pre-PR check: runs the same validator as the required `Org PR standard`
// check against a draft title and description plus the branch's real commits
// and changed files, so format and header problems are caught before a PR is
// opened or edited. Plain Node.js; no dependencies, no network unless --pr or
// no title is given (then it reads the PR through the `gh` CLI).
//
//   node scripts/pr-preflight.mjs --title "chore(ci): ABC-1 thing" --body-file body.md
//   node scripts/pr-preflight.mjs --pr 42            # current metadata of PR 42
//   node scripts/pr-preflight.mjs                    # the current branch's PR
//   node /path/to/FantasticDevHQ/.github/scripts/pr-preflight.mjs --repo . ...
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { validatePullRequest } from "./pr-standard.mjs";

const USAGE = `Usage: pr-preflight [--title <title>] [--body-file <path|->] [--pr <number>] [--repo <dir>] [--base <ref>]

Validates a PR title and description against the PR standard, using the
commits and changed files between <base> and HEAD in <repo>.
  --title, --body-file  Draft metadata (--body-file - reads stdin).
  --pr <number>         Read the title/body of an existing PR with gh.
                        With no --title and no --pr, reads the current branch's PR.
  --repo <dir>          Repository to check (default: current directory).
  --base <ref>          Base ref (default: origin's default branch).`;

export function parseArgs(argv) {
  const options = {};
  const names = { "--title": "title", "--body-file": "bodyFile", "--pr": "pr", "--repo": "repo", "--base": "base" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") return { help: true };
    const [flag, inline] = arg.split(/=(.*)/s, 2);
    const name = names[flag];
    if (!name) throw new Error(`Unknown argument: ${arg}`);
    const value = inline ?? argv[++i];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    options[name] = value;
  }
  if (options.pr !== undefined && !/^[1-9]\d*$/.test(options.pr))
    throw new Error("--pr needs a positive PR number");
  if (options.pr !== undefined && (options.title !== undefined || options.bodyFile !== undefined))
    throw new Error("Use either --pr or --title/--body-file, not both");
  return options;
}

// `git log --format=%H%x1f%P%x1f%B%x1e` output, in the shape the validator takes.
export function parseLog(output) {
  return output
    .split("\x1e")
    .map((record) => record.replace(/^\n/, ""))
    .filter((record) => record.trim())
    .map((record) => {
      const [sha, parents = "", message = ""] = record.split("\x1f");
      return { sha, message: message.trimEnd(), merge: parents.trim().split(/\s+/).length > 1 };
    });
}

export function report(errors) {
  if (!errors.length) return "PR standard: passed. The title and description are ready to submit.";
  return `PR standard: ${errors.length} problem${errors.length === 1 ? "" : "s"} to fix before opening or editing the PR:\n${errors
    .map((error) => `  - ${error}`)
    .join("\n")}`;
}

function defaultBase(git) {
  try {
    return git("symbolic-ref", "--short", "refs/remotes/origin/HEAD").trim();
  } catch {
    return "origin/main";
  }
}

export function preflight({ title, body, files, commits }) {
  return validatePullRequest({ title, body }, files, commits);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) return console.log(USAGE);
  const repo = options.repo ?? process.cwd();
  const run = (command, args) => execFileSync(command, args, { cwd: repo, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
  const git = (...args) => run("git", args);
  let { title, bodyFile } = options;
  let body = bodyFile === undefined ? undefined : readFileSync(bodyFile === "-" ? 0 : bodyFile, "utf8");
  if (title === undefined && body === undefined) {
    const args = ["pr", "view", ...(options.pr ? [options.pr] : []), "--json", "title,body"];
    ({ title, body } = JSON.parse(run("gh", args)));
  }
  if (title === undefined) throw new Error("--title is required with --body-file");
  const base = options.base ?? defaultBase(git);
  const files = git("diff", "--name-only", `${base}...HEAD`).split("\n").filter(Boolean);
  const commits = parseLog(git("log", "--format=%H%x1f%P%x1f%B%x1e", `${base}..HEAD`));
  const errors = preflight({ title, body: body ?? "", files, commits });
  console.log(report(errors));
  if (errors.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(`pr-preflight: ${error.stderr?.toString().trim() || error.message}\n\n${USAGE}`);
    process.exitCode = 2;
  }
}
