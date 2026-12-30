import { expect } from "@std/expect";
import { archiveLimit, isArchiveDiarization } from "./diarization-dispatch.ts";
import { getSchedulerStatus } from "./diarization-scheduler.ts";

const checkedAt = new Date("2026-12-30T08:00:00Z");
const config = { workers: { diarization: { concurrency: 3, paused: false } } };
const input = {
  config,
  checkedAt,
  leases: [],
  activeIds: [],
  paused: false,
  healthySlots: 3,
  queued: 0,
  providerBusy: false,
  isWaitingForProcess: () => false,
};

Deno.test("archive modes respect the configured worker and local process caps", () => {
  expect(archiveLimit("eco", 6, 4)).toBe(1);
  expect(archiveLimit("auto", 6, 4)).toBe(3);
  expect(archiveLimit("turbo", 6, 4)).toBe(4);
  expect(archiveLimit(undefined, 3, 4)).toBe(3);
  expect(archiveLimit("auto", 6, 0)).toBe(6);
  expect(archiveLimit("turbo", 2, 4)).toBe(2);
  expect(getSchedulerStatus({ ...input, healthySlots: 1 }).limit).toBe(1);
  // Auto preserves local process capacity. A dedicated two-slot remote
  // service can process two independent recordings in parallel.
  expect(Math.min(archiveLimit("auto", 3, 4), 2)).toBe(2);
  expect(isArchiveDiarization({ type: "diarization" })).toBe(true);
  expect(isArchiveDiarization({ type: "diarization", originalId: "id" })).toBe(
    false,
  );
  expect(
    isArchiveDiarization({ type: "diarization", mode: "build_generation" }),
  ).toBe(false);
});

Deno.test("parallelism counts only live jobs with a Python-owned recording", () => {
  const busy = {
    ...input,
    activeIds: ["a", "b", "c"],
    leases: [
      { jobId: "a", owner: "python-a" },
      { jobId: "b", owner: "dispatch:b" },
      { jobId: "c", owner: "queued:c" },
      { jobId: "finished", owner: "python-finished" },
    ],
  };
  expect(getSchedulerStatus(busy)).toMatchObject({
    mode: "auto",
    running: 1,
    reason: "checking",
  });
  expect(
    getSchedulerStatus({ ...busy, isWaitingForProcess: (id) => id === "c" })
      .reason,
  )
    .toBe("local_capacity");
  const one = { ...busy, activeIds: ["a"], leases: busy.leases.slice(0, 1) };
  expect(getSchedulerStatus({ ...one, healthySlots: 1 }).reason).toBe(
    "running",
  );
  expect(
    getSchedulerStatus({
      ...one,
      config: { ...config, diarizationMode: "eco" },
    }),
  )
    .toMatchObject({ mode: "eco", running: 1, limit: 1, reason: "mode_limit" });
  expect(getSchedulerStatus({ ...one, paused: true }).reason).toBe("paused");
  expect(getSchedulerStatus({ ...one, activeIds: null })).toMatchObject({
    running: null,
    reason: "unavailable",
  });
});

Deno.test("scheduler separates retries, route capacity and empty work", () => {
  const retry = new Date(checkedAt.getTime() + 1_000);
  const reason = (changes: Partial<Parameters<typeof getSchedulerStatus>[0]>) =>
    getSchedulerStatus({ ...input, ...changes }).reason;
  expect(reason({ nextRetryAt: retry })).toBe("waiting_retry");
  expect(reason({ nextRetryAt: checkedAt })).toBe("no_work");
  expect(reason({ healthySlots: 0 })).toBe("no_provider");
  expect(reason({ providerBusy: true })).toBe("provider_busy");
  expect(reason({ awaitingRoute: true })).toBe("waiting_route");
  expect(reason({ awaitingRoute: true, paused: true })).toBe("paused");
  expect(reason({ leases: [{ jobId: "a", owner: "python-a" }] })).toBe(
    "recordings_busy",
  );
  expect(reason({ queued: 1 })).toBe("checking");
  expect(reason({ queued: 1, delayed: 1 })).toBe("checking");
  expect(getSchedulerStatus({ ...input, delayed: 1, nextRetryAt: retry }))
    .toMatchObject({ reason: "waiting_retry", nextRetryAt: null });
});
