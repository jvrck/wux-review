import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const entry = new URL("../../src/index.ts", import.meta.url).pathname;
const sha = "a".repeat(40);

function alive(pid: number): boolean {
  const status = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim();
  return status !== "" && !status.startsWith("Z");
}

async function checkProbe(direct: boolean, signal?: "SIGINT" | "SIGTERM"): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pr-probe-"));
  let cli: ReturnType<typeof Bun.spawn> | undefined;
  let pids: number[] = [];
  try {
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: dir }).exitCode).toBe(0);
    writeFileSync(join(dir, ".wux-review.yml"), `pr_head_wait_ms: ${signal ? 5000 : 650}\n`);
    // At the deadline only the helper remains, still holding the probe's pipes.
    writeFileSync(join(dir, "gh"), `#!/bin/sh
[ "$*" = "pr view 42 --json headRefOid" ] || exit 3
sleep 5 &
echo "$$ $!" > pids.tmp
mv pids.tmp pids
${signal ? "wait" : "exit 0"}
`, { mode: 0o755 });
    cli = Bun.spawn([process.execPath, entry, "--pr", "42", "--expect-head", sha, ...(direct ? ["--direct"] : [])], {
      cwd: dir, env: { ...process.env, PATH: dir + ":" + process.env.PATH },
      detached: true, stdout: "ignore", stderr: "pipe",
    });
    const ready = join(dir, "pids");
    const readyBy = performance.now() + 2000;
    while (!existsSync(ready) && performance.now() < readyBy) await Bun.sleep(10);
    pids = readFileSync(ready, "utf8").trim().split(" ").map(Number);
    expect(pids).toHaveLength(2);
    expect(pids.every((pid) => Number.isSafeInteger(pid) && pid > 1)).toBe(true);
    expect(alive(pids[1]!)).toBe(true);
    if (signal) {
      // PID-only SIGINT and terminal-group SIGTERM exercise both delivery paths.
      process.kill(signal === "SIGTERM" ? -cli.pid : cli.pid, signal);
    }
    const code = await Promise.race([cli.exited, Bun.sleep(signal ? 800 : 1000).then(() => "still running")]);
    const goneBy = performance.now() + 250;
    while (pids.some(alive) && performance.now() < goneBy) await Bun.sleep(10);
    expect(pids.filter(alive)).toEqual([]);
    expect(code).not.toBe("still running");
    expect(code).not.toBe(0);
    if (!signal) {
      const stderr = await new Response(cli.stderr as ReadableStream).text();
      expect(stderr).toContain(`timed out checking for expected head ${sha}`);
    }
  } finally {
    for (const pid of pids) if (pid > 1 && alive(pid)) process.kill(pid, "SIGKILL");
    if (cli && cli.exitCode === null && cli.signalCode === null) cli.kill("SIGKILL");
    await cli?.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === "win32")("PR probe process groups", () => {
  for (const direct of [true, false]) {
    test.each(["SIGINT", "SIGTERM"] as const)(`CLI signal %s stops the probe and helper (direct=${direct})`, async (signal) => {
      await checkProbe(direct, signal);
    });
  }

  test("head deadline stops the helper holding an exited probe's pipes", async () => {
    await checkProbe(false);
  });
});
