import {
  ARTIFACT_RETENTION_MS,
  requireArtifactsStub,
  type ArtifactEntry
} from "@dynamicagents/agents-core/artifacts";
import { CLAUDE_CODE_WRITE_INPUT } from "@dynamicagents/agents-plugins/claude-code";
import { z } from "zod";
import type { SessionNote } from "./sandbox";
import { SessionQuestions } from "./session";

/**
 * A plan, as `claude-coordinator` keeps one: an artifact of its own, which a
 * Claude Code session writes, anyone holding its link reads, the caller
 * approves through `ask_user`, and a writing session is given whole.
 *
 * What travels is the plan's **id** — the artifact's token — and never its
 * body: the parent model gets the id, a title and the session's account of the
 * plan, and hands the id on. So the plan a person approved and the plan a
 * session builds are the same text, which no model in between retold.
 */

/** The artifact kind a plan is filed under. */
export const PLAN_KIND = "plan";

/**
 * The label a version of the plan is filed under. Anything else on the page —
 * an answer to an approval, which core files as `approval` — is about a plan,
 * not one; the latest note under this label is the plan.
 */
export const PLAN_LABEL = "plan";

/** `claude_code_plan`'s input: what to plan, and the plan it edits, if any. */
export const PLAN_INPUT = z.object({
  task: z
    .string()
    .describe(
      "What to plan: the change and why, what the plan must respect, and what you already know. On an edit, what to change about the plan — the caller's comment, whole. Answering the session's questions, the person's answers whole, with the request they were about in a line: a session that cannot carry on starts from what you give it."
    ),
  plan: z
    .string()
    .optional()
    .describe(
      "The id of a plan to edit, or whose session's questions you are answering — one claude_code_plan returned. Omit to write a new one."
    )
});

export type PlanInput = z.infer<typeof PLAN_INPUT>;

/** The writer's input, the plan it carries out, and the name of a new branch. */
export const WRITE_INPUT = CLAUDE_CODE_WRITE_INPUT.extend({
  plan: z
    .string()
    .optional()
    .describe(
      "The id of an approved plan to carry out — one claude_code_plan returned. The session carries on from the planning session's conversation where it can, and is given the plan whole either way, so brief it on the work rather than restating the plan or what the planner found."
    ),
  branch: z
    .string()
    .optional()
    .describe(
      "A name for the new branch, when the caller asked for the work on one. It must not exist yet; to add to a branch that does, use `continue`. Omit it and the session's branch is named for you."
    )
});

export type WriteInput = z.infer<typeof WRITE_INPUT>;

/** What the parent model is told `claude_code` does. */
export const WRITER_DESCRIPTION = [
  "Hand a change to a Claude Code session in a worktree of its own: it reads,",
  "edits, runs the project's checks, commits, pushes its branch and opens a pull",
  "request ready for review — which is what asks for Copilot's review. Its report",
  "says how it ended — done, stopped for the person's decision, or blocked — and",
  "names the pull request.",
  "",
  "Give it **one coherent change**, described as you would to an engineer: what",
  "should be true when it is done, how to tell, and what matters about the design",
  "where you know it. It is expensive to start and cheap to let run, so 'add the",
  "endpoint, its tests and wire it up' is one session, not three.",
  "",
  "It asks by stopping, with questions for you to put to the person — a decision",
  "only they can make, or a deviation of design, shape or scope it will not take on",
  "its own. A stop like that is the session doing its job: it is answered, not",
  "re-briefed into the simpler path.",
  "",
  "To build an approved plan, pass its id as `plan`. To add to a branch that has",
  "no pull request yet — a session that stopped for a decision, or work a cancel",
  "kept — set `continue` to it: the session carries on the conversation that wrote",
  "it. To change an open pull request, use claude_code_revise instead.",
  "",
  "To find something out rather than change it, say so and that it is to change",
  "nothing: it pushes nothing and opens nothing."
].join("\n");

/**
 * `claude_code_revise`'s input: the branch the work is on, and every branch of
 * the change with what brought it back.
 *
 * The two differ for a release train: its pull requests are in several
 * repositories, and one of them may be a dependency's under another name. The
 * conversation carried on is `branch`'s alone, which is the one that wrote the
 * change; a dependency's branch is only somewhere this session pushes.
 */
export const REVISE_INPUT = z.object({
  branch: z
    .string()
    .describe(
      "The branch the work is on, in the checkout's root: the one the writing session's report named, or the head branch `repo_pr_view` shows. The session works from it, carrying on the conversation that last worked on it."
    ),
  revisions: z
    .array(
      z.object({
        branch: z
          .string()
          .describe(
            "A branch with pull requests to work on: usually `branch` itself, whose pull requests may be in several repositories here, or another branch of the same change, such as a dependency's pull request under another name."
          ),
        task: z
          .string()
          .describe(
            "What landed on it, in a sentence: Copilot's review, a check that failed (by name), a merge conflict, or what the person asked for, in their words and with any limit they set. Say what happened, never how to answer it: the session reads the pull requests itself and decides how much to review and what to run."
          )
      })
    )
    .min(1)
    .describe(
      "Every branch of this change with something to answer, and what landed on each. One session answers them all."
    )
});

export type ReviseInput = z.infer<typeof REVISE_INPUT>;

/** What a revising session is handed: each branch, and what brought it back. */
export function revisionsText(input: ReviseInput): string {
  return [
    "Work on these branches:",
    "",
    ...input.revisions.map(
      (revision) => `- \`${revision.branch}\`: ${revision.task.trim()}`
    )
  ].join("\n");
}

/** What the parent model is told `claude_code_revise` does. */
export const REVISER_DESCRIPTION = [
  "Send a Claude Code session back to a change with open pull requests: Copilot's",
  "review once it has landed, a failing check, a merge conflict, or something the",
  "person asked for. `branch` is the branch the work is on: the session works from",
  "it, in the worktree that holds it, carrying on the conversation that last worked",
  "on it. List every branch of the change in `revisions` with what landed on each,",
  "and one session answers every pull request from each, in whichever repositories",
  "it is in. A change of its own goes back in a call of its own.",
  "",
  "No session may be working on a branch you name. A call naming one that is, or",
  "a name git would not take, is refused with the reason, and nothing starts.",
  "Whether a pull request is still open is not checked here: name a branch whose",
  "pull request is merged or gone and the session will tell you so.",
  "",
  "It reads the pull requests itself and works through them in order: a merge",
  "conflict first, pushed at once; the review, in one pass, every thread replied to",
  "and resolved; failing checks; what the person asked; and last a review of its",
  "own, sized to what no earlier pass covered, which a small or mechanical change",
  "does not get. So tell it what landed and what the person said, never how to",
  "answer it. Before it finishes it looks once at the reviews and the checks, and",
  "answers whatever landed while it worked.",
  "",
  "It stops and asks where answering a review point would add behaviour this pull",
  "request was not for, materially change its design or scope, or cost far more",
  "than what it prevents, rather than build that under cover of a review.",
  "Correcting what a point shows is wrong is a fix, however visibly the behaviour",
  "changes, and it makes those in the one pass.",
  "",
  "One session at a time on a branch: while one is running, wait for its report",
  "rather than start another."
].join("\n");

/** What the parent model is told `claude_code_plan` does. */
export const PLANNER_DESCRIPTION = [
  "Have a Claude Code session work out a plan for a change, in a worktree of its",
  "own and in Claude Code's plan mode: it reads the code and changes nothing, and",
  "it cannot run the tests. The plan is filed on a page of its own. What comes",
  "back is the plan's id, its title and the session's account of it — not the",
  "plan itself: the person you ask to approve it reads it whole, from the link",
  "that goes with your question.",
  "",
  "The plan weighs the ways in rather than describing the one it settled on: where a",
  "real choice exists it is in the plan with what each side costs, and where a better",
  "approach than the one asked for exists the plan says so.",
  "",
  "It asks before it delivers. While something only the person can settle is open —",
  "which way in they prefer, a better approach than the one asked for — it stops",
  "with its questions instead of a plan, and none of it is yours to resolve. Call",
  "this again with `plan` set to the id and their answers, and the session carries",
  "on from where it stopped. A plan it hands back is ready, with nothing left open.",
  "",
  "To change a plan, call this again with `plan` set to its id, and say what",
  "to change: the session that wrote it revises it where it can, and the new",
  "version goes on the same page. A plan that was approved is locked and cannot",
  "change — write a new one instead.",
  "",
  "To build an approved plan, pass its id to claude_code as `plan`: that session",
  "carries on from this one's conversation, so it starts knowing what it found.",
  "",
  "It runs in the background."
].join("\n");

export { PLAN_OUTPUT } from "./schemas";

/** A planning session's answer, as `PLAN_OUTPUT` in `./schemas.ts` describes it. */
export const PlanAnswer = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ready"),
    title: z.string().trim().min(1),
    plan: z.string().trim().min(1),
    lastReply: z.string()
  }),
  z.object({
    status: z.literal("needs_input"),
    questions: SessionQuestions,
    lastReply: z.string()
  })
]);

export type PlanAnswer = z.infer<typeof PlanAnswer>;

// --- which plans are this caller's ---------------------------------------------

/**
 * The plans this caller's agent opened, in the agent's own storage.
 *
 * An artifact's token is the authority to read it, and a link is shared by
 * design — so holding one cannot also be the authority to edit, approve or
 * build it, or a link forwarded to another caller would hand them this one's
 * plan. A plan is this caller's because this agent opened it.
 */
const TABLE = "claude_coordinator_plans";

function ensure(storage: DurableObjectStorage): void {
  storage.sql.exec(
    `CREATE TABLE IF NOT EXISTS ${TABLE} (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`
  );
}

/**
 * Open a plan for this caller, and forget the ones retention has taken: an
 * artifact lives for {@link ARTIFACT_RETENTION_MS} from when it was opened, and
 * so does its row here.
 *
 * `owner` is the verified caller, stamped on the artifact itself, and it is what
 * core's approval gate reads: a plan opened without it can be read by whoever
 * holds its link and put to nobody for approval. Required rather than optional
 * so no call site can leave a plan unapprovable by forgetting it. The row below
 * records the same fact for {@link ownsPlan} and {@link lookUpPlan}, which read
 * this table and not the artifact, and records it by being in this caller's own
 * storage rather than in a column: the row is the id and when it was opened.
 * Folding the two into one is a change of its own.
 *
 * `sourceKey` names what opens it — a planning run — so opening it again for
 * the same one, as a replayed `prepare` does, finds the plan it opened rather
 * than a second one.
 *
 * `owner` and `sourceKey` arrive as one argument because both are strings and
 * either reads as the other, which is `ArtifactWriteContext`'s reason in
 * `./session.ts`: the swap opens one shared page per caller for every planning
 * run, each owned by a run id and so writable and approvable by nobody.
 */
export async function createPlan(
  env: Env,
  storage: DurableObjectStorage,
  plan: { owner: string; sourceKey?: string }
): Promise<string> {
  const id = await requireArtifactsStub(env).createArtifact(
    PLAN_KIND,
    plan.sourceKey,
    plan.owner
  );
  ensure(storage);
  const now = Date.now();
  storage.sql.exec(
    `DELETE FROM ${TABLE} WHERE created_at < ?`,
    now - ARTIFACT_RETENTION_MS
  );
  storage.sql.exec(
    `INSERT OR IGNORE INTO ${TABLE} (id, created_at) VALUES (?, ?)`,
    id,
    now
  );
  return id;
}

/** Whether this caller's agent opened the plan `id` names. */
export function ownsPlan(storage: DurableObjectStorage, id: string): boolean {
  ensure(storage);
  return (
    storage.sql.exec(`SELECT 1 FROM ${TABLE} WHERE id = ?`, id).toArray()
      .length > 0
  );
}

// --- which session wrote a plan ---------------------------------------------

/**
 * Every planning run on a plan, and where it ran: what a later run needs to
 * continue the conversation that wrote it — see {@link plannedSession}.
 *
 * Recorded when the run is placed, so it says where the session ran and nothing
 * about how it went: whether it filed a version is the workspace's record,
 * which a reclaimed workspace takes with the transcript.
 */
const RUNS_TABLE = "claude_coordinator_plan_runs";

function ensureRuns(storage: DurableObjectStorage): void {
  storage.sql.exec(
    `CREATE TABLE IF NOT EXISTS ${RUNS_TABLE} (run_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, workspace TEXT NOT NULL, repo TEXT, slot INTEGER, created_at INTEGER NOT NULL)`
  );
}

/** Where a planning run on `planId` was placed. Once per run, however often prepared. */
export function recordPlanRun(
  storage: DurableObjectStorage,
  run: {
    runId: string;
    planId: string;
    workspaceName: string;
    slot?: { repo: string; slot: number };
  }
): void {
  ensureRuns(storage);
  const now = Date.now();
  storage.sql.exec(
    `DELETE FROM ${RUNS_TABLE} WHERE created_at < ?`,
    now - ARTIFACT_RETENTION_MS
  );
  storage.sql.exec(
    `INSERT OR IGNORE INTO ${RUNS_TABLE} (run_id, plan_id, workspace, repo, slot, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    run.runId,
    run.planId,
    run.workspaceName,
    run.slot?.repo ?? null,
    run.slot?.slot ?? null,
    now
  );
}

/** The conversation that wrote a plan's latest version, and where it is. */
export interface PlannedSession {
  runId: string;
  sessionId: string;
  /** The transcript its notes went on — see `SessionNote.transcript`. */
  transcript: string;
  workspaceName: string;
  /** Its worktree, to be placed in again; none for a scratchpad. */
  near?: { repo: string; slot: number };
  /** It stopped to ask rather than file a version: what carries it on is the answer. */
  asked?: true;
}

/**
 * The planning run that filed the plan's latest version, when its workspace
 * still holds its session — the conversation an edit revises and a build
 * carries on from. None otherwise, and the run then starts fresh from the
 * plan's text.
 *
 * **That run and no other.** The conversation behind an older version would
 * revise, or build, a plan the person has since seen changed — and an edit
 * carrying on is not shown the plan again. So a run whose record is gone is not
 * stood in for by the one before it. Matched by the version it filed rather than
 * by when it started, since two edits need not finish in the order they began.
 * `except` is the run asking, whose own row a repeated `prepare` has already
 * written.
 *
 * With `asked`, for a planning run: the latest run that stopped to ask on that
 * version — or, on a new plan, before any — wins over it, since answering is
 * carrying that conversation on. A build never carries one on: what it builds
 * is a version, and a run that asked filed none.
 */
export async function plannedSession(
  storage: DurableObjectStorage,
  plan: { id: string; version: number | undefined },
  sessionOf: (
    workspaceName: string,
    runId: string
  ) => Promise<SessionNote | undefined>,
  except?: string,
  options: { asked?: boolean } = {}
): Promise<PlannedSession | undefined> {
  if (plan.version === undefined && !options.asked) return undefined;
  ensureRuns(storage);
  const runs = storage.sql
    .exec<{
      run_id: string;
      workspace: string;
      repo: string | null;
      slot: number | null;
    }>(
      `SELECT run_id, workspace, repo, slot FROM ${RUNS_TABLE} WHERE plan_id = ? ORDER BY created_at DESC, rowid DESC`,
      plan.id
    )
    .toArray();
  for (const run of runs) {
    if (run.run_id === except) continue;
    // Unreadable reads as not there: the run starts fresh, which it can.
    const note = await sessionOf(run.workspace, run.run_id).catch(
      () => undefined
    );
    if (note?.plan !== plan.id || note.version !== plan.version) continue;
    if (note.asked && !options.asked) continue;
    return {
      runId: run.run_id,
      sessionId: note.sessionId,
      transcript: note.transcript ?? run.run_id,
      workspaceName: run.workspace,
      ...(run.repo !== null && run.slot !== null
        ? { near: { repo: run.repo, slot: run.slot } }
        : {}),
      ...(note.asked ? { asked: true as const } : {})
    };
  }
  return undefined;
}

/** A plan as a session is given it, or why it cannot be. */
export type PlanLookup =
  | {
      ok: true;
      plan: string | undefined;
      locked: boolean;
      /** What it was settled as — `approved`, or `failed` for one never written. */
      status: string | null;
      page: ArtifactEntry[];
    }
  | { ok: false; reason: string };

/**
 * The plan `id` names, if it is this caller's and still there: its latest
 * version, whether it is locked, and its whole page.
 */
export async function lookUpPlan(
  env: Env,
  storage: DurableObjectStorage,
  id: string
): Promise<PlanLookup> {
  if (!ownsPlan(storage, id)) {
    return {
      ok: false,
      reason: `\`${id}\` is not a plan of yours: pass the id claude_code_plan returned.`
    };
  }
  const artifact = await requireArtifactsStub(env).readArtifact(id);
  if (artifact === null) {
    return {
      ok: false,
      reason: `The plan \`${id}\` is gone: plans are kept for a limited time. Write it again.`
    };
  }
  return {
    ok: true,
    plan: latestPlan(artifact.entries),
    locked: artifact.locked,
    status: artifact.status,
    page: artifact.entries
  };
}

/** The latest version of the plan on a page, or none yet. */
export function latestPlan(page: readonly ArtifactEntry[]): string | undefined {
  const at = lastPlanIndex(page);
  return at < 0 ? undefined : page[at]!.text;
}

/** The latest version's place in the page's sequence, or none yet. */
export function latestVersion(
  page: readonly ArtifactEntry[]
): number | undefined {
  const at = lastPlanIndex(page);
  return at < 0 ? undefined : page[at]!.sequence;
}

/** Where on a page its latest version is, or -1 for none yet. */
export function lastPlanIndex(page: readonly ArtifactEntry[]): number {
  for (let i = page.length - 1; i >= 0; i--) {
    if (page[i]!.label === PLAN_LABEL) return i;
  }
  return -1;
}

/** A version of the plan as it is filed: its title over it. */
export function planText(
  answer: Extract<PlanAnswer, { status: "ready" }>
): string {
  return `# ${answer.title.trim()}\n\n${answer.plan.trim()}`;
}
