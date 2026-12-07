import type {
  ThinkModel,
  ThinkScheduledTasks,
  TurnConfig,
  TurnContext
} from "@cloudflare/think";
import type { AgentPlugin } from "@dynamicagents/agents-core";
import { StepAgent } from "@dynamicagents/agents-core/agent";
import type { SubAgentClass } from "@dynamicagents/agents-core/subagent";
import type { StepJob } from "@dynamicagents/agents-core/workflow";
import { computerWorkspace } from "@dynamicagents/agents-plugins/computer";
import { sandboxName } from "@dynamicagents/agents-plugins/sandbox";
import type { ContextConfig } from "agents/context";
import type { LanguageModel, ToolSet } from "ai";
import { CODING } from "@/config";
import { RETRY_BRIEF } from "@/copy";
import { agentModel, transientChatError } from "@/model";
import { activeRepo } from "@/workspace/active-repo";
import { WORKSPACE_WRITERS } from "@/workspace/container";
import { sweepIdleWorkspaces } from "@/workspace/lifecycle";
import { CodingChild } from "./children";
import { coding } from "./definition";
import { parentPlugins, place } from "./plugins";
import { MEMORY, SOUL } from "./soul";

/** This agent's log prefix and workspace label. */
const LABEL = "coding";

/**
 * The coding agent.
 *
 * A delegating agent like `generic`: the job, the turn and delegation are
 * `@dynamicagents/agents-core/agent`, and the A2A task is `./host.ts`'s. What
 * makes it the odd one out is the container underneath — so the members below
 * are mostly lifecycle, not inference: a weekly reclaim sweep for sandboxes
 * nothing is calling into, and a parent that can read the checkout but not
 * change it.
 */
export class CodingAgent extends StepAgent<Env> {
  protected readonly compactAfterTokens = CODING.compactAfterTokens;
  protected readonly keepRecentTokens = CODING.keepRecentTokens;

  /**
   * Which repository the caller is working on. One instance for the object:
   * it caches what it last read, and the plugins and the workspace below must
   * agree on it.
   */
  readonly #active = activeRepo(this.ctx.storage);
  readonly #place = place(this.env, () =>
    sandboxName(this.callerKey(), this.#active.get())
  );

  /**
   * Think's file tools, over the checkout rather than this object's SQLite.
   *
   * This agent gets no shell from it, and needs no switch to say so: the
   * computer plugin's workspace carries no runtime, and Think offers `exec`
   * only for a workspace that has one. The plugin's own module states that
   * coupling; what matters here is that the parent reads the tree its
   * sub-agents write and never runs commands over it.
   */
  override workspace = computerWorkspace(this.#place);

  /**
   * A turn the platform cut is continued rather than failed. `src/model.ts`
   * holds the why, and what it costs.
   */
  override classifyChatError(error: unknown) {
    return transientChatError(error) ?? super.classifyChatError(error);
  }

  override getModel(): ThinkModel {
    return agentModel(
      this.env,
      { modelId: CODING.modelId, name: this.name },
      { agent: coding.tenant, taskId: this.turnTaskId(), phase: "turn" }
    );
  }

  /** Compaction runs over a history every task shares, so it has no task. */
  protected override compactionModel(): LanguageModel {
    return agentModel(
      this.env,
      { modelId: CODING.compactionModelId, name: this.name },
      { agent: coding.tenant, phase: "compaction" }
    );
  }

  override configureContext(): ContextConfig[] {
    return [
      { label: "soul", provider: { get: async () => SOUL } },
      { label: "memory", description: MEMORY },
      ...super.configureContext()
    ];
  }

  override getPlugins(): AgentPlugin<Env>[] {
    return parentPlugins(this.env, this.#active, this.#place);
  }

  override getSubAgents(): SubAgentClass[] {
    return [CodingChild];
  }

  /** `check_back`, for the wait between opening a pull request and its review. */
  override getTools(): ToolSet {
    return { ...super.getTools(), check_back: this.checkBackTool() };
  }

  /**
   * The turn core configures, minus Think's own file writers. Core's own list
   * wins where it sets one: a turn for a job that has ended gets no tools.
   */
  override async beforeTurn(ctx: TurnContext): Promise<TurnConfig | void> {
    const base = await super.beforeTurn(ctx);
    return {
      ...base,
      activeTools:
        base?.activeTools ??
        Object.keys(ctx.tools).filter((name) => !WORKSPACE_WRITERS.has(name))
    };
  }

  /** A retry is told so, and to carry on from what the first attempt left. */
  protected override formatStepJobInput(job: StepJob): string {
    return job.attempt > 1 ? `${RETRY_BRIEF}\n\n${job.input}` : job.input;
  }

  /**
   * The sandbox reclaim sweep, beside core's own weekly cleanup and an hour
   * after it, so the two never contend for the same instance. It is what
   * empties a sandbox nobody uses: `@/workspace/lifecycle.ts` carries the rest.
   */
  override getScheduledTasks(): ThinkScheduledTasks {
    return {
      ...super.getScheduledTasks(),
      reclaimIdleWorkspaces: {
        schedule: "every week on sunday at 02:00 in UTC",
        handler: () =>
          sweepIdleWorkspaces({
            storage: this.ctx.storage,
            callerKey: this.callerKey(),
            binding: this.env.CODING_SANDBOX,
            label: LABEL
          })
      }
    };
  }
}
