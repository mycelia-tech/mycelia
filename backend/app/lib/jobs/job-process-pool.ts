// Some workers run long, externally-backed operations (for example Whisper
// batches). BullMQ's default 30s lock is too short for a busy Deno process or
// a brief Redis scheduling hiccup and can produce a false "could not renew
// lock" while the child process is still making progress.
export const WORKER_LOCK_DURATION_MS = 10 * 60 * 1000;

// A Redis restart can drop a reserved job while its local process waits.
// Renew with the worker's own token before starting any side effects.
export async function verifyWaitingJobLock(job: {
  token?: string;
  extendLock(token: string, duration: number): Promise<number>;
}): Promise<void> {
  if (
    !job.token || await job.extendLock(job.token, WORKER_LOCK_DURATION_MS) !== 1
  ) {
    throw new Error("Lost BullMQ lock while waiting for a job process slot");
  }
}

/** A zero limit preserves the per-queue-only behavior of existing deployments. */
export function jobProcessLimit(
  value: string | undefined,
  mode: string | undefined,
): number {
  if (value?.trim()) {
    const n = Number(value);
    if (Number.isSafeInteger(n) && (n === 0 || n >= 2)) return n;
    console.warn(
      "[workers] JOB_PROCESS_LIMIT must be zero or an integer >= 2. Using the mode default.",
    );
  }
  return mode === "dev" ? 4 : 0;
}

interface Entry {
  coordinator: boolean;
  controller: AbortController;
  ready: PromiseWithResolvers<void>;
  startedAt?: number;
}

/**
 * One FIFO shared by all BullMQ workers in this backend. BullMQ renews the
 * active job's lock while it waits. Per-queue concurrency still applies.
 */
export class JobProcessPool {
  private jobs = new Map<string, Entry>();
  private waiting: Entry[] = [];
  private running = 0;
  private coordinators = 0;

  constructor(readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 0 || limit === 1) {
      throw new RangeError(
        "A process pool needs at least two slots or zero for unlimited",
      );
    }
  }

  has(id: string): boolean {
    return this.jobs.has(id);
  }

  isWaiting(id: string): boolean {
    const entry = this.jobs.get(id);
    return entry !== undefined && entry.startedAt === undefined;
  }

  elapsedMs(id: string, queueStart: number, now = Date.now()): number {
    const job = this.jobs.get(id);
    if (!job) return now - queueStart;
    return job.startedAt === undefined ? 0 : now - job.startedAt;
  }

  cancel(id: string): boolean {
    const entry = this.jobs.get(id);
    if (!entry || entry.controller.signal.aborted) return false;
    const error = new Error("Job " + id + " was cancelled before completion");
    entry.controller.abort(error);
    if (entry.startedAt === undefined) {
      this.waiting.splice(this.waiting.indexOf(entry), 1);
      entry.ready.reject(error);
    }
    return true;
  }

  async run<T>(
    id: string,
    type: string,
    execute: (signal: AbortSignal, waited: boolean) => Promise<T>,
    onWait?: () => Promise<void>,
  ): Promise<T> {
    if (this.jobs.has(id)) {
      throw new Error("Job already running locally: " + id);
    }
    const entry: Entry = {
      coordinator: type === "mediaRecognitionBatch",
      controller: new AbortController(),
      ready: Promise.withResolvers<void>(),
    };
    this.jobs.set(id, entry);
    this.waiting.push(entry);
    this.drain();
    const waited = entry.startedAt === undefined;
    try {
      // Finish publishing the wait before the worker reports admission.
      // A failed status write must never remove a waiter from the FIFO.
      const notice = waited && onWait
        ? Promise.resolve().then(onWait).catch((error) => {
          console.warn("[workers] Failed to report process wait", error);
        })
        : undefined;
      await entry.ready.promise;
      if (notice) await notice;
      entry.controller.signal.throwIfAborted();
      return await execute(entry.controller.signal, waited);
    } finally {
      this.jobs.delete(id);
      if (entry.startedAt !== undefined) {
        this.running--;
        if (entry.coordinator) this.coordinators--;
      }
      this.drain();
    }
  }

  private drain() {
    while (!this.limit || this.running < this.limit) {
      // Recognition coordinators wait for jobs on other queues. Leave the
      // last slot available to those jobs even if a coordinator is first.
      const index = this.waiting.findIndex((entry) =>
        !entry.coordinator || !this.limit || this.coordinators < this.limit - 1
      );
      if (index === -1) return;
      const [entry] = this.waiting.splice(index, 1);
      this.running++;
      if (entry.coordinator) this.coordinators++;
      entry.startedAt = Date.now();
      entry.ready.resolve();
    }
  }
}

/** Keep the slot until the OS has reaped the process, including failed stdin. */
export async function withJobChild<T>(
  command: Deno.Command,
  signal: AbortSignal,
  run: (child: Deno.ChildProcess) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const child = command.spawn();
  const kill = () => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  };
  signal.addEventListener("abort", kill, { once: true });
  try {
    return await run(child);
  } finally {
    signal.removeEventListener("abort", kill);
    kill();
    await child.status;
  }
}
