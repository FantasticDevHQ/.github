import assert from "node:assert/strict";
import { readFile, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkPullRequest, report, usesLocalValidator, checkEvent,
  loadProtectedValidator, LOCAL_VALIDATOR_REPOSITORIES } from "./org-pr-check.mjs";

const good = {
  title: "docs: update readme",
  user: { login: "someone" },
  body: "## Summary\nUpdate docs.\nNo ticket: typo fix\n## What\nFix a typo.\n## Why\nIt was wrong.\n## Evidence\nUI changes: No\n```text\nchecks passed\n```\n## Agent\n- Agent: Codex\n- Session/thread ID: s1",
};
const api = (pr, commits) => async (path) =>
  path.endsWith("/1") ? pr : path.includes("/files") ? [] : commits;

test("passes a conforming PR and fails a non-conforming one with an explanation", async () => {
  const ok = await checkPullRequest({ api: api(good, [{ sha: "a", commit: { message: "docs: x\n\nNo-ticket: typo" } }]), number: 1 });
  assert.deepEqual(ok.errors, []);
  assert.match(report(ok), /passed/);
  const bad = await checkPullRequest({ api: api({ ...good, body: "" }, [{ sha: "b", commit: { message: "docs: x" } }]), number: 1 });
  assert.ok(bad.errors.length);
  const text = report(bad);
  assert.match(text, /@someone/);
  assert.match(text, /cannot merge/);
});

test("the required org check accepts title and Summary linkage without commit footers", async () => {
  const pr = {
    ...good,
    title: "docs: OSS-51 update readme",
    body: good.body.replace("No ticket: typo fix", "Fixes OSS-51"),
  };
  const commits = [
    { sha: "a", commit: { message: "docs: x (OSS-51)" } },
    { sha: "b", commit: { message: "docs: y" } },
  ];
  const result = await checkPullRequest({ api: api(pr, commits), number: 1 });
  assert.deepEqual(result.errors, []);
});

test("the org workflow is read-only and runs only trusted code from this repository", async () => {
  const workflow = await readFile(new URL("../.github/workflows/org-pr-standard.yml", import.meta.url), "utf8");
  assert.match(workflow, /contents: read/);
  assert.match(workflow, /pull-requests: read/);
  assert.doesNotMatch(workflow, /: write/);
  assert.match(workflow, /repository: FantasticDevHQ\/\.github/);
  assert.doesNotMatch(workflow, /pull_request_target/);
});

test("a failure report points authors at the local pre-PR check", async () => {
  const bad = await checkPullRequest({ api: api({ ...good, number: 9, body: "" }, []), number: 1 });
  assert.match(report(bad), /node scripts\/pr-preflight\.mjs --repo <this repository> --pr 9/);
  assert.match(report(bad), /edit alone does not trigger a ruleset workflow/);
  assert.doesNotMatch(report(bad), /within a minute/);
});

const head = "a".repeat(40);
const base = "b".repeat(40);
const repository = "FantasticDevHQ/pi-fleet";
const current = { ...good, state: "open", draft: false, changed_files: 1, commits: 1,
  head: { sha: head }, base: { sha: base, ref: "main", repo: { full_name: repository } } };
const expected = { head, ref: "main", repository };
const commit = { sha: head, commit: { message: "docs: typo\n\nNo-ticket: typo" } };
function readApi(pr = current, after = pr) {
  let reads = 0;
  return async (path) => {
    if (path === "/pulls/1") return structuredClone(++reads === 1 ? pr : after);
    if (path.includes("/files")) return [{ filename: "README.md" }];
    if (path.includes("/commits")) return [commit];
    throw new Error(`Unexpected non-read path: ${path}`);
  };
}

test("local checks are additive and reject incompatible validator results", async () => {
  const result = await checkPullRequest({ api: readApi(), number: 1, expected,
    localValidator: (pr, files, commits) => {
      assert.equal(pr.head.sha, head); assert.deepEqual(files, ["README.md"]);
      assert.equal(commits[0].sha, head); return ["Local checklist missing"];
    } });
  assert.deepEqual(result.errors, ["Local checklist missing"]);
  const bad = await checkPullRequest({ api: readApi({ ...current, body: "" }), number: 1,
    expected, localValidator: () => [] });
  assert.ok(bad.errors.length, "local success must not hide canonical failure");
  await assert.rejects(checkPullRequest({ api: readApi(), number: 1, expected,
    localValidator: () => null }), /incompatible result/);
});

test("changed metadata, source refs and expected heads fail closed", async () => {
  const changes = [{ title: "changed" }, { body: "changed" }, { draft: true },
    { head: { sha: "c".repeat(40) } },
    { base: { ...current.base, sha: "c".repeat(40) } },
    { base: { ...current.base, ref: "other" } },
    { base: { ...current.base, repo: { full_name: "other/repo" } } },
    { commits: 2 }];
  for (const change of changes)
    await assert.rejects(checkPullRequest({ api: readApi(current, { ...current, ...change }),
      number: 1, expected, localValidator: () => [] }), /differs|changed/);
  await assert.rejects(checkPullRequest({ api: readApi(), number: 1,
    expected: { ...expected, head: "c".repeat(40) }, localValidator: () => [] }), /differs/);
});

test("API failures and incomplete or over-limit inventories cannot pass", async () => {
  for (const fields of [{ changed_files: 2 }, { commits: 2 }, { changed_files: 3001 },
    { commits: 251 }, { commits: undefined }])
    await assert.rejects(checkPullRequest({ api: readApi({ ...current, ...fields }),
      number: 1, expected, localValidator: () => [] }), /incomplete|count/);
  await assert.rejects(checkPullRequest({ api: async () => { throw new Error("API unavailable"); },
    number: 1, expected, localValidator: () => [] }), /API unavailable/);
});

test("complete multi-page inventories reach the validator exactly once", async () => {
  const pr = { ...current, changed_files: 101, commits: 101 };
  let calls = 0;
  const paginated = async (path) => {
    if (path === "/pulls/1") return structuredClone(pr);
    const count = path.endsWith("page=1") ? 100 : 1;
    return Array.from({ length: count }, () => path.includes("/files")
      ? { filename: "README.md" } : commit);
  };
  await checkPullRequest({ api: paginated, number: 1, expected,
    localValidator: (_pr, files, commits) => { calls++; assert.equal(files.length, 101);
      assert.equal(commits.length, 101); return []; } });
  assert.equal(calls, 1);
});

test("private and non-target repositories retain normal handling; target queues fail closed", () => {
  for (const name of LOCAL_VALIDATOR_REPOSITORIES) {
    assert.equal(usesLocalValidator(name, "public"), true);
    assert.equal(usesLocalValidator(name, "private"), false);
    assert.throws(() => checkEvent({ repository: { visibility: "public" }, merge_group: {} }, name), /queue entry/);
  }
  assert.equal(usesLocalValidator("FantasticDevHQ/.github", "public"), false);
  assert.equal(usesLocalValidator("other/pi-fleet", "public"), false);
  assert.equal(checkEvent({ merge_group: {} }, "other/repo"), false);
  assert.equal(checkEvent({ pull_request: {} }, repository), true);
});

test("only a compatible protected-default checkout can supply executable local validation", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "protected-validator-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "scripts"));
  await writeFile(join(directory, "scripts/pr-standard.mjs"), "export const validatePullRequest = () => ['Local rule'];\n");
  const sourceApi = async (path) => path === "" ? { full_name: repository, private: false, default_branch: "main" }
    : { protected: true, commit: { sha: base } };
  const args = { api: sourceApi, repository, defaultBranch: "main", directory, readHead: async () => base };
  const local = await loadProtectedValidator(args);
  assert.deepEqual(local.validate({}, [], []), ["Local rule"]);
  await local.recheck();
  await assert.rejects(loadProtectedValidator({ ...args, readHead: async () => head }), /does not match/);
  await assert.rejects(loadProtectedValidator({ ...args, api: async (path) => path === "" ? sourceApi(path)
    : { protected: false, commit: { sha: base } } }), /does not match/);
  await assert.rejects(loadProtectedValidator({ ...args, directory: join(directory, "missing") }), /Cannot find module/);
});
