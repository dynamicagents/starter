import { defineAgent } from "@dynamicagents/agents-core/worker";
import { manifest } from "./manifest";

/**
 * How this agent is reached: its tenant id, its card and its Durable Object,
 * declared once. `src/index.ts` mounts the tenant from this.
 */
export const claudeCoordinator = defineAgent({
  tenant: "claude-coordinator",
  manifest,
  agent: (env: Env) => env.ClaudeCoordinatorHost
});
