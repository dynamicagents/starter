/**
 * Which GitHub token this Worker acts with, by the owner of the repository a
 * call is about.
 *
 * One fine-grained token per organization, because a fine-grained token reaches
 * a single resource owner and the agents' work spans more than one: a change
 * that runs core → plugins → this repository touches `dynamicagents/*` and
 * `Looping-AI/coding-agents` together. `/repo-github` chooses among them on the
 * Worker with {@link githubToken}, and the sandbox egress chooses among the same
 * bindings by the owner a container's request names.
 * `@dynamicagents/agents-plugins/repo-github`'s README, under "A token per
 * owner", says how each half finds the owner.
 *
 * Adding an organization is a line here and its secret in `wrangler.jsonc`'s
 * `secrets.required`; `.env.example` says how to mint the token. A repository of
 * any other owner gets no token at all, never another organization's.
 *
 * Here rather than in either agent because both coders read it, as they read
 * `./git-identity.ts`: one map, so the Worker's calls and the egress cannot
 * disagree about whose token is whose.
 */
export const GITHUB_TOKENS = {
  dynamicagents: "GITHUB_TOKEN_DYNAMICAGENTS",
  "looping-ai": "GITHUB_TOKEN_LOOPING_AI"
} as const satisfies Readonly<Record<string, keyof Env>>;

/** An owner this Worker holds a token for. */
export type GitHubOwner = keyof typeof GITHUB_TOKENS;

/**
 * Whose account a `gh` call acts as when nothing says otherwise: a session's
 * GraphQL, where the path names no owner, in a sandbox that is not for one
 * repository. The organization this Worker belongs to.
 */
export const DEFAULT_GITHUB_OWNER: GitHubOwner = "looping-ai";

/** Every token's secret, which core checks is set before an agent starts. */
export const GITHUB_TOKEN_SECRETS: readonly string[] =
  Object.values(GITHUB_TOKENS);

/** Whether this Worker holds a token for `owner`, which is lowercase. */
export function isGitHubOwner(owner: string): owner is GitHubOwner {
  return Object.hasOwn(GITHUB_TOKENS, owner);
}

/**
 * `/repo-github`'s `token`: the one for `owner`, which the plugin passes
 * lowercase. Thrown for an owner with none, and the plugin turns that into a
 * sentence naming the owner rather than trying another's.
 */
export function githubToken(env: Env): (owner: string) => string {
  return (owner) => {
    if (!isGitHubOwner(owner)) {
      throw new Error(
        `this deployment holds no GitHub token for ${owner}, only for ` +
          Object.keys(GITHUB_TOKENS).join(", ")
      );
    }
    return env[GITHUB_TOKENS[owner]];
  };
}
