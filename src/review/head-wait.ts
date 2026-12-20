import { setTimeout as sleep } from "node:timers/promises";
import { WuxReviewError } from "../runtime/errors";

export interface DiffClock {
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export const defaultClock: DiffClock = {
  now: () => performance.now(),
  sleep: (ms, signal) => sleep(ms, undefined, { signal }),
};

// A zero wait allows one head observation. Discovery and that observation
// together get at most one second, with no backoff or retry.
export class HeadWait {
  private readonly deadline: number;

  constructor(
    readonly waitMs: number,
    private readonly clock: DiffClock = defaultClock,
    private readonly interrupt?: AbortSignal,
  ) {
    this.deadline = clock.now() + (waitMs === 0 ? 1000 : waitMs);
  }

  remaining(): number {
    return this.deadline - this.clock.now();
  }

  async bounded<T>(operation: (signal: AbortSignal) => Promise<T>, timeout: () => Error): Promise<T> {
    const remaining = this.remaining();
    const interrupted = () => new WuxReviewError("review interrupted during PR head acquisition");
    if (this.interrupt?.aborted) throw interrupted();
    if (remaining <= 0) throw timeout();

    const controller = new AbortController();
    let rejectStop!: (error: Error) => void;
    const stopped = new Promise<never>((_, reject) => { rejectStop = reject; });
    const stop = (error: Error) => {
      rejectStop(error);
      controller.abort();
    };
    const abort = () => stop(interrupted());
    const timer = setTimeout(() => stop(timeout()), Math.ceil(remaining));
    this.interrupt?.addEventListener("abort", abort, { once: true });
    try {
      const value = await Promise.race([operation(controller.signal), stopped]);
      if (this.interrupt?.aborted) throw interrupted();
      if (this.remaining() <= 0) throw timeout();
      return value;
    } finally {
      clearTimeout(timer);
      this.interrupt?.removeEventListener("abort", abort);
    }
  }
}
