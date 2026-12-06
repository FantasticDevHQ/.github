import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs, parseLog, preflight, report } from "./pr-preflight.mjs";

const script = fileURLToPath(new URL("./pr-preflight.mjs", import.meta.url));
const body =
  "## Summary\nAdd the check.\nFixes ABC-1\n## What\nA script.\n## Why\nCatch errors early.\n## Evidence\nUI changes: No\n```text\n3 tests passed\n```\n## Agent\n- Agent: Claude Code\n- Session/thread ID: s-1\n";

test("parses flags, inline values and rejects bad combinations", () => {
  assert.deepEqual(parseArgs(["--title", "ci: x", "--body-file=b.md", "--base", "origin/dev"]), {
    title: "ci: x",
    bodyFile: "b.md",
    base: "origin/dev",
  });
  assert.deepEqual(parseArgs(["--pr", "12", "--repo", "../r"]), { pr: "12", repo: "../r" });
  assert.deepEqual(parseArgs(["--help"]), { help: true });
  assert.throws(() => parseArgs(["--nope"]), /Unknown argument/);
  assert.throws(() => parseArgs(["--title"]), /needs a value/);
  assert.throws(() => parseArgs(["--pr", "x"]), /positive PR number/);
  assert.throws(() => parseArgs(["--pr", "1", "--title", "t"]), /either --pr/);
});

test("parses git log records, including merges and multi-line messages", () => {
  const log = "a1\x1fp1\x1fci: one (ABC-2)\n\nRefs ABC-2\n\x1e\nb2\x1fp1 p2\x1fMerge branch\n\x1e\n";
  assert.deepEqual(parseLog(log), [
    { sha: "a1", message: "ci: one (ABC-2)\n\nRefs ABC-2", merge: false },
    { sha: "b2", message: "Merge branch", merge: true },
  ]);
  assert.deepEqual(parseLog(""), []);
});

test("applies the same validator as the org check, including commit tickets", () => {
  assert.deepEqual(preflight({ title: "ci: ABC-1 add check", body, files: [], commits: [] }), []);
  const errors = preflight({
    title: "ci: ABC-1 add check",
    body,
    files: [],
    commits: [{ sha: "a", message: "ci: x (ABC-9)", merge: false }],
  });
  assert.ok(errors.some((error) => error.includes("ABC-9")), errors.join("\n"));
  assert.match(report([]), /passed/);
  assert.match(report(["one", "two"]), /2 problems[\s\S]*- one[\s\S]*- two/);
});

test("checks a draft against a real branch from the command line", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "pr-preflight-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");
  git("checkout", "-q", "-b", "feature");
  writeFileSync(join(repo, "page.tsx"), "export {};\n");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "feat: page");
  const bodyFile = join(repo, "body.md");
  writeFileSync(bodyFile, body);
  const run = (title, file = bodyFile) =>
    spawnSync(process.execPath, [script, "--repo", repo, "--base", "main", "--title", title, "--body-file", file], {
      encoding: "utf8",
    });
  // A .tsx change makes this a UI change, which the draft does not evidence.
  const ui = run("ci: ABC-1 add check");
  assert.equal(ui.status, 1, ui.stdout + ui.stderr);
  assert.match(ui.stdout, /UI changes require screenshots/);
  git("reset", "-q", "--hard", "main");
  const ok = run("ci: ABC-1 add check");
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /passed/);
  const bad = run("Add check");
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /type\(scope\): description/);
  const usage = spawnSync(process.execPath, [script, "--bogus"], { encoding: "utf8" });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /Unknown argument[\s\S]*Usage/);
});

test("--pr checks the PR's own files and commits through gh api, not the local branch", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pr-preflight-gh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  execFileSync("git", ["init", "-q", repo]);
  // A fake gh: PR 5's commits name ABC-7, which its Summary does not declare.
  const responses = {
    "repos/{owner}/{repo}/pulls/5": { number: 5, title: "ci: ABC-1 add check", body, user: { login: "dev" } },
    "repos/{owner}/{repo}/pulls/5/files?per_page=100&page=1": [{ filename: "a.mjs" }],
    "repos/{owner}/{repo}/pulls/5/commits?per_page=100&page=1": [{ sha: "c", commit: { message: "ci: x (ABC-7)" }, parents: [{}] }],
  };
  const gh = join(dir, "gh");
  writeFileSync(
    gh,
    `#!${process.execPath}\nconst r = ${JSON.stringify(responses)};\nconst [cmd, path] = process.argv.slice(2);\nif (cmd !== "api" || !(path in r)) { console.error("unexpected gh " + process.argv.slice(2).join(" ")); process.exit(9); }\nconsole.log(JSON.stringify(r[path]));\n`,
    { mode: 0o755 },
  );
  const result = spawnSync(process.execPath, [script, "--repo", repo, "--pr", "5"], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /ABC-7/);
});
