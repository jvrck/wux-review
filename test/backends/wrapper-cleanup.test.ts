import { afterEach, beforeEach, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildObservableWrapperScript } from "../../src/backends/observable";

let scratch: string;
let run: string;
let trash: string;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "wuxr-wrapper-"));
  const runs = join(scratch, "state", "wux-review", "runs");
  await mkdir(runs, { recursive: true, mode: 0o700 });
  run = join(runs, "r-kf12oi-ABC123");
  trash = join(runs, ".trash");
});
afterEach(() => rm(scratch, { recursive: true, force: true }));

async function runWrapper() {
  const argsPath = join(scratch, "args");
  const readyPath = join(scratch, "ready");
  const donePath = join(scratch, "done");
  const scriptPath = join(scratch, "wrapper");
  await Bun.write(argsPath, "/usr/bin/true\0");
  await Bun.write(readyPath, "ready");
  await Bun.write(scriptPath, buildObservableWrapperScript({
    argsPath, readyPath, donePath,
    stdoutPath: join(scratch, "stdout"),
    stderrPath: join(scratch, "stderr"),
    cleanupDir: run,
    cleanupTrashDir: trash,
  }));
  const process = Bun.spawn(["/bin/bash", "-x", scriptPath], { stderr: "pipe" });
  const trace = await new Response(process.stderr).text();
  expect(await process.exited).toBe(0);
  expect(await Bun.file(donePath).text()).toBe("0");
  return trace;
}

test("wrapper cleanup checks the original run identity before launch and again after the move", async () => {
  await mkdir(trash, { mode: 0o700 });
  await mkdir(run, { mode: 0o700 });
  const info = await lstat(run, { bigint: true });
  const tuple = [info.uid, info.dev, info.ino].join(":");
  const trace = await runWrapper();
  const start = trace.indexOf("+ /usr/bin/true");
  const move = trace.lastIndexOf("+ mv ");
  expect(start).toBeGreaterThan(0);
  expect(move).toBeGreaterThan(start);
  expect(trace.slice(0, start)).toContain(tuple);
  expect(trace.slice(move, trace.lastIndexOf("+ rm -rf"))).toContain(tuple);
  expect(await readdir(trash)).toEqual([]);
});

test("wrapper cleanup allocates a fresh quarantine directory for each run", async () => {
  await mkdir(trash, { mode: 0o700 });
  const slots = new Set<string>();
  for (let i = 0; i < 2; i++) {
    await mkdir(run, { mode: 0o700 });
    const trace = await runWrapper();
    const slot = trace.match(/^\+ rmdir -- (.+)$/m)?.[1];
    expect(slot).toBeDefined();
    slots.add(slot!);
    expect(await readdir(trash)).toEqual([]);
  }
  expect(slots.size).toBe(2);
});

test("wrapper cleanup preserves its run and warns when trash is unavailable", async () => {
  await mkdir(run, { mode: 0o700 });
  const marker = join(run, "marker");
  await Bun.write(marker, "keep");
  const trace = await runWrapper();
  expect(await Bun.file(marker).exists()).toBe(true);
  expect(trace).toMatch(/^wux-review: .*cleanup/m);
});
