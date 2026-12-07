import { describe, it, expect } from "vitest";
import { env } from "cloudflare:workers";
import {
  PluginSetupError,
  assemblePlugins,
  definePlugin,
  type SubAgentSpec
} from "@dynamicagents/agents-core";
import { GenericChild } from "@/agents/generic/children";
import { CodingChild } from "@/agents/coding/children";
import {
  ClaudeCoordinatorPlannerChild,
  ClaudeCoordinatorWriterChild
} from "@/agents/claude-coordinator/children";
import { resolveInstallCommand } from "@dynamicagents/agents-plugins/sandbox";
import { CODING, CLAUDE_COORDINATOR, GENERIC } from "@/config";
import { INSTALL_PLAN } from "@/workspace/install-plan";

/**
 * The seam between this repo and the packages it composes: what happens when
 * they disagree, and whether a sub-agent written *here* is indistinguishable
 * from one a plugin publishes.
 */

const SPECS: [string, SubAgentSpec<unknown, unknown>][] = [
  ["GenericChild", GenericChild.spec],
  ["CodingChild", CodingChild.spec],
  ["ClaudeCoordinatorWriterChild", ClaudeCoordinatorWriterChild.spec],
  ["ClaudeCoordinatorPlannerChild", ClaudeCoordinatorPlannerChild.spec]
] as [string, SubAgentSpec<unknown, unknown>][];

describe("a sub-agent this repo binds", () => {
  it.each(SPECS)("%s declares a soul and a description", (_, spec) => {
    // Core refuses to lend a soul, so that no run executes under an identity
    // nobody chose — which is why the ones below live in the starter.
    expect(spec.soul.length).toBeGreaterThan(0);
    expect(spec.description.length).toBeGreaterThan(0);
  });

  it("runs in the background exactly where a run can outlast a turn", () => {
    // Research and drafting finish in minutes; an implementation run and a
    // Claude Code session can each outlast the fifteen minutes a turn may last.
    expect(
      Object.fromEntries(SPECS.map(([name, spec]) => [name, !!spec.detached]))
    ).toEqual({
      GenericChild: false,
      CodingChild: true,
      ClaudeCoordinatorWriterChild: true,
      ClaudeCoordinatorPlannerChild: true
    });
  });

  it("hands each coder run its workspace from the parent, never from its input", () => {
    for (const [, spec] of SPECS.slice(1)) {
      expect(spec.prepare).toBeTypeOf("function");
    }
    // The model writes the input, and a workspace name there would let it name
    // another caller's container.
    for (const [, spec] of SPECS) {
      const shape = (spec.inputSchema as { shape?: Record<string, unknown> })
        .shape;
      expect(Object.keys(shape ?? {})).not.toContain("workspaceName");
    }
  });
});

describe("contract skew between the repos", () => {
  it("fails at startup on a missing declared binding, not at the first tool call", () => {
    // A plugin cannot add its own wrangler binding, which is the whole reason it
    // declares `requires`. Failing here beats failing inside a request someone is
    // waiting on.
    const needsSecret = definePlugin({
      name: "needs-secret",
      requires: { secrets: ["NOT_A_REAL_SECRET"] }
    });

    expect(() => assemblePlugins([needsSecret], env)).toThrow(PluginSetupError);
    expect(() => assemblePlugins([needsSecret], env)).toThrow(
      /missing bindings or secrets/
    );
  });
});

describe("tuning", () => {
  it("runs the Workers AI agents' turns on the flash model", () => {
    expect(GENERIC.modelId).toBe("@cf/zai-org/glm-5.3-flash");
    expect(CODING.modelId).toBe(GENERIC.modelId);
  });

  it("runs claude-coordinator's turns on its catalog slug, reasoning at max", () => {
    expect(CLAUDE_COORDINATOR.modelId).toBe("openai/gpt-6-luna");
    expect(CLAUDE_COORDINATOR.reasoningEffort).toBe("max");
  });

  it("leaves claude-coordinator the rest of `coding`'s tuning", () => {
    // Its two models and its reasoning effort are the only fields that differ,
    // so a change to anything else in `coding`'s tuning still reaches this
    // agent through the spread.
    expect(CLAUDE_COORDINATOR).toEqual({
      ...CODING,
      modelId: CLAUDE_COORDINATOR.modelId,
      compactionModelId: CLAUDE_COORDINATOR.compactionModelId,
      reasoningEffort: CLAUDE_COORDINATOR.reasoningEffort
    });
  });

  it("compacts generic on the flash model", () => {
    expect(GENERIC.compactionModelId).toBe("@cf/zai-org/glm-5.3-flash");
  });

  it("compacts coding on the full-size Workers AI model", () => {
    expect(CODING.compactionModelId).toBe("@cf/zai-org/glm-5.3");
  });

  it("compacts claude-coordinator on the slug its turns run", () => {
    // Summarizing on the model that reads the summary, so the override has to
    // be the turn's own id and not merely some catalog slug.
    expect(CLAUDE_COORDINATOR.compactionModelId).toBe("openai/gpt-6-luna");
    expect(CLAUDE_COORDINATOR.compactionModelId).toBe(
      CLAUDE_COORDINATOR.modelId
    );
  });

  it.each([GENERIC, CODING, CLAUDE_COORDINATOR])(
    "keeps a recent tail inside the compaction threshold",
    (tuning) => {
      expect(tuning.keepRecentTokens).toBeLessThan(tuning.compactAfterTokens);
    }
  );
});

describe("install plan", () => {
  /** A checkout with npm's lockfile at its root, as dev-agents has. */
  const checkout = {
    exists: async (path: string) =>
      path.endsWith("/package.json") || path.endsWith("/package-lock.json"),
    readFile: async () => "{}"
  };

  it("bootstraps dev-agents, whose code is in its submodules", async () => {
    const resolved = await resolveInstallCommand(
      checkout,
      "/workspace/dev-agents",
      INSTALL_PLAN,
      "dynamicagents/dev-agents"
    );

    expect(resolved).toMatchObject({
      kind: "run",
      command: "npm ci --no-audit --no-fund && npm run bootstrap"
    });
  });

  it("installs any other repository by its lockfile", async () => {
    const resolved = await resolveInstallCommand(
      checkout,
      "/workspace/core",
      INSTALL_PLAN,
      "dynamicagents/core"
    );

    expect(resolved).toMatchObject({
      kind: "run",
      command: "npm ci --no-audit --no-fund"
    });
  });
});
