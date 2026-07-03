// GitCorpus — the git-backed corpus checkout the service boots from (docs/PLAN.md §4).
//
// ECS Fargate's filesystem is ephemeral, but the corpus source of truth is a git
// repo (`webbhalsa/kry-knowledge`). On boot we clone it into a local directory and
// build the search index from the record files under it; the git remote (+ GitHub
// history) is the durability story, so losing the container loses nothing.
//
// This class owns the clone/refresh of the working copy, exposes its local path,
// and the commit/push write path ({@link GitCorpus.commitAndPush}) with
// pull-rebase-retry on a push race.
//
// Authentication: for a private HTTPS GitHub remote we pass the token via a
// per-invocation `http.extraheader` (`-c ...`) rather than embedding it in the
// remote URL. That keeps the token out of `.git/config` on disk and out of the
// stored `origin` URL; it is never logged. A tokenless remote (public repo or a
// local `file://` corpus, as in tests) clones with no auth.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Runs a git invocation and resolves with its stdout/stderr. Injectable so tests
 * can drive `GitCorpus` without a real git binary; the default shells out to `git`.
 */
export type GitRunner = (
  args: readonly string[],
  opts: { readonly cwd?: string },
) => Promise<{ stdout: string; stderr: string }>;

const defaultRunner: GitRunner = async (args, opts) => {
  const { stdout, stderr } = await execFileAsync("git", [...args], {
    cwd: opts.cwd,
    maxBuffer: 32 * 1024 * 1024,
  });
  return { stdout, stderr };
};

export interface GitCorpusOptions {
  /** Git URL of the corpus repo to clone. */
  readonly repoUrl: string;
  /** Local directory to clone into (and refresh in place on later boots). */
  readonly dir: string;
  /** Optional credential for a private HTTPS remote. Never persisted or logged. */
  readonly token?: string;
  /** Injectable git runner; defaults to shelling out to `git`. */
  readonly runner?: GitRunner;
}

/** Committer identity stamped on a write. Opaque service identity — never PII. */
export interface CommitterIdentity {
  readonly name: string;
  readonly email: string;
}

/** Default committer identity: the service itself, with a non-routable noreply address. */
export const DEFAULT_COMMITTER: CommitterIdentity = {
  name: "knowledge-service",
  email: "knowledge-service@users.noreply.github.com",
};

export interface CommitAndPushOptions {
  /** Commit message for the write. */
  readonly message: string;
  /**
   * Prepare (or re-prepare) the working tree for the commit. Called once per
   * attempt: first on the current tip, then again after a push-race reset onto the
   * fresh remote tip, so the working tree it produces is always rebuilt on top of
   * whatever has landed. For the append model this re-writes the record file and
   * regenerates the derived tier — a conflict-free replay, no textual merge.
   */
  readonly prepare: () => void | Promise<void>;
  /** Remote branch to push to. Defaults to `main`. */
  readonly branch?: string;
  /** Committer identity; defaults to {@link DEFAULT_COMMITTER}. */
  readonly committer?: CommitterIdentity;
  /** Total attempts (initial + retries) before giving up on a push race. Defaults to 3. */
  readonly attempts?: number;
}

/** Raised when a write could not be pushed after exhausting the rebase-retry attempts. */
export class PushRaceError extends Error {
  constructor(attempts: number, cause: string) {
    super(`push rejected after ${attempts} attempt(s): ${cause}`);
    this.name = "PushRaceError";
  }
}

/**
 * A push rejected because the local branch is behind the remote — retryable. Matched
 * on the non-fast-forward markers only, never a bare "rejected": a server-side refusal
 * (`! [remote rejected] … (protected branch hook declined)` / permission denied) also
 * contains "rejected" but is *not* a race, and retrying it would mask the real failure
 * behind a misleading PushRaceError / 409.
 */
const PUSH_RACE_RE = /non-fast-forward|fetch first|Updates were rejected because the remote/i;

export class GitCorpus {
  private readonly repoUrl: string;
  private readonly dir: string;
  private readonly token?: string;
  private readonly runner: GitRunner;

  constructor(opts: GitCorpusOptions) {
    this.repoUrl = opts.repoUrl;
    this.dir = opts.dir;
    this.token = opts.token;
    this.runner = opts.runner ?? defaultRunner;
  }

  /** Absolute local path of the working copy (valid after {@link clone}). */
  get localPath(): string {
    return this.dir;
  }

  /**
   * Ensure a working copy exists at `dir` and is up to date. Clones the remote on
   * first boot; if a checkout is already present (a warm container / retry), it
   * refreshes in place via {@link pull} instead of failing on a non-empty target.
   * Returns the local path.
   */
  async clone(): Promise<string> {
    if (this.hasCheckout()) {
      await this.pull();
      return this.dir;
    }
    fs.mkdirSync(path.dirname(this.dir), { recursive: true });
    // Shallow: the index only needs the current record files, not full history.
    await this.git([...this.authArgs(), "clone", "--depth", "1", this.repoUrl, this.dir]);
    return this.dir;
  }

  /**
   * Refresh the working copy to the remote's current tip. Fast-forward only — the
   * checkout is derived and never carries local commits the read path cares about,
   * so a divergence is a bug, not something to silently merge.
   *
   * Tradeoff: a force-push to the corpus tip makes this non-fast-forward, so `pull`
   * fails and a *warm* container stays on its last good checkout. That is tolerable
   * because Fargate's FS is ephemeral — each task clones fresh on boot, so the next
   * deploy/restart recovers; only in-container refreshes are affected.
   */
  async pull(): Promise<void> {
    await this.git(["-C", this.dir, ...this.authArgs(), "pull", "--ff-only", "--depth", "1"]);
  }

  /**
   * Commit the current working tree and push it to `branch`, retrying on a push
   * race (another writer landed a commit first). The append model is conflict-free
   * by construction — every record is a new file — so on a rejected push we don't
   * do a textual rebase: we discard our local commit, hard-reset onto the fresh
   * remote tip, re-run `prepare()` (which re-writes the new record and regenerates
   * the derived tier over the now-larger record set), and commit again. Repeats up
   * to `attempts` times. Returns the pushed commit SHA.
   *
   * Throws {@link PushRaceError} if the push is still rejected after the last
   * attempt; any non-race git failure (auth, network) propagates immediately.
   */
  async commitAndPush(opts: CommitAndPushOptions): Promise<string> {
    const branch = opts.branch ?? "main";
    const committer = opts.committer ?? DEFAULT_COMMITTER;
    const attempts = opts.attempts ?? 3;
    // Set both author and committer to the service identity so no PII (e.g. a human
    // contributor's git config) is ever stamped into the corpus history.
    const identity = [
      "-c",
      `user.name=${committer.name}`,
      "-c",
      `user.email=${committer.email}`,
    ];

    let lastRace = "";
    for (let attempt = 1; attempt <= attempts; attempt++) {
      // Build every commit from a pristine tree: hard-reset onto the remote tip and
      // drop any untracked leftovers *before* prepare(), so the commit contains solely
      // this attempt's output — never tracked/untracked debris from a previous attempt
      // or an earlier failed write that a blind `git add -A` would otherwise sweep in.
      // On a retry the tip is the winner's (we fetched it below), so this doubles as
      // the conflict-free rebase.
      await this.git(["-C", this.dir, "reset", "--hard", `origin/${branch}`]);
      await this.git(["-C", this.dir, "clean", "-fd"]);
      await opts.prepare();
      await this.git(["-C", this.dir, "add", "-A"]);
      await this.git(["-C", this.dir, ...identity, "commit", "-m", opts.message]);
      try {
        await this.git([
          "-C",
          this.dir,
          ...this.authArgs(),
          "push",
          "origin",
          `HEAD:refs/heads/${branch}`,
        ]);
        return await this.capture(["-C", this.dir, "rev-parse", "HEAD"]);
      } catch (err) {
        const message = String(err instanceof Error ? err.message : err);
        if (!PUSH_RACE_RE.test(message)) throw err;
        lastRace = message;
        if (attempt === attempts) break;
        // Fetch the winner's tip; the next iteration resets onto it and replays.
        await this.git(["-C", this.dir, ...this.authArgs(), "fetch", "origin", branch]);
      }
    }
    throw new PushRaceError(attempts, this.scrub(lastRace));
  }

  /** True when `dir` already holds a git checkout (has a `.git` entry). */
  private hasCheckout(): boolean {
    return fs.existsSync(path.join(this.dir, ".git"));
  }

  /**
   * Git-level (`-c`) options carrying the auth header, applied only for a token +
   * HTTPS remote. The header value holds the token, so it is built here and never
   * logged; a `file://`/ssh/public remote gets no extra args.
   */
  private authArgs(): string[] {
    if (!this.token || !this.repoUrl.startsWith("https://")) return [];
    const basic = Buffer.from(`x-access-token:${this.token}`).toString("base64");
    return ["-c", `http.extraheader=Authorization: Basic ${basic}`];
  }

  /** Run git, scrubbing any token from an error message before it propagates. */
  private async git(args: readonly string[]): Promise<void> {
    try {
      await this.runner(args, {});
    } catch (err) {
      throw new Error(`git ${this.describe(args)} failed: ${this.scrub(String(err))}`);
    }
  }

  /** Run git and return its trimmed stdout, scrubbing any token from an error. */
  private async capture(args: readonly string[]): Promise<string> {
    try {
      const { stdout } = await this.runner(args, {});
      return stdout.trim();
    } catch (err) {
      throw new Error(`git ${this.describe(args)} failed: ${this.scrub(String(err))}`);
    }
  }

  /** A loggable rendering of the args with the auth header redacted. */
  private describe(args: readonly string[]): string {
    return args
      .map((a) => (a.startsWith("http.extraheader=") ? "http.extraheader=<redacted>" : a))
      .join(" ");
  }

  /**
   * Remove the credential from a string, in case git echoed the header back. We
   * strip both the raw token *and* the base64 `Basic` value from
   * {@link authArgs} — that value is `base64("x-access-token:<token>")`, i.e. a
   * trivially reversible encoding of the token, so leaving it in a propagated
   * error message would leak the token just as surely as the raw form. A final
   * regex redacts any residual `Authorization: <scheme> <value>` header as a
   * backstop.
   */
  private scrub(text: string): string {
    let out = text;
    if (this.token) {
      const basic = Buffer.from(`x-access-token:${this.token}`).toString("base64");
      out = out.split(this.token).join("<redacted>").split(basic).join("<redacted>");
    }
    return out.replace(/Authorization:\s*\S+\s+\S+/gi, "Authorization: <redacted>");
  }
}
