const sections = ["Summary", "What", "Why", "Evidence", "Agent"];
const titlePattern =
  /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([a-z0-9][a-z0-9./-]*\))?!?: \S.*$/;
const ticketPattern = /^[A-Z][A-Z0-9]+-[1-9]\d*$/;
// Linear's documented magic words: closing, non-closing and relation.
const magicWord =
  /^[ \t]*(?:[-*][ \t]*)?(close[sd]?|closing|fix(?:es|ed|ing)?|resolve[sd]?|resolving|complete[sd]?|completing|implement(?:s|ed|ing)?|linear issue|ref(?:s|erences)?|part of|contributes to|towards?|relate[sd] to)[ \t]+(.+?)[ \t]*$/i;

function meaningful(text) {
  return text.split("\n").some((line) => {
    const value = line
      .replace(/^\s*[-*+]\s*(\[[ xX]\])?/, "")
      .replace(/[`*_~]/g, "")
      .trim();
    return (
      /[a-z0-9]/i.test(value) &&
      !/^(tbd|todo|n\/?a|none|pending|not run|not applicable|no evidence|coming soon)[.!]?$/i.test(
        value,
      ) &&
      !/^(text|sh|bash|shell|console|log|md)$/i.test(value)
    );
  });
}

function parseSections(body) {
  const found = [];
  let current;
  let fence;
  for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    const heading = !fence && line.match(/^#{1,2}\s+(.+?)\s*#*\s*$/);
    if (heading) {
      current =
        line.startsWith("## ") && sections.includes(heading[1])
          ? { name: heading[1], text: "" }
          : undefined;
      if (current) found.push(current);
    } else if (current) current.text += `${line}\n`;
    if (marker) {
      if (!fence) fence = marker[1];
      else if (
        marker[1][0] === fence[0] &&
        marker[1].length >= fence.length &&
        /^\s*(`+|~+)\s*$/.test(line)
      )
        fence = undefined;
    }
  }
  return found;
}

function hasProof(text) {
  const links = text.match(/https:\/\/[^\s<>\])]+/g) ?? [];
  const accessible = links.some((link) => {
    try {
      const { hostname } = new URL(link);
      return (
        hostname.includes(".") &&
        !/^(localhost|127\.|0\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(
          hostname,
        ) &&
        !/(^|\.)(example\.(com|org|net)|local|localhost|invalid|test)$/.test(
          hostname,
        )
      );
    } catch {
      return false;
    }
  });
  const output = [
    ...text.matchAll(/^\s*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^\s*\1\s*$/gm),
  ].some((match) => meaningful(match[2]));
  return accessible || output;
}

function outsideFences(text) {
  let fence;
  return text
    .split("\n")
    .filter((line) => {
      const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (marker && !fence) {
        fence = marker[1];
        return false;
      }
      if (
        fence &&
        marker?.[1][0] === fence[0] &&
        marker[1].length >= fence.length &&
        /^ {0,3}(`+|~+)[ \t]*$/.test(line)
      ) {
        fence = undefined;
        return false;
      }
      return !fence;
    })
    .join("\n");
}

function labeledFieldPattern(field, valuePattern, flags = "") {
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Allow optional leading list bullet (`- ` or `* `) and optional symmetric
  // bold (`**`) or inline-code (`` ` ``) wrappers around `Field:` or `Field`.
  return new RegExp(
    `^[ \\t]*(?:[-*][ \\t]*)?(?:(\\*\\*|\`)(?:${escaped}:\\1|${escaped}\\1:)|${escaped}:)${valuePattern}`,
    `${flags}m`,
  );
}

function agentErrors(text) {
  text = outsideFences(text);
  const errors = [];
  for (const field of ["Agent", "Session/thread ID"]) {
    const value = text.match(
      labeledFieldPattern(field, "[ \\t]*([^\\n]*)$"),
    )?.[2];
    if (!value || !meaningful(value))
      errors.push(
        `In \`## Agent\`, provide \`${field}:\` with the actual agent identity or session/thread ID.`,
      );
  }
  return errors;
}

function ticketFrom(token) {
  token = token.replace(/^<|[>.,;:]+$/g, "");
  if (ticketPattern.test(token)) return token;
  try {
    const url = new URL(token);
    if (url.protocol !== "https:" || url.hostname !== "linear.app") return;
    return url.pathname.match(
      /^\/[^/]+\/issue\/([A-Z][A-Z0-9]+-[1-9]\d*)(?:\/|$)/,
    )?.[1];
  } catch {
    return undefined;
  }
}

// GitHub issue references for contributors without Linear access:
// `#42`, `owner/repo#42` or a full github.com issue URL.
function issueFrom(token) {
  token = token.replace(/^<|[>.,;:]+$/g, "");
  if (/^(?:[\w.-]+\/[\w.-]+)?#[1-9]\d*$/.test(token)) return token;
  try {
    const url = new URL(token);
    if (url.protocol !== "https:" || url.hostname !== "github.com") return;
    return /^\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*\/?$/.test(url.pathname)
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

// References declared with a magic word, one or more per line:
// `Fixes ENG-1`, `Refs ENG-2, ENG-3 and DES-4`, full Linear issue URLs, or
// GitHub issues such as `Fixes #42`. Every target on a line must be valid.
export function declaredReferences(text) {
  const tickets = new Set();
  const issues = new Set();
  for (const line of outsideFences(text).split("\n")) {
    const targets = line.match(magicWord)?.[2];
    if (!targets) continue;
    const tokens = targets.split(/[\s,]+/).filter((token) => token && !/^and$/i.test(token));
    const found = tokens.map((token) => {
      const ticket = ticketFrom(token);
      if (ticket) return { ticket };
      const issue = issueFrom(token);
      return issue ? { issue } : undefined;
    });
    if (!found.length || !found.every(Boolean)) continue;
    for (const ref of found) {
      if (ref.ticket) tickets.add(ref.ticket);
      else issues.add(ref.issue);
    }
  }
  return { tickets, issues };
}

// Linear tickets declared with a magic word.
export const declaredTickets = (text) => declaredReferences(text).tickets;

const noTicket = (text, pattern) =>
  outsideFences(text)
    .split("\n")
    .some((line) => {
      const reason = line.match(pattern)?.[1];
      return !!reason && meaningful(reason);
    });

function linkageErrors(text, title, commitTickets) {
  const { tickets: declared, issues } = declaredReferences(text);
  const required = new Set(commitTickets);
  const titleTicket = title.match(/: ([A-Z][A-Z0-9]+-[1-9]\d*) /)?.[1];
  if (titleTicket) required.add(titleTicket);
  const errors = [];
  const missing = [...required].filter((id) => !declared.has(id)).sort();
  if (missing.length)
    errors.push(
      `In \`## Summary\`, declare every ticket this PR works on with a Linear magic word: missing ${missing.join(", ")}. Use \`Fixes ${missing[0]}\` only for completed work, \`Refs ${missing[0]}\` for partial work, or \`Relates to ${missing[0]}\` for a relation without status automation. Several IDs may follow one word, e.g. \`Fixes ${missing.join(", ")}\`. Linear does not re-detect tickets from earlier merges into a feature branch, so list them here.`,
    );
  if (
    !declared.size &&
    !issues.size &&
    !required.size &&
    !noTicket(text, /^[ \t]*(?:[-*][ \t]*)?No ticket:[ \t]*(.+)$/i)
  )
    errors.push(
      "In `## Summary`, link the Linear ticket(s) or GitHub issue(s) with a magic word (`Fixes ENG-123`, `Refs ENG-123`, `Fixes #123`) or state `No ticket: <reason>`.",
    );
  return errors;
}

// Explicit Linear references still belong in Summary. Other commits
// inherit the pull request's linkage.
function collectCommitTickets(commits) {
  const tickets = new Set();
  for (const commit of commits) {
    if (commit.merge) continue;
    const message = commit.message ?? "";
    const subject = message.split(/\r?\n/, 1)[0];
    const subjectTicket = subject.match(/ \(([A-Z][A-Z0-9]+-[1-9]\d*)\)\s*$/)?.[1];
    if (subjectTicket) tickets.add(subjectTicket);
    for (const id of declaredTickets(message)) tickets.add(id);
  }
  return tickets;
}

function uiEvidenceCheck(text, files, { requireUiEvidence = true } = {}) {
  text = outsideFences(text);
  const errors = [];
  const notices = [];
  const uiMatch = text.match(
    labeledFieldPattern(
      "UI changes",
      "[ \\t]*(?:(\\*\\*|\`)(Yes|No)\\2|(Yes|No))[ \\t]*$",
      "i",
    ),
  );
  const declared = uiMatch?.[3] ?? uiMatch?.[4];
  if (!declared)
    errors.push(
      "In `## Evidence`, declare `UI changes: Yes` or `UI changes: No`.",
    );
  const uiFiles = files.some(
    (path) =>
      !/(^|\/)(tests?|__tests__|fixtures)(\/|$)|\.(test|spec)\./i.test(path) &&
      /\.(tsx|jsx|css|scss|sass|less|html|vue|svelte|svg|png|jpe?g|webp|gif)$/i.test(
        path,
      ),
  );
  if (declared?.toLowerCase() !== "yes" && !uiFiles) return { errors, notices };
  const screenshot = text.match(
    labeledFieldPattern(
      "Screenshot",
      "[ \\t]*!\\[[^\\]\\n]*\\]\\((https:\\/\\/[^\\s)]+)\\)",
      "i",
    ),
  )?.[2];
  const video = text.match(
    labeledFieldPattern("Video", "[^\\n]*?(https:\\/\\/[^\\s)<>]+)", "i"),
  )?.[2];
  // GitHub attachment uploads, CI evidence uploads (ci-evidence.fantastic.dev),
  // or GitHub Actions artifacts (for example recordings from an end-to-end job),
  // which headless agents can produce.
  const uploaded = (url) =>
    !!url &&
    (/^https:\/\/(github\.com\/user-attachments\/assets\/|(?:user-images|private-user-images)\.githubusercontent\.com\/|ci-evidence\.fantastic\.dev\/)[^\s]+$/.test(
      url,
    ) ||
      /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+\/artifacts\/\d+$/.test(
        url,
      ));
  if (!uploaded(screenshot) && !uploaded(video)) {
    if (requireUiEvidence) {
      errors.push(
        "UI changes require screenshots and/or video uploaded through GitHub attachments, https://ci-evidence.fantastic.dev/, or a GitHub Actions artifact. In Evidence, include `Screenshot: ![description](https://github.com/user-attachments/assets/...)` (or `https://ci-evidence.fantastic.dev/...`) and/or `Video: https://github.com/user-attachments/assets/...` (or `https://ci-evidence.fantastic.dev/...` / `https://github.com/<owner>/<repo>/actions/runs/<run>/artifacts/<id>`). At least one is required.",
      );
    } else {
      notices.push(
        "UI screenshots/video are not attached yet. Because the base branch has a GitHub merge queue enabled, this check is passing on pull_request so E2E can produce visual evidence, but the merge queue (`merge_group`) will block merging until `Screenshot: ![description](https://github.com/user-attachments/assets/...)` (or `https://ci-evidence.fantastic.dev/...`) and/or `Video: https://github.com/user-attachments/assets/...` (or `https://ci-evidence.fantastic.dev/...` / a GitHub Actions artifact URL) is added to `## Evidence`.",
      );
    }
  }
  return { errors, notices };
}

// GitHub's Dependabot app. The numeric account ID cannot be renamed or reused.
const DEPENDABOT = { login: "dependabot[bot]", id: 49699333 };

/**
 * Whether Dependabot opened this PR and wrote every commit in it, judged only
 * from GitHub API metadata, never from PR text, the branch name or files.
 * Commit authors come from a forgeable email, so each commit must also carry
 * GitHub's own web-flow signature. Missing metadata means not verified, and any
 * other commit on the branch puts the PR back under the full standard.
 */
export function isVerifiedDependabotPullRequest(pr, commits = []) {
  const isDependabot = (user) =>
    user?.login === DEPENDABOT.login && user.id === DEPENDABOT.id && user.type === "Bot";
  return (
    isDependabot(pr.user) &&
    !!pr.base?.repo?.full_name &&
    pr.head?.repo?.full_name === pr.base.repo.full_name &&
    commits.length > 0 &&
    // The listing must be complete and current (oldest first, so the head is last).
    commits.length === pr.commits &&
    commits.at(-1).sha === pr.head.sha &&
    commits.every(
      (commit) =>
        isDependabot(commit.author) &&
        commit.committer?.login === "web-flow" &&
        commit.verified === true,
    )
  );
}

export function validatePullRequestWithNotices(
  pr,
  files = [],
  commits = [],
  { requireUiEvidence = true } = {},
) {
  const title = pr.title ?? "";
  const body = pr.body ?? "";
  const errors = [];
  const notices = [];
  if (!titlePattern.test(title.trim()))
    errors.push(
      "Use `type(scope): description` or `type: description`. A ticket ID is optional. Types: feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert. Example: `fix(auth): correct session expiry`.",
    );
  if (isVerifiedDependabotPullRequest(pr, commits)) {
    notices.push(
      "Verified Dependabot pull request: only the title is checked. The sections, evidence and ticket linkage written by people are not required.",
    );
    return { errors, notices };
  }
  const commitTickets = collectCommitTickets(commits);
  const found = parseSections(body.replace(/<!--[\s\S]*?(-->|$)/g, ""));
  for (const name of sections) {
    const matches = found.filter((section) => section.name === name);
    if (matches.length !== 1)
      errors.push(`Include exactly one \`## ${name}\` section.`);
    else if (!meaningful(matches[0].text))
      errors.push(
        `Fill in \`## ${name}\` with meaningful content; empty sections and placeholders do not count.`,
      );
    else if (name === "Evidence" && !hasProof(matches[0].text))
      errors.push(
        "In `## Evidence`, include an HTTPS proof link accessible to reviewers or fenced test/log/API output, with the result and what it demonstrates. Local paths and promises to verify later do not count.",
      );
    if (matches.length === 1 && name === "Agent")
      errors.push(...agentErrors(matches[0].text));
    if (matches.length === 1 && name === "Summary")
      errors.push(...linkageErrors(matches[0].text, title, commitTickets));
    if (matches.length === 1 && name === "Evidence") {
      const ui = uiEvidenceCheck(matches[0].text, files, { requireUiEvidence });
      errors.push(...ui.errors);
      notices.push(...ui.notices);
    }
  }
  if (
    found.length === sections.length &&
    found.map((section) => section.name).join() !== sections.join()
  )
    errors.push("Order the sections: Summary, What, Why, Evidence, Agent.");
  return { errors, notices };
}

export function validatePullRequest(
  pr,
  files = [],
  commits = [],
  options = {},
) {
  return validatePullRequestWithNotices(pr, files, commits, options).errors;
}
