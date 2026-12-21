// Thin wrapper around process spawning so the rest of the code depends on a
// small, mockable surface rather than Bun.spawn directly.
export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Run = (cmd: string[], stdin?: string, signal?: AbortSignal, cwd?: string, mode?: "head-probe") => Promise<RunResult>;

export const run: Run = async (cmd, stdin, signal, cwd, mode): Promise<RunResult> => {
  const ownGroup = mode === "head-probe" && signal !== undefined && process.platform !== "win32";
  const proc = Bun.spawn(cmd, {
    // Bun otherwise spawns with the startup environment, losing in-process Git overrides.
    env: { ...process.env },
    cwd,
    detached: ownGroup,
    signal,
    killSignal: signal ? "SIGKILL" : undefined,
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  // A helper can hold the pipes after the probe exits. Both CLI modes forward
  // SIGINT and SIGTERM to the bounded probe signal. It stops the private group
  // on interruption or when the shared head deadline expires.
  const stopGroup = () => {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // Group cleanup is best effort. Preserve the caller's timeout or interrupt.
    }
  };
  if (ownGroup) signal.addEventListener("abort", stopGroup, { once: true });
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  } finally {
    if (ownGroup) signal.removeEventListener("abort", stopGroup);
  }
};
