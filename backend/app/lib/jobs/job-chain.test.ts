import { expect } from "@std/expect";
import { sharedWorkerDefaults } from "@myceliasdk/workers.ts";
import type { JobData } from "./types.ts";
import { fillWorkerDefaults } from "./worker-defaults.ts";
import {
  getContinuationJobData,
  getContinuationPriority,
  shouldContinueJobChain,
  shouldScheduleGenericContinuation,
} from "./job-chain.ts";

Deno.test("job chaining continues only after measurable progress", () => {
  expect(shouldContinueJobChain({ hasMore: true, processed: 1 })).toBe(true);
  expect(shouldContinueJobChain({ hasMore: true, processed: 25 })).toBe(true);
});

Deno.test("diarization priority keeps targeted recordings ahead of historical work", () => {
  expect(getContinuationPriority({
    type: "diarization",
    originalId: "recording-1",
  })).toBe(1);
  expect(getContinuationPriority({
    type: "diarization",
    mode: "build_generation",
  })).toBe(5);
  expect(getContinuationPriority({ type: "diarization", mode: "missing" }))
    .toBe(10);
});

Deno.test("job chaining stops when work is exhausted or no progress was made", () => {
  expect(shouldContinueJobChain({ hasMore: false, processed: 10 })).toBe(false);
  expect(shouldContinueJobChain({ hasMore: true, processed: 0 })).toBe(false);
  expect(shouldContinueJobChain({ hasMore: true })).toBe(false);
  expect(shouldContinueJobChain(undefined)).toBe(false);
});

Deno.test("summarization continuation refreshes prompt and model defaults", () => {
  expect(getContinuationJobData({
    type: "summarization",
    prompt: "Sky Summarizer Prompt (v5)",
    promptName: "Old prompt",
    model: "small",
  })).toEqual({ type: "summarization" });
});

Deno.test("only automatic STT batches reselect the provider for new audio", () => {
  const pin = { providerProfileId: "P1", resolvedAt: new Date().toISOString() };
  const batch = { type: "transcription", batchSize: 3 };
  const auto = { ...batch, routingContext: { ...pin, autoSelected: true } };
  expect(getContinuationJobData(auto)).toEqual(batch);
  expect(auto.routingContext.providerProfileId).toBe("P1");
  for (const data of [
    { ...batch, routingContext: pin },
    { ...auto, sequenceId: "target" },
    { ...auto, type: "diarization" },
  ]) {
    expect(getContinuationJobData(data)).toBe(data);
  }
});

Deno.test("other job continuations preserve their validated data", () => {
  const data = { type: "transcription", limit: 10 };
  expect(getContinuationJobData(data)).toBe(data);
});

Deno.test("cursor-based workers advance their continuation cursor", () => {
  const data = { type: "speakerIdentity", cursor: "old" };
  expect(getContinuationJobData(data, {
    cursor: "new",
    campaignId: "identity-1",
  })).toEqual({
    type: "speakerIdentity",
    cursor: "new",
    campaignId: "identity-1",
  });
});

Deno.test("speakerIdentity continuation advances partitions without retaining an old cursor", () => {
  const data = {
    type: "speakerIdentity",
    runId: "legacy-v0",
    partitionIndex: 0,
    cursor: "68abcdefabcdefabcdefabcd",
    campaignId: "identity-1",
  };
  const result = {
    hasMore: true,
    processed: 0,
    advancePartition: true,
    nextRunId: "generation-9",
    nextPartitionIndex: 1,
    campaignId: "identity-1",
    cursor: null,
  };
  expect(shouldContinueJobChain(result)).toBe(true);
  expect(getContinuationJobData(data, result)).toEqual({
    type: "speakerIdentity",
    runId: "generation-9",
    partitionIndex: 1,
    campaignId: "identity-1",
  });
});

Deno.test("timeline rebuild continuation advances the bounded range", () => {
  const data = {
    type: "histRecalculation",
    start: "2026-01-01T00:00:00.000Z",
    end: "2026-02-01T00:00:00.000Z",
    staleOnly: false,
    timelineRebuildBatchIndex: 0,
  };
  expect(getContinuationJobData(data, {
    cursor: "2026-02-01T00:00:00.000Z",
    nextStart: "2026-02-01T00:00:00.000Z",
    nextEnd: "2026-03-04T00:00:00.000Z",
    timelineRebuildBatchIndex: 1,
  })).toEqual({
    ...data,
    start: "2026-02-01T00:00:00.000Z",
    end: "2026-03-04T00:00:00.000Z",
    timelineRebuildBatchIndex: 1,
  });
  expect(getContinuationJobData(data, {
    cursor: "2026-02-01T00:00:00.000Z",
    nextStart: "2026-02-01T00:00:00.000Z",
    nextEnd: "2026-03-04T00:00:00.000Z",
    timelineRebuildBatchIndex: 1,
  })).not.toHaveProperty("cursor");
});

Deno.test("timeline campaign continuation is owned by the durable reconciler", () => {
  const result = { hasMore: true, processed: 1 };
  expect(
    shouldScheduleGenericContinuation({
      type: "histRecalculation",
      timelineRebuildCampaignId: "legacy-campaign",
    }, result),
  ).toBe(false);
  expect(
    shouldScheduleGenericContinuation({ type: "histRecalculation" }, result),
  ).toBe(true);
});

Deno.test("media recognition coordinator owns its polling loop", () => {
  expect(
    shouldScheduleGenericContinuation(
      { type: "mediaRecognitionBatch", batchId: "batch-1" },
      { hasMore: true, processed: 16 },
    ),
  ).toBe(false);
});

Deno.test("diarization continuation adopts the campaign created by the first batch", () => {
  expect(getContinuationJobData(
    { type: "diarization", mode: "missing", limit: 4 },
    { campaignId: "campaign-1", cursor: "2026-08-10T00:00:00Z" },
  )).toEqual({
    type: "diarization",
    mode: "missing",
    limit: 4,
    campaignId: "campaign-1",
    cursor: "2026-08-10T00:00:00.000Z",
  });
});

Deno.test("diarization continuation normalizes Python UTC offsets", () => {
  expect(getContinuationJobData(
    { type: "diarization", mode: "missing" },
    { campaignId: "campaign-1", cursor: "2026-08-10T00:00:00.123000+00:00" },
  )).toMatchObject({
    campaignId: "campaign-1",
    cursor: "2026-08-10T00:00:00.123Z",
  });
});

Deno.test("forced source rebuild resumes instead of restarting every batch", () => {
  const type = "speakerIdentitySourceIndex";
  const defaults = { force: true, cursor: "legacy", batchSize: 100 };
  const cursor = "6a8d00000000000000000010";
  const next = getContinuationJobData(
    { type, force: true, batchSize: 200 },
    { cursor },
  ) as JobData;
  expect(next).toEqual({ type, force: false, batchSize: 200, cursor });
  expect(sharedWorkerDefaults(type, defaults)).toEqual({ batchSize: 100 });
  for (const phase of ["enqueue", "execute"] as const) {
    const auto: JobData = { type };
    fillWorkerDefaults(auto, defaults, phase);
    expect(auto).toEqual({ type, batchSize: 100 });
    fillWorkerDefaults(next, defaults, phase);
    expect(next).toEqual({ type, force: false, batchSize: 200, cursor });
  }
});
