/**
 * The one way these scripts reach GitHub: the `gh` on the PATH, signed in as whoever
 * runs them. No token is read, passed or printed here, so a script acts with exactly
 * the scope `gh` already has and nothing more.
 */

import { execFileSync } from "node:child_process";

/** `gh` with `args`, its stdout as text. A failure exits with gh's own stderr. */
export const gh = (args) => {
  try {
    return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 });
  } catch (error) {
    if (error.code === "ENOENT") fail("`gh` is not on the PATH. Install the GitHub CLI and run `gh auth login`.");
    fail(`gh ${args[0]} failed:\n${(error.stderr ?? "").toString().trim() || error.message}`);
  }
};

/** Lines of `--jq ... | @json` output, parsed. */
export const jsonLines = (text) =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));

/**
 * The owner in a GitHub remote url, in any spelling git accepts for one, or null for a
 * url that is not GitHub's. `git remote get-url` applies `insteadOf`, so an HTTPS url
 * arrives here as `git@github.com:` wherever SSH is somebody's local preference. A hostname
 * is case-insensitive, so the match is too.
 */
export const githubOwner = (url) =>
  /^(?:(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/|[^@/:]+@github\.com:)([A-Za-z0-9-]+)\//i.exec(
    url ?? ""
  )?.[1] ?? null;

/** The owner of the repository the script is run from, by its `origin`, or null. */
const originOwner = () => {
  try {
    const url = execFileSync("git", ["remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    });
    return githubOwner(url.trim());
  } catch {
    return null;
  }
};

/**
 * `owner/name`, or a bare `name`, as `{ owner, name }`. A bare name belongs to whoever owns
 * the repository the script is run from, so a workspace and the repositories outside it
 * each name their own repositories without spelling the owner; with no GitHub `origin`,
 * it is dynamicagents.
 */
export const parseRepo = (value) => {
  const match = /^(?:([A-Za-z0-9-]+)\/)?([A-Za-z0-9._-]+)$/.exec(value ?? "");
  if (!match)
    fail(
      `\`${value ?? ""}\` is not a repository. Pass \`owner/name\`, or a bare name owned by this repository's origin.`
    );
  return { owner: match[1] ?? originOwner() ?? "dynamicagents", name: match[2] };
};

/** A pull request number, or a failure that names what arrived instead. */
export const parsePr = (value) => {
  if (!/^[1-9][0-9]*$/.test(value ?? "")) fail(`\`${value ?? ""}\` is not a pull request number.`);
  return value;
};

/** Prints `usage` and exits 0 when `--help` or `-h` was passed. */
export const help = (usage) => {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(usage.trim());
    process.exit(0);
  }
};

export const fail = (message, code = 1) => {
  console.error(message);
  process.exit(code);
};
