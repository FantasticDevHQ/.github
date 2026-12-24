// Contract for every PR metadata workflow: one validation per PR event, newer
// events cancel superseded runs, self-hosted-ci only, and no dependency installation.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const METADATA = [
  ".github/workflows/org-pr-standard.yml",
  ".github/workflows/pr-standard-rerun.yml",
  "workflow-templates/pr-standard-rerun.yml",
];

test("metadata is validated by the org check alone, with no repository duplicate", () => {
  assert.equal(existsSync(new URL("../.github/workflows/pr-standard.yml", import.meta.url)), false);
  const others = ["check.yml", "issue-standard.yml"].map((name) => read(`.github/workflows/${name}`));
  for (const workflow of others) assert.doesNotMatch(workflow, /pr-check|pr-standard/);
});

for (const path of METADATA) {
  test(`${path} cancels superseded runs, runs on self-hosted-ci and installs nothing`, () => {
    const workflow = read(path);
    assert.match(workflow, /^concurrency:\n {2}group: \S+\$\{\{ github\.event\.pull_request\.number[^\n]*\n {2}cancel-in-progress: true$/m);
    assert.doesNotMatch(workflow, /cancel-in-progress: false/);
    const runners = [...workflow.matchAll(/runs-on: (\S+)/g)].map((match) => match[1]);
    assert.ok(runners.length);
    for (const runner of runners) assert.equal(runner, "self-hosted-ci");
    assert.doesNotMatch(workflow, /\b(pnpm|npm|yarn|bun|corepack|npx)\b/);
    assert.doesNotMatch(workflow, /cache:/);
    for (const [, command] of workflow.matchAll(/- run: ([^\n]+)/g)) assert.match(command, /^node standard\/scripts\/[\w-]+\.mjs$/);
  });
}

test("the published re-run template matches this repository's copy", () => {
  assert.equal(read("workflow-templates/pr-standard-rerun.yml"), read(".github/workflows/pr-standard-rerun.yml"));
});
