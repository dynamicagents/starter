# AGENTS.md — working in `coding-agents`

This is Looping AI's coding agents: a deployment that composes
[`@dynamicagents/agents-core`](https://github.com/dynamicagents/agents-core)
(the mandatory foundation) and
[`@dynamicagents/agents-plugins`](https://github.com/dynamicagents/agents-plugins)
(optional capabilities) into one Worker, and `agents.loopingai.org` runs from its
`main`.
The Worker is named `coding-agents`, like the repository. It is not a template: a
project of your own starts at `npm create dynamicagents`.

**The framework lives elsewhere.** core and plugins are developed in
[`dev-agents`](https://github.com/dynamicagents/dev-agents/blob/main/AGENTS.md),
the Dynamic Agents workspace. Its `AGENTS.md` holds the rules that span those
packages: where a change goes, how a release reaches npm, and the house rules for
prose and comments. A change this repository needs from core or plugins is made
there and released, and only then taken here from npm. This repository's own pull
requests follow the `pull-requests` skill in `.agents/skills/`.

The single most useful thing to know: **almost nothing here is framework.** The
turn is `@cloudflare/think`'s; the A2A task, the workflow that runs its steps,
the step job, delegation to sub-agents — awaited or in the background — and the
Durable Object bodies are core's. What lives here is what core deliberately
refuses to ship — the words, the config values, which steps each tenant's task
runs, which plugins each agent installs, and where each sub-agent works.

A tenant's task runs on core's roles, one file each in `src/agents/<tenant>/`: a
task host (`host.ts`, core's `TaskHost`), which owns the A2A task; a pipeline
(`workflow.ts`, core's `TaskWorkflow`), which runs it as steps; and a step agent
(`agent.ts`, core's `StepAgent`), which runs a step's job. The mechanism is in
core's README.

Those roles are not all a tenant exports. Every tenant also exports the
sub-agents its steps delegate to (`children.ts`), and one whose work happens in
a checkout exports its sandbox (`sandbox.ts`) and the entrypoint its container's
egress is intercepted to (`egress.ts`). Every one of those is a Durable Object
or entrypoint class the Worker entry has to export by name, so mounting a tenant
takes a line in `src/index.ts` for each of them; "Adding and removing agents"
below is the home of the name each one takes.

If you find yourself writing durable-execution logic in this repo, that is the
signal it belongs in core instead. If you find yourself writing the Durable
Object a capability lives in — a container, its alarm, its install — that is the
signal it belongs in plugins. `src/workspace/` holds only config, addresses and
adapters for the sandboxes this Worker deploys; the object itself is
`@dynamicagents/agents-plugins/sandbox`.

---

## Where a thing goes

| You are changing…                                     | It goes in                                     |
| ----------------------------------------------------- | ---------------------------------------------- |
| what the model is told about a domain                 | the plugin that owns that domain               |
| what the agent _is_                                   | `src/agents/<tenant>/soul.ts`                  |
| a step in a tenant's pipeline                         | `src/agents/<tenant>/workflow.ts`              |
| a user-facing string, or guidance every soul shares   | `src/copy.ts`                                  |
| which capabilities an agent has                       | `src/agents/<tenant>/plugins.ts`               |
| a sub-agent: its spec, where it works, what it leaves | `src/agents/<tenant>/children.ts`              |
| model ids and compaction                              | `src/config.ts`                                |
| the object a capability runs in                       | **`@dynamicagents/agents-plugins`** — not here |
| cancellation, recovery, idempotency, delegation       | **`@dynamicagents/agents-core`** — not here    |

`src/copy.ts`, `src/config.ts` and `src/model.ts` sit at the top level because every
agent shares them. An agent importing a _sibling's_ module is what `npm run
verify:isolation` fails on, because the sibling's plugin list comes with it — even
a type-only import, because the next person makes it a value import.

---

## Adding and removing agents

Scaffolding an agent belongs to `npm create dynamicagents`, not to a script here.
Deleting one never edits a deployed migration tag: its Durable Object class goes into
`deleted_classes` in a new one — the `migrations` comments in `wrangler.jsonc` say why.

**An agent is named for what it does:** `coding`, `claude-coordinator`. One with no
specialty is named for its purpose instead: `generic`. Every tenant's classes then take
one shape, each in the file named for it:

| class              | file          |
| ------------------ | ------------- |
| `<Tenant>Host`     | `host.ts`     |
| `<Tenant>Workflow` | `workflow.ts` |
| `<Tenant>Agent`    | `agent.ts`    |
| `<Tenant>Child`    | `children.ts` |
| `<Tenant>Sandbox`  | `sandbox.ts`  |
| `<Tenant>Egress`   | `egress.ts`   |

An agent with more than one child names each by what it does: `ClaudeCoordinatorWriterChild`,
`ClaudeCoordinatorPlannerChild`.

**A new class takes a name no deployment has used.** A Durable Object namespace is keyed
by class name, so a class under a live name inherits every object stored under it. An
unused name lets one migration tag delete the old class and create the new one.

**A tenant id is a public identifier.** A gate registers against it and it rides
in a JWT claim, so renaming one is a re-registration, not a refactor.

---

## The two invariants that have already broken once

**1. Cancellation is decided by the guarded write, never by a probe.**
Core's task ledger flips a task to `canceled` in one guarded write, and every later
write — `markWorking`, the settle that would report it done — is refused against
it and says so. Read those answers. Calling `getTask` first and acting second
reopens a window in which a cancel lands and the gate still gets a
`completed` callback. Core's task host and step agent read them, and core's
specs pin both. A hook written here — `onTaskSettled`, a spec's `settle` — runs
after the flip and acts on it; it never decides it.

**2. `verify:isolation` is the check that survives a refactor.**
This Worker deploys as one bundle containing every agent, so grepping `dist/`
proves nothing. Each agent's entry is bundled alone and esbuild's **metafile** —
the module list, not a string search — is checked for plugins that agent does not
install, and each pipeline for an agent class it imports: a pipeline names its
step agent's binding, never its class.

It has caught a real leak: a shared base class living in one agent's directory.

---

## Working here

```bash
npm run check              # wrangler types, prettier, eslint, tsc, comment paths (relative and rooted)
npm test                   # vitest, inside real workerd
npm run verify:isolation   # per-agent module graphs + size ceilings
npx wrangler deploy --dry-run --outdir dist
```

`npm test` alone will not catch a type error — vitest transpiles specs without
typechecking them — so run `check` before pushing.

### Across the three repos

```bash
npm run link:local    # npm pack + tarball install from ../agents-core, ../agents-plugins
```

`npm pack` + tarball, deliberately — **not `npm link`**, which symlinks the checkout
and gives it its own copy of every peer. Two copies of `agents` in one Worker bundle
breaks the `Session` / `SessionMessage` types and every `instanceof`, at runtime
rather than at the type level.

A contract change is a three-repo publish train (core → plugins → this repository), so one
repo is always briefly behind. `PLUGIN_CONTRACT_VERSION` is asserted at DO start so
a skew fails with a sentence naming the plugin rather than a structural-type error
several frames away.

**`@cloudflare/think` is pinned to an exact version here, and a caret on it is a
bug.** Think's `0.x` minors each carry their own `agents` floor, so a range resolves
to whichever Think is newest and that one may demand an `agents` newer than the one
installed — an `ERESOLVE` on a clean install, out of a manifest nobody edited. Core
and plugins bound it by range because a library has to leave a consumer room; this
is the deployment, and it has no one to leave room for. Move it as a deliberate edit
beside the `agents` bump it needs, never by widening it.

**`vitest` stays a major behind the registry until the whole train moves.** On
vitest 5 the Cloudflare Workers pool crashes workerd mid-run and the test file it
was running goes unreported, and this Worker — every agent and every plugin in one
bundle — is the worst hit of the three that run the pool. core's `AGENTS.md` is the
home of that ceiling and of what to re-check before lifting it; it moves here in
the round that moves it there.

### `main`, and what it installs

**`main` is the only branch.** A PR into it squash-merges, and each green push deploys
agents.loopingai.org — see "Continuous deployment" in the README.

**`main` may name core or plugins by git ref onto their `main`**, so the deployment may
run library mains that are not published, which is how a contract change is exercised
end-to-end. Publication status is what goes unenforced, and nothing else: Test still runs
`npm run check`, the suite and `verify:isolation` on every PR, the deploy still smoke-tests
the domain, and `PLUGIN_CONTRACT_VERSION` still catches a skew at DO start. The ref
installs only because those repos carry a `prepare` that builds and because `allowScripts`
here lets npm run it — drop either and every subpath resolves to a missing file. npm pins the
ref to a SHA in the lockfile, so a merge upstream does not reach this repo until someone
reinstalls; a plain reinstall of the lockfile keeps the old commit.

**A git dependency is allowed by its own key, written without a committish.** The
`@dynamicagents/*` entries in `allowScripts` are registry keys and match nothing while
these are git refs — npm identifies a git dependency by repo and commit, never by the
name in a manifest it has not verified. So each ref needs a `github:owner/repo` entry
of its own, and **no `#sha` on it**: npm treats a committish in the key as a prefix the
resolved SHA must start with, so a pinned one approves exactly one commit and goes
unreviewed — the build silently losing `dist/` — the next time core or plugins merges.
Without a committish it matches the repo at any commit, which is the only form that
survives a moving ref.

Use `npm run link:local` for work that is not committed anywhere yet; a git ref only
reaches what is on a branch.

---

## Comments

This repo comments heavily, and that is deliberate: a lot of what is here was
expensive to learn and invisible in the code. The cost is that comments rot, so
they are held to the same bar as the code.

A comment states a **constraint, a measurement, or a coupling** — something that
changes a decision. Not what changed, not when, not what a previous version said;
`git log` owns that. In particular:

- **No changelog.** "This used to…", "removed in 0.8.2", "the design plan called
  for…" are all history. Write the rule that survives it. A measurement is worth
  keeping (`npm ci` at 225 s, `check` at 28 s); the date it was taken is not.
- **No package versions or dates** in prose. They are stale on the next bump and
  nothing checks them.
- **One home per fact.** Put the explanation in the file somebody edits when they
  change that behaviour, and a pointer everywhere else. Four copies of the same
  paragraph in four files do not stay in step — they diverge, and then the reader
  cannot tell which one is current.
- **No counts.** "the three agents", "the four values below", "the ten workspace
  specs", module counts, spec counts. Every one of these was wrong within a
  release. Name the thing, not how many there are.
- **Cross-file references name a real path**, and a path in a comment is
  checkable — so `check` checks it, through `npm run verify:references`. That is
  the checker from the `@dynamicagents/devkit` devDependency, whose README is
  where what it reads is explained; this repo scans
  what the `references` section of `devkit.config.mjs` says. Both classes are
  covered now, a path from the repo root and a relative one, and the relative
  one is what a comment in `test/` gets wrong: a sibling of the spec is not a
  sibling of the module it tests.

If a comment is longer than the code it explains, ask what decision it is
protecting. Usually one paragraph of that is doing the work.

---

## Size ceilings

`verify:isolation` enforces a byte ceiling per agent. They are not aesthetic:
bundle growth is the observable symptom of the subpath-export discipline rotting,
and a ceiling turns a slow leak into a failing build. Raise one **deliberately**,
with the dependency bump that caused it — never to make a build pass.

---

## Skills

Skills live in `.agents/skills/`, and `.claude/skills/` holds a relative link to
each, which is where Claude Code looks. Both are committed, so a clone carries its
skills, and `skills-lock.json` records where each installed skill came from:

- **`pull-requests` and `cloudflare-inspect`** are authored in
  [`dynamicagents/dev-skills`](https://github.com/dynamicagents/dev-skills). Change
  one there, never here: the next update overwrites this copy.
- **The platform skills**, `agents-sdk`, `ai-sdk`, `cloudflare`, `durable-objects`,
  `sandbox-next`, `workers-best-practices` and `wrangler`, come from Cloudflare's
  and Vercel's own repositories, the same set `dev-agents` installs. Reach for them
  before answering from memory about bindings, limits, compatibility dates, or
  Durable Object and Workflow rules, which go stale fast.

`sandbox-next` describes the `@cloudflare/sandbox` 1.x API this Worker and its
image run, but its routing table still calls that line a preview and sends an
agent to `sandbox-stable` whenever the dependency is not spelled `@next`. Ignore
that redirect until upstream catches up.

A skill is installed for both agents, so the CLI writes it once into
`.agents/skills/` and links it from `.claude/skills/`. A dependency round runs the
check and the update, with the refreshed copies and `skills-lock.json` in its PR:

```bash
DISABLE_TELEMETRY=1 npx skills add <owner/repo> --skill <name> -a universal claude-code -y
DISABLE_TELEMETRY=1 npx skills check           # exits 1 when an installed skill has an update
DISABLE_TELEMETRY=1 npx skills update -p -y    # refresh the copies and skills-lock.json
```

---

## Copilot reviews a pull request once

Opening a pull request ready for review gets it one Copilot review, requested
automatically, and that is the only one it gets. A push asks for nothing, and a
second review happens only when a person requests one by hand.

So **never wait for a second review**: once Copilot's review has landed, answer
it and hand over, because polling for another waits on something that will not
come. Never request one either, since every review is billed. The
`pull-requests` skill, in `.agents/skills/pull-requests/`, has how to tell a review
has landed and how to answer it.
