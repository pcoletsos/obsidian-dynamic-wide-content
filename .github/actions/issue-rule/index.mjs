// The PR check of the issue rule (docs/issue-rule.md in github-agent-execution-protocol).
// No dependencies. Repositories hold a pinned copy: change the master, not the copy.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const SETTINGS_PATH = ".github/issue-rule.json";
export const PIN_PATH = ".github/actions/issue-rule/PINNED.json";
export const BLOCK_START = "<!-- issue-rule:start -->";
export const BLOCK_END = "<!-- issue-rule:end -->";

export const DEFAULT_SETTINGS = {
  schema_version: 1,
  require_milestone: false,
  close_issue_at: "merge",
  parent_labels: ["epic", "type:epic"],
  trivial_paths: ["**/*.md"],
  trivial_max_lines: 20,
  no_issue_paths: [],
};

const DEPENDENCY_BOTS = ["dependabot[bot]", "renovate[bot]"];

// Agent rules and repository automation always need an issue, whatever the settings say.
const ALWAYS_NEEDS_ISSUE = [
  /^\.(github|agents|claude|codex|gemini|cursor)\//i,
  /(^|\/)(AGENTS|CLAUDE|GEMINI|CONTRIBUTING|SKILL)(\.[^/]+)?\.md$/i,
  /(^|\/)CODEOWNERS$/i,
];

export class RuleError extends Error {}

export function parseSettings(text) {
  let given;
  try {
    given = JSON.parse(text);
  } catch (error) {
    throw new RuleError(`${SETTINGS_PATH} is not valid JSON: ${error.message}`);
  }
  if (given === null || typeof given !== "object" || Array.isArray(given)) {
    throw new RuleError(`${SETTINGS_PATH} must hold one JSON object.`);
  }
  const unknown = Object.keys(given).filter((key) => !(key in DEFAULT_SETTINGS));
  if (unknown.length) throw new RuleError(`${SETTINGS_PATH} has unknown settings: ${unknown.join(", ")}.`);

  const settings = { ...DEFAULT_SETTINGS, ...given };
  const isTextList = (value) => Array.isArray(value) && value.every((item) => typeof item === "string" && item);
  const problems = [
    settings.schema_version !== 1 && "`schema_version` must be 1",
    typeof settings.require_milestone !== "boolean" && "`require_milestone` must be true or false",
    !["merge", "done"].includes(settings.close_issue_at) && '`close_issue_at` must be "merge" or "done"',
    !isTextList(settings.parent_labels) && "`parent_labels` must be a list of labels",
    !isTextList(settings.trivial_paths) && "`trivial_paths` must be a list of paths",
    !isTextList(settings.no_issue_paths) && "`no_issue_paths` must be a list of paths",
    !(Number.isInteger(settings.trivial_max_lines) && settings.trivial_max_lines >= 0) &&
      "`trivial_max_lines` must be a whole number, 0 or more",
  ].filter(Boolean);
  if (problems.length) throw new RuleError(`${SETTINGS_PATH}: ${problems.join("; ")}.`);
  return settings;
}

/** Drops text GitHub does not read as a link: comments, code blocks and inline code. */
export function visibleText(body) {
  return (body ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/<!--[\s\S]*?(-->|$)/g, " ")
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(^ {0,3}\1[`~]*[ \t]*$|$(?![\s\S]))/gm, " ")
    .replace(/(`+)[^\n]*?\1/g, " ");
}

/** Finds `Closes #12` and `Part of #12`, also as owner/repo#12 or a full issue URL. */
export function findLinks(body, repository) {
  const pattern =
    /(?<![\w-])(close[sd]?|fix(?:e[sd])?|resolve[sd]?|part of)\b:?\s+(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)|([\w.-]+\/[\w.-]+)?#(\d+))\b/gi;
  const links = new Map();
  for (const match of visibleText(body).matchAll(pattern)) {
    const owner = match[2] ?? match[4] ?? repository;
    const number = Number(match[3] ?? match[5]);
    const closes = !/^part of$/i.test(match[1]);
    const sameRepository = owner.toLowerCase() === repository.toLowerCase();
    const key = `${owner.toLowerCase()}#${number}`;
    const earlier = links.get(key);
    links.set(key, { number, sameRepository, name: `${owner}#${number}`, closes: closes || Boolean(earlier?.closes) });
  }
  return [...links.values()];
}

/** The reason on a `No issue: ...` line, or null. */
export function noIssueReason(body) {
  const match = visibleText(body).match(/^[ \t>*_-]*No issue:[*_]*[ \t]*(.*)$/im);
  if (!match) return null;
  return match[1].replace(/[*_]+$/, "").trim();
}

export function matchesGlob(path, glob) {
  const source = glob.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (token) => {
    if (token === "**/") return "(?:.*/)?";
    if (token === "**") return ".*";
    if (token === "*") return "[^/]*";
    if (token === "?") return "[^/]";
    return `\\${token}`;
  });
  return new RegExp(`^${source}$`).test(path);
}

/** Decides whether a PR may go without an issue. Returns { allowed, why }. */
export function judgeNoIssue({ reason, files, settings }) {
  if (reason.length < 10) {
    return { allowed: false, why: "`No issue:` needs a short reason after it." };
  }
  if (!files.length) return { allowed: false, why: "The PR changes no files, so no exception applies." };
  const paths = [...new Set(files.flatMap((file) => [file.filename, file.previous_filename].filter(Boolean)))];
  const show = (list) => list.slice(0, 5).map((path) => `\`${path}\``).join(", ") + (list.length > 5 ? ", ..." : "");

  const guarded = paths.filter((path) => ALWAYS_NEEDS_ISSUE.some((rule) => rule.test(path)));
  if (guarded.length) {
    return { allowed: false, why: `Agent rules and repository automation always need an issue: ${show(guarded)}.` };
  }
  const listed = (path, globs) => globs.some((glob) => matchesGlob(path, glob));
  if (paths.every((path) => listed(path, settings.no_issue_paths))) {
    return { allowed: true, why: "Every changed file is in this repository's `no_issue_paths`." };
  }
  const outside = paths.filter((path) => !listed(path, [...settings.trivial_paths, ...settings.no_issue_paths]));
  if (outside.length) return { allowed: false, why: `These files need an issue: ${show(outside)}.` };
  const lines = files.reduce((total, file) => total + (file.changes ?? 0), 0);
  if (lines > settings.trivial_max_lines) {
    return {
      allowed: false,
      why: `This changes ${lines} lines; a trivial docs fix may change at most ${settings.trivial_max_lines}.`,
    };
  }
  return { allowed: true, why: `Trivial docs fix (${lines} changed lines).` };
}

const USES_LINE = /^(\s*(?:- )?uses:\s+)([^@\s]+)@(\S+?)(?:\s+#\s*(\S+))?\s*$/;

/** True when the file only moves `uses:` lines to a commit of the same action, in an existing workflow. */
export function isActionPinUpdate(file) {
  if (!/^\.github\/workflows\/[^/]+\.ya?ml$/.test(file.filename) || file.status !== "modified" || !file.patch) return false;
  let seen = 0;
  // Each run of removed lines must match the added lines right after it, one to one.
  let removed = [];
  let added = [];
  const settled = () => {
    const same = removed.length === added.length && removed.every((line, index) => {
      const before = line.match(USES_LINE);
      const after = added[index].match(USES_LINE);
      return before && after && before[1] === after[1] && before[2] === after[2]
        && /^[0-9a-f]{40}$/.test(after[3]) && /^v\d/.test(after[4] ?? "");
    });
    removed = [];
    added = [];
    return same;
  };
  for (const line of file.patch.split("\n")) {
    if (line.startsWith("-")) {
      if (added.length && !settled()) return false;
      removed.push(line.slice(1));
      seen++;
    } else if (line.startsWith("+")) {
      added.push(line.slice(1));
      seen++;
    } else if (!line.startsWith("\\") && !settled()) return false;
  }
  // GitHub shortens long patches; the count shows whether every changed line was seen.
  return settled() && seen > 0 && seen === file.changes;
}

/** Returns the reason a dependency-update PR is let through, or null. */
export function dependencyUpdate(pull, files) {
  if (DEPENDENCY_BOTS.includes(pull.user?.login)) return `Dependency update by ${pull.user.login}.`;
  // Self-hosted Renovate uses a person's token, so only its branch and body marker identify it.
  // Anyone can write those, so for rules and automation it covers only new commits of the same actions.
  const marked = pull.head.ref.startsWith("renovate/") && (pull.body ?? "").includes("<!--renovate-debug:");
  const guarded = files.some((file) => !isActionPinUpdate(file) &&
    [file.filename, file.previous_filename].some((path) => path && ALWAYS_NEEDS_ISSUE.some((rule) => rule.test(path))),
  );
  return marked && !guarded ? "Dependency update by Renovate." : null;
}

/** Checks the linked issues. `getIssue(number)` returns the issue, or null when it does not exist. */
export async function checkLinks(links, settings, getIssue) {
  const errors = [];
  const notes = [];
  let taskIssues = 0;
  for (const link of links) {
    if (!link.sameRepository) {
      errors.push(`${link.name} is in another repository. Link an issue in this one, and mention the other in it.`);
      continue;
    }
    const issue = await getIssue(link.number);
    if (!issue) errors.push(`#${link.number} does not exist in this repository.`);
    else if (issue.pull_request) errors.push(`#${link.number} is a pull request, not an issue.`);
    else if (issue.state !== "open") {
      errors.push(`#${link.number} is closed. Reopen it if the work is not finished, or link the issue for this work.`);
    } else if (settings.require_milestone && !issue.milestone) {
      errors.push(`#${link.number} has no milestone, which this repository requires.`);
    } else {
      const isParent =
        (issue.sub_issues_summary?.total ?? 0) > 0 ||
        (issue.labels ?? []).some((label) => settings.parent_labels.includes(label.name));
      if (!isParent) taskIssues++;
      notes.push(`${link.closes ? "Closes" : "Part of"} #${link.number}: ${issue.title}${isParent ? " (parent)" : ""}`);
    }
  }
  if (!errors.length && !taskIssues) {
    errors.push("Only a parent issue is linked. Link the issue for this task, or create it as a sub-issue.");
  }
  return { errors, notes };
}

export const digest = (text) => createHash("sha256").update(text.replace(/\r\n?/g, "\n")).digest("hex");

export function extractBlock(text) {
  const start = text.indexOf(BLOCK_START);
  const end = text.indexOf(BLOCK_END);
  return start < 0 || end < start ? null : text.slice(start, end + BLOCK_END.length).replace(/\r\n?/g, "\n");
}

/** Compares a repository's copy with the hashes written when it was installed. */
export function checkPin(root) {
  const pinPath = join(root, PIN_PATH);
  if (!existsSync(pinPath)) return { errors: [], notes: ["No pinned copy recorded: this is the master."] };
  const pin = JSON.parse(readFileSync(pinPath, "utf8"));
  const errors = [];
  for (const { path, sha256, block } of pin.files) {
    const file = join(root, path);
    const text = existsSync(file) ? readFileSync(file, "utf8") : null;
    const content = text !== null && block ? extractBlock(text) : text;
    if (content === null) errors.push(`${path}: the installed ${block ? "issue-rule block" : "file"} is missing.`);
    else if (digest(content) !== sha256) errors.push(`${path}: edited after it was installed.`);
  }
  if (errors.length) errors.push(`Change the rule in ${pin.source}, then run its installer here again.`);
  return { errors, notes: [`Rule copy: ${pin.source}@${pin.revision.slice(0, 12)}`] };
}

const HOW_TO_FIX = [
  "What to do:",
  "- Add `Closes #123` to the PR description if this PR finishes the issue, or `Part of #123` if more PRs follow.",
  "- No issue yet? Create one that states the outcome and how it will be checked, then link it.",
  "- A trivial docs fix may say `No issue: <reason>` instead.",
  "Editing the description runs this check again.",
].join("\n");

export async function run({ root, repository, pullNumber, api }) {
  const settingsFile = join(root, SETTINGS_PATH);
  const settings = parseSettings(existsSync(settingsFile) ? readFileSync(settingsFile, "utf8") : "{}");
  const pin = checkPin(root);
  const finish = (errors, notes, help = "") => ({
    ok: !errors.length && !pin.errors.length,
    errors: [...errors, ...pin.errors],
    notes: [...notes, ...pin.notes],
    help: errors.length ? help : "",
  });

  // Read the PR now, not from the event: a re-run must see an edited description.
  const pull = await api(`/repos/${repository}/pulls/${pullNumber}`);
  if (!pull) throw new RuleError(`Pull request #${pullNumber} could not be found.`);
  if (pull.state !== "open") return finish([], ["The pull request is no longer open, so its links are not checked."]);

  const links = findLinks(pull.body, repository);
  if (links.length) {
    const result = await checkLinks(links, settings, (number) => api(`/repos/${repository}/issues/${number}`));
    if (settings.close_issue_at === "done" && links.some((link) => link.closes)) {
      result.notes.push("Issues close at Done here: the repository's auto-close setting must stay off.");
    }
    return finish(result.errors, result.notes, HOW_TO_FIX);
  }

  const files = [];
  for (let page = 1; page <= 30; page++) {
    const batch = await api(`/repos/${repository}/pulls/${pullNumber}/files?per_page=100&page=${page}`);
    files.push(...(batch ?? []));
    if (!batch || batch.length < 100) break;
  }
  const update = dependencyUpdate(pull, files);
  if (update) return finish([], [update]);

  const reason = noIssueReason(pull.body);
  if (reason === null) return finish(["This pull request is not linked to an issue."], [], HOW_TO_FIX);
  const verdict = judgeNoIssue({ reason, files, settings });
  return verdict.allowed
    ? finish([], [`No issue: ${reason}`, verdict.why])
    : finish([`This pull request needs an issue. ${verdict.why}`], [], HOW_TO_FIX);
}

/** A GitHub API reader: null for "not found", a retry for server trouble, an error for the rest. */
export function createApi({ baseUrl, token, fetchImpl = fetch, wait = (ms) => new Promise((done) => setTimeout(done, ms)) }) {
  return async (path) => {
    for (let attempt = 1; ; attempt++) {
      let failure;
      try {
        const response = await fetchImpl(`${baseUrl}${path}`, {
          headers: {
            accept: "application/vnd.github+json",
            "x-github-api-version": "2022-11-28",
            "user-agent": "issue-rule-check",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          signal: AbortSignal.timeout(15_000),
        });
        if (response.ok) return await response.json();
        if (response.status === 404 || response.status === 410) return null;
        failure = `HTTP ${response.status}`;
        if (response.status < 500 && response.status !== 429) attempt = 3;
      } catch (error) {
        failure = error.message;
      }
      if (attempt >= 3) throw new RuleError(`GitHub could not be read (${failure}) at ${path}. Re-run the check.`);
      await wait(attempt * 2000);
    }
  };
}

async function main() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  if (!event.pull_request) {
    console.log("Not a pull request event; nothing to check.");
    return;
  }
  const result = await run({
    root: process.env.GITHUB_WORKSPACE,
    repository: process.env.GITHUB_REPOSITORY,
    pullNumber: event.pull_request.number,
    api: createApi({ baseUrl: process.env.GITHUB_API_URL ?? "https://api.github.com", token: process.env.INPUT_TOKEN }),
  });
  // Titles and paths are other people's text: a line starting with `::` would be a runner command.
  const plain = (text) => text.replace(/[\r\n]+/g, " ").replace(/^\s*::/, "");
  for (const note of result.notes) console.log(plain(note));
  const escape = (text) => text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  for (const error of result.errors) console.log(`::error title=Issue rule::${escape(error)}`);
  if (result.help) console.log(`\n${result.help}`);
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.log(`::error title=Issue rule::${String(error.message).replace(/\r?\n/g, "%0A")}`);
    process.exitCode = 1;
  });
}
