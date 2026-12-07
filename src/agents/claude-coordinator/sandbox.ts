import {
  credentialHost,
  type CredentialLease,
  type Lead
} from "@dynamicagents/agents-plugins/claude-code";
import {
  SandboxObjectBase,
  sandboxRepoOf,
  type SandboxObjectConfig
} from "@dynamicagents/agents-plugins/sandbox";
import { selectedRepo } from "@dynamicagents/agents-plugins/worktrees";
import { CLAUDE_COORDINATOR_SANDBOX_INSTANCE, SANDBOX_ADAPTER } from "@/config";
import {
  DEFAULT_GITHUB_OWNER,
  isGitHubOwner,
  type GitHubOwner
} from "@/workspace/github-tokens";
import { INSTALL_PLAN } from "@/workspace/install-plan";
import { sandboxConfigFor } from "@/workspace/container";
import { claudeCredentials, CREDENTIALS_KEY } from "./claude-code";
import { claudeCoordinatorEgress } from "./egress";

/**
 * `claude-coordinator`'s sandbox, bound as `CLAUDE_COORDINATOR_SANDBOX`: one
 * container per caller per repository, whose disk is the checkout, and the
 * Claude Code sessions that run in it.
 *
 * Everything a sandbox does is `@dynamicagents/agents-plugins/sandbox`'s. What
 * is this agent's: the hosts its sessions reach (`./egress.ts`), whose `gh`
 * acts for its repository's organization, and the Anthropic credential pool
 * those reach Anthropic with, in this object's own storage — the egress leases
 * from the sandbox a request came from, so the container never holds a
 * credential.
 */
export class ClaudeCoordinatorSandbox
  extends SandboxObjectBase<Env>
  implements CredentialLease
{
  /**
   * Per sandbox, deliberately. Every sandbox draws the same subscription
   * buckets, so the strictly-correct home is one object they all consult; one
   * each costs a wasted `429` per sandbox per rotation, bounded by how many
   * run at once, which is far cheaper than a class, a binding and an RPC on the
   * rotation path.
   */
  readonly #pool = credentialHost({
    storage: this.ctx.storage,
    credentials: () => claudeCredentials(this.env),
    key: CREDENTIALS_KEY
  });

  protected sandboxConfig(): SandboxObjectConfig {
    return sandboxConfigFor(this.env, this.ctx, {
      label: "claude-coordinator-sandbox",
      adapter: SANDBOX_ADAPTER,
      instance: CLAUDE_COORDINATOR_SANDBOX_INSTANCE,
      installPlan: INSTALL_PLAN,
      egress: {
        entrypoint: this.ctx.exports.ClaudeCoordinatorEgress,
        self: "CLAUDE_COORDINATOR_SANDBOX",
        rules: claudeCoordinatorEgress(sandboxOwner(this.ctx.id.name))
      },
      backupPrefix: "claude-coordinator/"
    });
  }

  // The pool, as `claudeCodeEgress` leases from it.

  async lead(): Promise<Lead> {
    return this.#pool.lead();
  }

  async spend(id: string, resetAt: number): Promise<Lead> {
    return this.#pool.spend(id, resetAt);
  }

  async reject(id: string): Promise<Lead> {
    return this.#pool.reject(id);
  }

  /**
   * Admit a session: forget the pool's marks, so its first model call asks
   * Anthropic again — `admit` in `@dynamicagents/agents-plugins/claude-code`
   * says why. Called before a session is dispatched; see `admitSession` in
   * `./plugins.ts`.
   */
  async claudeAdmit(): Promise<Lead> {
    return this.#pool.admit();
  }

  /**
   * The Claude Code session a run started here, and the plan it filed — what
   * lets a later run continue that conversation. See `plannedSession` in
   * `./plans.ts`.
   *
   * On this object because the conversation is here: the harness keeps each
   * run's session and the CLI's files for it, so a sandbox that is reclaimed
   * takes the record with the conversation it names. A record found is one
   * whose conversation can be continued.
   *
   * It keeps the plan and its version once it has them: a recovered turn reports
   * the session's handle again, without them.
   */
  async noteSession(runId: string, note: SessionNote): Promise<void> {
    const key = `${SESSION_KEY}${runId}`;
    const filed = note.plan
      ? note
      : await this.ctx.storage.get<SessionNote>(key);
    await this.ctx.storage.put(key, {
      sessionId: note.sessionId,
      ...(note.transcript ? { transcript: note.transcript } : {}),
      ...(filed?.plan ? { plan: filed.plan } : {}),
      ...(filed?.version !== undefined ? { version: filed.version } : {}),
      ...(filed?.asked ? { asked: true } : {})
    });
  }

  /** A run's session, if this sandbox still holds it. Starts no container. */
  async sessionOf(runId: string): Promise<SessionNote | undefined> {
    return await this.ctx.storage.get<SessionNote>(`${SESSION_KEY}${runId}`);
  }

  /**
   * A session whose conversation turned out to be gone, so none resumes it.
   *
   * **Every run that carried it on is forgotten with it.** A carry-on without a
   * fork records the same session under its own run, so a branch revised a
   * dozen times names one conversation a dozen times; forgetting only the run
   * that found it gone hands the next lookup an older record of the same
   * missing conversation, and each one costs a refused round.
   */
  async forgetSession(runId: string): Promise<void> {
    const key = `${SESSION_KEY}${runId}`;
    const gone = (await this.ctx.storage.get<SessionNote>(key))?.sessionId;
    const same = [key];
    if (gone !== undefined) {
      const notes = await this.ctx.storage.list<SessionNote>({
        prefix: SESSION_KEY
      });
      for (const [other, note] of notes) {
        if (note.sessionId === gone) same.push(other);
      }
    }
    await this.ctx.storage.delete(same);
  }
}

/**
 * The organization a sandbox's `gh` acts for: the owner of the repository or
 * worktree its name holds, as `sandboxName` in
 * `@dynamicagents/agents-plugins/sandbox` writes it. A sandbox is one
 * repository's for its whole life, so its sessions' `GH_TOKEN` can be fixed when
 * its container starts. One that holds none, or an owner this deployment has no
 * token for, gets the default: every call about that owner is refused anyway.
 */
export function sandboxOwner(name: string | undefined): GitHubOwner {
  const repo = selectedRepo(
    name === undefined ? undefined : sandboxRepoOf(name)
  );
  const owner = repo?.split("/")[0]?.toLowerCase() ?? "";
  return isGitHubOwner(owner) ? owner : DEFAULT_GITHUB_OWNER;
}

/** Where {@link ClaudeCoordinatorSandbox.noteSession} keeps a run's session. */
const SESSION_KEY = "claude-session:";

/** A run's Claude Code session, as its sandbox records it. */
export interface SessionNote {
  sessionId: string;
  /**
   * The transcript its notes went on: the run's own, or the one it carried on
   * — what a run continuing this conversation files on too.
   */
  transcript?: string;
  /** A plan this session filed a version of, or asked about: a planning run's. */
  plan?: string;
  /**
   * Which version: the sequence of the entry it filed on the plan's page — or,
   * for a run that asked, the version it asked on, none on a new plan.
   */
  version?: number;
  /** It stopped to ask the person rather than file a version. */
  asked?: true;
}
