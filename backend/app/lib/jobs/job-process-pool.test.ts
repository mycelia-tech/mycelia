import { expect } from "@std/expect";
import {
  jobProcessLimit,
  JobProcessPool,
  verifyWaitingJobLock,
  withJobChild,
} from "./job-process-pool.ts";

Deno.test("job process cap is local by default and configurable in both modes", () => {
  expect(jobProcessLimit(undefined, "dev")).toBe(4);
  expect(jobProcessLimit("", "prod")).toBe(0);
  expect(jobProcessLimit("6", "prod")).toBe(6);
  expect(jobProcessLimit("0", "dev")).toBe(0);
  expect(jobProcessLimit("1", "dev")).toBe(4);
  expect(jobProcessLimit("-2", "dev")).toBe(4);
  expect(jobProcessLimit("2.5", "dev")).toBe(4);
  expect(() => new JobProcessPool(1)).toThrow();
});

Deno.test("different queues share slots in FIFO order, including after a failed job", async () => {
  const pool = new JobProcessPool(2);
  const gates = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
  const order: number[] = [];
  const jobs = gates.map((gate, i) =>
    pool.run(String(i), "queue" + i, async () => {
      order.push(i);
      await gate.promise;
      if (i === 1) throw new Error("failed");
      return i;
    })
  );
  await Promise.resolve();
  expect(order).toEqual([0, 1]);
  expect(pool.has("2")).toBe(true);
  expect(pool.isWaiting("2")).toBe(true);
  expect(pool.isWaiting("0")).toBe(false);
  expect(pool.elapsedMs("2", 0)).toBe(0);
  gates[1].resolve();
  await expect(jobs[1]).rejects.toThrow("failed");
  expect(order).toEqual([0, 1, 2]);
  expect(pool.isWaiting("2")).toBe(false);
  expect(pool.elapsedMs("2", 0)).toBeLessThan(60_000);
  gates[0].resolve();
  await jobs[0];
  expect(order).toEqual([0, 1, 2, 3]);
  gates[2].resolve();
  gates[3].resolve();
  await Promise.all([jobs[2], jobs[3]]);
  expect(pool.has("2")).toBe(false);
  expect(pool.elapsedMs("unknown", 12, 25)).toBe(13);
});

Deno.test("a queued job publishes its wait before admission, even if Redis is slow", async () => {
  const pool = new JobProcessPool(2);
  const gate = Promise.withResolvers<void>();
  const published = Promise.withResolvers<void>();
  const stages: string[] = [];
  const report = async () => {
    await published.promise;
    stages.push("waiting");
  };
  const active = ["a", "b"].map((id) =>
    pool.run(id, "diarization", () => gate.promise, report)
  );
  const queued = pool.run("c", "diarization", (_signal, waited) => {
    if (waited) stages.push("dispatching");
    return Promise.resolve();
  }, report);
  gate.resolve();
  await Promise.all(active);
  expect(stages).toEqual([]);
  published.resolve();
  await queued;
  expect(stages).toEqual(["waiting", "dispatching"]);
});

Deno.test("a cancelled waiter never launches or consumes a slot", async () => {
  const pool = new JobProcessPool(2);
  const gate = Promise.withResolvers<void>();
  const active = ["a", "b"].map((id) =>
    pool.run(id, "diarization", () => gate.promise)
  );
  let ran = false;
  const waiting = pool.run("wait", "vad", () => {
    ran = true;
    return Promise.resolve();
  });
  const last = pool.run("last", "transcription", () => Promise.resolve(1));
  expect(pool.cancel("wait")).toBe(true);
  expect(pool.cancel("wait")).toBe(false);
  await expect(waiting).rejects.toThrow("cancelled");
  expect(pool.has("wait")).toBe(false);
  gate.resolve();
  await Promise.all(active);
  expect(await last).toBe(1);
  expect(ran).toBe(false);
});

Deno.test("a batch coordinator cannot monopolize the slot its child needs", async () => {
  const pool = new JobProcessPool(2);
  const gate = Promise.withResolvers<void>();
  const order: string[] = [];
  const one = pool.run("1", "mediaRecognitionBatch", () => gate.promise);
  const two = pool.run("2", "mediaRecognitionBatch", () => {
    order.push("second parent");
    return Promise.resolve();
  });
  await pool.run("3", "mediaFolderImport", () => {
    order.push("child");
    return Promise.resolve();
  });
  gate.resolve();
  await Promise.all([one, two]);
  expect(order).toEqual(["child", "second parent"]);
});

Deno.test("zero keeps per-queue concurrency only", async () => {
  const pool = new JobProcessPool(0);
  let active = 0;
  const gate = Promise.withResolvers<void>();
  const jobs = Array.from(
    { length: 10 },
    (_, i) =>
      pool.run(String(i), "mediaRecognitionBatch", () => {
        active++;
        return gate.promise;
      }),
  );
  await Promise.resolve();
  expect(active).toBe(10);
  gate.resolve();
  await Promise.all(jobs);
});

function sleepyChild() {
  return new Deno.Command(Deno.execPath(), {
    args: ["eval", "setTimeout(() => {}, 30000)"],
    stdin: "null",
    stdout: "null",
    stderr: "null",
  });
}

Deno.test("a child is reaped after cancellation or a failed handoff", async () => {
  const pool = new JobProcessPool(2);
  for (const cancel of [true, false]) {
    const spawned = Promise.withResolvers<Deno.ChildProcess>();
    const run = pool.run(
      "a",
      "vad",
      (signal) =>
        withJobChild(sleepyChild(), signal, async (child) => {
          spawned.resolve(child);
          if (!cancel) throw new Error("input failed");
          return await child.status;
        }),
    );
    const child = await spawned.promise;
    if (cancel) {
      expect(pool.cancel("a")).toBe(true);
      expect((await run).success).toBe(false);
    } else {
      await expect(run).rejects.toThrow("input failed");
    }
    expect((await child.status).success).toBe(false);
    expect(pool.has("a")).toBe(false);
  }
});

Deno.test("cancellation during preflight prevents spawning", async () => {
  const pool = new JobProcessPool(2);
  const gate = Promise.withResolvers<void>();
  const job = pool.run("a", "vad", async (signal) => {
    await gate.promise;
    return await withJobChild(sleepyChild(), signal, () => Promise.resolve());
  });
  await Promise.resolve();
  pool.cancel("a");
  gate.resolve();
  await expect(job).rejects.toThrow("cancelled");
});

Deno.test("a stale reservation never launches a queued job", async () => {
  const pool = new JobProcessPool(2);
  const gate = Promise.withResolvers<void>();
  const open = ["a", "b"].map((id) =>
    pool.run(id, "vad", (_signal, waited) => {
      expect(waited).toBe(false);
      return gate.promise;
    })
  );
  const blocked = pool.run("c", "diarization", async (_signal, waited) => {
    expect(waited).toBe(true);
    await verifyWaitingJobLock({
      token: "owner",
      extendLock(token, duration) {
        expect(token).toBe("owner");
        expect(duration).toBe(600_000);
        return Promise.resolve(0);
      },
    });
    throw new Error("unexpected launch");
  });
  gate.resolve();
  await expect(blocked).rejects.toThrow("Lost BullMQ lock");
  await Promise.all(open);
  expect(pool.has("c")).toBe(false);
  await verifyWaitingJobLock({
    token: "owner",
    extendLock: () => Promise.resolve(1),
  });
});
