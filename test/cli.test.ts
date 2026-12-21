import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { type CliDeps, parseReviewArgs, runCli } from "../src/cli";
import { runReview } from "../src/review/pipeline";
import { REFUSED_GIT_VARIABLES } from "../src/review/config";
import { getDiff } from "../src/review/diff";
import { DEFAULT_LENSES } from "../src/review/lenses";
import { EndSessionFailure } from "../src/review/session";
import type { Finding, ReviewerName, ReviewResult } from "../src/review/types";
import { run as execRun, type Run } from "../src/runtime/exec";

const ENTRY = new URL("../src/index.ts", import.meta.url).pathname;

// Each fixture owns its repository and index, including when the suite is
// launched by a Git hook. Apply intentional overrides only inside the test.
const ambientRepoEnv: Record<string, string> = {};
beforeAll(() => {
  for (const key of [...REFUSED_GIT_VARIABLES, "GIT_INDEX_FILE", "GH_REPO", "GH_HOST", "GH_CONFIG_DIR"]) {
    const value = process.env[key];
    if (value !== undefined) {
      ambientRepoEnv[key] = value;
      delete process.env[key];
    }
  }
});
afterAll(() => { Object.assign(process.env, ambientRepoEnv); });

// Drive runCli in-process with injected reviewers (no live model), capturing
// stdout/stderr and running against a temp repo for diff/config resolution.
async function callCli(
  argv: string[],
  cwd: string,
  deps: CliDeps,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  const origCwd = process.cwd();
  process.chdir(cwd);
  process.stdout.write = ((chunk: string) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string) => {
    err.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await runCli(argv, deps);
    return { code, stdout: out.join(""), stderr: err.join("") };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    process.chdir(origCwd);
  }
}

interface Capture {
  lenses: string[];
  models?: { claude?: string; codex?: string };
  sessionId?: string;
  persist?: boolean;
  direct?: boolean;
}

function fakeReviewers(
  claudeFindings: Finding[],
  codexFindings: Finding[],
  capture?: Capture,
): NonNullable<CliDeps["runReviewers"]> {
  const verdictOf = (findings: Finding[]) => (findings.some((x) => x.severity === "must-fix") ? "block" : "approve");
  const mk = (reviewer: ReviewerName, findings: Finding[]): ReviewResult => ({ reviewer, findings, verdict: verdictOf(findings) });
  return async (_diff, lenses, options) => {
    const reviewerOptions = options ?? {};
    if (capture) {
      capture.lenses = lenses.map((l) => l.name);
      capture.models = reviewerOptions.models;
      capture.sessionId = reviewerOptions.sessionId;
      capture.persist = reviewerOptions.persist;
      capture.direct = reviewerOptions.direct;
    }
    if (reviewerOptions.direct !== true) {
      const sessionId = reviewerOptions.sessionId ?? "test-session";
      const round = reviewerOptions.round ?? 1;
      await reviewerOptions.prepareObservableRound?.({
        reviewId: sessionId,
        round,
        executionId: "fakeexec",
        claudeChildName: `wuxr-${sessionId}-r${round}-xfakeexec-claude`,
        codexChildName: `wuxr-${sessionId}-r${round}-xfakeexec-codex`,
      });
    }
    return {
      sessionId: reviewerOptions.sessionId ?? "test-session",
      claude: mk("claude", claudeFindings),
      codex: mk("codex", codexFindings),
    };
  };
}

const finding = (over: Partial<Finding> = {}): Finding => ({
  lens: "correctness",
  file: "x.ts",
  line: 1,
  severity: "must-fix",
  finding: "bug",
  ...over,
});

// Bun can otherwise pass the environment from process startup to Git.
function fixtureGit(cwd: string, ...args: string[]) {
  return Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env } });
}

// A throwaway git repo with two commits, so ref/range/worktree resolution is
// deterministic and independent of the CI checkout depth.
function gitRepo(filename = "a.txt"): string {
  const dir = mkdtempSync(join(tmpdir(), "wuxr-"));
  const git = (...args: string[]) => {
    const p = fixtureGit(dir, ...args);
    if (p.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${p.stderr.toString()}`);
    }
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(dir, filename), "one\n");
  git("add", "."); git("commit", "-qm", "first");
  writeFileSync(join(dir, filename), "one\ntwo\n");
  git("add", "."); git("commit", "-qm", "second");
  return dir;
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function run(args: string[], env?: Record<string, string>, cwd?: string): Promise<RunResult> {
  const proc = Bun.spawn(["bun", ENTRY, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    cwd,
    env: { ...process.env, ...env },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

function gitDiscoveryError(cwd: string, overrides: Record<string, string> = {}): string {
  const referenceEnv: NodeJS.ProcessEnv = { ...process.env, ...overrides, LC_ALL: "C" };
  delete referenceEnv.LANGUAGE;
  for (const key of Object.keys(referenceEnv)) {
    if (key.startsWith("GIT_TRACE")) delete referenceEnv[key];
  }
  const git = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd, env: referenceEnv });
  expect(git.exitCode).not.toBe(0);
  return git.stderr.toString();
}

function expectGitDiscoveryError(cwd: string, diagnostic: string, overrides: Record<string, string> = {}): void {
  const message = gitDiscoveryError(cwd, overrides);
  expect(message).toContain(diagnostic);
  // A trailing argument prevents MCP startup even if the guard accepts the cwd.
  const env = { ...process.env, ...overrides };
  const cli = Bun.spawnSync(["bun", ENTRY, "mcp", "unexpected"], { cwd, env });
  expect(cli.exitCode).toBe(1);
  expect(cli.stderr.toString()).toBe(`wux-review: ${message}`);
}

async function withFailingGit<T>(message: string, fn: () => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "wuxr-fake-git-"));
  const git = join(dir, "git");
  const previousPath = process.env.PATH;
  const shellMessage = message.replaceAll("'", "'\"'\"'");
  writeFileSync(git, `#!/bin/sh\nprintf '%s\\n' '${shellMessage}' >&2\nexit 128\n`);
  chmodSync(git, 0o755);
  process.env.PATH = `${dir}${delimiter}${previousPath ?? ""}`;
  try {
    return await fn();
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withLocaleSensitiveGit<T>(fn: () => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "wuxr-locale-git-"));
  const git = join(dir, "git");
  const previousPath = process.env.PATH;
  writeFileSync(git, `#!/bin/sh
if [ "\${LC_ALL-}" = C ] && [ -z "\${LANGUAGE+x}" ]; then
  printf '%s\n' 'fatal: not a git repository (or any of the parent directories): .git' >&2
else
  printf '%s\n' 'fatal: Kein Git-Repository (oder eines der Elternverzeichnisse): .git' >&2
fi
exit 128
`);
  chmodSync(git, 0o755);
  process.env.PATH = `${dir}${delimiter}${previousPath ?? ""}`;
  try {
    return await fn();
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    rmSync(dir, { recursive: true, force: true });
  }
}

const supportsCarriageReturnPaths = (() => {
  const parent = mkdtempSync(join(tmpdir(), "wuxr-cr-path-probe-"));
  try {
    mkdirSync(join(parent, "probe\r"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
})();

test("--help prints usage covering every documented flag and exits 0", async () => {
  const { code, stdout } = await run(["--help"]);
  expect(code).toBe(0);
  expect(stdout).toContain("wux-review");
  for (const flag of ["--pr", "--lenses", "--post-to-pr", "--session", "--end-session", "--direct", "--inspect", "--json"]) {
    expect(stdout).toContain(flag);
  }
  for (const lens of DEFAULT_LENSES) {
    expect(stdout).toContain(lens.name);
  }
  expect(stdout).toContain(
    "  .wux-review.yml     Optional repo-root configuration: lenses, extra_lenses, check, reviewers.",
  );
  expect(stdout).toContain('"default" expands to that set');
});

test("--version prints the version and exits 0", async () => {
  const { code, stdout } = await run(["--version"]);
  expect(code).toBe(0);
  // Mirror the CLI's `||` fallback so a set-but-empty env var doesn't desync the assertion.
  expect(stdout.trim()).toBe(process.env.WUX_REVIEW_VERSION || "0.0.0-dev");
});

test("--version honors the WUX_REVIEW_VERSION stamp", async () => {
  const { code, stdout } = await run(["--version"], { WUX_REVIEW_VERSION: "2026.06.12" });
  expect(code).toBe(0);
  expect(stdout.trim()).toBe("2026.06.12");
});

test("--version falls back to the dev sentinel when WUX_REVIEW_VERSION is empty", async () => {
  const { code, stdout } = await run(["--version"], { WUX_REVIEW_VERSION: "" });
  expect(code).toBe(0);
  expect(stdout.trim()).toBe("0.0.0-dev");
});

test("an unknown flag fails with a clean WuxReviewError message and non-zero exit", async () => {
  const { code, stdout, stderr } = await run(["--bogus"]);
  expect(code).not.toBe(0);
  expect(stderr).toContain("unknown option: --bogus");
  expect(stderr).not.toContain("at "); // no raw stack trace for an expected error
  expect(stdout).toBe("");
});

test("a flag missing its value fails cleanly", async () => {
  const { code, stderr } = await run(["--pr"]);
  expect(code).not.toBe(0);
  expect(stderr).toContain("--pr requires");
});

// The `mcp` subcommand starts a stdio MCP server (it blocks on stdin), so the
// tool is exercised over an in-memory transport in test/mcp.test.ts. Here we
// only check the early arg-validation path, which fails before any blocking.
test("the mcp subcommand rejects trailing arguments", async () => {
  const { code, stderr } = await run(["mcp", "HEAD~1"]);
  expect(code).toBe(1);
  expect(stderr).toContain("mcp takes no arguments");
});

describe("reconcile subcommand", () => {
  test("renders an existing zero-call recovery verdict with normal exit semantics", async () => {
    let seen: string | undefined;
    const { code, stdout } = await callCli(
      ["reconcile", "recover-1", "--json"],
      process.cwd(),
      {
        reconcileReview: async (reviewId) => {
          seen = reviewId;
          return {
            verdict: "approve",
            must_fix: [],
            nice_fix: [],
            nits: [],
            reviewers: { claude: "approve", codex: "approve" },
            session: reviewId,
            round: 2,
          };
        },
      },
    );
    expect(seen).toBe("recover-1");
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      verdict: "approve",
      session: "recover-1",
    });
  });

  test("reports cleanup-only reconciliation as a typed successful outcome", async () => {
    const { code, stdout, stderr } = await callCli(
      ["reconcile", "recover-cleanup", "--json"],
      process.cwd(),
      {
        reconcileReview: async (reviewId) => ({
          kind: "terminal-cleanup-completed",
          reviewId,
          state: "failed",
          diagnostic: "terminal cleanup retry completed",
        }),
      },
    );
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      kind: "terminal-cleanup-completed",
      reviewId: "recover-cleanup",
      state: "failed",
      diagnostic: "terminal cleanup retry completed",
    });
  });

  test("requires exactly one review id and rejects unknown options cleanly", async () => {
    const missing = await callCli(["reconcile"], process.cwd(), {});
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("reconcile requires <review-id>");

    const extra = await callCli(["reconcile", "a", "b"], process.cwd(), {});
    expect(extra.code).toBe(1);
    expect(extra.stderr).toContain("takes one review id");

    const unknown = await callCli(["reconcile", "a", "--post"], process.cwd(), {});
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("unknown reconcile option");
  });
});

describe("review pipeline (in-process, injected reviewers)", () => {
  test("reports a non-repository git discovery error exactly and starts no reviewer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wuxr-git-error-"));
    const cwd = realpathSync(dir);
    const gitMessage = "fatal: detected dubious ownership in repository at '<path>'";
    let reviewerCalls = 0;
    try {
      const result = await withFailingGit(gitMessage, () => callCli(["HEAD~1"], cwd, {
        runReviewers: async () => {
          reviewerCalls += 1;
          throw new Error("reviewers must not start after git discovery fails");
        },
      }));
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(`wux-review: ${gitMessage}\n`);
      expect(reviewerCalls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("maps git's real not-a-repository error to not a git checkout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wuxr-no-git-"));
    const cwd = realpathSync(dir);
    const gitMessage = "fatal: not a git repository (or any of the parent directories): .git";
    let reviewerCalls = 0;
    try {
      const result = await withFailingGit(gitMessage, () => callCli(["HEAD~1"], cwd, {
        runReviewers: async () => {
          reviewerCalls += 1;
          throw new Error("reviewers must not start outside a git checkout");
        },
      }));
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(`wux-review: not a git checkout: ${cwd}\n`);
      expect(reviewerCalls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the checkout guard maps Git's entire filesystem boundary diagnostic", async () => {
    // Git setup.c, GIT_DIR_HIT_MOUNT_POINT. Use a real boundary where available
    // and the upstream diagnostic on hosts without a separately mounted /dev.
    const boundary = "Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).";
    const probe = Bun.spawnSync(["git", "-C", "/dev", "rev-parse", "--show-toplevel"], {
      env: { ...process.env, LC_ALL: "C" },
    });
    if (probe.stderr.toString().includes(boundary)) {
      const result = await run(["mcp", "unexpected"], {}, "/dev");
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(`wux-review: not a git checkout: ${realpathSync("/dev")}\n`);
    } else {
      const message = `fatal: not a git repository (or any parent up to mount point ${realpathSync(process.cwd())})\n${boundary}`;
      const result = await withFailingGit(message, () => callCli(["mcp", "unexpected"], process.cwd(), {}));
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(`wux-review: not a git checkout: ${process.cwd()}\n`);
    }
  });

  for (const location of ["newline ancestor", "unrelated directory"] as const) {
    test(`the checkout guard validates a boundary diagnostic for ${location}`, async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "wuxr-boundary-")));
      try {
        const mount = join(root, "mount\npoint");
        const cwd = join(mount, "sub");
        mkdirSync(cwd, { recursive: true });
        const reported = location === "newline ancestor" ? mount : root + "-sibling";
        // Git setup.c, GIT_DIR_HIT_MOUNT_POINT: the path is printed literally.
        const message = `fatal: not a git repository (or any parent up to mount point ${reported})\n` +
          "Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).";
        const result = await withFailingGit(message, () => callCli(["mcp", "unexpected"], cwd, {}));
        expect(result.code).toBe(1);
        expect(result.stderr).toBe(location === "newline ancestor"
          ? `wux-review: not a git checkout: ${cwd}\n`
          : `wux-review: ${message}\n`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("the checkout guard reports a non-git directory with tracing enabled", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "wuxr-trace-")));
    try {
      const result = await run(["check"], { GIT_TRACE: "1", GIT_CEILING_DIRECTORIES: dirname(cwd) }, cwd);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(`wux-review: not a git checkout: ${cwd}\n`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("git discovery is locale-stable and starts no reviewer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wuxr-no-git-locale-"));
    const cwd = realpathSync(dir);
    const previousLcAll = process.env.LC_ALL;
    const previousLanguage = process.env.LANGUAGE;
    let reviewerCalls = 0;
    process.env.LC_ALL = "de_DE.UTF-8";
    process.env.LANGUAGE = "de";
    try {
      const result = await withLocaleSensitiveGit(() => callCli(["HEAD~1"], cwd, {
        runReviewers: async () => {
          reviewerCalls += 1;
          throw new Error("reviewers must not start outside a git checkout");
        },
      }));
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(`wux-review: not a git checkout: ${cwd}\n`);
      expect(reviewerCalls).toBe(0);
    } finally {
      if (previousLcAll === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = previousLcAll;
      if (previousLanguage === undefined) delete process.env.LANGUAGE;
      else process.env.LANGUAGE = previousLanguage;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bare repositories and .git directories retain Git's work-tree diagnostic", async () => {
    const repo = gitRepo();
    const bare = mkdtempSync(join(tmpdir(), "wuxr-bare-"));
    const initialized = fixtureGit(bare, "init", "--bare", "-q");
    expect(initialized.exitCode).toBe(0);
    let reviewerCalls = 0;
    try {
      for (const cwd of [bare, realpathSync(join(repo, ".git"))]) {
        const diagnostic = gitDiscoveryError(cwd);
        expect(diagnostic).toContain("must be run in a work tree");
        const result = await callCli(["HEAD~1"], cwd, {
          runReviewers: async () => {
            reviewerCalls++;
            throw new Error("reviewers must not start without a work tree");
          },
        });
        expect(result.code).toBe(1);
        expect(result.stderr).toBe(`wux-review: ${diagnostic}`);
      }
      expect(reviewerCalls).toBe(0);
    } finally {
      rmSync(bare, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("the checkout guard preserves dubious ownership for a path containing not a git repository", () => {
    const original = gitRepo();
    const repo = `${original} not a git repository`;
    renameSync(original, repo);
    try {
      expectGitDiscoveryError(repo, "detected dubious ownership", {
        GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "safe.directory",
        GIT_CONFIG_VALUE_0: "",
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("the checkout guard preserves dubious ownership for a multiline repository path", () => {
    const original = gitRepo();
    const repo = `${original}\nfatal: not a git repository (or any of the parent directories): .git\nend`;
    renameSync(original, repo);
    try {
      expectGitDiscoveryError(repo, "detected dubious ownership", {
        GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "safe.directory",
        GIT_CONFIG_VALUE_0: "",
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("the checkout guard preserves the missing linked-worktree diagnostic", () => {
    const repo = gitRepo();
    const worktree = mkdtempSync(join(tmpdir(), "wuxr-not a git repository-"));
    try {
      const added = fixtureGit(repo, "worktree", "add", "--detach", worktree);
      expect(added.exitCode).toBe(0);
      rmSync(join(repo, ".git", "worktrees"), { recursive: true });
      // Git versions differ in whether they name the gitfile or its target.
      expectGitDiscoveryError(worktree, "repository: ");
    } finally {
      rmSync(worktree, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("checkout-independent commands bypass failing git discovery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wuxr-no-git-"));
    const cwd = realpathSync(dir);
    const gitMessage = "fatal: detected dubious ownership in repository at '<path>'";
    try {
      await withFailingGit(gitMessage, async () => {
        const help = await callCli(["--help"], cwd, {});
        expect(help.code).toBe(0);
        expect(help.stdout).toContain("wux-review");

        const version = await callCli(["--version"], cwd, {});
        expect(version.code).toBe(0);

        const skills = await callCli(["skills", "show", "wux-review"], cwd, {});
        expect(skills.code).toBe(0);
        expect(skills.stdout).toContain("name: wux-review");

        let reconciled: string | undefined;
        const reconcile = await callCli(["reconcile", "recover-1", "--json"], cwd, {
          reconcileReview: async (reviewId) => {
            reconciled = reviewId;
            return {
              kind: "terminal-cleanup-completed",
              reviewId,
              state: "failed",
              diagnostic: "cleanup complete",
            };
          },
        });
        expect(reconcile.code).toBe(0);
        expect(reconciled).toBe("recover-1");

        let ended: string | undefined;
        const endSession = await callCli(["--session", "s", "--end-session"], cwd, {
          endSession: async (sessionId) => { ended = sessionId; },
        });
        expect(endSession.code).toBe(0);
        expect(ended).toBe("s");
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a non-git cwd fails before either reviewer starts, while help and version remain available", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wuxr-no-git-"));
    const cwd = realpathSync(dir);
    const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
    const previousGitDir = process.env.GIT_DIR;
    const previousGitWorkTree = process.env.GIT_WORK_TREE;
    let reviewerCalls = 0;
    process.env.GIT_CEILING_DIRECTORIES = dirname(cwd);
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
    try {
      const failed = await callCli(["HEAD~1"], cwd, {
        runReviewers: async () => {
          reviewerCalls++;
          throw new Error("reviewers must not start outside a git checkout");
        },
      });
      expect(failed.code).toBe(1);
      expect(failed.stderr).toBe(`wux-review: not a git checkout: ${cwd}\n`);
      expect(reviewerCalls).toBe(0);

      const help = await callCli(["--help"], cwd, {});
      expect(help.code).toBe(0);
      expect(help.stdout).toContain("wux-review");

      const version = await callCli(["--version"], cwd, {});
      expect(version.code).toBe(0);
      expect(version.stdout.trim()).toBe(process.env.WUX_REVIEW_VERSION || "0.0.0-dev");
    } finally {
      if (previousCeiling === undefined) {
        delete process.env.GIT_CEILING_DIRECTORIES;
      } else {
        process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
      }
      if (previousGitDir === undefined) {
        delete process.env.GIT_DIR;
      } else {
        process.env.GIT_DIR = previousGitDir;
      }
      if (previousGitWorkTree === undefined) {
        delete process.env.GIT_WORK_TREE;
      } else {
        process.env.GIT_WORK_TREE = previousGitWorkTree;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reconcile remains available from a non-git cwd", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wuxr-no-git-"));
    const cwd = realpathSync(dir);
    const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
    const previousGitDir = process.env.GIT_DIR;
    const previousGitWorkTree = process.env.GIT_WORK_TREE;
    let reached: string | undefined;
    process.env.GIT_CEILING_DIRECTORIES = dirname(cwd);
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
    try {
      const reconciled = await callCli(["reconcile", "recover-1", "--json"], cwd, {
        reconcileReview: async (reviewId) => {
          reached = reviewId;
          return {
            kind: "terminal-cleanup-completed",
            reviewId,
            state: "failed",
            diagnostic: "recovery reached its handler",
          };
        },
      });
      expect(reconciled.code).toBe(0);
      expect(reached).toBe("recover-1");
      expect(JSON.parse(reconciled.stdout)).toMatchObject({ diagnostic: "recovery reached its handler" });
    } finally {
      if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
      if (previousGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previousGitDir;
      if (previousGitWorkTree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = previousGitWorkTree;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a pure end-session remains available from a non-git cwd", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wuxr-no-git-"));
    const cwd = realpathSync(dir);
    const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
    const previousGitDir = process.env.GIT_DIR;
    const previousGitWorkTree = process.env.GIT_WORK_TREE;
    let ended: string | undefined;
    process.env.GIT_CEILING_DIRECTORIES = dirname(cwd);
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
    try {
      const endedSession = await callCli(["--session", "cleanup-1", "--end-session"], cwd, {
        endSession: async (sessionId) => {
          ended = sessionId;
        },
      });
      expect(endedSession.code).toBe(0);
      expect(ended).toBe("cleanup-1");
    } finally {
      if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
      if (previousGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previousGitDir;
      if (previousGitWorkTree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = previousGitWorkTree;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a review argument named --end-session does not bypass the checkout guard", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wuxr-no-git-"));
    const cwd = realpathSync(dir);
    const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
    const previousGitDir = process.env.GIT_DIR;
    const previousGitWorkTree = process.env.GIT_WORK_TREE;
    process.env.GIT_CEILING_DIRECTORIES = dirname(cwd);
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
    try {
      const result = await callCli(["HEAD~1", "--end-session"], cwd, {});
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(`wux-review: not a git checkout: ${cwd}\n`);
    } finally {
      if (previousCeiling === undefined) {
        delete process.env.GIT_CEILING_DIRECTORIES;
      } else {
        process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
      }
      if (previousGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previousGitDir;
      if (previousGitWorkTree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = previousGitWorkTree;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("skills show remains available from a non-git cwd", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wuxr-no-git-"));
    const cwd = realpathSync(dir);
    const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
    const previousGitDir = process.env.GIT_DIR;
    const previousGitWorkTree = process.env.GIT_WORK_TREE;
    process.env.GIT_CEILING_DIRECTORIES = dirname(cwd);
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
    try {
      const result = await callCli(["skills", "show", "wux-review"], cwd, {});
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("wux-review");
    } finally {
      if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
      if (previousGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previousGitDir;
      if (previousGitWorkTree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = previousGitWorkTree;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("check is rejected from a non-git cwd before its handler runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wuxr-no-git-"));
    const cwd = realpathSync(dir);
    const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
    const previousGitDir = process.env.GIT_DIR;
    const previousGitWorkTree = process.env.GIT_WORK_TREE;
    let checked = false;
    process.env.GIT_CEILING_DIRECTORIES = dirname(cwd);
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
    try {
      const result = await callCli(["check"], cwd, {
        runCheck: async () => {
          checked = true;
          return 0;
        },
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(`wux-review: not a git checkout: ${cwd}\n`);
      expect(checked).toBe(false);
    } finally {
      if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
      if (previousGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previousGitDir;
      if (previousGitWorkTree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = previousGitWorkTree;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a non-git cwd rejects an unrelated GIT_DIR and GIT_WORK_TREE before reviewers start", async () => {
    const repo = gitRepo();
    const ancestor = mkdtempSync(join(tmpdir(), "wuxr-no-git-ancestor-"));
    const dir = join(ancestor, "out");
    mkdirSync(dir);
    const cwd = realpathSync(dir);
    try {
      // An invalid MCP invocation exits before it can start the server or a
      // reviewer. Run it in a child so the guard receives the Git variables as
      // inherited environment, just as the production CLI does.
      const result = await run(["mcp", "unexpected"], {
        GIT_DIR: join(repo, ".git"),
        GIT_WORK_TREE: ancestor,
      }, cwd);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe("wux-review: unset GIT_DIR and run from inside the intended git checkout\n");
    } finally {
      rmSync(ancestor, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("the checkout guard rejects overrides pointing to a second checkout before check runs", async () => {
    const repo = gitRepo();
    const other = gitRepo();
    try {
      // If discovery and the later Git command disagree, stdout exposes which
      // checkout the check actually used. Either way the check must not run.
      for (const dir of [repo, other]) {
        writeFileSync(join(dir, ".wux-review.yml"), "check: git rev-parse --show-toplevel\n");
      }
      const gitDir = join(other, ".git");
      const cases: Record<string, string>[] = [
        { GIT_DIR: gitDir },
        { GIT_WORK_TREE: other },
        { GIT_DIR: gitDir, GIT_WORK_TREE: other },
        { GIT_DIR: "" },
        { GIT_WORK_TREE: "" },
      ];
      for (const overrides of cases) {
        const result = await run(["check"], overrides, repo);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain(Object.keys(overrides)[0]!);
        expect(result.stdout).toBe("");
      }
    } finally {
      rmSync(other, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("check refuses an incomplete checkout with a foreign GIT_COMMON_DIR", async () => {
    const incomplete = gitRepo();
    const other = gitRepo("other.txt");
    try {
      renameSync(join(incomplete, ".git", "objects"), join(incomplete, "objects-aside"));
      const tip = fixtureGit(other, "rev-parse", "HEAD");
      expect(tip.exitCode).toBe(0);
      const head = tip.stdout.toString().trim();
      writeFileSync(join(incomplete, ".wux-review.yml"), `check: git diff --name-only ${head}~1 ${head}\n`);
      const result = await run(["check"], { GIT_COMMON_DIR: join(other, ".git") }, incomplete);
      expect(result).toEqual({
        code: 1,
        stderr: "wux-review: unset GIT_COMMON_DIR and run from inside the intended git checkout\n",
        stdout: "",
      });
    } finally {
      rmSync(other, { recursive: true, force: true });
      rmSync(incomplete, { recursive: true, force: true });
    }
  });

  for (const key of ["GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) {
    test(`the checkout guard refuses ${key} in a healthy checkout`, async () => {
      const repo = gitRepo();
      try {
        const gitDir = join(repo, ".git");
        const value = key === "GIT_COMMON_DIR" ? gitDir : join(gitDir, "objects");
        const result = await run(["mcp", "unexpected"], { [key]: value }, repo);
        expect(result.code).toBe(1);
        expect(result.stderr).toBe(`wux-review: unset ${key} and run from inside the intended git checkout\n`);
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });
  }

  test("check and the review diff use the staged files in an alternate index", async () => {
    const repo = gitRepo();
    const previousCwd = process.cwd();
    const previousIndex = process.env.GIT_INDEX_FILE;
    try {
      process.chdir(repo);
      writeFileSync(join(repo, ".git/info/exclude"), "alternate.txt\n");
      writeFileSync(join(repo, "alternate.txt"), "staged only in the alternate index\n");
      writeFileSync(join(repo, ".wux-review.yml"), "check: git ls-files > .git/checked-files\n");
      const native = fixtureGit(repo, "ls-files");
      expect(native.exitCode).toBe(0);
      expect(native.stdout.toString()).toBe("a.txt\n");

      process.env.GIT_INDEX_FILE = join(repo, ".git/alt-index");
      expect(fixtureGit(repo, "read-tree", "HEAD").exitCode).toBe(0);
      expect(fixtureGit(repo, "add", "--force", "alternate.txt").exitCode).toBe(0);
      const check = await callCli(["check"], repo, {});
      expect(check.code).toBe(0);
      expect(readFileSync(join(repo, ".git/checked-files"), "utf8")).toBe("a.txt\nalternate.txt\n");

      const diff = await getDiff({ kind: "worktree" });
      expect(diff.files).toContain("alternate.txt");
      expect(diff.diff).toContain("+staged only in the alternate index");
    } finally {
      if (previousIndex === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = previousIndex;
      process.chdir(previousCwd);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("the checkout guard accepts a linked worktree", async () => {
    const repo = gitRepo();
    const worktree = mkdtempSync(join(tmpdir(), "wuxr-worktree-"));
    rmSync(worktree, { recursive: true, force: true });
    try {
      const added = fixtureGit(repo, "worktree", "add", "--detach", worktree, "HEAD");
      expect(added.exitCode).toBe(0);

      const result = await callCli(["HEAD~1", "--direct", "--json"], worktree, {
        runReviewers: fakeReviewers([], []),
      });
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout).verdict).toBe("approve");
    } finally {
      fixtureGit(repo, "worktree", "remove", "--force", worktree);
      rmSync(worktree, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("the checkout guard preserves leading and trailing whitespace in repo paths", async () => {
    for (const suffix of [" leading", "trailing "]) {
      const original = gitRepo();
      const repo = `${original}${suffix}`;
      renameSync(original, repo);
      mkdirSync(join(repo, "sub"));
      try {
        for (const cwd of [repo, join(repo, "sub")]) {
          const result = await callCli(["HEAD~1", "--direct", "--json"], cwd, { runReviewers: fakeReviewers([], []) });
          expect(result.code).toBe(0);
        }
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    }
  });

  test.skipIf(!supportsCarriageReturnPaths)(
    "the checkout guard preserves a trailing carriage return (skipped when the filesystem refuses carriage-return names)",
    async () => {
      const original = gitRepo();
      const repo = `${original}\r`;
      renameSync(original, repo);
      try {
        const result = await callCli(["HEAD~1", "--direct", "--json"], repo, {
          runReviewers: fakeReviewers([], []),
        });
        expect(result.code).toBe(0);
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    },
  );

  test("a clean review prints the approve envelope and exits 0 (--json)", async () => {
    const dir = gitRepo();
    try {
      const { code, stdout } = await callCli(["HEAD~1", "--json"], dir, { runReviewers: fakeReviewers([], []) });
      expect(code).toBe(0);
      const env = JSON.parse(stdout);
      expect(env.verdict).toBe("approve");
      expect(env.must_fix).toEqual([]);
      expect(env.reviewers).toEqual({ claude: "approve", codex: "approve" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a must-fix from either reviewer blocks and exits 2", async () => {
    const dir = gitRepo();
    try {
      const { code, stdout } = await callCli(["HEAD~1", "--json"], dir, {
        runReviewers: fakeReviewers([], [finding({ file: "a.txt", finding: "off by one" })]),
      });
      expect(code).toBe(2);
      const env = JSON.parse(stdout);
      expect(env.verdict).toBe("block");
      expect(env.must_fix).toHaveLength(1);
      expect(env.must_fix[0].raised_by).toEqual(["codex"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--no-json renders the human verdict", async () => {
    const dir = gitRepo();
    try {
      const { code, stdout } = await callCli(["HEAD~1", "--no-json"], dir, { runReviewers: fakeReviewers([], []) });
      expect(code).toBe(0);
      expect(stdout).toContain("APPROVE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CLI selects observable execution by default and --direct selects the rollback", async () => {
    const dir = gitRepo();
    try {
      const observable: Capture = { lenses: [] };
      await callCli(["HEAD~1", "--json"], dir, {
        runReviewers: fakeReviewers([], [], observable),
      });
      expect(observable.direct).toBe(false);

      const direct: Capture = { lenses: [] };
      await callCli(["HEAD~1", "--direct", "--json"], dir, {
        runReviewers: fakeReviewers([], [], direct),
      });
      expect(direct.direct).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("config lenses + reviewer model pinning reach the reviewers", async () => {
    const dir = gitRepo();
    try {
      writeFileSync(
        join(dir, ".wux-review.yml"),
        "lenses:\n  - security\n  - clarity\nreviewers:\n  claude:\n    model: claude-x\n  codex:\n    model: gpt-x\n",
      );
      const cap: Capture = { lenses: [] };
      await callCli(["HEAD~1", "--json"], dir, { runReviewers: fakeReviewers([], [], cap) });
      expect(cap.lenses).toEqual(["security", "clarity"]);
      expect(cap.models).toEqual({ claude: "claude-x", codex: "gpt-x" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--lenses overrides config, and the config is found from a subdirectory", async () => {
    const dir = gitRepo();
    try {
      writeFileSync(join(dir, ".wux-review.yml"), "lenses:\n  - security\n");
      mkdirSync(join(dir, "sub"));
      const fromRoot: Capture = { lenses: [] };
      await callCli(["HEAD~1", "--json"], join(dir, "sub"), { runReviewers: fakeReviewers([], [], fromRoot) });
      expect(fromRoot.lenses).toEqual(["security"]); // repo-root config found from sub/

      const overridden: Capture = { lenses: [] };
      await callCli(["HEAD~1", "--lenses", "correctness", "--json"], dir, {
        runReviewers: fakeReviewers([], [], overridden),
      });
      expect(overridden.lenses).toEqual(["correctness"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--post-to-pr posts the verdict after rendering, additively (exit still reflects the verdict)", async () => {
    const dir = gitRepo();
    let posted: { pr: number; verdict: string } | undefined;
    try {
      const { code, stdout, stderr } = await callCli(["HEAD~1", "--json", "--post-to-pr", "42"], dir, {
        runReviewers: fakeReviewers([], [finding({ file: "a.txt" })]), // a must-fix -> block
        postToPr: async (pr, env) => {
          posted = { pr, verdict: env.verdict };
          return [
            { reviewer: "claude", url: "https://github.com/o/r/pull/42#c1", round: env.round ?? 1 },
            { reviewer: "codex", url: "https://github.com/o/r/pull/42#c2", round: env.round ?? 1 },
          ];
        },
      });
      expect(code).toBe(2); // verdict unchanged by posting
      expect(JSON.parse(stdout).verdict).toBe("block");
      expect(posted).toEqual({ pr: 42, verdict: "block" });
      // The posted-verdict signal (round + both comment URLs) lands on stderr so it
      // never corrupts the --json verdict on stdout (#100).
      expect(stderr).toContain("verdict posted (round 1)");
      expect(stderr).toContain("claude https://github.com/o/r/pull/42#c1");
      expect(stderr).toContain("codex https://github.com/o/r/pull/42#c2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("PR JSON and the posted-verdict stderr signal carry the reviewed head", async () => {
    const dir = gitRepo();
    const head = "abcdef0123456789abcdef0123456789abcdef01";
    let target: unknown;
    try {
      const deps: CliDeps = {
        runReviewers: fakeReviewers([], []),
        getDiff: async (received) => {
          target = received;
          return { diff: "diff\n", files: ["x.ts"], head };
        },
        postToPr: async (_pr, env) => [
          { reviewer: "claude" as const, url: "https://github.com/o/r/pull/42#c1", round: env.round ?? 1 },
          { reviewer: "codex" as const, url: "https://github.com/o/r/pull/42#c2", round: env.round ?? 1 },
        ],
      };
      const { code, stdout, stderr } = await callCli(
        ["--pr", "42", "--expect-head", head.toUpperCase(), "--json", "--post-to-pr", "42", "--direct"],
        dir,
        deps,
      );
      expect(code).toBe(0);
      expect(target).toEqual({ kind: "pr", pr: 42, expectedHead: head, headWaitMs: undefined });
      expect(JSON.parse(stdout).head).toBe(head);
      expect(stderr).toContain("verdict posted (round 1, head abcdef012345)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a failed PR head metadata probe exits 1 before diff or reviewer launch", async () => {
    const dir = gitRepo();
    let diffCalls = 0;
    let reviewerCalls = 0;
    const reviewers = fakeReviewers([], []);
    try {
      const result = await callCli(["--pr", "42", "--direct", "--json"], dir, {
        loadConfig: async () => ({}),
        run: async (cmd) => {
          expect(cmd).toEqual(["gh", "pr", "view", "42", "--json", "isCrossRepository,headRefName,url"]);
          return { code: 1, stdout: "", stderr: "gh: metadata service unavailable\n" };
        },
        getDiff: async () => {
          diffCalls += 1;
          return { diff: "diff\n", files: ["x.ts"], head: "a".repeat(40) };
        },
        runReviewers: async (...args) => {
          reviewerCalls += 1;
          return reviewers(...args);
        },
      });
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(
        "wux-review: PR #42: could not read PR head metadata: gh: metadata service unavailable\n",
      );
      expect(result.stderr).not.toContain("no expected head supplied");
      expect(diffCalls).toBe(0);
      expect(reviewerCalls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("malformed PR head metadata exits 1 before diff or reviewer launch", async () => {
    const dir = gitRepo();
    const cases = [
      { stdout: "not json", detail: "invalid JSON from gh pr view" },
      { stdout: "null", detail: "invalid response from gh pr view" },
      { stdout: "[]", detail: "invalid response from gh pr view" },
      { stdout: JSON.stringify("metadata"), detail: "invalid response from gh pr view" },
      { stdout: JSON.stringify({ isCrossRepository: false }), detail: "invalid response from gh pr view" },
      { stdout: JSON.stringify({ headRefName: "feature" }), detail: "invalid response from gh pr view" },
      { stdout: JSON.stringify({ isCrossRepository: false, headRefName: "" }), detail: "invalid response from gh pr view" },
      { stdout: JSON.stringify({ isCrossRepository: false, headRefName: "  " }), detail: "invalid response from gh pr view" },
    ];
    let diffCalls = 0;
    let reviewerCalls = 0;
    const reviewers = fakeReviewers([], []);
    try {
      for (const { stdout, detail } of cases) {
        const result = await callCli(["--pr", "42", "--direct", "--json"], dir, {
          loadConfig: async () => ({}),
          run: async (cmd) => {
            expect(cmd).toEqual(["gh", "pr", "view", "42", "--json", "isCrossRepository,headRefName,url"]);
            return { code: 0, stdout, stderr: "" };
          },
          getDiff: async () => {
            diffCalls += 1;
            return { diff: "diff\n", files: ["x.ts"], head: "a".repeat(40) };
          },
          runReviewers: async (...args) => {
            reviewerCalls += 1;
            return reviewers(...args);
          },
        });
        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe(`wux-review: PR #42: could not read PR head metadata: ${detail}\n`);
        expect(result.stderr).not.toContain("no expected head supplied");
      }
      expect(diffCalls).toBe(0);
      expect(reviewerCalls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a failed local branch lookup exits 1 before diff or reviewer launch", async () => {
    const dir = gitRepo();
    const cases = [
      { stderr: "fatal: branch lookup failed\n", detail: "fatal: branch lookup failed" },
      { stderr: "", detail: "git rev-parse --symbolic-full-name HEAD exited with status 128" },
    ];
    let diffCalls = 0;
    let reviewerCalls = 0;
    const reviewers = fakeReviewers([], []);
    try {
      for (const { stderr, detail } of cases) {
        const result = await callCli(["--pr", "42", "--direct", "--json"], dir, {
          loadConfig: async () => ({}),
          run: async (cmd) => {
            const key = cmd.join(" ");
            if (cmd[1] === "check-ref-format") return execRun(cmd);
            if (key === "gh pr view 42 --json isCrossRepository,headRefName,url") {
              return { code: 0, stdout: JSON.stringify({ isCrossRepository: false, headRefName: "feature", url: "https://github.com/example/checkout/pull/42" }), stderr: "" };
            }
            if (key === "git rev-parse --symbolic-full-name HEAD") {
              return { code: 128, stdout: "", stderr };
            }
            throw new Error(`unexpected command: ${key}`);
          },
          getDiff: async () => {
            diffCalls += 1;
            return { diff: "diff\n", files: ["x.ts"], head: "a".repeat(40) };
          },
          runReviewers: async (...args) => {
            reviewerCalls += 1;
            return reviewers(...args);
          },
        });
        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe(`wux-review: PR #42: could not read local branch: ${detail}\n`);
        expect(result.stderr).not.toContain("no expected head supplied");
      }
      expect(diffCalls).toBe(0);
      expect(reviewerCalls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an empty successful local branch lookup exits 1 before diff or reviewer launch", async () => {
    const dir = gitRepo();
    let diffCalls = 0;
    let reviewerCalls = 0;
    const reviewers = fakeReviewers([], []);
    try {
      for (const stdout of ["", "\n"]) {
        const result = await callCli(["--pr", "42", "--direct", "--json"], dir, {
          loadConfig: async () => ({}),
          run: async (cmd) => {
            const key = cmd.join(" ");
            if (cmd[1] === "check-ref-format") return execRun(cmd);
            if (key === "gh pr view 42 --json isCrossRepository,headRefName,url") {
              return { code: 0, stdout: JSON.stringify({ isCrossRepository: false, headRefName: "feature", url: "https://github.com/example/checkout/pull/42" }), stderr: "" };
            }
            if (
              key === "git rev-parse --abbrev-ref HEAD"
              || key === "git rev-parse --symbolic-full-name HEAD"
            ) {
              return { code: 0, stdout, stderr: "" };
            }
            throw new Error(`unexpected command: ${key}`);
          },
          getDiff: async () => {
            diffCalls += 1;
            return { diff: "diff\n", files: ["x.ts"], head: "a".repeat(40) };
          },
          runReviewers: async (...args) => {
            reviewerCalls += 1;
            return reviewers(...args);
          },
        });
        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe("wux-review: PR #42: could not read local branch: empty output\n");
        expect(result.stderr).not.toContain("no expected head supplied");
      }
      expect(diffCalls).toBe(0);
      expect(reviewerCalls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a branch stays pinned when a same-named tag makes the abbreviated ref ambiguous", async () => {
    const dir = gitRepo();
    const head = "a".repeat(40);
    let capturedTarget: unknown;
    try {
      const result = await callCli(["--pr", "42", "--direct", "--json"], dir, {
        loadConfig: async () => ({}),
        run: async (cmd) => {
          const key = cmd.join(" ");
          if (cmd[1] === "for-each-ref") return { code: 0, stdout: "origin\n", stderr: "" };
          if (cmd.includes("get-url")) return { code: 0, stdout: "git@github.com:example/checkout.git\n", stderr: "" };
          if (cmd[1] === "check-ref-format") return execRun(cmd);
          if (key === "gh pr view 42 --json isCrossRepository,headRefName,url") {
            return { code: 0, stdout: JSON.stringify({ isCrossRepository: false, headRefName: "release", url: "https://github.com/example/checkout/pull/42" }), stderr: "" };
          }
          if (key === "git rev-parse --abbrev-ref HEAD") {
            return { code: 0, stdout: "heads/release\n", stderr: "" };
          }
          if (key === "git rev-parse --symbolic-full-name HEAD") {
            return { code: 0, stdout: "refs/heads/release\n", stderr: "" };
          }
          if (key === "git show-ref --verify --hash refs/heads/release") return { code: 0, stdout: `${head}\n`, stderr: "" };
          throw new Error(`unexpected command: ${key}`);
        },
        getDiff: async (target) => {
          capturedTarget = target;
          return { diff: "diff\n", files: ["x.ts"], head };
        },
        runReviewers: fakeReviewers([], []),
      });
      expect(result.code).toBe(0);
      expect(result.stderr).not.toContain("no expected head supplied");
      expect(capturedTarget).toEqual({ kind: "pr", pr: 42, expectedHead: head, expectedFromLocalHead: true, headWaitMs: undefined });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a matching-branch local HEAD lookup failure exits 1 before review", async () => {
    const dir = gitRepo();
    let diffCalls = 0;
    let reviewerCalls = 0;
    const reviewers = fakeReviewers([], []);
    try {
      const result = await callCli(["--pr", "42", "--direct", "--json"], dir, {
        loadConfig: async () => ({}),
        run: async (cmd) => {
          const key = cmd.join(" ");
          if (cmd[1] === "check-ref-format") return execRun(cmd);
          if (key === "gh pr view 42 --json isCrossRepository,headRefName,url") {
            return { code: 0, stdout: JSON.stringify({ isCrossRepository: false, headRefName: "feature", url: "https://github.com/example/checkout/pull/42" }), stderr: "" };
          }
          if (key === "git rev-parse --symbolic-full-name HEAD") {
            return { code: 0, stdout: "refs/heads/feature\n", stderr: "" };
          }
          if (key === "git show-ref --verify --hash refs/heads/feature") {
            return { code: 128, stdout: "", stderr: "fatal: could not resolve HEAD\n" };
          }
          throw new Error(`unexpected command: ${key}`);
        },
        getDiff: async () => {
          diffCalls += 1;
          return { diff: "diff\n", files: ["x.ts"], head: "a".repeat(40) };
        },
        runReviewers: async (...args) => {
          reviewerCalls += 1;
          return reviewers(...args);
        },
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(
        "wux-review: PR #42: could not read local HEAD: fatal: could not resolve HEAD\n",
      );
      expect(result.stderr).not.toContain("no expected head supplied");
      expect(diffCalls).toBe(0);
      expect(reviewerCalls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("invalid matching-branch local HEAD output exits 1 before review", async () => {
    const dir = gitRepo();
    const cases = [
      { output: "not-a-sha\n", rendered: "not-a-sha" },
      { output: "1330e01\n", rendered: "1330e01" },
      { output: "", rendered: "<empty>" },
    ];
    let diffCalls = 0;
    let reviewerCalls = 0;
    const reviewers = fakeReviewers([], []);
    try {
      for (const { output, rendered } of cases) {
        const result = await callCli(["--pr", "42", "--direct", "--json"], dir, {
          loadConfig: async () => ({}),
          run: async (cmd) => {
            const key = cmd.join(" ");
            if (cmd[1] === "check-ref-format") return execRun(cmd);
            if (key === "gh pr view 42 --json isCrossRepository,headRefName,url") {
              return { code: 0, stdout: JSON.stringify({ isCrossRepository: false, headRefName: "feature", url: "https://github.com/example/checkout/pull/42" }), stderr: "" };
            }
            if (key === "git rev-parse --symbolic-full-name HEAD") {
              return { code: 0, stdout: "refs/heads/feature\n", stderr: "" };
            }
            if (key === "git show-ref --verify --hash refs/heads/feature") {
              return { code: 0, stdout: output, stderr: "" };
            }
            throw new Error(`unexpected command: ${key}`);
          },
          getDiff: async () => {
            diffCalls += 1;
            return { diff: "diff\n", files: ["x.ts"], head: "a".repeat(40) };
          },
          runReviewers: async (...args) => {
            reviewerCalls += 1;
            return reviewers(...args);
          },
        });
        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe(
          `wux-review: PR #42: local HEAD is not a full commit SHA: ${rendered}\n`,
        );
        expect(result.stderr).not.toContain("no expected head supplied");
      }
      expect(diffCalls).toBe(0);
      expect(reviewerCalls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a local pin requires a 40-hex observed SHA before reviewer launch", async () => {
    const dir = gitRepo();
    const heads = ["a".repeat(40), "b".repeat(64)];
    let reviewerCalls = 0;
    const reviewers = fakeReviewers([], []);
    try {
      for (const head of heads) {
        let capturedTarget: unknown;
        const result = await callCli(["--pr", "42", "--direct", "--json"], dir, {
          loadConfig: async () => ({}),
          run: async (cmd) => {
            const key = cmd.join(" ");
            if (cmd[1] === "for-each-ref") return { code: 0, stdout: "origin\n", stderr: "" };
            if (cmd.includes("get-url")) return { code: 0, stdout: "git@github.com:example/checkout.git\n", stderr: "" };
            if (cmd[1] === "check-ref-format") return execRun(cmd);
            if (key === "gh pr view 42 --json isCrossRepository,headRefName,url") {
              return { code: 0, stdout: JSON.stringify({ isCrossRepository: false, headRefName: "feature", url: "https://github.com/example/checkout/pull/42" }), stderr: "" };
            }
            if (key === "git rev-parse --symbolic-full-name HEAD") {
              return { code: 0, stdout: "refs/heads/feature\n", stderr: "" };
            }
            if (key === "git show-ref --verify --hash refs/heads/feature") {
              return { code: 0, stdout: `${head}\n`, stderr: "" };
            }
            throw new Error(`unexpected command: ${key}`);
          },
          getDiff: async (target) => {
            capturedTarget = target;
            return { diff: "diff\n", files: ["x.ts"], head };
          },
          runReviewers: async (...args) => {
            reviewerCalls += 1;
            return reviewers(...args);
          },
        });
        expect(result.code).toBe(head.length === 40 ? 0 : 1);
        if (head.length === 64) expect(result.stderr).toContain("head");
        expect(capturedTarget).toEqual({ kind: "pr", pr: 42, expectedHead: head, expectedFromLocalHead: true, headWaitMs: undefined });
      }
      expect(reviewerCalls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Real git in a temp repo; only `gh` is mocked. Each git call runs in the
  // repo (callCli chdirs there), so the pin is checked against real refs.
  function sameRepoPrRun(headRefName: string, afterGit?: (cmd: string[], stdout: string) => void): Run {
    return async (cmd, ...args) => {
      const key = cmd.join(" ");
      if (key === "gh pr view 42 --json isCrossRepository,headRefName,url" || key === "gh pr view 42 --json isCrossRepository,headRefName") {
        return { code: 0, stdout: JSON.stringify({ isCrossRepository: false, headRefName, url: "https://github.com/example/checkout/pull/42" }), stderr: "" };
      }
      if (cmd[0] !== "git" && !cmd.includes("get-url")) throw new Error(`unexpected command: ${key}`);
      const result = await execRun(cmd, ...args);
      afterGit?.(cmd, result.stdout);
      return result;
    };
  }

  function repoGit(dir: string, ...args: string[]): string {
    const p = Bun.spawnSync(["git", ...args], { cwd: dir });
    if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${p.stderr.toString()}`);
    return p.stdout.toString().replace(/\n$/, "");
  }

  function trackFixtureBranch(dir: string, branch: string): void {
    repoGit(dir, "remote", "add", "origin", "https://github.com/example/checkout.git");
    repoGit(dir, "config", `branch.${branch}.remote`, "origin");
    repoGit(dir, "config", `branch.${branch}.merge`, `refs/heads/${branch}`);
  }

  test.each([
    ["refs/heads/feature ", "main"],
    ["refs/heads/topic..next", "main"],
    ["refs/heads/main", "topic..next"],
  ])("invalid branch names fail before diff (local %j, PR %j)", async (local, prBranch) => {
    const dir = gitRepo();
    let diffCalls = 0;
    try {
      const run = sameRepoPrRun(prBranch);
      const result = await callCli(["--pr", "42", "--direct"], dir, {
        run: (cmd) => cmd.includes("--symbolic-full-name")
          ? Promise.resolve({ code: 0, stdout: local + "\n", stderr: "" })
          : run(cmd),
        getDiff: async () => { diffCalls++; return { diff: "diff\n", files: [] }; },
        runReviewers: fakeReviewers([], []),
      });
      expect(diffCalls).toBe(0);
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/could not read (local branch|PR head metadata)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each(["gh", "git"])("the head wait includes a slow %s discovery lookup", async (slow) => {
    const dir = gitRepo();
    let diffCalls = 0;
    let cancelled = false;
    try {
      writeFileSync(join(dir, ".wux-review.yml"), "pr_head_wait_ms: 200\n");
      const run = sameRepoPrRun("main");
      const start = performance.now();
      const result = await callCli(["--pr", "42", "--direct"], dir, {
        run: async (cmd, stdin, signal) => {
          if (slow === "gh" ? cmd[0] === "gh" : cmd.includes("--symbolic-full-name")) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 1100);
              signal?.addEventListener("abort", () => {
                cancelled = true;
                clearTimeout(timer);
                resolve();
              }, { once: true });
            });
          }
          return run(cmd, stdin, signal);
        },
        getDiff: async () => { diffCalls++; return { diff: "diff\n", files: [] }; },
        runReviewers: fakeReviewers([], []),
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("timed out");
      expect(cancelled).toBe(true);
      expect(performance.now() - start).toBeLessThan(450);
      expect(diffCalls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each(["probe", "sleep"])("interrupting a head %s ends acquisition before diff", async (phase) => {
    const dir = gitRepo();
    const originalPath = process.env.PATH;
    const expected = "a".repeat(40);
    const actual = "b".repeat(40);
    const log = join(dir, "gh.calls");
    try {
      writeFileSync(join(dir, "gh"), `#!/bin/sh
log="\${0%/*}/gh.calls"
echo "$*" >> "$log"
case "$2" in
  view)
    if [ "$(wc -l < "$log")" -eq 1 ]; then
      ${phase === "probe" ? "sleep 1" : ":"}
      echo '{"headRefOid":"${phase === "probe" ? expected : actual}"}'
    else
      echo '{"headRefOid":"${expected}"}'
    fi ;;
  diff) echo diff ;;
esac
`, { mode: 0o755 });
      process.env.PATH = dir + delimiter + originalPath;
      const controller = new AbortController();
      const review = runReview({ pr: 42, expectedHead: expected, signal: controller.signal }, {
        loadConfig: async () => ({ prHeadWaitMs: 2000 }),
        runReviewers: async () => { throw new Error("unexpected reviewer launch"); },
      });
      const outcome = review.catch((error: Error) => error);
      const deadline = performance.now() + 1000;
      while (!(await Bun.file(log).exists()) && performance.now() < deadline) await Bun.sleep(5);
      expect(await Bun.file(log).exists()).toBe(true);
      await Bun.sleep(30);
      const start = performance.now();
      controller.abort();
      const error = await outcome;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("interrupted");
      expect(performance.now() - start).toBeLessThan(150);
      expect(readFileSync(log, "utf8").trim()).toBe("pr view 42 --json headRefOid");
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each(["fork", "no upstream", "local URL"])("a %s checkout runs unpinned with one note", async (kind) => {
    const dir = gitRepo();
    const previous = process.env.GH_REPO;
    process.env.GH_REPO = "example/parent";
    const parent = "https://github.com/example/parent";
    try {
      // Populate both tracking refs locally. No gh or git command contacts a server.
      for (const [remote, slug] of [["origin", "fork"], ["upstream", "parent"]] as const) {
        const bare = join(dir, slug + ".git");
        repoGit(dir, "clone", "--quiet", "--bare", ".", bare);
        repoGit(dir, "remote", "add", remote, bare);
        repoGit(dir, "fetch", "--quiet", remote);
        if (kind !== "local URL") repoGit(dir, "remote", "set-url", remote, `https://github.com/example/${slug}.git`);
      }
      if (kind !== "no upstream") repoGit(dir, "branch", "--set-upstream-to", "origin/main");
      repoGit(dir, "config", "remote.upstream.gh-resolved", "base");
      let targetHead: string | undefined;
      let fetched = false;
      const result = await callCli(["--pr", "42", "--direct"], dir, {
        run: async (cmd, ...args) => {
          if (cmd[0] === "gh") return { code: 0, stderr: "", stdout: JSON.stringify({
            isCrossRepository: false, headRefName: "main", url: parent + "/pull/42",
          }) };
          if (cmd.includes("gh") && cmd[0] === "env") return { code: 0, stderr: "", stdout: parent + "\n" };
          return execRun(cmd, ...args);
        },
        getDiff: async (target) => {
          if (target.kind !== "pr") throw new Error("expected PR");
          fetched = true;
          targetHead = target.expectedHead;
          return { diff: "diff\n", files: [], head: "b".repeat(40) };
        },
        runReviewers: fakeReviewers([], []),
      });
      expect(result.code).toBe(0);
      expect(fetched).toBe(true);
      expect(targetHead).toBeUndefined();
      expect(result.stderr).toBe("wux-review: PR #42: no expected head supplied; reviewing GitHub's current head\n");
    } finally {
      if (previous === undefined) delete process.env.GH_REPO;
      else process.env.GH_REPO = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([true, false])("Git-valid C1 branch is compared exactly (matches %p)", async (matches) => {
    const dir = gitRepo();
    const local = "topic\u0085";
    try {
      repoGit(dir, "checkout", "-qb", local);
      trackFixtureBranch(dir, local);
      const sha = repoGit(dir, "rev-parse", "HEAD");
      const pins: (string | undefined)[] = [];
      const result = await callCli(["--pr", "42", "--direct"], dir, {
        run: sameRepoPrRun(matches ? local : "main"),
        getDiff: async (target) => {
          if (target.kind === "pr") pins.push(target.expectedHead);
          return { diff: "diff\n", files: [], head: sha };
        },
        runReviewers: fakeReviewers([], []),
      });
      expect(result.code).toBe(0);
      expect(pins).toEqual([matches ? sha : undefined]);
      expect(result.stderr).toBe(matches ? "" : "wux-review: PR #42: no expected head supplied; reviewing GitHub's current head\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each(["missing", "https://github.com/example/checkout.git"])("unresolvable tracking remote %j produces one unpinned note", async (remote) => {
    const dir = gitRepo();
    const run = sameRepoPrRun("main");
    try {
      let urlLookups = 0;
      const pins: (string | undefined)[] = [];
      const result = await callCli(["--pr", "42", "--direct"], dir, {
        // Model the value observed from Git before the remote disappears.
        // The URL lookup goes to real git in a repository without named remotes.
        run: (cmd, ...args) => {
          if (cmd[1] === "for-each-ref") return Promise.resolve({ code: 0, stdout: remote + "\n", stderr: "" });
          if (cmd.includes("get-url")) {
            urlLookups++;
            return execRun(cmd, ...args);
          }
          return run(cmd, ...args);
        },
        getDiff: async (target) => {
          if (target.kind === "pr") pins.push(target.expectedHead);
          return { diff: "diff\n", files: [], head: "a".repeat(40) };
        },
        runReviewers: fakeReviewers([], []),
      });
      expect(result.code).toBe(0);
      expect(pins).toEqual([undefined]);
      expect(urlLookups).toBe(remote === "missing" ? 1 : 0);
      expect(result.stderr).toBe("wux-review: PR #42: no expected head supplied; reviewing GitHub's current head\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a fatal tracking remote lookup preserves the git config diagnostic before review", async () => {
    const dir = gitRepo();
    const run = sameRepoPrRun("main");
    let diagnostic = "";
    let diffCalls = 0;
    let launches = 0;
    try {
      trackFixtureBranch(dir, "main");
      const result = await callCli(["--pr", "42", "--direct"], dir, {
        run: async (cmd, ...args) => {
          if (!cmd.includes("get-url")) return run(cmd, ...args);
          writeFileSync(join(dir, ".git/config"), "[invalid config\n");
          const lookup = await execRun(cmd, ...args);
          diagnostic = lookup.stderr.trim();
          return lookup;
        },
        getDiff: async () => { diffCalls++; return { diff: "diff\n", files: [], head: "a".repeat(40) }; },
        runReviewers: async (...args) => { launches++; return fakeReviewers([], [])(...args); },
      });
      expect(diagnostic).toContain("bad config line");
      expect(diffCalls).toBe(0);
      expect(launches).toBe(0);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(diagnostic);
      expect(result.stderr).not.toContain("no expected head");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a PR on an existing dash-prefixed branch pins its commit", async () => {
    const dir = gitRepo();
    try {
      const ref = "refs/heads/-topic";
      const sha = repoGit(dir, "rev-parse", "HEAD");
      repoGit(dir, "update-ref", ref, sha);
      repoGit(dir, "symbolic-ref", "HEAD", ref);
      trackFixtureBranch(dir, "-topic");
      let pin: string | undefined;
      const result = await callCli(["--pr", "42", "--direct"], dir, {
        run: sameRepoPrRun("-topic"),
        getDiff: async (target) => {
          if (target.kind === "pr") pin = target.expectedHead;
          return { diff: "diff\n", files: [], head: sha };
        },
        runReviewers: fakeReviewers([], []),
      });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(pin).toBe(sha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("implicit pin mismatch identifies local HEAD and a possibly behind branch", async () => {
    const dir = gitRepo();
    const observed = "b".repeat(40);
    try {
      trackFixtureBranch(dir, "main");
      const sha = repoGit(dir, "rev-parse", "HEAD");
      writeFileSync(join(dir, ".wux-review.yml"), "pr_head_wait_ms: 0\n");
      const run = sameRepoPrRun("main");
      const result = await callCli(["--pr", "42", "--direct"], dir, {
        run: (cmd, ...args) => cmd.at(-1) === "headRefOid"
          ? Promise.resolve({ code: 0, stdout: JSON.stringify({ headRefOid: observed }), stderr: "" })
          : run(cmd, ...args),
        runReviewers: async () => { throw new Error("unexpected reviewer launch"); },
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(observed);
      expect(result.stderr).toContain(sha);
      expect(result.stderr).toContain("local HEAD");
      expect(result.stderr).toMatch(/branch may be behind the PR/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CLI refuses a missing head from a pinned diff source before review", async () => {
    const dir = gitRepo();
    let launches = 0;
    try {
      const sha = "a".repeat(40);
      const result = await callCli(["--pr", "42", "--expect-head", sha, "--direct"], dir, {
        getDiff: async () => ({ diff: "diff\n", files: [] }),
        runReviewers: async (...args) => { launches++; return fakeReviewers([], [])(...args); },
      });
      expect(launches).toBe(0);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(sha);
      expect(result.stderr).toMatch(/missing head/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("head discovery uses the review cwd", async () => {
    const dir = gitRepo();
    try {
      trackFixtureBranch(dir, "main");
      const sha = repoGit(dir, "rev-parse", "HEAD");
      let pin: string | undefined;
      await runReview({ pr: 42, cwd: dir, direct: true }, {
        loadConfig: async () => ({}),
        run: (cmd, ...args) => cmd[0] === "gh"
          ? Promise.resolve({ code: 0, stderr: "", stdout: JSON.stringify({
              isCrossRepository: false, headRefName: "main", url: "https://github.com/example/checkout/pull/42",
            }) })
          : execRun(cmd, ...args),
        getDiff: async (target) => {
          if (target.kind === "pr") pin = target.expectedHead;
          return { diff: "diff\n", files: [], head: sha };
        },
        runReviewers: fakeReviewers([], []),
      });
      expect(pin).toBe(sha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the pin is the PR branch's own commit even if the checkout switches during the lookup", async () => {
    const dir = gitRepo();
    try {
      trackFixtureBranch(dir, "feature");
      repoGit(dir, "branch", "feature", "HEAD~1");
      repoGit(dir, "checkout", "-q", "feature");
      const featureHead = repoGit(dir, "rev-parse", "refs/heads/feature");
      const mainHead = repoGit(dir, "rev-parse", "refs/heads/main");
      expect(featureHead).not.toBe(mainHead);
      let switched = false;
      let capturedTarget: unknown;
      const result = await callCli(["--pr", "42", "--direct", "--json"], dir, {
        loadConfig: async () => ({}),
        // As soon as git reports HEAD on the PR branch, another process switches
        // the checkout to main before any later lookup runs.
        run: sameRepoPrRun("feature", (_cmd, stdout) => {
          if (!switched && stdout === "refs/heads/feature\n") {
            switched = true;
            repoGit(dir, "checkout", "-q", "main");
          }
        }),
        getDiff: async (target) => {
          capturedTarget = target;
          return { diff: "diff\n", files: ["x.ts"], head: featureHead };
        },
        runReviewers: fakeReviewers([], []),
      });
      expect(switched).toBe(true);
      expect(result.code).toBe(0);
      expect(capturedTarget).toEqual({ kind: "pr", pr: 42, expectedHead: featureHead, expectedFromLocalHead: true, headWaitMs: undefined });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([true, false])("GH_REPO pins a matching branch only in the resolved checkout repository (same=%p)", async (same) => {
    const dir = gitRepo();
    const previousRepo = process.env.GH_REPO;
    const checkout = "https://github.com/example/checkout";
    const selected = same ? checkout : "https://github.com/example/other";
    process.env.GH_REPO = same ? "example/checkout" : "example/other";
    try {
      trackFixtureBranch(dir, "main");
      const head = repoGit(dir, "rev-parse", "HEAD");
      let expectedHead: string | undefined;
      const result = await callCli(["--pr", "42", "--direct"], dir, {
        run: async (cmd) => {
          if (cmd[0] === "gh" && cmd[1] === "pr") {
            return { code: 0, stdout: JSON.stringify({
              isCrossRepository: false, headRefName: "main", url: `${selected}/pull/42`,
            }), stderr: "" };
          }
          if (cmd[0] !== "git" && !cmd.includes("get-url")) throw new Error(`unexpected command: ${cmd.join(" ")}`);
          return execRun(cmd);
        },
        getDiff: async (target) => {
          if (target.kind !== "pr") throw new Error("expected a PR");
          expectedHead = target.expectedHead;
          return { diff: "diff\n", files: ["x.ts"], head };
        },
        runReviewers: fakeReviewers([], []),
      });
      expect(result.code).toBe(0);
      expect(expectedHead).toBe(same ? head : undefined);
      expect(result.stderr).toBe(same ? "" : "wux-review: PR #42: no expected head supplied; reviewing GitHub's current head\n");
    } finally {
      if (previousRepo === undefined) delete process.env.GH_REPO;
      else process.env.GH_REPO = previousRepo;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a deleted PR branch requires an exact ref read even when a tag has its full name", async () => {
    const dir = gitRepo();
    try {
      repoGit(dir, "checkout", "-qb", "feature");
      const result = await callCli(["--pr", "42"], dir, {
        run: sameRepoPrRun("feature", (cmd, stdout) => {
          if (cmd.includes("--symbolic-full-name") && stdout === "refs/heads/feature\n") {
            repoGit(dir, "checkout", "-q", "main");
            repoGit(dir, "branch", "-D", "feature");
            repoGit(dir, "tag", "refs/heads/feature", "HEAD~1");
          }
        }),
        getDiff: async () => { throw new Error("diff requested for a deleted branch"); },
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("could not read local HEAD");
      expect(result.stdout).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each(["feature\u00a0", "\u00a0"])("the exact U+00A0 branch %j stays pinned", async (nbspBranch) => {
    const dir = gitRepo();
    try {
      trackFixtureBranch(dir, nbspBranch);
      repoGit(dir, "branch", "feature", "HEAD~1");
      repoGit(dir, "branch", nbspBranch, "HEAD");
      repoGit(dir, "checkout", "-q", nbspBranch);
      const nbspHead = repoGit(dir, "rev-parse", `refs/heads/${nbspBranch}`);
      expect(nbspHead).not.toBe(repoGit(dir, "rev-parse", "refs/heads/feature"));
      let capturedTarget: unknown;
      const result = await callCli(["--pr", "42", "--direct", "--json"], dir, {
        loadConfig: async () => ({}),
        run: sameRepoPrRun(nbspBranch),
        getDiff: async (target) => {
          capturedTarget = target;
          return { diff: "diff\n", files: ["x.ts"], head: nbspHead };
        },
        runReviewers: fakeReviewers([], []),
      });
      expect(result.code).toBe(0);
      expect(result.stderr).not.toContain("no expected head supplied");
      expect(capturedTarget).toEqual({ kind: "pr", pr: 42, expectedHead: nbspHead, expectedFromLocalHead: true, headWaitMs: undefined });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a checkout on a U+00A0-suffixed twin of the PR branch is another branch, so the PR stays unpinned", async () => {
    const dir = gitRepo();
    const nbspBranch = "feature\u00a0";
    try {
      repoGit(dir, "branch", "feature", "HEAD~1");
      repoGit(dir, "branch", nbspBranch, "HEAD");
      repoGit(dir, "checkout", "-q", nbspBranch);
      let capturedTarget: unknown;
      const result = await callCli(["--pr", "42", "--direct", "--json"], dir, {
        loadConfig: async () => ({}),
        run: sameRepoPrRun("feature"),
        getDiff: async (target) => {
          capturedTarget = target;
          return { diff: "diff\n", files: ["x.ts"], head: "a".repeat(40) };
        },
        runReviewers: fakeReviewers([], []),
      });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("wux-review: PR #42: no expected head supplied; reviewing GitHub's current head\n");
      expect(capturedTarget).toEqual({ kind: "pr", pr: 42, expectedHead: undefined, headWaitMs: undefined });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a detached HEAD leaves a same-repository PR unpinned with one note", async () => {
    const dir = gitRepo();
    try {
      repoGit(dir, "branch", "feature");
      repoGit(dir, "checkout", "-q", "--detach", "feature");
      let capturedTarget: unknown;
      const result = await callCli(["--pr", "42", "--direct", "--json"], dir, {
        loadConfig: async () => ({}),
        run: sameRepoPrRun("feature"),
        getDiff: async (target) => {
          capturedTarget = target;
          return { diff: "diff\n", files: ["x.ts"], head: "a".repeat(40) };
        },
        runReviewers: fakeReviewers([], []),
      });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("wux-review: PR #42: no expected head supplied; reviewing GitHub's current head\n");
      expect(capturedTarget).toEqual({ kind: "pr", pr: 42, expectedHead: undefined, headWaitMs: undefined });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("HEAD symbolically on a tag exits 1 before diff or reviewer launch", async () => {
    const dir = gitRepo();
    let diffCalls = 0;
    let reviewerCalls = 0;
    const reviewers = fakeReviewers([], []);
    try {
      repoGit(dir, "branch", "release");
      repoGit(dir, "tag", "release");
      repoGit(dir, "symbolic-ref", "HEAD", "refs/tags/release");
      expect(repoGit(dir, "rev-parse", "--symbolic-full-name", "HEAD")).toBe("refs/tags/release");
      const result = await callCli(["--pr", "42", "--direct", "--json"], dir, {
        loadConfig: async () => ({}),
        run: sameRepoPrRun("release"),
        getDiff: async () => {
          diffCalls += 1;
          return { diff: "diff\n", files: ["x.ts"], head: "a".repeat(40) };
        },
        runReviewers: async (...args) => {
          reviewerCalls += 1;
          return reviewers(...args);
        },
      });
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(
        "wux-review: PR #42: could not read local branch: unexpected output \"refs/tags/release\"\n",
      );
      expect(diffCalls).toBe(0);
      expect(reviewerCalls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each(["\r\n", "\n\n", "\x01\n", "\x7f\n"])("branch output with a malformed line ending %j fails before diff", async (ending) => {
    const dir = gitRepo();
    const run = sameRepoPrRun("feature");
    try {
      const result = await callCli(["--pr", "42"], dir, {
        run: (cmd) => cmd.includes("--symbolic-full-name")
          ? Promise.resolve({ code: 0, stdout: `refs/heads/feature${ending}`, stderr: "" })
          : run(cmd),
        getDiff: async () => { throw new Error("diff requested after malformed branch output"); },
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("could not read local branch: unexpected output");
      expect(result.stderr).not.toContain("no expected head");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("any branch lookup output other than refs/heads/<name> or HEAD exits 1 before review", async () => {
    const dir = gitRepo();
    const cases = [
      { stdout: "refs/tags/feature\n", shown: "refs/tags/feature" },
      { stdout: "refs/remotes/origin/feature\n", shown: "refs/remotes/origin/feature" },
      { stdout: "refs/notes/feature\n", shown: "refs/notes/feature" },
      { stdout: "heads/feature\n", shown: "heads/feature" },
      { stdout: "feature\n", shown: "feature" },
      { stdout: "refs/heads/\n", shown: "refs/heads/" },
      { stdout: "HEAD \n", shown: "HEAD " },
      { stdout: " \t\n", shown: " \t" },
    ];
    let diffCalls = 0;
    let reviewerCalls = 0;
    const reviewers = fakeReviewers([], []);
    try {
      for (const { stdout, shown } of cases) {
        const result = await callCli(["--pr", "42", "--direct", "--json"], dir, {
          loadConfig: async () => ({}),
          run: async (cmd) => {
            const key = cmd.join(" ");
            if (cmd[1] === "check-ref-format") return execRun(cmd);
            if (key === "gh pr view 42 --json isCrossRepository,headRefName,url") {
              return { code: 0, stdout: JSON.stringify({ isCrossRepository: false, headRefName: "feature", url: "https://github.com/example/checkout/pull/42" }), stderr: "" };
            }
            if (key === "git rev-parse --symbolic-full-name HEAD") {
              return { code: 0, stdout, stderr: "" };
            }
            throw new Error(`unexpected command: ${key}`);
          },
          getDiff: async () => {
            diffCalls += 1;
            return { diff: "diff\n", files: ["x.ts"], head: "a".repeat(40) };
          },
          runReviewers: async (...args) => {
            reviewerCalls += 1;
            return reviewers(...args);
          },
        });
        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe(
          `wux-review: PR #42: could not read local branch: unexpected output ${JSON.stringify(shown)}\n`,
        );
      }
      expect(diffCalls).toBe(0);
      expect(reviewerCalls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a void-returning injected postToPr is tolerated (no signal, no crash) — pre-#100 seam compat", async () => {
    const dir = gitRepo();
    let called = false;
    try {
      const { code, stderr } = await callCli(["HEAD~1", "--json", "--post-to-pr", "42"], dir, {
        runReviewers: fakeReviewers([], []), // approve -> exit 0
        // A stub returning Promise<void>, as a pre-#100 embedder would have written.
        postToPr: async () => {
          called = true;
        },
      });
      expect(called).toBe(true);
      expect(code).toBe(0); // verdict unaffected
      expect(stderr).not.toContain("verdict posted"); // no results → signal skipped, not a crash
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a --post-to-pr failure is a warning, not a change to the verdict's exit code", async () => {
    const dir = gitRepo();
    try {
      const { code, stderr } = await callCli(["HEAD~1", "--json", "--post-to-pr", "42"], dir, {
        runReviewers: fakeReviewers([], []), // approve -> exit 0
        postToPr: async () => {
          throw new Error("gh exploded");
        },
      });
      expect(code).toBe(0); // verdict's exit code preserved despite the post failure
      expect(stderr).toContain("--post-to-pr failed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--session enables session mode (persist) with that id; without it persist is off", async () => {
    const dir = gitRepo();
    try {
      const withSession: Capture = { lenses: [] };
      await callCli(["HEAD~1", "--json", "--session", "my-sess"], dir, { runReviewers: fakeReviewers([], [], withSession) });
      expect(withSession.sessionId).toBe("my-sess");
      expect(withSession.persist).toBe(true);

      const noSession: Capture = { lenses: [] };
      await callCli(["HEAD~1", "--json"], dir, { runReviewers: fakeReviewers([], [], noSession) });
      expect(noSession.persist).toBeFalsy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--end-session stops the sessions and exits without reviewing", async () => {
    const dir = gitRepo();
    let ended: string | undefined;
    let reviewed = false;
    try {
      const { code, stdout } = await callCli(["--session", "my-sess", "--end-session"], dir, {
        endSession: async (id) => {
          ended = id;
        },
        runReviewers: async () => {
          reviewed = true;
          throw new Error("should not review");
        },
      });
      expect(code).toBe(0);
      expect(ended).toBe("my-sess");
      expect(reviewed).toBe(false);
      expect(stdout).toContain("ended session my-sess");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--end-session --json emits its per-child cleanup report", async () => {
    const dir = gitRepo();
    try {
      const { code, stdout } = await callCli(["--session", "my-sess", "--end-session", "--json"], dir, {
        endSession: async () => ({
          sessionId: "my-sess",
          children: [{ name: "wuxr-my-sess-r1-xdeadbeef-claude", status: "stopped" as const }],
          removed: ["/rounds/my-sess.json"],
        }),
      });
      expect(code).toBe(0);
      expect(JSON.parse(stdout)).toEqual({
        sessionId: "my-sess",
        children: [{ name: "wuxr-my-sess-r1-xdeadbeef-claude", status: "stopped" }],
        removed: ["/rounds/my-sess.json"],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--end-session --json emits its cleanup report before a stop failure", async () => {
    const dir = gitRepo();
    const report = {
      sessionId: "my-sess",
      children: [{ name: "wuxr-my-sess-r1-xdeadbeef-claude", status: "failed: permission denied" as const }],
      removed: [],
    };
    try {
      const { code, stdout, stderr } = await callCli(["--session", "my-sess", "--end-session", "--json"], dir, {
        endSession: async () => {
          throw new EndSessionFailure("--end-session: cleanup failed", report);
        },
      });
      expect(code).toBe(1);
      expect(JSON.parse(stdout)).toEqual(report);
      expect(stderr).toContain("cleanup failed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--end-session without --session is a clean error", async () => {
    const dir = gitRepo();
    try {
      const { code, stderr } = await callCli(["--end-session"], dir, {});
      expect(code).toBe(1);
      expect(stderr).toContain("--end-session requires --session");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--end-session rejects being combined with review arguments", async () => {
    const dir = gitRepo();
    let ended = false;
    try {
      const { code, stderr } = await callCli(["HEAD~1", "--session", "s", "--end-session"], dir, {
        endSession: async () => {
          ended = true;
        },
      });
      expect(code).toBe(1);
      expect(stderr).toContain("cannot be combined with review arguments");
      expect(ended).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("nothing to review errors before reaching the reviewers (exit 1)", async () => {
    const dir = gitRepo();
    let called = false;
    try {
      const { code, stderr } = await callCli(["HEAD"], dir, {
        runReviewers: async () => {
          called = true;
          throw new Error("should not run");
        },
      });
      expect(code).toBe(1);
      expect(stderr).toContain("nothing to review");
      expect(called).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--refutations reads the worker's file and threads it into the per-leg ledger (#101)", async () => {
    const dir = gitRepo();
    try {
      const refPath = join(dir, "refutes.json");
      writeFileSync(
        refPath,
        JSON.stringify([{ reviewer: "codex", file: "a.ts", line: 1, lens: "security", finding: "wrong", evidence: "node -e ok; CI green" }]),
      );
      let seenLedger: { claude?: unknown[]; codex?: { evidence: string }[] } | undefined;
      await callCli(["HEAD~1", "--json", "--session", "sref", "--refutations", refPath], dir, {
        runReviewers: async (_diff, _lenses, options) => {
          const reviewerOptions = options ?? {};
          seenLedger = reviewerOptions.refutationLedger;
          if (reviewerOptions.direct !== true) {
            await reviewerOptions.prepareObservableRound?.({
              reviewId: reviewerOptions.sessionId ?? "sref",
              round: reviewerOptions.round ?? 1,
              executionId: "fakeexec",
              claudeChildName: "wuxr-sref-r1-xfakeexec-claude",
              codexChildName: "wuxr-sref-r1-xfakeexec-codex",
            });
          }
          return {
            sessionId: "sref",
            claude: { reviewer: "claude", findings: [], verdict: "approve" },
            codex: { reviewer: "codex", findings: [], verdict: "approve" },
          };
        },
      });
      expect(seenLedger?.codex?.[0]?.evidence).toBe("node -e ok; CI green");
      expect(seenLedger?.claude).toEqual([]); // refutation scoped to codex only
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a malformed --refutations file is a clean error before reviewing (#101)", async () => {
    const dir = gitRepo();
    let called = false;
    try {
      writeFileSync(join(dir, "bad.json"), "{not json");
      const { code, stderr } = await callCli(["HEAD~1", "--session", "s", "--refutations", join(dir, "bad.json")], dir, {
        runReviewers: async () => {
          called = true;
          throw new Error("should not run");
        },
      });
      expect(code).toBe(1);
      expect(stderr).toContain("could not parse JSON");
      expect(called).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a missing --refutations file is a clean error", async () => {
    const dir = gitRepo();
    try {
      const { code, stderr } = await callCli(["HEAD~1", "--session", "s", "--refutations", join(dir, "nope.json")], dir, {
        runReviewers: fakeReviewers([], []),
      });
      expect(code).toBe(1);
      expect(stderr).toContain("file not found");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--refutations without --session is a clean error (the ledger is session-scoped) (#101)", async () => {
    const dir = gitRepo();
    let called = false;
    try {
      writeFileSync(join(dir, "r.json"), "[]");
      const { code, stderr } = await callCli(["HEAD~1", "--refutations", join(dir, "r.json")], dir, {
        runReviewers: async () => {
          called = true;
          throw new Error("should not run");
        },
      });
      expect(code).toBe(1);
      expect(stderr).toContain("--refutations requires --session");
      expect(called).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Direct unit tests of the parser — cheaper than spawning and they cover the
// branches the process-level tests can't observe yet (no review output exists).
describe("parseReviewArgs", () => {
  test("parses a ref plus flags", () => {
    const o = parseReviewArgs([
      "main..HEAD",
      "--lenses",
      "correctness, security",
      "--no-json",
      "--session",
      "s1",
      "--post-to-pr",
      "42",
    ]);
    expect(o.ref).toBe("main..HEAD");
    expect(o.lenses).toEqual(["correctness", "security"]);
    expect(o.json).toBe(false);
    expect(o.session).toBe("s1");
    expect(o.postToPr).toBe(42);
  });

  test("--json forces JSON output", () => {
    expect(parseReviewArgs(["--json", "HEAD~1"]).json).toBe(true);
  });

  test("observable execution is default; --direct rolls back and --inspect remains an alias", () => {
    expect(parseReviewArgs([]).direct).toBe(false);
    expect(parseReviewArgs(["--inspect"]).direct).toBe(false);
    expect(parseReviewArgs(["--direct"]).direct).toBe(true);
    expect(() => parseReviewArgs(["--direct", "--inspect"])).toThrow("mutually exclusive");
    expect(() => parseReviewArgs(["--inspect", "--direct"])).toThrow("mutually exclusive");
  });

  test("--refutations captures the file path (#101)", () => {
    expect(parseReviewArgs(["--refutations", "refutes.json"]).refutations).toBe("refutes.json");
    expect(parseReviewArgs([]).refutations).toBeUndefined();
    expect(() => parseReviewArgs(["--refutations"])).toThrow("--refutations requires a value");
  });

  test("a bare invocation (no ref, no --pr) is valid — the working-tree mode", () => {
    const o = parseReviewArgs([]);
    expect(o.ref).toBeUndefined();
    expect(o.pr).toBeUndefined();
  });

  test("rejects an empty --lenses override", () => {
    expect(() => parseReviewArgs(["--lenses", ""])).toThrow("at least one lens");
    expect(() => parseReviewArgs(["--lenses", " , "])).toThrow("at least one lens");
  });

  test("--pr accepts a positive integer and rejects everything else", () => {
    expect(parseReviewArgs(["--pr", "7"]).pr).toBe(7);
    for (const bad of ["0", "-1", "abc", "0x10", "1e3", "+5", "3.5", " 5 "]) {
      expect(() => parseReviewArgs(["--pr", bad])).toThrow();
    }
  });

  test("--expect-head accepts a full object id and rejects invalid SHAs", () => {
    const sha1 = "a".repeat(40);
    const sha256 = "b".repeat(64);
    expect(parseReviewArgs(["--pr", "7", "--expect-head", sha1.toUpperCase()]).expectedHead).toBe(sha1);
    expect(parseReviewArgs(["--pr", "7", "--expect-head", sha256.toUpperCase()]).expectedHead).toBe(sha256);
    for (const bad of ["abc123", "g".repeat(40), "a".repeat(39), "a".repeat(41)]) {
      expect(() => parseReviewArgs(["--pr", "7", "--expect-head", bad])).toThrow("valid full commit SHA");
    }
  });

  test("treats -- as end of options (ref may then start with -)", () => {
    expect(parseReviewArgs(["--", "-weird-ref"]).ref).toBe("-weird-ref");
  });

  test("rejects unknown options and extra positionals", () => {
    expect(() => parseReviewArgs(["--bogus"])).toThrow("unknown option: --bogus");
    expect(() => parseReviewArgs(["a", "b"])).toThrow("unexpected extra argument");
  });

  test("rejects a ref combined with --pr (mutually exclusive targets)", () => {
    expect(() => parseReviewArgs(["HEAD~1", "--pr", "7"])).toThrow("not both");
    expect(() => parseReviewArgs(["--pr", "7", "HEAD~1"])).toThrow("not both");
  });

  test("rejects a flag missing its value", () => {
    expect(() => parseReviewArgs(["--session"])).toThrow("requires a value");
    expect(() => parseReviewArgs(["--pr", "--json"])).toThrow("requires a value");
  });
});

describe("check subcommand", () => {
  test("runs the resolved check commands and exits with their status", async () => {
    let received: string[] | undefined;
    const { code } = await callCli(["check"], process.cwd(), {
      loadConfig: async () => ({ check: ["pytest -q"] }),
      runCheck: async (cmds) => {
        received = cmds;
        return 7;
      },
    });
    expect(received).toEqual(["pytest -q"]);
    expect(code).toBe(7);
  });

  test("uses the Bun default when no check is configured", async () => {
    let received: string[] | undefined;
    const { code } = await callCli(["check"], process.cwd(), {
      loadConfig: async () => ({}),
      runCheck: async (cmds) => {
        received = cmds;
        return 0;
      },
    });
    expect(received).toEqual(["bun run typecheck && bun test"]);
    expect(code).toBe(0);
  });

  test("rejects extra arguments", async () => {
    const { code, stderr } = await callCli(["check", "oops"], process.cwd(), {});
    expect(code).toBe(1);
    expect(stderr).toContain("check takes no arguments");
  });
});
