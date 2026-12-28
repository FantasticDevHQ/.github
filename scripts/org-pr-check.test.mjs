import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  checkEvent, usesLocalValidator, assertAdapterEvent, loadProtectedValidator, LOCAL_VALIDATOR_REPOSITORIES,
  checkPullRequest,
  hasMergeQueue,
  report,
  resolveMergeGroupPullRequests,
} from "./org-pr-check.mjs";

const good = {
  number: 1,
  state: "open",
  base: { ref: "main" },
  title: "docs: update readme",
  user: { login: "someone" },
  body: "## Summary\nUpdate docs.\nNo ticket: typo fix\n## What\nFix a typo.\n## Why\nIt was wrong.\n## Evidence\nUI changes: No\n```text\nchecks passed\n```\n## Agent\n- Agent: Codex\n- Session/thread ID: s1",
};
const uiPrWithoutMedia = {
  ...good,
  number: 418,
  title: "feat(ui): CPW-513 add preview banner",
  body: good.body
    .replace("No ticket: typo fix", "Fixes CPW-513")
    .replace("UI changes: No", "UI changes: Yes"),
};
const uiPrWithMedia = {
  ...uiPrWithoutMedia,
  body: uiPrWithoutMedia.body.replace(
    "## Agent",
    "- Screenshot: ![Preview banner](https://github.com/user-attachments/assets/abc-123)\n## Agent",
  ),
};

const api = (pr, commits, files = []) => async (path) =>
  path.endsWith(`/${pr.number ?? 1}`)
    ? pr
    : path.includes("/files")
      ? files
      : commits;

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

test("the org workflow is read-only, triggers on pull_request and merge_group, skips draft PRs, and runs only trusted code", async () => {
  const workflow = await readFile(new URL("../.github/workflows/org-pr-standard.yml", import.meta.url), "utf8");
  assert.match(workflow, /contents: read/);
  assert.match(workflow, /pull-requests: read/);
  assert.doesNotMatch(workflow, /: write/);
  assert.match(workflow, /repository: FantasticDevHQ\/\.github/);
  assert.doesNotMatch(workflow, /pull_request_target/);
  assert.match(workflow, /^\s*pull_request:/m);
  assert.match(workflow, /ready_for_review/);
  assert.match(workflow, /if: github\.event_name != 'pull_request' \|\| !github\.event\.pull_request\.draft/);
  assert.match(workflow, /^\s*merge_group:/m);
});

test("checkEvent skips draft pull requests without calling the API", async () => {
  let called = false;
  const result = await checkEvent({
    api: async () => {
      called = true;
      throw new Error("should not be called for draft PR");
    },
    eventName: "pull_request",
    event: { pull_request: { number: 42, draft: true, base: { ref: "main" } } },
  });
  assert.equal(called, false);
  assert.equal(result.skipped, true);
  assert.equal(result.reason, "draft");
  assert.deepEqual(result.errors, []);
});

test("a failure report points authors at the local pre-PR check", async () => {
  const bad = await checkPullRequest({ api: api({ ...good, number: 9, body: "" }, []), number: 9 });
  assert.match(report(bad), /node scripts\/pr-preflight\.mjs --repo <this repository> --pr 9/);
});

test("hasMergeQueue detects merge_queue rules and fails closed on errors or missing branch", async () => {
  const enabled = await hasMergeQueue({
    api: async (path) => {
      assert.equal(path, "/rules/branches/release/v1%20beta?per_page=100&page=1");
      return [{ type: "pull_request" }, { type: "merge_queue" }];
    },
    branch: "release/v1 beta",
  });
  assert.deepEqual(enabled, { enabled: true });

  const disabled = await hasMergeQueue({
    api: async () => [{ type: "pull_request" }, { type: "workflows" }],
    branch: "main",
  });
  assert.deepEqual(disabled, { enabled: false });

  const apiFailure = await hasMergeQueue({
    api: async () => {
      throw new Error("GitHub GET /rules/branches/main failed: 403");
    },
    branch: "main",
  });
  assert.equal(apiFailure.enabled, false);
  assert.match(apiFailure.fallbackReason, /403/);
  assert.match(apiFailure.fallbackReason, /failing closed/i);

  const unexpected = await hasMergeQueue({
    api: async () => ({ message: "unexpected object" }),
    branch: "main",
  });
  assert.equal(unexpected.enabled, false);
  assert.match(unexpected.fallbackReason, /failing closed/i);

  const missingBranch = await hasMergeQueue({
    api: async () => {
      throw new Error("should not be called");
    },
    branch: "",
  });
  assert.equal(missingBranch.enabled, false);
  assert.match(missingBranch.fallbackReason, /failing closed/i);
});

test("pull_request on a merge-queue repo defers missing UI media with a notice while still enforcing other rules", async () => {
  const mockApi = (pr) => async (path) => {
    if (path.startsWith("/rules/branches/main")) return [{ type: "merge_queue" }];
    if (path === `/pulls/${pr.number}`) return pr;
    if (path.includes("/files")) return [{ filename: "apps/web/src/Banner.tsx" }];
    if (path.includes("/commits")) return [{ sha: "a", commit: { message: "feat(ui): banner (CPW-513)" } }];
    throw new Error(`Unexpected path: ${path}`);
  };

  const deferred = await checkEvent({
    api: mockApi(uiPrWithoutMedia),
    eventName: "pull_request",
    event: { pull_request: { number: 418, base: { ref: "main" } } },
  });
  assert.equal(deferred.mergeQueueEnabled, true);
  assert.deepEqual(deferred.errors, []);
  assert.equal(deferred.notices.length, 1);
  assert.match(deferred.notices[0], /merge queue/i);
  assert.match(report(deferred), /PR standard passed/);
  assert.match(report(deferred), /### Notices/);

  // Still fails on non-UI rules (missing UI declaration, bad title) even with merge queue enabled.
  const badPr = {
    ...uiPrWithoutMedia,
    title: "bad title",
    body: uiPrWithoutMedia.body.replace("UI changes: Yes", ""),
  };
  const failed = await checkEvent({
    api: mockApi(badPr),
    eventName: "pull_request",
    event: { pull_request: { number: 418, base: { ref: "main" } } },
  });
  assert.ok(failed.errors.some((e) => e.includes("type(scope)")));
  assert.ok(failed.errors.some((e) => e.includes("UI changes: Yes")));

  // Passes with no notices once UI screenshots/video are attached.
  const complete = await checkEvent({
    api: mockApi(uiPrWithMedia),
    eventName: "pull_request",
    event: { pull_request: { number: 418, base: { ref: "main" } } },
  });
  assert.deepEqual(complete.errors, []);
  assert.deepEqual(complete.notices, []);
});

test("pull_request on a non-merge-queue repo still requires UI screenshots/video immediately", async () => {
  const mockApi = async (path) => {
    if (path.startsWith("/rules/branches/main")) return [{ type: "pull_request" }];
    if (path === "/pulls/418") return uiPrWithoutMedia;
    if (path.includes("/files")) return [{ filename: "apps/web/src/Banner.tsx" }];
    if (path.includes("/commits")) return [];
    throw new Error(`Unexpected path: ${path}`);
  };

  const result = await checkEvent({
    api: mockApi,
    eventName: "pull_request",
    event: { pull_request: { number: 418, base: { ref: "main" } } },
  });
  assert.equal(result.mergeQueueEnabled, false);
  assert.ok(result.errors.some((e) => e.includes("UI changes require screenshots")));
  assert.deepEqual(result.notices, []);
});

test("pull_request fails closed when merge-queue detection fails", async () => {
  const mockApi = async (path) => {
    if (path.startsWith("/rules/branches/main"))
      throw new Error("GitHub GET /rules/branches/main failed: 403");
    if (path === "/pulls/418") return uiPrWithoutMedia;
    if (path.includes("/files")) return [{ filename: "apps/web/src/Banner.tsx" }];
    if (path.includes("/commits")) return [];
    throw new Error(`Unexpected path: ${path}`);
  };

  const result = await checkEvent({
    api: mockApi,
    eventName: "pull_request",
    event: { pull_request: { number: 418, base: { ref: "main" } } },
  });
  assert.equal(result.mergeQueueEnabled, false);
  assert.ok(result.errors.some((e) => e.includes("UI changes require screenshots")));
  assert.ok(result.notices.some((n) => /failing closed/i.test(n)));
});

test("merge_group enforces UI screenshots/video and blocks when missing", async () => {
  const makeApi = (pr) => async (path) => {
    if (path === "/compare/base123...head456") {
      return {
        commits: [
          { sha: "head456", commit: { message: `${pr.title} (#418)` }, parents: [{ sha: "base123" }] },
        ],
      };
    }
    if (path === "/pulls/418") return pr;
    if (path.includes("/files")) return [{ filename: "apps/web/src/Banner.tsx" }];
    if (path.includes("/commits")) return [];
    throw new Error(`Unexpected path: ${path}`);
  };

  const event = {
    merge_group: {
      head_ref: "refs/heads/gh-readonly-queue/main/pr-418-base123",
      base_sha: "base123",
      head_sha: "head456",
    },
  };

  const failed = await checkEvent({
    api: makeApi(uiPrWithoutMedia),
    eventName: "merge_group",
    event,
  });
  assert.equal(failed.eventType, "merge_group");
  assert.ok(failed.errors.some((e) => e.includes("PR #418") && e.includes("UI changes require screenshots")));
  const failText = report(failed);
  assert.match(failText, /PR standard failed \(merge queue\)/);
  assert.match(failText, /PR #418 \(@someone\)/);

  const passed = await checkEvent({
    api: makeApi(uiPrWithMedia),
    eventName: "merge_group",
    event,
  });
  assert.deepEqual(passed.errors, []);
  const passText = report(passed);
  assert.match(passText, /PR standard passed \(merge queue\)/);
  assert.match(passText, /#418/);
});

test("merge_group validates all open PRs in a batch and ignores closed PRs or issue numbers in commit subjects", async () => {
  const secondPr = {
    ...uiPrWithoutMedia,
    number: 419,
    user: { login: "alice" },
  };
  const closedPr = {
    ...good,
    number: 100,
    state: "closed",
  };
  const mockApi = async (path) => {
    if (path === "/compare/base123...head789") {
      return {
        commits: [
          { sha: "c1", commit: { message: "feat(ui): first (#418)" }, parents: [{ sha: "base123" }] },
          { sha: "c2", commit: { message: "feat(ui): second (#419)" }, parents: [{ sha: "c1" }] },
          { sha: "c3", commit: { message: "revert: old (#100)" }, parents: [{ sha: "c2" }] },
          { sha: "c4", commit: { message: "fix: issue ref (#999)" }, parents: [{ sha: "c3" }] },
        ],
      };
    }
    if (path === "/pulls/418") return uiPrWithMedia;
    if (path === "/pulls/419") return secondPr;
    if (path === "/pulls/100") return closedPr;
    if (path === "/pulls/999") throw new Error("GitHub GET /pulls/999 failed: 404");
    if (path.includes("/files")) return [{ filename: "apps/web/src/Banner.tsx" }];
    if (path.includes("/commits")) return [];
    throw new Error(`Unexpected path: ${path}`);
  };

  const result = await checkEvent({
    api: mockApi,
    eventName: "merge_group",
    event: {
      merge_group: {
        head_ref: "refs/heads/gh-readonly-queue/main/pr-419-c1",
        base_sha: "base123",
        head_sha: "head789",
      },
    },
  });
  assert.deepEqual(
    result.results.map((item) => item.pr.number),
    [418, 419],
  );
  assert.ok(result.errors.every((e) => e.startsWith("PR #419:")));
  assert.match(report(result), /PR #419 \(@alice\)/);
  assert.doesNotMatch(report(result), /PR #418 \(@/);
});

test("resolveMergeGroupPullRequests fails closed when no PR can be resolved", async () => {
  await assert.rejects(
    () =>
      resolveMergeGroupPullRequests({
        api: async () => ({ commits: [] }),
        mergeGroup: { head_ref: "refs/heads/unexpected", base_sha: "a", head_sha: "b" },
      }),
    /Could not resolve any pull request numbers/,
  );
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
    assert.throws(() => assertAdapterEvent({ repository: { visibility: "public" }, merge_group: {} }, name), /queue entry/);
  }
  assert.equal(usesLocalValidator("FantasticDevHQ/.github", "public"), false);
  assert.equal(usesLocalValidator("other/pi-fleet", "public"), false);
  assert.equal(assertAdapterEvent({ merge_group: {} }, "other/repo"), false);
  assert.equal(assertAdapterEvent({ pull_request: {} }, repository), true);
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

const dependabotUser = { login: "dependabot[bot]", id: 49699333, type: "Bot" };
const dependabotCommit = {
  sha: head,
  author: dependabotUser,
  committer: { login: "web-flow", id: 19864447, type: "User" },
  parents: [{ sha: base }],
  commit: { message: "chore(deps): bump left-pad", verification: { verified: true, reason: "valid" } },
};
const dependabotPr = {
  ...current,
  title: "chore(deps): bump left-pad from 1.0.0 to 1.1.0",
  body: "Bumps left-pad from 1.0.0 to 1.1.0.",
  user: dependabotUser,
  head: { sha: head, ref: "dependabot/npm_and_yarn/left-pad-1.1.0", repo: { full_name: repository } },
};
const dependabotApi = (pr, commits, timeline = ["added_to_merge_queue"]) => async (path) => {
  if (path.startsWith("/issues/1/timeline")) return timeline.map((event) => ({ event }));
  if (path === "/pulls/1") return structuredClone(pr);
  if (path.startsWith("/rules/branches/")) return [];
  if (path.includes("/files")) return [{ filename: "package.json" }];
  if (path.includes("/commits")) return commits;
  throw new Error(`Unexpected path: ${path}`);
};
const checkDependabot = (pr = {}, commits = [dependabotCommit], options = {}) =>
  checkPullRequest({ api: dependabotApi({ ...dependabotPr, ...pr }, commits), number: 1, ...options });

test("a verified Dependabot PR passes on pull_request and merge_group without the human-only sections", async () => {
  const mockApi = dependabotApi(dependabotPr, [dependabotCommit]);
  const event = { pull_request: { number: 1, head: { sha: head }, base: { ref: "main" } } };
  const opened = await checkEvent({ api: mockApi, eventName: "pull_request", event });
  assert.deepEqual(opened.errors, []);
  assert.match(report(opened), /passed[\s\S]*Verified Dependabot pull request/);
  const checkQueued = (timeline) => checkEvent({
    api: dependabotApi(dependabotPr, [dependabotCommit], timeline), eventName: "merge_group",
    event: { merge_group: { head_ref: "refs/heads/gh-readonly-queue/main/pr-1-abc" } } });
  for (const timeline of [["committed", "added_to_merge_queue"],
    ["added_to_merge_queue", "head_ref_force_pushed", "added_to_merge_queue"]])
    assert.deepEqual((await checkQueued(timeline)).errors, []);
  for (const timeline of [["added_to_merge_queue", "head_ref_force_pushed"], []])
    await assert.rejects(checkQueued(timeline), /unchanged since it was queued/);
  const outdated = { pull_request: { ...event.pull_request, head: { sha: base } } };
  await assert.rejects(checkEvent({ api: mockApi, eventName: "pull_request", event: outdated }), /new head has its own run/);
});

test("a verified Dependabot PR still needs a conventional title", async () => {
  const { errors } = await checkDependabot({ title: "Bump left-pad from 1.0.0 to 1.1.0" });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /type\(scope\)/);
});

test("spoofed or modified Dependabot PRs get the full standard", async () => {
  const human = { login: "someone", id: 1, type: "User" };
  const withCommit = (change) => [{ ...dependabotCommit, ...change }];
  const cases = {
    "human author copying Dependabot's title, body, branch and commits": [{ user: human }],
    "lookalike login": [{ user: { ...dependabotUser, login: "dependabot" } }],
    "wrong account ID": [{ user: { ...dependabotUser, id: 1 } }],
    "user account rather than a bot": [{ user: { ...dependabotUser, type: "User" } }],
    "another bot": [{ user: { login: "renovate[bot]", id: 29139614, type: "Bot" } }],
    "missing author": [{ user: null }],
    "fork head": [{ head: { ...dependabotPr.head, repo: { full_name: "someone/pi-fleet" } } }],
    "deleted head repository": [{ head: { ...dependabotPr.head, repo: null } }],
    "extra human commit": [{ commits: 2 }, [{ ...dependabotCommit, sha: base, author: human }, dependabotCommit]],
    "human commit on top": [{ commits: 2 }, [{ ...dependabotCommit, sha: base }, { ...dependabotCommit, author: human }]],
    "unsigned commit with a forged author": [{}, withCommit({ commit: { message: "x", verification: { verified: false } } })],
    "forged author signed by someone's own key": [{}, withCommit({ committer: human })],
    "missing commit identity": [{}, withCommit({ author: null, committer: null })],
    "listing without the head commit": [{}, withCommit({ sha: base })],
    "incomplete listing": [{ commits: 2 }],
    "missing commit count": [{ commits: undefined }],
    "no commits": [{ commits: 0 }, []],
  };
  for (const [name, [pr, commits]] of Object.entries(cases)) {
    const { errors } = await checkDependabot(pr, commits);
    assert.ok(errors.some((error) => error.includes("## Summary")), name);
    assert.ok(errors.some((error) => error.includes("## Agent")), name);
  }
});

test("legacy local validators are waived only for verified Dependabot PRs, and metadata is still rechecked", async () => {
  const options = { expected, localValidator: () => ["Local checklist missing"] };
  assert.deepEqual((await checkDependabot({}, undefined, options)).errors, []);
  const spoofed = await checkDependabot({ user: { login: "someone", id: 1, type: "User" } }, undefined, options);
  assert.ok(spoofed.errors.includes("Local checklist missing"));
  await assert.rejects(checkDependabot({}, undefined, { ...options, expected: { ...expected, head: base } }), /differs/);
});
