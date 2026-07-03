// GitCorpus — the git-backed corpus checkout the service boots from (docs/PLAN.md §4).
//
// ECS Fargate's filesystem is ephemeral, but the corpus source of truth is a git
// repo (`webbhalsa/kry-knowledge`). On boot we clone it into a local directory and
// build the search index from the record files under it; the git remote (+ GitHub
// history) is the durability story, so losing the container loses nothing.
//
// This class owns only the clone/refresh of the working copy and exposes its local
// path. The commit/push write path (pull-rebase-retry) is a later phase — `pull()`
// here is the refresh primitive it will build on.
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
