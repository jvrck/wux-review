import { constants as fsConstants, type BigIntStats } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rename, rm, rmdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

const RUN_NAME = /^r-[0-9a-z]{1,11}-[A-Za-z0-9]{6}$/;
const LEGACY_HOME_NAME = /^wuxr-codex-home-[A-Za-z0-9]{6}$/;
const LEGACY_CWD_NAME = /^wuxr-reviewer-cwd-[A-Za-z0-9]{6}$/;
const RUN_JSON_LIMIT_BYTES = 4 * 1024;

export interface RunJson {
  v: 1;
  kind: "claude" | "codex";
  createdMs: number;
  deadlineMs: number;
  legMaxMs: number;
}

export interface CreateRunDirectoryOptions {
  stateDir?: string;
  kind: RunJson["kind"];
  createdMs: number;
  deadlineMs: number;
  legMaxMs: number;
}

export interface RunDirectory {
  path: string;
  cwd: string;
  home?: string;
  cleanup: () => Promise<void>;
}

export interface CleanupPathOptions {
  stateDir?: string;
  tempDir?: string;
  beforeRename?: (path: string) => void | Promise<void>;
}

function configuredStateDir(stateDir?: string): string {
  if (stateDir !== undefined) return resolve(stateDir);
  const xdg = process.env.XDG_STATE_HOME;
  return xdg !== undefined && xdg !== "" && isAbsolute(xdg)
    ? resolve(xdg)
    : join(homedir(), ".local", "state");
}

export function reviewStateRoot(options: CleanupPathOptions = {}): string {
  return join(configuredStateDir(options.stateDir), "wux-review");
}

export function runsRoot(options: CleanupPathOptions = {}): string {
  return join(reviewStateRoot(options), "runs");
}

export function legacyCodexHomeRoot(options: CleanupPathOptions = {}): string {
  return join(reviewStateRoot(options), "codex-homes");
}

export function runsTrashRoot(options: CleanupPathOptions = {}): string {
  return join(runsRoot(options), ".trash");
}

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

async function secureDirectory(path: string): Promise<void> {
  const metadata = await lstat(path);
  const uid = currentUid();
  if (
    !metadata.isDirectory()
    || metadata.isSymbolicLink()
    || (uid !== undefined && metadata.uid !== uid)
  ) {
    throw new Error("state root is not a real directory owned by the current user");
  }
  await chmod(path, 0o700);
  const checked = await lstat(path);
  if ((checked.mode & 0o077) !== 0) {
    throw new Error("state root is accessible by another user");
  }
}

export async function ensureRunsRoot(options: CleanupPathOptions = {}): Promise<string> {
  const stateRoot = reviewStateRoot(options);
  const root = runsRoot(options);
  const trash = runsTrashRoot(options);
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  await secureDirectory(stateRoot);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await secureDirectory(root);
  await mkdir(trash, { recursive: true, mode: 0o700 });
  await secureDirectory(trash);
  const foreign = (await readdir(root)).filter((name) => name !== ".trash" && !RUN_NAME.test(name));
  if (foreign.length > 0) {
    process.stderr.write(`wux-review: leaving ${foreign.length} unowned ${foreign.length === 1 ? "entry" : "entries"} in runs root\n`);
  }
  return root;
}

function isRunJson(value: unknown): value is RunJson {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.v === 1
    && (record.kind === "claude" || record.kind === "codex")
    && ["createdMs", "deadlineMs", "legMaxMs"].every((key) =>
      typeof record[key] === "number" && Number.isSafeInteger(record[key]) && record[key] >= 0,
    );
}

async function writeRunJson(path: string, value: RunJson): Promise<void> {
  const temporary = join(path, ".run.json.tmp");
  const handle = await open(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`, "utf8");
  } finally {
    await handle.close();
  }
  await rename(temporary, join(path, "run.json"));
}

export async function createRunDirectory(options: CreateRunDirectoryOptions): Promise<RunDirectory> {
  if (!Number.isSafeInteger(options.createdMs) || options.createdMs < 0) {
    throw new Error("run creation timestamp must be a nonnegative safe integer");
  }
  const cleanupOptions = { stateDir: configuredStateDir(options.stateDir) };
  const root = await ensureRunsRoot(cleanupOptions);
  const namePrefix = `r-${options.createdMs.toString(36)}-`;
  const path = await mkdtemp(join(root, namePrefix));
  if (!RUN_NAME.test(basename(path))) {
    throw new Error("created run directory has an unexpected name");
  }
  const identity = await lstat(path, { bigint: true });
  try {
    await chmod(path, 0o700);
    const cwd = join(path, "cwd");
    await mkdir(cwd, { mode: 0o700 });
    await chmod(cwd, 0o700);
    const home = options.kind === "codex" ? join(path, "home") : undefined;
    if (home !== undefined) {
      await mkdir(home, { mode: 0o700 });
      await chmod(home, 0o700);
    }
    await writeRunJson(path, {
      v: 1,
      kind: options.kind,
      createdMs: options.createdMs,
      deadlineMs: options.deadlineMs,
      legMaxMs: options.legMaxMs,
    });
    return {
      path,
      cwd,
      ...(home === undefined ? {} : { home }),
      cleanup: () => removeDirectory(path, cleanupOptions, identity),
    };
  } catch (error) {
    await removeDirectory(path, cleanupOptions, identity).catch((cause) => {
      process.stderr.write(`wux-review: cleanup failed for ${JSON.stringify(path)}: ${String(cause)}\n`);
    });
    throw error;
  }
}

// A child-writable cwd and home are never read here. The parent-owned record is
// opened without following links or blocking on special files, and its whole read
// is bounded before JSON is parsed.
export async function readRunJson(path: string): Promise<RunJson | undefined> {
  let handle;
  try {
    handle = await open(join(path, "run.json"), fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW);
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > RUN_JSON_LIMIT_BYTES) return undefined;
    const bytes = Buffer.alloc(RUN_JSON_LIMIT_BYTES + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.byteLength, 0);
    if (bytesRead > RUN_JSON_LIMIT_BYTES) return undefined;
    const parsed: unknown = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8"));
    if (!isRunJson(parsed)) return undefined;
    const name = RUN_NAME.exec(basename(path));
    const nameCreatedMs = name === null ? undefined : Number.parseInt(name[0].split("-")[1]!, 36);
    return nameCreatedMs !== undefined && parsed.deadlineMs < nameCreatedMs ? undefined : parsed;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function hasDirectChild(path: string, parent: string, predicate: (name: string) => boolean): boolean {
  return path === resolve(path) && dirname(path) === parent && predicate(basename(path));
}

export function validateCleanupDirectory(path: string, options: CleanupPathOptions = {}): boolean {
  if (!isAbsolute(path) || path === "/" || path !== resolve(path)) return false;
  const runRoot = runsRoot(options);
  if (hasDirectChild(path, runRoot, (name) => RUN_NAME.test(name))) return true;

  const homes = legacyCodexHomeRoot(options);
  if (hasDirectChild(path, homes, (name) => LEGACY_HOME_NAME.test(name))) {
    return true;
  }
  const home = dirname(path);
  if (
    hasDirectChild(path, home, (name) => LEGACY_CWD_NAME.test(name))
    && hasDirectChild(home, homes, (name) => LEGACY_HOME_NAME.test(name))
  ) {
    return true;
  }
  const temporaryRoot = resolve(options.tempDir ?? tmpdir());
  return hasDirectChild(
    path,
    temporaryRoot,
    (name) => LEGACY_CWD_NAME.test(name),
  );
}

export function cleanupTrashDirectory(path: string, options: CleanupPathOptions = {}): string | undefined {
  return validateCleanupDirectory(path, options) && dirname(path) !== resolve(options.tempDir ?? tmpdir())
    ? runsTrashRoot(options)
    : undefined;
}

// Validate each ancestor before using its child name. A missing parent is
// normal during reconciliation; a present but untrusted parent is an error.
async function ownedDirectoryExists(path: string): Promise<boolean> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info) return false;
  const uid = currentUid();
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid)) {
    throw new Error(`expected a real current-user owned directory at ${JSON.stringify(path)}`);
  }
  return true;
}

async function checkRetainedSlot(path: string, options: CleanupPathOptions): Promise<void> {
  const trash = runsTrashRoot(options);
  for (const parent of [reviewStateRoot(options), runsRoot(options), trash]) {
    if (!await ownedDirectoryExists(parent)) return;
  }
  const prefix = basename(path) + ".";
  const slot = (await readdir(trash)).find((name) =>
    name.startsWith(prefix) && /^[A-Za-z0-9]{6}$/.test(name.slice(prefix.length)));
  if (slot) throw new Error(`cleanup incomplete: retained slot ${JSON.stringify(join(trash, slot))}`);
}

export function removeOwnedDir(path: string, options: CleanupPathOptions = {}): Promise<void> {
  return removeDirectory(path, options);
}

async function removeDirectory(path: string, options: CleanupPathOptions, created?: BigIntStats): Promise<void> {
  if (!validateCleanupDirectory(path, options)) return;
  const temporary = dirname(path) === resolve(options.tempDir ?? tmpdir());
  const homes = legacyCodexHomeRoot(options);
  if (!temporary && path.startsWith(homes + "/")) {
    const parents = [reviewStateRoot(options), homes];
    if (dirname(path) !== homes) parents.push(dirname(path));
    for (const parent of parents) {
      if (!await ownedDirectoryExists(parent)) return checkRetainedSlot(path, options);
    }
  }
  let metadata;
  try {
    metadata = await lstat(path, { bigint: true });
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (!temporary) await checkRetainedSlot(path, options);
    return;
  }
  const uid = currentUid();
  if (!metadata.isDirectory() || (uid !== undefined && metadata.uid !== BigInt(uid))) {
    process.stderr.write(`wux-review: leaving unowned cleanup path ${JSON.stringify(path)}\n`);
    return;
  }
  if (temporary) {
    await rm(path, { recursive: true, force: true });
    return;
  }

  await ensureRunsRoot(options);
  const trash = runsTrashRoot(options);
  await checkRetainedSlot(path, options);
  const slot = await mkdtemp(join(trash, basename(path) + "."));
  const destination = join(slot, "run");
  try {
    await options.beforeRename?.(path);
    await rename(path, destination);
  } catch (error: unknown) {
    await rmdir(slot);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await checkRetainedSlot(path, options);
    return;
  }

  try {
    const moved = await lstat(destination, { bigint: true });
    const identity = created ?? metadata;
    if (!moved.isDirectory() || moved.uid !== identity.uid ||
        moved.dev !== identity.dev || moved.ino !== identity.ino ||
        moved.dev !== metadata.dev || moved.ino !== metadata.ino) {
      process.stderr.write(`wux-review: leaving replaced cleanup path ${JSON.stringify(destination)}\n`);
      return;
    }
    await rm(destination, { recursive: true, force: true });
    await rmdir(slot);
  } catch (error) {
    throw new Error(`cleanup failed at retained slot ${JSON.stringify(slot)}: ${String(error)}`, { cause: error });
  }
}
