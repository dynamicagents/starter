import { WorkerEntrypoint } from "cloudflare:workers";
import type { EgressRoute } from "agents/harness/container";
import { claudeCodeEgress } from "@dynamicagents/agents-plugins/claude-code";
import { githubSandboxEgress } from "@dynamicagents/agents-plugins/repo-github";
import {
  sandboxEgress,
  type SandboxEgressRule
} from "@dynamicagents/agents-plugins/sandbox";
import {
  DEFAULT_GITHUB_OWNER,
  GITHUB_TOKENS,
  type GitHubOwner
} from "@/workspace/github-tokens";

/**
 * What `claude-coordinator`'s sandboxes may reach as the deployment, each host
 * declared by the plugin that needs it. `./sandbox.ts`'s config and the
 * entrypoint below both build this one list, so what is intercepted and what
 * serves it cannot disagree.
 *
 * A session is Claude Code, which reaches Anthropic through the CLI's
 * placeholder host, and it pushes its branch, opens its pull request and
 * answers its review as the deployment's account — git and `gh` both, so the
 * API is intercepted too. Every credentialed push is still held to what
 * `repo_push` would allow; `@dynamicagents/agents-plugins/repo-github` says
 * what that is.
 *
 * Each request gets the token of the organization it is about, from
 * `@/workspace/github-tokens.ts`. `owner` is the one `gh` acts for when a call
 * names none, which a sandbox takes from its repository; see `sandboxOwner` in
 * `./sandbox.ts`.
 *
 * **Every other host is reached directly, unrestricted.** A restriction that
 * forgot a host would stop `npm ci` dead, inside a `postinstall` whose error
 * names no egress. What that gives up is a bound on exfiltration — the
 * container can send its checkout anywhere — and what holds is that it holds no
 * credential. `.env.example` says how to scope the tokens for that.
 */
export function claudeCoordinatorEgress(
  owner: GitHubOwner = DEFAULT_GITHUB_OWNER
): readonly SandboxEgressRule[] {
  return [
    claudeCodeEgress({ label: "claude-coordinator-egress" }),
    githubSandboxEgress({
      tokenBinding: GITHUB_TOKENS,
      api: true,
      defaultOwner: owner
    })
  ];
}

/**
 * The list the entrypoint serves with. `owner` is whose account a sandbox's
 * `GH_TOKEN` names, which sets the container's environment and nothing a request
 * is served by, so one list serves every sandbox whatever its repository.
 */
const CLAUDE_COORDINATOR_EGRESS = claudeCoordinatorEgress();

/** Where those hosts are intercepted to. `src/index.ts` exports it, so it is on `ctx.exports`. */
export class ClaudeCoordinatorEgress extends WorkerEntrypoint<
  Env,
  { routes: readonly EgressRoute[] }
> {
  override fetch(request: Request): Promise<Response> {
    return sandboxEgress(
      request,
      this.ctx.props.routes,
      this.env as unknown as Readonly<Record<string, unknown>>,
      CLAUDE_COORDINATOR_EGRESS
    );
  }
}
