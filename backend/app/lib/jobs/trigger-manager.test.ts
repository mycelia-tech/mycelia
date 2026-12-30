import { expect } from "@std/expect";
import { stub } from "@std/testing/mock";
import {
  acquireTriggerRun,
  buildTriggeredJobData,
  enqueueDiarizationSlot,
  getDiarizatorTriggerFreeSlots,
  getTriggerFreeSlots,
  isCapacityBlockedEnqueueError,
  isHealthBlockedEnqueueError,
  TriggerManager,
} from "./trigger-manager.ts";
import { NoRecordingAvailable } from "./diarization-dispatch.ts";

Deno.test("a racing admission retries only a different campaign and only once", async () => {
  for (const replacement of ["A", "B"]) {
    const tried: unknown[] = [];
    await expect(enqueueDiarizationSlot(
      { campaignId: "A" },
      () => Promise.resolve({ campaignId: replacement }),
      (job) => {
        tried.push(job.campaignId);
        return Promise.reject(new NoRecordingAvailable());
      },
    )).rejects.toBeInstanceOf(NoRecordingAvailable);
    expect(tried).toEqual(replacement === "A" ? ["A"] : ["A", "B"]);
  }
});

Deno.test("overlapping triggers cannot reserve the same worker slots", () => {
  const inFlight = new Set<string>();
  expect(acquireTriggerRun(inFlight, "diarization")).toBe(true);
  expect(acquireTriggerRun(inFlight, "diarization")).toBe(false);
  expect(acquireTriggerRun(inFlight, "transcription")).toBe(true);
});

Deno.test("scheduled triggers fill remaining concurrency while work is active", () => {
  expect(getTriggerFreeSlots(3, 1)).toBe(2);
  expect(getTriggerFreeSlots(6, 0, true)).toBe(6);
  expect(getTriggerFreeSlots(3, 1, 1)).toBe(1);
  expect(getTriggerFreeSlots(3, 3)).toBe(0);
});

Deno.test("boolean pending work preserves higher LLM worker concurrency", () => {
  // A local route can keep the worker at one, while an OpenRouter-backed
  // deployment can raise the same runtime worker limit without changing the
  // extractor implementation.
  expect(getTriggerFreeSlots(1, 0, true)).toBe(1);
  expect(getTriggerFreeSlots(8, 1, true)).toBe(7);
  expect(getTriggerFreeSlots(8, 1, 1)).toBe(1);
});

Deno.test("diarization trigger uses real queue reservations and provider capacity", () => {
  expect(getDiarizatorTriggerFreeSlots(6, 4, 2, true)).toBe(2);
  expect(getDiarizatorTriggerFreeSlots(6, 4, 1, true)).toBe(1);
  expect(getDiarizatorTriggerFreeSlots(5, 4, 2, true)).toBe(1);
  expect(getDiarizatorTriggerFreeSlots(6, 4, 2, 1)).toBe(1);
});

Deno.test("trigger payload can scope an automatic job", async () => {
  const capability = {
    manifest: { name: "diarization" },
    getTriggerJobData: (payload: any) => ({
      type: "diarization",
      originalId: payload.data.document.original_id,
    }),
  } as any;

  expect(
    await buildTriggeredJobData(
      capability,
      { data: { document: { original_id: "recording-1" } } },
      "new speech",
      async () => null,
    ),
  ).toEqual({ type: "diarization", originalId: "recording-1" });
});

Deno.test("workers without trigger data builders keep the legacy payload", async () => {
  const capability = { manifest: { name: "vad" } } as any;
  expect(
    await buildTriggeredJobData(capability, {}, "interval", async () => null),
  ).toEqual({
    type: "vad",
  });
});

Deno.test("only provider health failures receive the short trigger retry", () => {
  expect(isHealthBlockedEnqueueError(
    "No healthy STT provider profiles are available",
  )).toBe(true);
  expect(isHealthBlockedEnqueueError("provider health check failed")).toBe(
    true,
  );
  expect(isHealthBlockedEnqueueError(
    "All enabled STT provider concurrency slots are reserved",
  )).toBe(false);
  expect(isHealthBlockedEnqueueError(
    "STT provider local has no free concurrency slots",
  )).toBe(false);
  expect(isHealthBlockedEnqueueError(
    "All healthy diarizator provider concurrency slots are reserved",
  )).toBe(false);
  expect(isHealthBlockedEnqueueError(
    "No healthy diarizator route is available. GPU is still loading",
  )).toBe(true);
  expect(isHealthBlockedEnqueueError(
    "Diarizator route reservation is temporarily busy",
  )).toBe(false);
  expect(isHealthBlockedEnqueueError(
    "Transcription job is missing its provider routing snapshot",
  )).toBe(false);
});

Deno.test("provider capacity is a normal bounded trigger stop", () => {
  expect(isCapacityBlockedEnqueueError(
    "All enabled STT provider concurrency slots are reserved",
  )).toBe(true);
  expect(isCapacityBlockedEnqueueError(
    "STT provider local has no free concurrency slots",
  )).toBe(true);
  expect(isCapacityBlockedEnqueueError(
    "All healthy diarizator provider concurrency slots are reserved",
  )).toBe(true);
  expect(isCapacityBlockedEnqueueError(
    "Diarizator route reservation is temporarily busy",
  )).toBe(true);
  expect(isCapacityBlockedEnqueueError("provider health check failed")).toBe(
    false,
  );
});

Deno.test("event-only workers schedule one health retry and can re-arm after it fires", async () => {
  const registry = { list: () => [] } as unknown as ConstructorParameters<
    typeof TriggerManager
  >[0];
  const manager = new TriggerManager(registry);
  const timers: Array<() => void> = [];
  const calls: string[] = [];
  const clock: { setTimeout(callback: () => void, ms: number): unknown } =
    globalThis;
  using _timeout = stub(clock, "setTimeout", (callback, ms) => {
    expect(ms).toBe(60000);
    return timers.push(callback);
  });
  using _trigger = stub(manager, "triggerNow", (name) => {
    calls.push(name);
    return Promise.resolve(true);
  });
  await manager.start();
  try {
    manager.scheduleHealthRetry("transcription");
    manager.scheduleHealthRetry("transcription");
    expect(timers).toHaveLength(1);
    timers.shift()!();
    manager.scheduleHealthRetry("transcription");
    timers.shift()!();
    expect(calls).toEqual(["transcription", "transcription"]);
  } finally {
    await manager.stop();
  }
  manager.scheduleHealthRetry("transcription");
  expect(timers).toHaveLength(0);
});

Deno.test("blocked continuations retry discovery on health or capacity only", () => {
  const manager = new TriggerManager({ list: () => [] } as unknown as
    ConstructorParameters<typeof TriggerManager>[0]);
  const retries: Array<[string, number]> = [];
  using _retry = stub(manager, "scheduleRecheck", (job, delay) => {
    retries.push([job, delay]);
  });
  manager.retryBlockedContinuation("summarization", new Error("Job blocked by LLM health check"));
  manager.retryBlockedContinuation("transcription", "No healthy STT provider profiles are available");
  manager.retryBlockedContinuation("transcription", new Error("STT provider P1 has no free concurrency slots"));
  manager.retryBlockedContinuation("transcription", new Error("Invalid input"));
  expect(retries).toEqual([
    ["summarization", 60_000],
    ["transcription", 60_000],
    ["transcription", 5_000],
  ]);
});

Deno.test("deferred work keeps the first deadline, coalesces and cancels on stop", async () => {
  const manager = new TriggerManager({ list: () => [] } as unknown as
    ConstructorParameters<typeof TriggerManager>[0]);
  const timers = new Map<number, { callback: () => void; ms: number }>();
  let id = 0;
  const clock: {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(id?: unknown): void;
  } = globalThis;
  using _timeout = stub(clock, "setTimeout", (callback, ms) => {
    timers.set(++id, { callback, ms });
    return id;
  });
  using _clear = stub(clock, "clearTimeout", (id) => {
    if (typeof id === "number") timers.delete(id);
  });
  const reasons: string[] = [];
  using _trigger = stub(manager, "triggerNow", (_name, reason) => {
    reasons.push(reason);
    return Promise.resolve(true);
  });
  await manager.start();
  try {
    manager.scheduleRecheck("transcription", 1_800_000);
    manager.scheduleHealthRetry("transcription");
    manager.scheduleRecheck("transcription", 5_000, "busy trigger");
    manager.scheduleHealthRetry("transcription");
    expect([...timers.values()].map((t) => t.ms)).toEqual([5_000]);
    const timer = timers.get(id)!;
    timers.delete(id);
    timer.callback();
    expect(reasons).toEqual(["busy trigger"]);
    manager.scheduleRecheck("transcription", 1_799_000);
    expect(timers.size).toBe(1);
  } finally {
    await manager.stop();
  }
  expect(timers.size).toBe(0);
});
