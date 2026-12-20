import assert from "node:assert/strict";
import { test } from "node:test";
import { createGitHubApi, GitHubUnavailableError } from "./github-api.mjs";
import { checkEvent } from "./org-pr-check.mjs";

const answer = (status, body = {}, headers = {}) => () =>
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers });
const lost = () => {
  throw new TypeError("fetch failed");
};

/** Plays the answers in order and repeats the last one. The clock only moves while the client waits. */
function github(...answers) {
  let time = 1_000_000;
  const calls = [], pauses = [];
  const api = createGitHubApi({
    root: "https://api.github.test/repos/o/r",
    token: "t",
    now: () => time,
    log: () => {},
    sleep: async (ms) => {
      pauses.push(ms);
      time += ms;
    },
    fetch: async (url, options) => {
      calls.push(`${options.method} ${url.replace("https://api.github.test/repos/o/r", "")}`);
      return (answers.length > 1 ? answers.shift() : answers[0])();
    },
  });
  return { api, calls, pauses, now: () => time };
}

for (const [name, failure] of [
  ["503", answer(503)],
  ["500", answer(500)],
  ["429", answer(429)],
  ["403 with a rate limit message", answer(403, { message: "You have exceeded a secondary rate limit" })],
  ["lost connection", lost],
  ["answer cut off halfway", () => new Response('{"number":', { status: 200 })],
]) {
  test(`reads again after: ${name}`, async () => {
    const { api, calls, pauses } = github(failure, failure, answer(200, { number: 65 }));
    assert.deepEqual(await api("GET", "/pulls/65"), { number: 65 });
    assert.equal(calls.length, 3);
    assert.deepEqual(pauses, [2_000, 4_000]);
  });
}

test("an error that stays: growing pauses, gives up after 5 minutes and blames GitHub, not the PR", async () => {
  const { api, calls, pauses } = github(answer(503));
  await assert.rejects(api("GET", "/pulls/65"), (error) => {
    assert.ok(error instanceof GitHubUnavailableError);
    assert.match(error.message, /GitHub did not answer GET \/pulls\/65 \(status 503, 10 tries\)/);
    assert.match(error.message, /says nothing about the PR text/);
    return true;
  });
  assert.deepEqual(pauses.slice(0, 6), [2_000, 4_000, 8_000, 16_000, 32_000, 60_000]);
  assert.equal(pauses.reduce((sum, ms) => sum + ms, 0), 300_000);
  // The 5 minutes are for the whole run, so the next request isn't repeated.
  const before = calls.length;
  await assert.rejects(api("POST", "/statuses/abc", { state: "failure" }), GitHubUnavailableError);
  assert.equal(calls.length, before + 1);
});

for (const status of [400, 401, 403, 404, 422]) {
  test(`${status} fails at once`, async () => {
    const { api, calls, pauses } = github(answer(status));
    await assert.rejects(api("GET", "/pulls/65"), (error) => {
      assert.ok(!(error instanceof GitHubUnavailableError));
      assert.equal(error.message, `GitHub GET /pulls/65 failed: ${status}`);
      return true;
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(pauses, []);
  });
}

test("waits as long as GitHub asks, and gives up at once when that is too long", async () => {
  const short = github(answer(429, {}, { "retry-after": "45" }), answer(200));
  await short.api("GET", "/pulls/65");
  assert.deepEqual(short.pauses, [45_000]);

  const reset = github(answer(403, {}, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1090" }), answer(200));
  await reset.api("GET", "/pulls/65");
  assert.deepEqual(reset.pauses, [90_000]);

  const long = github(answer(429, {}, { "retry-after": "3600" }));
  await assert.rejects(long.api("GET", "/pulls/65"), GitHubUnavailableError);
  assert.deepEqual(long.pauses, []);
});

test("a commit status and a comment edit are repeated, a new comment is not", async () => {
  for (const [method, path] of [["POST", "/statuses/abc"], ["PATCH", "/issues/comments/42"]]) {
    const { api, calls } = github(answer(502), answer(200));
    await api(method, path, { body: "x" });
    assert.equal(calls.length, 2, `${method} ${path}`);
  }
  for (const failure of [answer(502), lost]) {
    const { api, calls } = github(failure, answer(201));
    await assert.rejects(api("POST", "/issues/65/comments", { body: "x" }), GitHubUnavailableError);
    assert.equal(calls.length, 1);
  }
  // GitHub refuses a request over the rate limit, so the comment does not exist yet.
  const limited = github(answer(429), answer(201));
  await limited.api("POST", "/issues/65/comments", { body: "x" });
  assert.equal(limited.calls.length, 2);
});

test("the check itself: unreadable branch rules blame GitHub, not missing screenshots", async () => {
  const { api } = github(answer(503));
  await assert.rejects(
    checkEvent({
      eventName: "pull_request",
      event: { pull_request: { number: 65 } },
      api: async (path) => (path === "/pulls/65" ? { number: 65, base: { ref: "main" } } : api("GET", path)),
    }),
    GitHubUnavailableError,
  );
});

test("the check itself: an unreadable PR in the merge queue is never skipped, whatever its number", async () => {
  const { api } = github(answer(503));
  await assert.rejects(
    checkEvent({
      eventName: "merge_group",
      event: { merge_group: { base_sha: "a", head_sha: "b", head_ref: "refs/heads/gh-readonly-queue/main/pr-405-x" } },
      api: async (path) =>
        path.startsWith("/compare/")
          ? { commits: [{ sha: "c", commit: { message: "fix: x (#404)" } }] }
          : api("GET", path),
    }),
    GitHubUnavailableError,
  );
});
