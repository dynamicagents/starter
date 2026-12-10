#!/usr/bin/env node
/**
 * Reads the Cloudflare account a deployment runs on: Worker logs and traces, a container's
 * output and instances, AI Gateway calls, Workflow instances, and the rest of the API raw.
 * `--help` lists the commands, and the skill's SKILL.md says what each one can and cannot
 * prove.
 *
 * The credentials are `.cf.env` in the working directory where there is one, and the
 * environment where there is not, which is how a container that holds no file is given them.
 * The file wins outright, and is parsed here rather than loaded into `process.env`: loading it
 * would keep a variable the shell already exports, so a `CLOUDFLARE_API_TOKEN` set for wrangler
 * would win over the file without a word. Which source answered goes to stderr on every run, so
 * a deploy token picked up from the shell says so. The token is never an argument, so it stays
 * out of shell history and out of an agent's context, and every response is redacted as it
 * arrives.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { parseEnv } from "node:util";

const ENV_FILE = ".cf.env";
const BASE = "https://api.cloudflare.com/client/v4";
const DATASET = "cloudflare-workers";
// The telemetry API's ceiling on `limit`; above it the request is refused.
const MAX_LIMIT = 2000;
// AI Gateway's ceiling on `per_page` is far lower (verified: 50 is accepted, 51 refused).
const AI_MAX_LIMIT = 50;
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);

const USAGE = `
Usage: node cf.mjs <command> [flags]

Read the Cloudflare account a deployment runs on, with CLOUDFLARE_API_TOKEN, a
read-only token, and CLOUDFLARE_ACCOUNT_ID from ${ENV_FILE} in the working
directory, or from the environment when there is no ${ENV_FILE}.

  init                                   write an empty ${ENV_FILE} to fill in,
                                         where git ignores it
  verify                                 check the token
  logs [--since 1h] [--worker <name>]    Worker logs
       [--level error] [--grep <text>]
       [--app] [--limit 100] [--json|--raw]
  logs --container <app> [--since 1h]    a container application's own output,
       [--grep <text>] [--limit 100]     oldest first
  spans [--since 1h] [--worker <name>]   traces, oldest first
        [--object <id>] [--entrypoint <class>] [--name <span>] [--trace <id>]
        [--app] [--limit 100] [--json|--raw]
  ai [--since 2h] [--model <m>]          AI Gateway calls
     [--task <id>] [--agent <name>]      selected by what agents-core tags a call with
     [--phase <turn|subagent|compaction>]
     [--subagent <class>] [--event <id>]
     [--limit 20] [--all] [--json|--raw] --all totals every match, not one page
  ai <logId> [--full] [--max N]          one call: its prompt and its reply
  fields [--worker <name>]               the log fields a query can filter on
  containers [name] [--json|--raw]       container applications: the image each
                                         instance started on
  wf                                     the account's workflows
  wf <name>                              a workflow's recent instances
  wf <name> <taskId> [--json]            one task's instance, step by step
  [METHOD] <path> [-d <json|@file>]      anything else, raw. <path> is account-
       [-q <k=v>]... [--raw]             relative unless it starts with "/"

--since takes 30m, 2h, 1d. --grep is case-insensitive. --app drops the
container egress that buries a Worker's own lines while a session runs.
`;

const argv = process.argv.slice(2);
if (argv.length === 0 || argv[0] === "help" || argv.includes("--help") || argv.includes("-h")) {
  console.log(USAGE.trim());
  process.exit(0);
}

function die(msg) {
  console.error(`cf: ${msg}`);
  process.exit(1);
}

const KEYS = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"];

/**
 * The file's pair or the environment's, never one key from each: a file missing a key is
 * refused rather than completed from the shell, whose token may be another account's.
 */
function credentials() {
  if (fs.existsSync(ENV_FILE)) {
    let text;
    try {
      text = fs.readFileSync(ENV_FILE, "utf8");
    } catch (err) {
      die(`could not read ${ENV_FILE}: ${err?.message ?? String(err)}`);
    }
    const env = parseEnv(text);
    for (const key of KEYS) if (!env[key]) die(`${key} is missing from ${ENV_FILE}`);
    console.error(`cf: credentials from ${ENV_FILE}`);
    return checked(env, ENV_FILE);
  }
  const missing = KEYS.filter((key) => !process.env[key]);
  if (missing.length === KEYS.length)
    die(
      `no ${ENV_FILE} in ${process.cwd()}, and no CLOUDFLARE_API_TOKEN in the environment. Run ` +
        `init to write an empty ${ENV_FILE}, and fill in a read-only account token and the account id.`
    );
  if (missing.length > 0) die(`no ${ENV_FILE} here, and ${missing.join(" and ")} is missing from the environment`);
  console.error(`cf: credentials from the environment, as there is no ${ENV_FILE} here`);
  return checked(process.env, "the environment");
}

/**
 * A token or account id with whitespace or a control character in it is refused here, naming
 * neither. `fetch` rejects such a header with an error that quotes the whole value, the token
 * included, and that error would otherwise be printed before anything could redact it.
 */
function checked(env, source) {
  for (const key of KEYS)
    if (/[\s\p{Cc}]/u.test(env[key])) die(`${key} from ${source} holds whitespace or a control character`);
  return { token: env.CLOUDFLARE_API_TOKEN, accountId: env.CLOUDFLARE_ACCOUNT_ID };
}

/**
 * What `init` writes. The values are left empty: a person pastes them in, so the token is never
 * an argument here and never typed into a session.
 */
const ENV_TEMPLATE = `# Cloudflare API credentials for the cloudflare-inspect skill's script. Fill in both
# values, then run its \`verify\` command. Never commit this file, and never paste the token
# into a chat.
#
# Not in .env: these authenticate you to the Cloudflare API, not a Worker to anything. In a
# file of their own the token is never loaded into a Worker's env, never uploaded by
# \`wrangler secret\`, and never overrides your deploy auth.

# An account API token with read access to what the commands read. The skill's SKILL.md,
# under "Where the token comes from", lists it.
CLOUDFLARE_API_TOKEN=

# The account's id: the hex string in a dashboard URL, or \`npx wrangler whoami\`.
CLOUDFLARE_ACCOUNT_ID=
`;

/**
 * Whether git ignores `.cf.env` here, or `"outside"` when here is positively not a checkout,
 * where there is nothing to commit it to. Anything git cannot answer is refused rather than
 * taken as outside: a broken config or a missing git fails the same way leaving a checkout does,
 * and a guard that read those as outside would let a token be written where git would commit it.
 * Git's messages are pinned to English, since one of them is matched.
 */
function gitIgnoresEnvFile() {
  const run = (args) => spawnSync("git", args, { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  const unknown = (why) => die(`could not tell whether git ignores ${ENV_FILE} here, so init wrote nothing: ${why}`);
  const where = run(["rev-parse", "--is-inside-work-tree"]);
  if (where.error || where.status === null) return unknown(where.error?.message ?? "git did not run");
  if (where.status !== 0)
    return /not a git repository/.test(where.stderr) ? "outside" : unknown(where.stderr.trim());
  if (where.stdout.trim() !== "true") return unknown("this is not a checkout's work tree");
  // A tracked file is never ignored, whatever .gitignore says.
  const check = run(["check-ignore", "-q", ENV_FILE]);
  if (check.status === 0 || check.status === 1) return check.status === 0;
  return unknown(check.error?.message ?? check.stderr.trim());
}

/**
 * `init` refuses a `.cf.env` that is already there, which it would have to read or replace,
 * and a checkout whose git does not ignore the file, which is how a token gets committed.
 */
function init() {
  const exists = () => die(`${ENV_FILE} is already here, and init never reads or replaces it`);
  if (fs.existsSync(ENV_FILE)) exists();
  if (gitIgnoresEnvFile() === false)
    die(`git does not ignore ${ENV_FILE} here: list it in .gitignore, untrack it if git tracks it, then run init again`);
  try {
    fs.writeFileSync(ENV_FILE, ENV_TEMPLATE, { mode: 0o600, flag: "wx" });
  } catch (err) {
    if (err?.code === "EEXIST") exists();
    die(`could not write ${ENV_FILE}: ${err?.message ?? String(err)}`);
  }
  console.error(`cf: wrote ${ENV_FILE} in ${process.cwd()}. Fill in both values, then run verify.`);
  process.exit(0);
}

// `init` is how the file comes to exist, so it runs before anything reads one.
if (argv[0] === "init") init();

const { token, accountId } = credentials();

const redact = (s) => String(s).split(token).join("***REDACTED***");
const out = (s = "") => console.log(redact(s));
const acct = (p) => `/accounts/${accountId}/${p}`;
const plural = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const iso = (ms) => new Date(ms).toISOString();

/** A page's span, dated: `2026-12-07 16:30:04 → 2026-12-10 09:57:41`, UTC. */
const range = (times) => `${iso(Math.min(...times)).slice(0, 19).replace("T", " ")} → ${iso(Math.max(...times)).slice(0, 19).replace("T", " ")}`;

/**
 * How a page's rows print their time, UTC: the time of day, with the month and day in front
 * once the page crosses midnight. `millis` keeps the milliseconds a span's order needs.
 */
function clockFor(times, { millis = false } = {}) {
  const crosses = times.length > 0 && iso(Math.min(...times)).slice(0, 10) !== iso(Math.max(...times)).slice(0, 10);
  return (ms) => iso(ms).slice(crosses ? 5 : 11, millis ? 23 : 19).replace("T", " ");
}

function parseSince(s) {
  const m = /^(\d+)\s*([smhd])$/.exec(String(s).trim());
  if (!m) die(`bad --since "${s}" (expected like 30m, 2h, 1d)`);
  const unit = { s: 1e3, m: 60e3, h: 3600e3, d: 86400e3 }[m[2]];
  return Number(m[1]) * unit;
}

// Number.parseInt would take "2.5" and "20abc" as 2 and 20, and Number() alone would send NaN
// to the API and get back a validation body nobody can read.
function parseLimit(raw, fallback) {
  if (raw === undefined) return fallback;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n <= 0) die(`bad --limit "${raw}" (expected a positive integer)`);
  return n;
}

// Pull known --flags out of an arg list; everything else is a positional.
function parseFlags(args, { bool = [], value = [] } = {}) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const key = a.replace(/^--?/, "");
    if (bool.includes(a)) flags[key] = true;
    else if (value.includes(a)) {
      const v = args[++i];
      if (v === undefined) die(`missing value for ${a}`);
      flags[key] = v;
    } else if (a.startsWith("-")) die(`unknown flag: ${a}`);
    else pos.push(a);
  }
  return { flags, pos };
}

async function request(method, apiPath, { query = [], body } = {}) {
  const url = new URL(BASE + apiPath);
  for (const [k, v] of query) url.searchParams.append(k, v);
  const headers = { Authorization: `Bearer ${token}` };
  const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  if (payload !== undefined) headers["Content-Type"] = "application/json";
  console.error(`→ ${method} ${redact(url.pathname + url.search)}`);
  // A request that fails before an answer, a refused header or a dropped connection, is
  // reported redacted: its error can quote what was sent.
  let res;
  let text;
  try {
    res = await fetch(url, { method, headers, body: payload });
    // Redacted here, before anything parses or shortens it: a token cut by a display limit
    // leaves a prefix that redacting the printed line would no longer find.
    text = redact(await res.text());
  } catch (err) {
    die(`${method} ${redact(url.pathname)} failed: ${redact(err?.message ?? err)}`);
  }
  console.error(`← ${res.status} ${res.statusText}`);
  return { res, text };
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Print a body as pretty JSON, or verbatim with `raw`, and return it parsed.
function printBody(text, { raw = false } = {}) {
  if (raw) {
    out(text);
    return parseJson(text);
  }
  const json = parseJson(text);
  out(json ? JSON.stringify(json, null, 2) : text);
  return json;
}

/**
 * Exits on a non-2xx answer with what the API said. A telemetry query that reads too much is
 * answered with an HTML error page instead of JSON (seen for `agent_start` spans over three
 * days, where one day answered), and the page itself says nothing worth printing.
 */
function ensureOk(res, text) {
  if (res.ok) return;
  if (parseJson(text)) printBody(text);
  else die(`the API answered ${res.status} with a page, not JSON. A telemetry query over too much data does that: narrow --since or add a filter.`);
  process.exit(1);
}

async function telemetryQuery({ from, to, filters, limit, dataset = DATASET }) {
  const body = {
    queryId: "cf-cli",
    timeframe: { from, to },
    view: "events",
    limit,
    parameters: { datasets: [dataset], ...(filters.length ? { filters } : {}) }
  };
  const { res, text } = await request("POST", acct("workers/observability/telemetry/query"), { body });
  ensureOk(res, text);
  return text;
}

/** A telemetry answer's `result`. A body that does not parse is never read as "no events". */
function telemetryResult(text) {
  const result = parseJson(text)?.result;
  if (!result) die("the telemetry API answered without a result; rerun with --raw to see the body");
  return result;
}

/**
 * What an events page does not say on its face, and every answer carries. `events.series`
 * counts each match in the whole window, bucket by bucket, beside a page of at most `limit`
 * of the newest; its total equalled the calculations view's count for the same filters at one,
 * three and seven days. And a query that reads too many rows is answered from a 1-in-N sample,
 * which `statistics.abr_level` and each bucket's `sampleInterval` report; the calculations view
 * has answered a day of spans from a 1-in-10 sample while the events view counted them whole.
 */
function windowOf(result) {
  let sampled = Number(result.statistics?.abr_level ?? 1);
  const series = result.events?.series;
  if (!Array.isArray(series)) return { total: null, sampled };
  let total = 0;
  for (const point of series)
    for (const bucket of point.data ?? []) {
      total += bucket.count ?? 0;
      sampled = Math.max(sampled, Number(bucket.sampleInterval ?? 1));
    }
  return { total, sampled };
}

/** "100 of 523" when the page is cut, the page's length when it is not. */
const shownOf = (shown, { total }) => (total != null && total > shown ? `${shown} of ${total}` : String(shown));

/** The warnings a reader needs before trusting a page, or an empty page, as the window. */
function windowNotes(shown, limit, { total, sampled }, noun) {
  if (sampled > 1)
    out(
      `\n⚠ answered from a 1-in-${sampled} sample: counts are estimates and a missing ${noun} may still have happened. Narrow --since or add a filter.`
    );
  if (total != null ? total > shown : shown >= limit)
    out(
      `\n⚠ the newest ${total != null ? `${shown} of ${total}` : shown} ${noun}s only. Narrow --since or add a filter, or raise --limit (max ${MAX_LIMIT}).`
    );
}

function sinceAndLimit(flags) {
  const sinceLabel = flags.since ?? "1h";
  const to = Date.now();
  const from = to - parseSince(sinceLabel);
  const limit = parseLimit(flags.limit, 100);
  if (limit > MAX_LIMIT) die(`--limit ${limit} is above the API maximum of ${MAX_LIMIT}`);
  return { sinceLabel, from, to, limit };
}

const filter = (key, operation, value) => ({
  key,
  operation,
  ...(value === undefined ? {} : { value: String(value) }),
  type: "string"
});

async function cmdLogs(args) {
  const { flags } = parseFlags(args, {
    bool: ["--json", "--raw", "--app"],
    value: ["--since", "--worker", "--service", "--level", "--grep", "--limit", "--container"]
  });
  const window = sinceAndLimit(flags);
  if (flags.container) return cmdContainerLogs(flags, window);
  const { sinceLabel, from, to, limit } = window;
  const worker = flags.worker ?? flags.service;

  const filters = [];
  if (flags.level) filters.push(filter("$metadata.level", "eq", flags.level));
  if (worker) filters.push(filter("$metadata.service", "eq", worker));
  /**
   * `--grep` filters on the server, because the page arrives already cut to `limit`: applied
   * here it would search the newest events only and report a miss for anything older.
   * `includes` is case-insensitive, and `$metadata.message` is the line as it was written.
   * A rare line has been seen missing from a wide window that a narrow one returned, so an
   * absence over a wide window is confirmed at a narrow one.
   */
  if (flags.grep) filters.push(filter("$metadata.message", "includes", flags.grep));
  /**
   * `--app` keeps this Worker's own lines. Every request a container makes to an intercepted
   * host is an invocation of its egress entrypoint, every model call a Claude Code session makes
   * among them, and they bury everything else while a session runs. `origin` is what tells them
   * apart: an egress event is a `fetch` invocation, and a `console.*` line from a Durable Object
   * is `jsrpc`. That also drops the Worker's own inbound `fetch` events, so it is a flag.
   */
  if (flags.app) filters.push(filter("$metadata.origin", "eq", "jsrpc"));

  const text = await telemetryQuery({ from, to, filters, limit });
  if (flags.json || flags.raw) return void printBody(text, { raw: flags.raw });

  const result = telemetryResult(text);
  const evs = result.events?.events ?? [];
  const win = windowOf(result);
  if (evs.length === 0) {
    out(`no events in last ${sinceLabel}${flags.grep ? ` matching "${flags.grep}"` : ""}`);
    return void windowNotes(0, limit, win, "event");
  }

  const byLevel = {};
  for (const e of evs) byLevel[e.source?.level ?? "?"] = (byLevel[e.source?.level ?? "?"] ?? 0) + 1;
  const levelStr = Object.entries(byLevel)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} ${v}`)
    .join(" · ");
  const times = evs.map((e) => e.timestamp);
  const clock = clockFor(times);
  out(`last ${sinceLabel} · ${shownOf(evs.length, win)} events · ${levelStr}`);
  out(range(times));
  out("");
  for (const e of evs) {
    const lvl = (e.source?.level ?? "?").padEnd(5);
    const svc = (e["$metadata"]?.service ?? e["$workers"]?.scriptName ?? "").padEnd(24);
    const msg = (e.source?.message ?? "").replace(/\s+/g, " ").slice(0, 100);
    out(`${clock(e.timestamp)}  ${lvl}  ${svc}  ${msg}`);
  }
  windowNotes(evs.length, limit, win, "event");
}

/**
 * Every container application, and the body they came in. Without `per_page` the endpoint
 * returns them all; with one it pages by `next_page_token` (verified).
 */
async function listContainerApps() {
  const { res, text } = await request("GET", acct("containers/applications"));
  ensureOk(res, text);
  return { apps: parseJson(text)?.result ?? [], text };
}

/**
 * One container application, by its name, exact or unambiguous, or by its id. An id nothing
 * lists is taken as given, because a deleted application's output outlives it.
 */
async function containerApp(nameOrId) {
  const { apps } = await listContainerApps();
  const exact = apps.find((a) => a.id === nameOrId || a.name === nameOrId);
  if (exact) return exact;
  if (/^[0-9a-f]{32}$|^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(nameOrId)) return { id: nameOrId, name: nameOrId };
  const partial = apps.filter((a) => String(a.name ?? "").includes(nameOrId));
  if (partial.length === 1) return partial[0];
  return die(
    partial.length === 0
      ? `no container application matching "${nameOrId}"`
      : `"${nameOrId}" matches ${partial.map((a) => a.name).join(", ")}. Name one.`
  );
}

/**
 * An application's id as the containers dataset keys its output: a dashed UUID, where the
 * applications endpoint lists the same id as 32 bare hex digits. Filtered on the listed form,
 * the dataset matches nothing and reads as a container that never wrote a line.
 */
const datasetId = (id) =>
  /^[0-9a-f]{32}$/i.test(id) ? id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5") : id;

/**
 * `logs --container`: a container application's own stdout and stderr. They are a dataset of
 * their own, keyed by the application's id rather than a script name, so no Worker filter
 * reaches them. It is where a container that dies says why: the Worker's logs record only that
 * it exited.
 */
async function cmdContainerLogs(flags, { from, to, limit, sinceLabel }) {
  for (const flag of ["worker", "service", "level", "app"])
    if (flags[flag]) die(`--${flag} filters Worker logs, which --container does not read`);
  const app = await containerApp(flags.container);
  const filters = [filter("$metadata.service", "eq", datasetId(app.id))];
  if (flags.grep) filters.push(filter("$metadata.message", "includes", flags.grep));

  const text = await telemetryQuery({ from, to, filters, limit, dataset: "containers" });
  if (flags.json || flags.raw) return void printBody(text, { raw: flags.raw });

  const result = telemetryResult(text);
  const records = result.events?.events ?? [];
  const win = windowOf(result);
  if (records.length === 0) {
    out(`no output from ${app.name} in last ${sinceLabel}${flags.grep ? ` matching "${flags.grep}"` : ""}`);
    return void windowNotes(0, limit, win, "record");
  }
  const lines = containerLines(records);
  const containers = new Set(lines.map((l) => l.container)).size;
  const times = lines.map((l) => l.at);
  const clock = clockFor(times);
  out(`${app.name} · last ${sinceLabel} · ${shownOf(records.length, win)} records · ${plural(containers, "container")}`);
  out(range(times));
  out("");
  for (const l of lines) out(`${clock(l.at)}  ${l.container.slice(0, 8)}  ${l.text.replace(/\s+/g, " ").slice(0, 200)}`);
  windowNotes(records.length, limit, win, "record");
}

/**
 * One row per record, oldest first so a stack reads top to bottom. Records written within one
 * millisecond keep their order by `$metadata.timestampNs`. A record carries nothing that marks
 * it as part of a longer line (`processId` and `messageId` are placeholders), so a line split
 * across records reads as consecutive rows rather than being joined on a guess. The container is
 * the sandbox object's id, as the Worker's logs name it.
 */
const nanos = (r) => (/^\d+$/.test(String(r.$metadata?.timestampNs)) ? BigInt(r.$metadata.timestampNs) : 0n);

function containerLines(records) {
  return [...records]
    .sort((a, b) => a.timestamp - b.timestamp || (nanos(a) < nanos(b) ? -1 : nanos(a) > nanos(b) ? 1 : 0))
    .map((r) => ({
      at: r.timestamp,
      container: r.$containers?.container?.id ?? r.$containers?.applicationId ?? "?",
      text: r.source?.message ?? ""
    }));
}

/**
 * `spans`: the Worker's traces, the telemetry API's `otel` dataset, which `logs` does not read.
 *
 * It is where a Durable Object's lifecycle shows. An Agent object's `agent_start` span marks a
 * new instance, not a call, and most starts are ordinary, after an idle eviction or a deploy. A
 * start while the same object's earlier `alarm` or `chat_turn` span is still open is the
 * platform replacing a live instance: the old one runs on until its next storage call fails
 * with "this Durable Object instance is no longer active", and no log line says why. A turn's
 * GenAI spans are here too, `chat_turn`, `chat <model>` and `execute_tool <name>`, with their
 * durations.
 *
 * A span's attributes filter without the `source.` prefix the events carry them under, as
 * `cloudflare.durable_object.id` (verified). Storage calls are a zero-length span each and the
 * bulk of any window, so they are left out unless `--name` asks for one.
 */
async function cmdSpans(args) {
  const { flags } = parseFlags(args, {
    bool: ["--json", "--raw", "--app"],
    value: ["--since", "--worker", "--service", "--object", "--entrypoint", "--name", "--trace", "--limit"]
  });
  const { sinceLabel, from, to, limit } = sinceAndLimit(flags);
  const worker = flags.worker ?? flags.service;

  const filters = [];
  if (worker) filters.push(filter("$metadata.service", "eq", worker));
  if (flags.object) filters.push(filter("cloudflare.durable_object.id", "includes", flags.object));
  if (flags.entrypoint) filters.push(filter("cloudflare.entrypoint", "includes", flags.entrypoint));
  if (flags.name) filters.push(filter("$metadata.spanName", "includes", flags.name));
  if (flags.trace) filters.push(filter("$metadata.traceId", "includes", flags.trace));
  if (!String(flags.name ?? "").includes("storage"))
    filters.push(filter("$metadata.spanName", "not_includes", "durable_object_storage"));
  /**
   * `--app` drops the container egress, as `logs --app` does. A deployment names a sandbox's
   * egress entrypoint `<Tenant>Egress`, as it names its other classes, so a span on any
   * entrypoint containing `Egress` goes, and so does any span carrying an HTTP method, whatever
   * its entrypoint. Measured over a day, that drops exactly the spans naming each egress class
   * did. It also drops the Worker's own HTTP spans and every span with no entrypoint, so it is a
   * flag.
   */
  if (flags.app)
    filters.push(filter("http.request.method", "is_null"), filter("cloudflare.entrypoint", "not_includes", "Egress"));

  const text = await telemetryQuery({ from, to, filters, limit, dataset: "otel" });
  if (flags.json || flags.raw) return void printBody(text, { raw: flags.raw });

  const result = telemetryResult(text);
  const win = windowOf(result);
  const started = (e) => e.source?.startTime ?? e.timestamp;
  const spans = [...(result.events?.events ?? [])].sort((a, b) => started(a) - started(b));
  if (spans.length === 0) {
    out(`no spans in last ${sinceLabel}`);
    return void windowNotes(0, limit, win, "span");
  }
  const times = spans.map(started);
  const at = clockFor(times, { millis: true });
  const took = (ms) => (ms === undefined ? "?" : ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);
  out(`last ${sinceLabel} · ${shownOf(spans.length, win)} spans, oldest first`);
  out(range(times));
  out("");
  for (const e of spans) {
    const s = e.source ?? {};
    const cf = s.cloudflare ?? {};
    const detail = String(s.jsrpc?.method ?? s.url?.full ?? "").slice(0, 100);
    const error = e.$metadata?.error;
    out(
      `${at(started(e))}  ${took(s.durationMS).padStart(8)}  ${(cf.entrypoint ?? "-").padEnd(28)} ${(cf.durable_object?.id ?? "").slice(0, 8).padEnd(8)}  ${String(s.traceId ?? "").slice(0, 8)}  ${s.name ?? "?"}` +
        (detail ? `  ${detail}` : "") +
        (cf.outcome && cf.outcome !== "ok" ? `  [${cf.outcome}]` : "") +
        (error ? `  ⚠ ${String(error).replace(/\s+/g, " ").slice(0, 160)}` : "")
    );
  }
  windowNotes(spans.length, limit, win, "span");
}

async function cmdFields(args) {
  const { flags } = parseFlags(args, { bool: ["--raw"], value: ["--since", "--worker", "--service"] });
  const to = Date.now();
  const from = to - parseSince(flags.since ?? "1h");
  const worker = flags.worker ?? flags.service;
  const filters = worker ? [filter("$metadata.service", "eq", worker)] : [];
  const body = {
    queryId: "cf-cli-keys",
    timeframe: { from, to },
    parameters: { datasets: [DATASET], ...(filters.length ? { filters } : {}) }
  };
  const { res, text } = await request("POST", acct("workers/observability/telemetry/keys"), { body });
  ensureOk(res, text);
  if (flags.raw) return void printBody(text, { raw: true });
  const keys = parseJson(text)?.result ?? [];
  if (!Array.isArray(keys)) return void printBody(text);
  for (const k of keys) out(typeof k === "string" ? k : `${k.key ?? k.name}  (${k.type ?? "?"})`);
}

const AI_GW_DEFAULT = "default";

function truncate(s, max) {
  s = String(s ?? "");
  if (!Number.isFinite(max) || s.length <= max) return s;
  return `${s.slice(0, max)}\n  …[+${s.length - max} chars, --full for all]`;
}

// Readable text for one chat message: its content, a string or multimodal parts, and then its
// tool calls, which an assistant message can carry beside content.
function messageText(msg) {
  const parts = [];
  if (typeof msg.content === "string" && msg.content.length) parts.push(msg.content);
  else if (Array.isArray(msg.content)) parts.push(msg.content.map((p) => p.text ?? `[${p.type ?? "part"}]`).join("\n"));
  if (msg.tool_calls) parts.push(`tool_calls: ${JSON.stringify(msg.tool_calls, null, 2)}`);
  return parts.length ? parts.join("\n") : JSON.stringify(msg.content ?? msg);
}

// One Responses API input or output item, as a heading and its text.
function responsesItem(item) {
  switch (item.type) {
    case "function_call":
      return [`[call ${item.name} ${item.call_id}]`, item.arguments];
    case "function_call_output":
      return [`[result ${item.call_id}]`, typeof item.output === "string" ? item.output : JSON.stringify(item.output)];
    case "reasoning":
      return [
        `[reasoning${item.encrypted_content ? ", encrypted" : ""}]`,
        (item.summary ?? []).map((part) => part.text).join("\n")
      ];
    default:
      return [`[${item.role ?? item.type ?? "item"}]`, messageText(item)];
  }
}

// A streamed Responses reply is logged as its SSE, and only the terminal event carries the whole
// response.
function responsesReply(text) {
  let response = null;
  for (const line of String(text).split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const event = parseJson(line.slice("data: ".length));
    if (/^response\.(completed|incomplete|failed)$/.test(event?.type ?? "")) response = event.response;
  }
  return response;
}

/**
 * A streamed Chat Completions reply, put back together as one message per choice. AI Gateway has
 * logged a Workers AI one as a JSON object whose `choices` are the stream's chunks, each a `delta`
 * carrying its choice's `index` (measured); a log holding the SSE itself, a `data:` line per
 * chunk, reads the same way. A tool call arrives in pieces keyed by its own `index`.
 *
 * Every joined string is redacted again: the body was redacted as it arrived, but a token split
 * across two deltas was in neither, and a display limit could cut it before `out` sees it whole.
 */
function chatStreamReply(text, json) {
  const chunks = Array.isArray(json?.choices)
    ? json.choices
    : String(text)
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .flatMap((line) => parseJson(line.slice("data: ".length))?.choices ?? []);
  const deltas = chunks.filter((c) => c?.delta);
  if (deltas.length === 0) return null;
  const choices = [];
  for (const { index, delta, finish_reason } of deltas) {
    const choice = (choices[index ?? 0] ??= {
      index: index ?? 0,
      message: { role: "assistant", content: "", reasoning_content: "" },
      calls: [],
      finish_reason: null
    });
    choice.message.content += delta.content ?? "";
    choice.message.reasoning_content += delta.reasoning_content ?? delta.reasoning ?? "";
    for (const piece of delta.tool_calls ?? []) {
      const call = (choice.calls[piece.index ?? choice.calls.length] ??= {
        id: piece.id,
        type: "function",
        function: { name: "", arguments: "" }
      });
      call.id ??= piece.id;
      call.function.name += piece.function?.name ?? "";
      call.function.arguments += piece.function?.arguments ?? "";
    }
    choice.finish_reason = finish_reason ?? choice.finish_reason;
  }
  return {
    choices: choices.filter(Boolean).map(({ index, message, calls, finish_reason }) => {
      message.content = redact(message.content);
      message.reasoning_content = redact(message.reasoning_content);
      if (!message.reasoning_content) delete message.reasoning_content;
      for (const call of calls.filter(Boolean)) {
        call.function.name = redact(call.function.name);
        call.function.arguments = redact(call.function.arguments);
        (message.tool_calls ??= []).push(call);
      }
      return { index, message, finish_reason };
    })
  };
}

/** A logged reply in whichever shape it was stored, or null when none of them reads it. */
const decodedReply = (text) => {
  const json = parseJson(text);
  return chatStreamReply(text, json) ?? json ?? responsesReply(text);
};

/**
 * `wf` with no name lists the workflows the account has deployed, which is the authority: a
 * list written here would be a copy of a `wrangler.jsonc` that nothing checks. agents-core
 * names a task's Workflow instance by the task's id.
 */
async function cmdWf(args) {
  const { flags, pos } = parseFlags(args, { bool: ["--json", "--raw"] });
  const [name, instance] = pos;

  if (!name) {
    const { res, text } = await request("GET", acct("workflows"));
    ensureOk(res, text);
    if (flags.json || flags.raw) return void printBody(text, { raw: flags.raw });
    for (const w of parseJson(text)?.result ?? []) out(`- ${w.name}  | class: ${w.class_name}  | script: ${w.script_name}`);
    return;
  }

  if (!instance) {
    const { res, text } = await request("GET", acct(`workflows/${name}/instances`));
    ensureOk(res, text);
    if (flags.json || flags.raw) return void printBody(text, { raw: flags.raw });
    const arr = parseJson(text)?.result ?? [];
    if (!Array.isArray(arr) || arr.length === 0) return void out("no instances");
    for (const i of arr) out(`${i.id}  ${(i.status ?? "?").padEnd(10)}  ${i.created_on ?? i.created ?? ""}`);
    return;
  }

  const { res, text } = await request("GET", acct(`workflows/${name}/instances/${instance}`));
  ensureOk(res, text);
  if (flags.json || flags.raw) return void printBody(text, { raw: flags.raw });
  const r = parseJson(text)?.result;
  if (!r) return void printBody(text);
  // The API's errors are `{ name, message }`, on the instance and on a step.
  const describe = (e) => (e && typeof e === "object" ? `${e.name ?? "Error"}: ${e.message ?? JSON.stringify(e)}` : String(e));
  out(`status: ${r.status}  success: ${r.success}  error: ${r.error ? describe(r.error) : "null"}`);
  // A task that ended in an answer other than success still finishes its instance `complete`,
  // so the verdict agents-core's pipeline returns is where the outcome and the steps that ran
  // are recorded. It arrives in the instance's `output`, beside the reply.
  const verdict = r.output?.verdict;
  if (verdict) out(`verdict: ${JSON.stringify(verdict)}`);
  out(`queued ${r.queued ?? "?"} · start ${r.start ?? "?"} · end ${r.end ?? "?"}`);
  out(`steps (${r.step_count ?? r.steps?.length ?? 0}):`);
  // A `step` records `success`, null while it runs or retries. A `sleep` or a `waitForEvent`, a
  // parked task's question among them, records `finished` and an `error` instead, and a
  // `termination` records what stopped the instance.
  const state = (s) =>
    s.type === "termination"
      ? `terminated by ${s.trigger?.source ?? "?"}`
      : s.success === false || s.error
        ? "ERROR"
        : s.success === true || s.finished === true
          ? "ok"
          : "pending";
  for (const s of r.steps ?? []) {
    const errs = [...(s.attempts ?? []).map((a) => a.error), s.error].filter(Boolean).map(describe);
    out(`  - ${(s.name ?? s.type ?? "?").padEnd(16)} ${state(s)}` + (errs.length ? ` ${errs.join("; ")}` : ""));
  }
}

// Each `ai` flag that selects by an AI Gateway metadata key agents-core stamps on every model
// call, and that key: `gatewayLogFields` in `@dynamicagents/agents-core/model`.
const AI_METADATA_KEYS = { task: "taskId", agent: "agent", phase: "phase", subagent: "subAgent" };
const AI_METADATA_FLAGS = Object.keys(AI_METADATA_KEYS);

// Past this many matches `--all` refuses rather than paging for minutes.
const AI_ALL_MAX = 2000;

/**
 * The Logs API's `filters`, in the one form it applies: a JSON-encoded array in a single query
 * parameter, each `value` itself an array. Every bracketed form (`filters[0][key]=…`) is
 * accepted and silently ignored, and the whole unfiltered set comes back, so a filter that
 * stops being applied looks like a match rather than an error. Filters AND together, on the row.
 *
 * `metadata.value` matches a value under any key, and the API has no filter that names the key
 * beside it (`metadata.<key>` is refused; `metadata.key` matches a key on its own, not the pair).
 * So a metadata flag narrows the set on the server, and {@link boundToKeys} drops the rows whose
 * value sat under another key. Metadata values compare as strings: `"0"` matches a stored `0`,
 * and the number `0` matches nothing.
 */
function aiFilters(flags) {
  const filters = [];
  if (flags.since)
    filters.push({ key: "created_at", operator: "gt", value: [new Date(Date.now() - parseSince(flags.since)).toISOString()] });
  if (flags.model) filters.push({ key: "model", operator: "contains", value: [flags.model] });
  for (const flag of AI_METADATA_FLAGS)
    if (flags[flag]) filters.push({ key: "metadata.value", operator: "eq", value: [String(flags[flag])] });
  if (flags.event) filters.push({ key: "event_id", operator: "eq", value: [flags.event] });
  return filters;
}

/** Whether every metadata flag given matched its own key on this call, not merely some key. */
const boundToKeys = (flags) => (log) =>
  AI_METADATA_FLAGS.every((flag) => !flags[flag] || String(log.metadata?.[AI_METADATA_KEYS[flag]]) === String(flags[flag]));

/**
 * The event id a caller named, or nothing. AI Gateway fills `event_id` with a random UUID for a
 * call that names none (verified), so on an untagged row the field is present and means nothing.
 */
const namedEventId = (log) =>
  log.event_id && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(log.event_id)
    ? log.event_id
    : undefined;

/** `name (count), …`, most frequent first. */
function tally(logs, pick) {
  const counts = {};
  for (const l of logs) {
    const k = pick(l);
    if (k !== undefined) counts[k] = (counts[k] ?? 0) + 1;
  }
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} (${v})`)
    .join(", ");
}

async function cmdAi(args) {
  const { flags, pos } = parseFlags(args, {
    bool: ["--json", "--raw", "--full", "--all"],
    value: ["--since", "--model", "--limit", "--gateway", "--max", "--event", ...AI_METADATA_FLAGS.map((f) => `--${f}`)]
  });
  const gw = flags.gateway ?? AI_GW_DEFAULT;
  if (pos[0]) return cmdAiDetail(gw, pos[0], flags);
  // `--raw` is one API body verbatim, and `--all` merges several: there is no verbatim form of
  // that, only a different shape under the name.
  if (flags.raw && flags.all) die("--raw prints one API response; use --json with --all");

  const limit = flags.all ? AI_MAX_LIMIT : parseLimit(flags.limit, 20);
  if (limit > AI_MAX_LIMIT) die(`--limit ${limit} is above the API maximum of ${AI_MAX_LIMIT}`);
  // Every filter goes to the API, for the reason `logs --grep` does: applied here they would run
  // after `per_page`, and `--since 2h` would search the newest page and report no match for a
  // window holding hundreds. `model` is a case-insensitive substring match there (verified).
  const asked = aiFilters(flags);
  // `--all` reads many pages of a list newest first, and a call that lands between two pages
  // would shift the second: one call read twice, the oldest never. So every page is held to the
  // calls that existed when the first was asked for, and an id already read is not read again.
  const filters = flags.all
    ? [...asked, { key: "created_at", operator: "lt", value: [new Date().toISOString()] }]
    : asked;
  const page = async (n) => {
    const query = [
      ["per_page", String(limit)],
      ["page", String(n)],
      ["order_by", "created_at"],
      ["order_by_direction", "desc"]
    ];
    if (filters.length > 0) query.push(["filters", JSON.stringify(filters)]);
    const { res, text } = await request("GET", acct(`ai-gateway/gateways/${gw}/logs`), { query });
    ensureOk(res, text);
    return text;
  };

  const first = await page(1);
  const json = parseJson(first);
  if (flags.raw && !flags.all) return void printBody(first, { raw: true });
  // `--json` is the API's body with the calls whose value sat under another key taken out, so
  // it answers what the digest answers; `--raw` keeps them.
  if (flags.json && !flags.all)
    return void (Array.isArray(json?.result)
      ? out(JSON.stringify({ ...json, result: json.result.filter(boundToKeys(flags)) }, null, 2))
      : printBody(first));

  // The count of calls matching the filters, not of everything stored, which is the number
  // worth printing.
  const total = json?.result_info?.total_count;
  const read = json?.result ?? [];
  if (flags.all && total != null && total > read.length) {
    if (total > AI_ALL_MAX) die(`--all would page through ${total} calls; narrow it (max ${AI_ALL_MAX})`);
    const seen = new Set(read.map((l) => l.id));
    for (let n = 2; read.length < total; n++) {
      const more = (parseJson(await page(n))?.result ?? []).filter((l) => !seen.has(l.id));
      if (more.length === 0) break;
      for (const l of more) seen.add(l.id);
      read.push(...more);
    }
  }
  const logs = read.filter(boundToKeys(flags));
  const misbound = read.length - logs.length;
  const misboundNote = () =>
    misbound > 0 &&
    out(
      `\n⚠ left out ${plural(misbound, "call")} whose value sat under another metadata key. The API cannot tie a value to its key, so its count of ${total ?? "?"} includes them.`
    );
  if (flags.all && flags.json) return void out(JSON.stringify(logs, null, 2));
  // `total` is authoritative, so what is missing is said rather than guessed from a page's length.
  const unread = total != null && total > read.length;
  const narrower = `Pass --all, raise --limit (max ${AI_MAX_LIMIT}) or narrow --since.`;
  if (logs.length === 0) {
    out(unread ? `no match in the ${read.length} calls read, and ${total - read.length} were not read. ${narrower}` : "no AI Gateway calls match");
    return void misboundNote();
  }

  let cost = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  for (const l of logs) {
    cost += l.cost ?? 0;
    tokensIn += l.tokens_in ?? 0;
    tokensOut += l.tokens_out ?? 0;
  }
  const times = logs.map((l) => Date.parse(l.created_at));
  const clock = clockFor(times);
  out(
    `${logs.length} calls${flags.since ? ` in last ${flags.since}` : ""} · $${cost.toFixed(5)} · ${tokensIn}→${tokensOut} tok · ${tally(logs, (l) => l.model ?? "?")}`
  );
  const byAgent = tally(logs, (l) => l.metadata?.agent);
  const byPhase = tally(logs, (l) => l.metadata?.phase);
  if (byAgent || byPhase)
    out([byAgent && `agent: ${byAgent}`, byPhase && `phase: ${byPhase}`].filter(Boolean).join(" · "));
  out(`${range(times)}${total != null ? `  ·  ${total} ${asked.length > 0 ? "matching" : "stored"}` : ""}`);
  out("");
  for (const l of logs) {
    const io = `${l.tokens_in ?? 0}→${l.tokens_out ?? 0}`.padEnd(11);
    const c = `$${(l.cost ?? 0).toFixed(5)}`.padEnd(9);
    const st = l.success ? (l.cached ? "cached" : "ok") : "FAIL";
    // The task is in the metadata as well as the event id, and reads as itself there: a task id
    // is a UUID, which `namedEventId` would take for one AI Gateway made up.
    const where = [l.metadata?.agent, l.metadata?.phase, l.metadata?.subAgent, l.metadata?.taskId ?? namedEventId(l)]
      .filter(Boolean)
      .join(" ");
    out(
      `${clock(Date.parse(l.created_at))}  ${l.id}  ${(l.model ?? "?").padEnd(24)} ${io} ${c} ${`${l.duration ?? "?"}ms`.padEnd(8)} ${st.padEnd(6)} ${where}`.trimEnd()
    );
  }
  // The totals above cover only the rows shown, which is what `--all` is for.
  if (unread) out(`\n⚠ showing ${logs.length} of ${total}, and the totals cover only those. ${narrower}`);
  misboundNote();
}

async function cmdAiDetail(gw, id, flags) {
  const base = acct(`ai-gateway/gateways/${gw}/logs/${id}`);
  const meta = await request("GET", base);
  ensureOk(meta.res, meta.text);
  const reqR = await request("GET", `${base}/request`);
  ensureOk(reqR.res, reqR.text);
  const resR = await request("GET", `${base}/response`);
  ensureOk(resR.res, resR.text);

  if (flags.raw) {
    out(reqR.text);
    out(`\n${"─".repeat(60)}\n`);
    out(resR.text);
    return;
  }
  if (flags.json) {
    out(
      JSON.stringify(
        {
          meta: parseJson(meta.text)?.result ?? parseJson(meta.text),
          request: parseJson(reqR.text) ?? reqR.text,
          response: decodedReply(resR.text) ?? resR.text
        },
        null,
        2
      )
    );
    return;
  }

  const max = flags.full ? Infinity : Number(flags.max ?? 1500);
  const m = parseJson(meta.text)?.result ?? {};
  // A body no decoder reads prints as the text it is, never as an empty object.
  const reqBody = parseJson(reqR.text);
  const resBody = decodedReply(resR.text);
  const rule = "─".repeat(60);
  const st = m.success ? (m.cached ? "cached" : "ok") : "FAIL";
  out(
    `${m.created_at ?? "?"} · ${m.model ?? "?"} (${m.provider ?? "?"}) · ${m.tokens_in ?? 0}→${m.tokens_out ?? 0} tok · $${(m.cost ?? 0).toFixed(5)} · ${m.duration ?? "?"}ms · ${st}`
  );
  if (m.metadata || namedEventId(m))
    out([namedEventId(m) && `event: ${namedEventId(m)}`, m.metadata && JSON.stringify(m.metadata)].filter(Boolean).join(" · "));

  out(rule);
  const msgs = reqBody?.messages;
  const items = reqBody?.input;
  if (Array.isArray(msgs)) {
    out(`▶ REQUEST: ${plural(msgs.length, "message")}`);
    for (const msg of msgs) {
      out(`\n[${msg.role}]`);
      out(truncate(messageText(msg), max));
    }
  } else if (Array.isArray(items)) {
    const effort = reqBody.reasoning?.effort;
    out(`▶ REQUEST: ${plural(items.length, "item")}${effort ? ` · reasoning ${effort}` : ""}`);
    // The Responses API takes the system prompt as `instructions`, beside the items.
    if (reqBody.instructions) {
      out("\n[instructions]");
      out(truncate(reqBody.instructions, max));
    }
    for (const item of items) {
      const [heading, text] = responsesItem(item);
      out(`\n${heading}`);
      out(truncate(text, max));
    }
  } else {
    out("▶ REQUEST");
    out(truncate(reqBody ? JSON.stringify(reqBody, null, 2) : reqR.text, max));
  }

  out(`\n${rule}`);
  const choice = resBody?.choices?.[0];
  const reply = choice?.message;
  if (reply) {
    const others = resBody.choices.length - 1;
    out(`◀ REPLY: finish ${choice.finish_reason ?? "?"}${others > 0 ? ` · the first of ${others + 1} choices, --json has all` : ""}`);
    out("");
    out(truncate(messageText(reply), max));
    if (reply.reasoning_content) {
      out("\n  reasoning:");
      out(`  ${truncate(reply.reasoning_content, max).replace(/\n/g, "\n  ")}`);
    }
  } else if (Array.isArray(resBody?.output)) {
    const reasoning = resBody.usage?.output_tokens_details?.reasoning_tokens;
    out(`◀ REPLY: status ${resBody.status ?? "?"}${reasoning != null ? ` · ${reasoning} reasoning tok` : ""}`);
    for (const item of resBody.output) {
      const [heading, text] = responsesItem(item);
      out(`\n${heading}`);
      out(truncate(text, max));
    }
  } else {
    out("◀ REPLY");
    out(truncate(resBody ? JSON.stringify(resBody, null, 2) : resR.text, max));
  }
}

/** An image as its repository's name and enough of its digest to tell two builds apart. */
const imageOf = (image) => {
  const s = String(image ?? "?").replace(/^.*\//, "");
  const at = s.lastIndexOf("@");
  return at === -1 ? { name: s, digest: "?" } : { name: s.slice(0, at), digest: s.slice(at + 1).replace(/^sha256:/, "").slice(0, 7) };
};

/** `2026-12-09 22:38 → 23:46`, or both dates when the two differ. */
const startedBetween = (first, last) => {
  const [a, b] = [first, last].map((t) => String(t ?? "?").slice(0, 16).replace("T", " "));
  return a.slice(0, 10) === b.slice(0, 10) ? `${a} → ${b.slice(11)}` : `${a} → ${b}`;
};

/**
 * `containers`: what each container application has been running, as its instances grouped
 * by the image each started on, newest first.
 *
 * A deploy and the image a container runs are not the same moment, and a session that failed
 * around a deploy is only explained by the image its own container was on. Each instance
 * records that, with its start, its state and its exit code. The application record does not:
 * for an application whose `scheduling_policy` is `durable_object` it carries no image and no
 * version, and its rollouts endpoint answers an empty list.
 */
async function cmdContainers(args) {
  const { flags, pos } = parseFlags(args, { bool: ["--json", "--raw"] });
  const [name] = pos;

  const { apps: all, text } = await listContainerApps();
  const apps = all.filter((a) => !name || String(a.name ?? "").includes(name));
  // Requests per application: the API has no bulk instances endpoint, and an application's
  // instances come a page at a time. The next page is asked for by `page_token`, holding
  // `result_info.next_page_token` (a `next_page_token` parameter is ignored: measured).
  const fetched = [];
  for (const app of apps) {
    const f = { app, ok: true, texts: [], instances: [] };
    for (let token; ; ) {
      const query = token ? [["page_token", token]] : [];
      const r = await request("GET", acct(`containers/applications/${app.id}/instances`), { query });
      f.texts.push(r.text);
      if (!r.res.ok) {
        f.ok = false;
        f.error = parseJson(r.text) ?? r.text;
        break;
      }
      const page = parseJson(r.text);
      f.instances.push(...(page?.result?.instances ?? []));
      const next = page?.result_info?.next_page_token;
      if (!next || next === token) break;
      token = next;
    }
    fetched.push(f);
  }

  if (flags.raw) {
    out(text);
    for (const f of fetched) for (const t of f.texts) out(`\n${"─".repeat(60)}\n${t}`);
    return;
  }
  if (flags.json) {
    out(
      JSON.stringify(
        fetched.map((f) => ({
          application: f.app,
          instances: f.ok ? f.instances : null,
          instances_error: f.ok ? undefined : f.error
        })),
        null,
        2
      )
    );
    return;
  }
  if (apps.length === 0) return void out(name ? `no container application matching "${name}"` : "no container applications");

  for (const f of fetched) {
    const live = f.app.health?.instances ?? {};
    out(`${f.app.name ?? f.app.id} · ${live.active ?? "?"} active · ${live.starting ?? "?"} starting`);
    if (!f.ok) {
      out("  instances: unreadable");
      out("");
      continue;
    }
    const instances = [...f.instances].sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
    if (instances.length === 0) {
      out("  no instances");
      out("");
      continue;
    }
    // Consecutive instances on one image are one group, so an image that came back after
    // another shows as two.
    const groups = [];
    for (const i of instances) {
      const last = groups.at(-1);
      if (last?.image === i.image) last.instances.push(i);
      else groups.push({ image: i.image, instances: [i] });
    }
    // The repository's name is printed only where it is not the newest image's: a renamed
    // Worker leaves its earlier images under the old name.
    const newest = imageOf(groups[0].image).name;
    out(`  image ${newest}, newest first:`);
    for (const g of groups) {
      const { name: repo, digest } = imageOf(g.image);
      const starts = g.instances.map((i) => i.started_at);
      const ends = tally(g.instances, (i) => [i.status?.state ?? "?", i.status?.exit_code].filter((x) => x != null).join(" exit "));
      out(
        `  ${digest}  ${plural(g.instances.length, "instance").padEnd(13)}  ${startedBetween(starts.at(-1), starts[0]).padEnd(35)}  ${ends}` +
          (repo === newest ? "" : `  (${repo})`)
      );
    }
    out("");
  }
}

async function cmdRaw(args) {
  let method = "GET";
  if (METHODS.has(args[0]?.toUpperCase())) method = args.shift().toUpperCase();
  const path = args.shift();
  if (!path) die("missing <path>");
  const { flags } = parseFlags(args, { bool: ["--raw"], value: ["-d", "--data", "-q", "--query"] });
  // -q/--query repeats, but parseFlags keeps only the last, so scan again for all of them.
  const query = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-q" || args[i] === "--query") {
      const q = args[++i] ?? "";
      const eq = q.indexOf("=");
      if (eq === -1) die(`bad --query (expected k=v): ${q}`);
      query.push([q.slice(0, eq), q.slice(eq + 1)]);
    }
  }
  const data = flags.d ?? flags.data;
  let body;
  if (data !== undefined) {
    if (data.startsWith("@")) {
      const filename = data.slice(1);
      try {
        body = fs.readFileSync(filename, "utf8");
      } catch (err) {
        die(`could not read data file ${filename}: ${err?.message ?? String(err)}`);
      }
    } else body = data;
  }

  const apiPath = path.startsWith("/") ? path : acct(path);
  const { res, text } = await request(method, apiPath, { query, body });
  printBody(text, { raw: flags.raw });
  if (!res.ok) process.exit(1);
}

const [cmd, ...rest] = argv;
if (cmd === "verify") {
  const { res, text } = await request("GET", acct("tokens/verify"));
  printBody(text);
  if (!res.ok) process.exit(1);
} else if (cmd === "logs") await cmdLogs(rest);
else if (cmd === "spans") await cmdSpans(rest);
else if (cmd === "ai") await cmdAi(rest);
else if (cmd === "fields") await cmdFields(rest);
else if (cmd === "wf") await cmdWf(rest);
else if (cmd === "containers") await cmdContainers(rest);
else await cmdRaw(argv);
