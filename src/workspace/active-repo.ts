/**
 * Which repository this caller is working on, and therefore which workspace
 * their commands reach.
 *
 * ## The ordering problem this solves
 *
 * A sandbox is one Durable Object, one container and **one repository**, which
 * is structural rather than conventional — a container belongs to exactly one
 * object. But the repository is not known when the plugin
 * list is built, or even at the start of the task: the model chooses it by
 * calling `repo_clone` with a URL, and `repo_clone` needs a sandbox to run
 * `git clone` in. The repo plugin's `beforeCheckout` hook breaks the cycle — it
 * fires with the parsed `owner/repo` after the host allowlist passes and before
 * any git runs.
 *
 * ## Why this is SQL and not `storage.get`
 *
 * The selection must survive an isolate eviction mid-task, or a new isolate
 * falls back to a caller-level sandbox and `repo_diff` reports an empty tree
 * for a checkout sitting right there. So it is persisted — but `sandboxName()`
 * is a **synchronous** thunk called on the path of every tool, inside
 * `sandboxExec`, where there is nowhere to await. `storage.get` is async;
 * `storage.sql` is not. Hence a one-row table, with an in-memory cache in front
 * so the common case touches no storage at all.
 *
 * ## Known limitation: one task at a time, per caller
 *
 * The row is keyed `id = 1` — one selection per agent object, and an agent object
 * is per caller, not per task. Two tasks from one caller cloning different
 * repositories overwrite each other: the later `set()` wins, and from then on the
 * earlier task's own tools (`repo_diff`, the reads, the commit and push that end
 * it) resolve to the *other* task's workspace.
 *
 * A sub-agent is not exposed — it gets its workspace name from its spec's
 * `prepare`, resolved on the parent and pinned for the life of the run. The
 * exposure is the parent's own tool calls, and a background run widens it: the
 * parent's turn ends when the run starts, so a second task can move the
 * selection before the follow-up turn that reviews and pushes the work.
 *
 * The fix is to key the selection by task, which every turn now carries
 * (`StepAgent.turnTaskId()`), threaded through `sandboxName()`, which must stay
 * synchronous. Until then, one task at a time per caller is a load-bearing
 * assumption.
 *
 * The sandbox itself should stay keyed on `(caller, repo)` even then: per-task
 * sandboxes would mean a fresh checkout and a fresh install every time, which is
 * the cost this whole design exists to avoid. It is the *routing* that needs task
 * scope, not the storage.
 */

const TABLE = "coder_active_repo";
const SEEN_TABLE = "coder_seen_repos";
const CHECKOUT_TABLE = "coder_active_checkout";
const CHECKOUTS_TABLE = "coder_checkouts";

/** Reads and writes for one caller's current repository. */
export interface ActiveRepo {
  /**
   * `owner/repo`, a sentinel — a scratchpad, a worktree the parent switched into —
   * or undefined before the first clone of this session.
   */
  get(): string | undefined;
  /** Route the parent's tools: a repository a clone is about to target, or a sentinel. */
  set(repo: string): void;
  /**
   * What the parent cloned, in the terms a second clone of the same thing needs.
   *
   * A writing session that works in a container of its own starts with an empty
   * filesystem, so something has to clone into it — and the honest url to use is
   * **the one the parent actually cloned from**, already allowlist-checked by
   * `/repo`. Reconstructing one from `owner/repo` would mean this file deciding a
   * GitHub host, which is a decision `/repo` owns and permits more than one answer
   * to.
   *
   * `undefined` before the first clone, and a caller must treat that as "there is
   * nothing to clone" rather than guessing.
   */
  checkout(): ActiveCheckout | undefined;
  /**
   * Record it, from `/repo`'s `afterCheckout`, which is told all three — and,
   * given `record`, as that repository's own checkout too: see {@link rootOf}.
   */
  setCheckout(checkout: ActiveCheckout, record?: CheckoutRecord): void;
  /** A repository's checkout as `/repo` last recorded it, whatever is selected now. */
  checkoutOf(repo: string): ActiveCheckout | undefined;
  /** The repositories a recorded checkout carries as submodules. */
  submodulesOf(repo: string): string[];
  /**
   * Where a session works for the repository `repo`: a superproject this caller
   * checked out that carries it as a submodule, or `repo` itself.
   *
   * A change in one repository of a set kept together often needs the others —
   * the plan reads them, the change reaches into them — so a session works in
   * the checkout that holds them all, whichever of them the parent was reading.
   */
  rootOf(repo: string): string;
  /**
   * Add a name to the sweep's candidate list **without** routing anything to it.
   *
   * {@link set} does both, which is right for a clone: the parent is about to work
   * in what it selected. A worktree a session is prepared in is the other case —
   * it must be swept, and it must not become what the parent's own tools address
   * until the parent switches into it, because this table holds one row and the
   * later write would win.
   */
  note(repo: string): void;
  /**
   * Every repository this caller has ever worked on.
   *
   * Not for routing — `get()` is what routes. This is the **candidate list** the
   * weekly reclaim sweep walks, and it exists because a Durable Object namespace
   * cannot be enumerated from a Worker: without a record of the names we handed
   * out, there is no way to ask a sandbox whether it has gone stale.
   *
   * It is deliberately only a list of candidates. Whether a sandbox is actually
   * idle is decided by the sandbox, from its own last use. **An entry that goes
   * missing is a sandbox never reclaimed:** a sandbox has no reclaim alarm, so
   * this sweep is the only thing that ever empties one.
   *
   * A stale entry is not free, though it looks it. A reclaimed sandbox has had
   * its storage deleted, so `lastUsedAt` reads as `0` — maximally idle — and a
   * sweep that trusted that would report a reclaim it never made, every week,
   * forever, recreating storage to empty it again. `reclaimIfIdle` reports
   * nothing to do when there is nothing there, which stops the false report, and
   * {@link forget} trims the list — but only for the sandboxes a sweep reclaimed
   * itself, so growth is slowed rather than stopped.
   */
  seen(): string[];
  /**
   * Drop a repository from the candidate list.
   *
   * Called only when the sweep's own `reclaimIfIdle` answered `reclaimed: true`,
   * so it trims the sandboxes that sweep retired and no others. One whose answer
   * was lost answers nothing-to-do on the next sweep, so its candidate is never
   * forgotten and costs an RPC on every future weekly check.
   *
   * `set()` puts an entry back on the next clone, even of the repository still
   * selected, which is the whole reason dropping one is safe: forgetting a
   * candidate loses nothing that the next checkout does not restore.
   */
  forget(repo: string): void;
}

/** Enough to clone the parent's repository again somewhere else. */
export interface ActiveCheckout {
  /** The clone url `/repo` used, already allowlist-checked. */
  url: string;
  /**
   * Where it put the tree.
   *
   * Reused verbatim for a worktree's own clone rather than derived again: each
   * container has its own filesystem, so the same path collides with nothing, and
   * it is what lets the parent's tools move into a worktree at the paths they
   * already use: see `worktreeSwitch` in
   * `@dynamicagents/agents-plugins/worktrees`.
   */
  dir: string;
  /** The branch the parent is on, so a session starts from the same commit. */
  branch: string;
}

/** A checkout as its repository's own, and what it carries. */
export interface CheckoutRecord {
  /** `owner/repo`. */
  repo: string;
  /**
   * Its submodules' repositories, as `owner/repo`. Unknown — they could not be
   * read just now — keeps what was recorded before.
   */
  submodules?: readonly string[];
}

/**
 * One selection per storage, whoever asks for it: the parent's tools, its
 * sub-agents' settle hooks and its task hooks each reach it from somewhere
 * else, and each instance caches the row — so a second instance goes on
 * answering what the first has already moved away from.
 */
const instances = new WeakMap<DurableObjectStorage, ActiveRepo>();

export function activeRepo(storage: DurableObjectStorage): ActiveRepo {
  const known = instances.get(storage);
  if (known) return known;
  const made = createActiveRepo(storage);
  instances.set(storage, made);
  return made;
}

function createActiveRepo(storage: DurableObjectStorage): ActiveRepo {
  let cached: string | undefined;
  let ready = false;

  const ensure = () => {
    if (ready) return;
    // `IF NOT EXISTS` rather than a migration: this is one row of scratch state
    // belonging to one agent, not part of core's journal, and core's schema
    // machinery has no reason to know about it.
    storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), repo TEXT NOT NULL)`
    );
    storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${SEEN_TABLE} (repo TEXT PRIMARY KEY, at INTEGER NOT NULL)`
    );
    // Its own table rather than columns on `${TABLE}`: `IF NOT EXISTS` does not
    // add a column to a table that already exists, so widening that one would
    // read as a migration this file has deliberately not got.
    storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${CHECKOUT_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), url TEXT NOT NULL, dir TEXT NOT NULL, branch TEXT NOT NULL)`
    );
    // Keyed lowercase, as GitHub matches names, beside the name as cloned —
    // which is what a worktree pool is keyed on. `submodules` one per line.
    storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${CHECKOUTS_TABLE} (repo TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL, dir TEXT NOT NULL, branch TEXT NOT NULL, submodules TEXT NOT NULL, at INTEGER NOT NULL)`
    );
    ready = true;
  };

  type Recorded = {
    repo: string;
    name: string;
    url: string;
    dir: string;
    branch: string;
    submodules: string;
  };
  const recorded = (): Recorded[] => {
    try {
      ensure();
      return storage.sql
        .exec<Recorded>(
          `SELECT repo, name, url, dir, branch, submodules FROM ${CHECKOUTS_TABLE} ORDER BY at DESC`
        )
        .toArray();
    } catch {
      // A sub-agent has no selection of its own — the same reason `get()` swallows.
      return [];
    }
  };
  const lines = (text: string) => text.split("\n").filter(Boolean);
  const submodulesOf = (repo: string): string[] => {
    const row = recorded().find((row) => row.repo === repo.toLowerCase());
    return row ? lines(row.submodules) : [];
  };

  return {
    get(): string | undefined {
      if (cached !== undefined) return cached;
      try {
        ensure();
        const row = storage.sql
          .exec<{ repo: string }>(`SELECT repo FROM ${TABLE} WHERE id = 1`)
          .toArray()[0];
        cached = row?.repo;
        return cached;
      } catch {
        // A sub-agent reaches this through the same container config but has no
        // selection of its own — and needs none, because its workspace name
        // arrives on `runtime()` from the parent and this is only ever the
        // fallback. Returning undefined lets that fallback be a caller-level
        // name rather than an exception thrown from inside a tool.
        return undefined;
      }
    },

    set(repo: string): void {
      ensure();
      // Enrolled on every call, not only on a change: the sweep forgets a
      // repository whose sandbox it reclaimed while the selection can still
      // name it, and the next clone of it has to put it back.
      storage.sql.exec(
        `INSERT INTO ${SEEN_TABLE} (repo, at) VALUES (?, ?)
           ON CONFLICT(repo) DO UPDATE SET at = excluded.at`,
        repo,
        Date.now()
      );
      if (cached === repo) return;
      storage.sql.exec(
        `INSERT INTO ${TABLE} (id, repo) VALUES (1, ?)
           ON CONFLICT(id) DO UPDATE SET repo = excluded.repo`,
        repo
      );
      cached = repo;
    },

    checkout(): ActiveCheckout | undefined {
      try {
        ensure();
        return storage.sql
          .exec<{ url: string; dir: string; branch: string }>(
            `SELECT url, dir, branch FROM ${CHECKOUT_TABLE} WHERE id = 1`
          )
          .toArray()[0];
      } catch {
        // A sub-agent has no selection of its own — the same reason `get()` swallows.
        return undefined;
      }
    },

    setCheckout(checkout: ActiveCheckout, record?: CheckoutRecord): void {
      ensure();
      storage.sql.exec(
        `INSERT INTO ${CHECKOUT_TABLE} (id, url, dir, branch) VALUES (1, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET url = excluded.url, dir = excluded.dir, branch = excluded.branch`,
        checkout.url,
        checkout.dir,
        checkout.branch
      );
      if (!record) return;
      const submodules = record.submodules ?? submodulesOf(record.repo);
      storage.sql.exec(
        `INSERT INTO ${CHECKOUTS_TABLE} (repo, name, url, dir, branch, submodules, at) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(repo) DO UPDATE SET name = excluded.name, url = excluded.url, dir = excluded.dir, branch = excluded.branch, submodules = excluded.submodules, at = excluded.at`,
        record.repo.toLowerCase(),
        record.repo,
        checkout.url,
        checkout.dir,
        checkout.branch,
        submodules.map((sub) => sub.toLowerCase()).join("\n"),
        Date.now()
      );
    },

    checkoutOf(repo: string): ActiveCheckout | undefined {
      const row = recorded().find((row) => row.repo === repo.toLowerCase());
      return row && { url: row.url, dir: row.dir, branch: row.branch };
    },

    submodulesOf,

    rootOf(repo: string): string {
      const name = repo.toLowerCase();
      const root = recorded().find(
        (row) => row.repo !== name && lines(row.submodules).includes(name)
      );
      return root?.name ?? repo;
    },

    note(repo: string): void {
      ensure();
      storage.sql.exec(
        `INSERT INTO ${SEEN_TABLE} (repo, at) VALUES (?, ?)
           ON CONFLICT(repo) DO UPDATE SET at = excluded.at`,
        repo,
        Date.now()
      );
    },

    seen(): string[] {
      ensure();
      return storage.sql
        .exec<{ repo: string }>(`SELECT repo FROM ${SEEN_TABLE}`)
        .toArray()
        .map((row) => row.repo);
    },

    forget(repo: string): void {
      ensure();
      storage.sql.exec(`DELETE FROM ${SEEN_TABLE} WHERE repo = ?`, repo);
    }
  };
}
