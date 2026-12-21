import { afterEach, beforeEach, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm } from "node:fs/promises";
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

async function runWrapper(argv = ["/usr/bin/true"], cleanupTrashDir = trash) {
  const argsPath = join(scratch, "args");
  const readyPath = join(scratch, "ready");
  const donePath = join(scratch, "done");
  const scriptPath = join(scratch, "wrapper");
  await Bun.write(argsPath, argv.join("\0") + "\0");
  await Bun.write(readyPath, "ready");
  await Bun.write(scriptPath, buildObservableWrapperScript({
    argsPath, readyPath, donePath,
    stdoutPath: join(scratch, "stdout"),
    stderrPath: join(scratch, "stderr"),
    cleanupDir: run,
    cleanupTrashDir,
  }));
  const process = Bun.spawn(["/bin/bash", scriptPath], { stderr: "pipe" });
  const stderr = await new Response(process.stderr).text();
  expect(await process.exited).toBe(0);
  expect(await Bun.file(donePath).text()).toBe("0");
  return stderr;
}

test("wrapper pins the run directory without lending its descriptor to the reviewer", async () => {
  await mkdir(trash, { mode: 0o700 });
  await mkdir(run, { mode: 0o700 });
  const probe = process.platform === "darwin"
    ? 'lsof -a -p "$PPID" -d 9 "$1" >/dev/null'
    : '[ "/proc/$PPID/fd/9" -ef "$1" ]';
  await runWrapper(["/bin/bash", "-c", probe + ' && [ ! -e /dev/fd/9 ]', "_", run]);
});

test("already removed run exits quietly and leaves trash empty", async () => {
  await mkdir(trash, { mode: 0o700 });
  await mkdir(run, { mode: 0o700 });
  expect(await runWrapper(["/bin/rmdir", run])).toBe("");
  expect(await readdir(trash)).toEqual([]);
});

test("startup refuses a regular file as a run directory", async () => {
  await mkdir(trash, { mode: 0o700 });
  await Bun.write(run, "keep");
  expect(await runWrapper()).toContain("cleanup");
  expect(await Bun.file(run).text()).toBe("keep");
  expect(await readdir(trash)).toEqual([]);
});

// Linux CI normally provides a second device via tmpfs.
const tmpfs = process.platform === "linux" ? statSync("/dev/shm", { throwIfNoEntry: false }) : undefined;
test.skipIf(!tmpfs || tmpfs.dev === statSync(tmpdir()).dev)("wrapper declines a cross-device trash move", async () => {
  const otherTrash = await mkdtemp("/dev/shm/wuxr-trash-");
  try {
    await mkdir(run, { mode: 0o700 });
    await Bun.write(join(run, "result"), "done");
    expect(await runWrapper(undefined, otherTrash)).toContain("cleanup");
    expect(await Bun.file(join(run, "result")).text()).toBe("done");
  } finally {
    await rm(otherTrash, { recursive: true, force: true });
  }
});

test("normal cleanup removes its populated run and leaves trash empty", async () => {
  await mkdir(trash, { mode: 0o700 });
  await mkdir(run, { mode: 0o700 });
  await Bun.write(join(run, "result"), "done");

  expect(await runWrapper()).toBe("");
  await expect(lstat(run)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(trash)).toEqual([]);
});

test("cleanup preserves unrelated trash entries and their contents", async () => {
  const earlier = join(trash, "earlier");
  await mkdir(earlier, { recursive: true, mode: 0o700 });
  await Bun.write(join(earlier, "keep"), "earlier result");
  const original = await lstat(earlier, { bigint: true });
  await mkdir(run, { mode: 0o700 });

  expect(await runWrapper()).toBe("");
  await expect(lstat(run)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(trash)).toEqual(["earlier"]);
  const retained = await lstat(earlier, { bigint: true });
  expect([retained.dev, retained.ino]).toEqual([original.dev, original.ino]);
  expect(await Bun.file(join(earlier, "keep")).text()).toBe("earlier result");
});

// A read-only subdirectory keeps the quarantine slot observable after exit.
// Root can remove its contents despite the missing write permission.
test.skipIf(process.getuid?.() === 0)("incomplete removals allocate distinct quarantine directories", async () => {
  await mkdir(trash, { mode: 0o700 });
  const slots = [];
  for (let i = 0; i < 2; i++) {
    await mkdir(run, { mode: 0o700 });
    const output = join(run, "output");
    await mkdir(output, { mode: 0o700 });
    await Bun.write(join(output, "result"), "done");
    const directory = await open(output, "r");
    try {
      await directory.chmod(0o500);
      await runWrapper();
      await expect(lstat(run)).rejects.toMatchObject({ code: "ENOENT" });
      const entries = await readdir(trash);
      expect(entries).toHaveLength(1);
      const slot = entries[0]!;
      slots.push(slot);
      // Start the next invocation with empty trash and retain this run for teardown.
      await rename(join(trash, slot), join(scratch, `retained-${i}`));
    } finally {
      await directory.chmod(0o700);
      await directory.close();
    }
  }
  expect(slots[1]).not.toBe(slots[0]);
});

test.each(["still missing", "created later"])("cleanup retains the run when trash was absent at startup: %s", async (state) => {
  await mkdir(run, { mode: 0o700 });
  const marker = join(run, "keep");
  await Bun.write(marker, "keep");
  const stderr = await runWrapper(state === "created later" ? ["/bin/mkdir", "-m", "700", trash] : undefined);

  expect(await Bun.file(marker).text()).toBe("keep");
  expect(stderr).toMatch(/^wux-review: .*cleanup/m);
  if (state === "created later") expect(await readdir(trash)).toEqual([]);
});
