---
name: cloudflare-inspect
description: >-
  Read what a Dynamic Agents deployment did on Cloudflare, from a terminal: Worker logs, traces,
  a container's own output and the image each container ran, AI Gateway calls with their prompts
  and replies, and Workflow instances step by step. Through a script that keeps the API token out
  of the session, with what each source can and cannot prove. Use when investigating a deployed
  agent's failure, a session that stalled or reset, a task that went silent, what a model was
  asked or what it cost, or whether a deploy had reached a container.
---

# Inspecting a deployment on Cloudflare

`scripts/cf.mjs` reads the Cloudflare account a deployment runs on. The path is relative to this
skill's directory, which from a repository root is `.agents/skills/cloudflare-inspect/`. Each
command prints a digest, `--json` or `--raw` prints the API's body instead, and anything the
commands do not cover goes through as a raw call. `node scripts/cf.mjs --help` lists them.

A deployment wires it as its `cf` script, so `npm run cf -- <command>` runs it from the
repository root:

```json
"cf": "node .agents/skills/cloudflare-inspect/scripts/cf.mjs"
```

## Where the token comes from

The script reads `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from `.cf.env` in the
directory it runs from. Where there is no `.cf.env`, it reads them from the environment instead,
which is how a container that holds no file is given them. A `.cf.env` wins outright: with one
present, the environment is not read, so wrangler's own exported token cannot stand in for it.
Every run names the source it used on stderr, so check that line when the answer looks like
another account's. The token is an account token with read access to what the commands read:
Workers Observability, Workflows, AI Gateway and Containers.

`init` writes the file: an empty `.cf.env` in the directory it runs from, readable only by its
owner, for a person to paste both values into before running `verify`. It refuses when a
`.cf.env` is already there, and when git does not ignore the file there. It never takes the token
itself, so running it is safe from a session.

- **Never read, print or copy `.cf.env`** or the variables, and never pass the token as an
  argument. The script holds it in memory and redacts it from everything it prints, which is the
  whole reason it exists rather than `curl`.
- **Git must ignore `.cf.env`** in every checkout that holds one, before the file is written,
  which `init` checks.
- A worktree has none of its own: run from the checkout that has it, or the script falls back to
  whatever the shell exports.

## Which command answers what

| question | command |
| -------- | ------- |
| what the Worker itself logged | `logs --worker <name> --app --since 2h` |
| why a container died | `logs --container <app> --since 2h`, the container's own stdout and stderr |
| which build a container ran | `containers`, every instance grouped by the image it started on |
| when a version went live | `GET workers/scripts/<name>/deployments` |
| whether a Durable Object restarted | `spans --name agent_start --since 6h` |
| what a model was sent and answered | `ai --task <id>`, then `ai <logId>` |
| where a task's Workflow stands | `wf <workflow> <taskId>`, step by step |
| how often something happened | the calculations view, below |

`--app` exists because a sandbox's egress, every request its container makes, is most of a
Worker's events while a session runs. A container's application name is what `containers`
prints. A task's Workflow instance is named by the task's id, and `ai`'s `--task`, `--agent`,
`--phase` and `--subagent` match the metadata agents-core stamps on every model call.

`ai <logId>` prints what a model was sent, which holds whatever users and tools put there.
Quote from it only what the question needs.

## What a page can prove

**A page is the newest `--limit` events in the window, not a sample of it.** The digest says
`100 of 523` when it is cut, from the window's own count, which has matched the calculations
view's count exactly. An event older than the page is not missing; it was not asked for.

**A query that reads too much is answered from a sample**, and the answer says so: the digest
then warns `answered from a 1-in-N sample`. The calculations view has answered a day of spans
from a 1-in-10 sample while the events view counted the same spans whole, so a round number from
it is an estimate until the window narrows. An events query over too much data fails instead,
with an HTML page; narrow `--since` or add a filter.

**An absence needs more than one source.** A rare line has been seen missing from a wide window
that a narrow one returned. A request has been seen in the sender's spans and in neither the
receiver's events nor its counts, and another the other way round. So before saying something
did not happen, ask a narrow window, check both sides of the call, and look for an effect
downstream: a Workflow step, a model call, a commit.

**How often** is the calculations view, through the raw passthrough, with `query.json` written
outside the repository:

```bash
node scripts/cf.mjs POST workers/observability/telemetry/query -d @/tmp/query.json
```

```json
{
  "queryId": "count",
  "timeframe": { "from": 1765000000000, "to": 1765086400000 },
  "view": "calculations",
  "parameters": {
    "datasets": ["cloudflare-workers"],
    "filters": [{ "key": "$metadata.level", "operation": "eq", "value": "error", "type": "string" }],
    "calculations": [{ "operator": "count" }],
    "groupBys": [{ "type": "string", "value": "$metadata.message" }]
  }
}
```

The datasets are `cloudflare-workers` (`logs`), `otel` (`spans`) and `containers`. Group by
`$workers.durableObjectId` or `$workers.outcome` as well. Each aggregate carries its
`sampleInterval`, and anything above 1 is an estimate. `fields` lists what a query can filter on.

## Reading the times

- Every time printed is UTC. A time pasted from Slack is the reader's local time.
- **An AI Gateway call and an invocation event are stamped when they ended.** That is the
  `ai` digest, and the `.jsrpc` and `fetch` lines in `logs`. Subtract `duration` or `wallTimeMs`
  before lining one up against anything else, or a gap lands inside the wrong call. A
  `console.*` line is stamped when it was written. This is read from ordering across whole
  tasks, not from documentation.
- A trace keeps a limited number of spans per invocation, so a long one can go quiet partway
  through with nothing wrong.

## Failures seen before

**A session that died: line it up against deploys first.** `GET workers/scripts/<name>/deployments`
and `containers`. A deploy resets the Worker's Durable Objects, and a container restarted by it
reports that it was replaced. A process killed that way leaves whatever it last wrote to stderr
as its apparent last words, often a harmless startup line that reads like the cause.

**A Durable Object that restarted.** An Agent object's `agent_start` span marks a new instance.
Two starts of one object whose lifetimes overlap mean the platform replaced a live instance:
the old one runs on until a storage call fails with "this Durable Object instance is no longer
active". A sandbox object is not an Agent, so it has no `agent_start`, and its reset shows only
as "Durable Object connection closed because the object was reset" on whatever was in flight.
`--grep` matches the message, not the error field, so search for that sentence.

**A Claude Code session that looks frozen.** Its model calls do not pass AI Gateway: they are
fetch events on the sandbox's egress entrypoint, each with `x-claude-code-session-id` and
`content-length` in `$workers.event.request.headers` (`logs --worker <name> --json`). One session
id whose requests keep growing is one conversation still going, whatever the transcript shows.
Check the branch on GitHub too.

**A task that went silent.** If `wf <workflow> <taskId>` shows a wait step still pending while
the agent's `sendEvent` span for that report is there and OK, and no invocation of the Workflow
class follows it, the event was accepted and never delivered. Earlier waits on a healthy
instance end within seconds of their `sendEvent`. The event type a step job's events travel
under is what agents-core's `jobEventType` derives from the step job's id.

**An agent's history.** `ai --agent <name> --since 3d --all --json`, grouped by
`metadata.taskId`. A compaction call carries `phase: compaction` and no task. Items repeat from
one call to the next, so dedupe them. Some call paths log an empty request, and then the
history is the replies' `output` alone.
