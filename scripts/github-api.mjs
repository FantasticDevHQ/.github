// GitHub API client for the PR text checks (CPW-778). GitHub sometimes answers with a server error for a few
// minutes. That says nothing about the PR, so a request is tried again before the check gives up.

/** All the retrying in one run together, counted from the first failed request. The job timeouts allow for it. */
const RETRY_BUDGET_MS = 5 * 60_000;
const FIRST_PAUSE_MS = 2_000;
const LONGEST_PAUSE_MS = 60_000;
/** An answer that takes longer than this counts as a lost connection. */
const REQUEST_TIMEOUT_MS = 15_000;

export class GitHubUnavailableError extends Error {
  constructor({ method, path, reason, tries, cause }) {
    super(
      `GitHub did not answer ${method} ${path} (${reason}, ${tries} ${tries === 1 ? "try" : "tries"}). This says nothing about the PR text. Run this check again when GitHub works.`,
      { cause },
    );
    this.name = "GitHubUnavailableError";
  }
}

/** A second comment would be a duplicate. A second edit or commit status only says the same thing again. */
const canRepeat = (method, path) =>
  method === "GET" || method === "PATCH" || (method === "POST" && path.startsWith("/statuses/"));

async function isRateLimit(response) {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  if (response.headers.get("retry-after") || response.headers.get("x-ratelimit-remaining") === "0") return true;
  return /rate limit/i.test(await response.text().catch(() => ""));
}

/** How long GitHub asks us to wait, or 0 when it doesn't say. */
function requestedPause(response, now) {
  const after = Number(response.headers.get("retry-after"));
  if (after > 0) return after * 1000;
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  return response.headers.get("x-ratelimit-remaining") === "0" && reset > 0 ? Math.max(0, reset * 1000 - now) : 0;
}

export function createGitHubApi({
  root,
  token,
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  log = console.log,
}) {
  let deadline;

  return async function api(method, path, data) {
    for (let tries = 1, pause = FIRST_PAUSE_MS; ; tries++, pause = Math.min(pause * 2, LONGEST_PAUSE_MS)) {
      let reason, cause;
      let repeat = canRepeat(method, path);
      let asked = 0;
      try {
        const response = await fetch(`${root}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/vnd.github+json",
            "content-type": "application/json",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          ...(data ? { body: JSON.stringify(data) } : {}),
        });
        if (response.ok) return response.status === 204 ? undefined : await response.json();
        reason = `status ${response.status}`;
        if (await isRateLimit(response)) {
          // GitHub refused the request, so nothing was written yet.
          repeat = true;
          reason = `rate limit, status ${response.status}`;
          asked = requestedPause(response, now());
        }
      } catch (error) {
        reason = `lost connection: ${error.message}`;
        cause = error;
      }
      const temporary = cause || reason.startsWith("rate limit") || /^status 5\d\d$/.test(reason);
      if (!temporary) throw new Error(`GitHub ${method} ${path} failed: ${reason.slice("status ".length)}`);

      deadline ??= now() + RETRY_BUDGET_MS;
      const left = deadline - now();
      if (!repeat || left <= 0 || asked > left) throw new GitHubUnavailableError({ method, path, reason, tries, cause });
      const wait = Math.min(Math.max(pause, asked), left);
      log(`GitHub ${method} ${path}: ${reason}. Trying again in ${Math.ceil(wait / 1000)} s.`);
      await sleep(wait);
    }
  };
}
