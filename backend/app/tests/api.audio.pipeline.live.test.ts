import { expect } from "@std/expect";
import { ObjectId } from "bson";
import { Worker } from "bullmq";
import { redis } from "@/lib/redis.ts";
import { getQueue } from "@/lib/jobs/queue.ts";
import { invalidateExternalServicesHealthCache } from "@/lib/jobs/service-health.ts";
import {
  apiAudioPipelineLiveHandler,
  applyActiveDiarizationRate,
} from "@/routes/api.audio.pipeline.live.ts";
import type { DiarizationCampaignSummary } from "@/routes/api.audio.pipeline.ts";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { callExpressHandler } from "@/tests/express-helpers.ts";

function campaignSummary(
  overrides: Partial<DiarizationCampaignSummary> = {},
): DiarizationCampaignSummary {
  return {
    campaignId: "live-campaign",
    status: "running",
    processedChunks: 100,
    totalChunks: 1_000,
    pendingChunks: 900,
    processedSequences: 10,
    segmentsCreated: 20,
    errorCount: 0,
    chunksPerSecond: 0.25,
    rateStatus: "legacy",
    rateSampleCount: 0,
    sampledLanes: 0,
    activeRateJobCount: 0,
    activeRateReportingJobCount: 0,
    activeRateLaneCount: 0,
    usefulAudioRealtimeMultiple: null,
    rateWindowSeconds: null,
    successfulSequences: 0,
    skippedSequences: 0,
    recordingLeaseBusyOriginals: 0,
    recordingLeaseSkippedSequences: 0,
    chunkClaimSkips: 0,
    skipRatio: null,
    leaseSkipRatio: null,
    claimSkipRatio: null,
    stageTimingsMs: {},
    etaSeconds: 3_600,
    batchNumber: 1,
    estimatedBatches: 10,
    totalEstimated: false,
    ...overrides,
  };
}

Deno.test(
  "audio pipeline live status: combines active and completed work in one rolling window",
  () => {
    const checkedAt = new Date("2026-08-21T12:02:00Z");
    const result = applyActiveDiarizationRate(
      campaignSummary({
        chunksPerSecond: 0.25,
        rateStatus: "aggregate",
        rateWindowSeconds: 300,
      }),
      [
        {
          id: "job-a",
          state: "active",
          campaignId: "live-campaign",
          providerProfileId: "gpu-1",
          processedOn: checkedAt.getTime() - 120_000,
          progress: {
            campaignId: "live-campaign",
            batch_chunks_processed: 60,
            elapsed_seconds: 90,
          },
        },
        {
          id: "job-b",
          state: "active",
          campaignId: "live-campaign",
          providerProfileId: "gpu-2",
          processedOn: checkedAt.getTime() - 60_000,
          progress: {
            campaignId: "live-campaign",
            batch_chunks_processed: 30,
            elapsed_seconds: 55,
          },
        },
        {
          id: "other-campaign",
          state: "active",
          campaignId: "another-campaign",
          providerProfileId: "gpu-3",
          processedOn: checkedAt.getTime() - 60_000,
          progress: {
            campaignId: "another-campaign",
            batch_chunks_processed: 600,
          },
        },
      ],
      checkedAt,
    );

    expect(result).toMatchObject({
      chunksPerSecond: 0.55,
      etaSeconds: 810 / 0.55,
      rateStatus: "live",
      activeRateJobCount: 2,
      activeRateReportingJobCount: 2,
      activeRateLaneCount: 2,
      rateWindowSeconds: 300,
    });
  },
);

Deno.test(
  "audio pipeline live status: reports warming active tasks without replacing fallback rate",
  () => {
    const result = applyActiveDiarizationRate(
      campaignSummary(),
      [{
        id: "warming-job",
        state: "active",
        campaignId: "live-campaign",
        providerProfileId: "gpu-1",
        processedOn: Date.now() - 30_000,
        progress: {
          campaignId: "live-campaign",
          batch_chunks_processed: 0,
        },
      }],
      new Date(),
    );

    expect(result).toMatchObject({
      chunksPerSecond: 0.25,
      rateStatus: "legacy",
      activeRateJobCount: 1,
      activeRateReportingJobCount: 0,
      activeRateLaneCount: 0,
    });
  },
);

Deno.test(
  "audio pipeline live status: reports campaign independently of exact stats",
  withFixtures(["AdminAuthHeaders", "Mongo"], async (
    headers: HeadersInit,
    { db },
  ) => {
    await db.collection("diarization_campaigns").insertOne({
      campaignId: "live-campaign",
      mode: "missing",
      status: "running",
      processedChunks: 25,
      totalChunks: 100,
      pendingChunks: 75,
      updatedAt: new Date(),
    });
    const response = await callExpressHandler(
      apiAudioPipelineLiveHandler,
      "http://localhost:3000/api/audio/pipeline/live",
      { headers },
    );
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.campaign).toMatchObject({
      campaignId: "live-campaign",
      status: "running",
      pendingChunks: 75,
      rateStatus: "warming",
    });
    expect(data.jobs.available).toBe(true);
    expect(data.scheduler).toMatchObject({ mode: "auto", running: 0 });
    expect(typeof data.scheduler.limit).toBe("number");
    expect(typeof data.scheduler.reason).toBe("string");
    expect(typeof data.jobs.active).toBe("number");
    expect(typeof data.capacity.enabledSlots).toBe("number");
  }),
);

Deno.test(
  "a delayed manual range shows a pending retry on an idle server",
  withFixtures(
    ["AdminAuthHeaders", "Mongo", "MockFetch"],
    async (headers, { db }, mock) => {
      await db.collection("configs").insertOne({
        _id: new ObjectId("0".repeat(24)),
        diarizationProfiles: {
          includeEnvironment: false,
          profiles: [{
            id: "one",
            name: "One",
            baseUrl: "http://127.0.0.1:1",
            enabled: true,
            readinessMode: "strict",
            concurrency: 1,
          }],
        },
      });
      invalidateExternalServicesHealthCache();
      mock.addMock(/.*/, () =>
        Response.json({
          ready: true,
          status: "ok",
          modelsLoaded: true,
          modelId: "test",
          modelVersion: "fixture",
          embeddingSpaceId: "space",
        }));
      const queue = getQueue("diarization");
      const job = await queue.add("diarization", {
        type: "diarization",
        _diarizatorSlotReleased: true,
        routingContext: {
          providerProfileId: "one",
          resolvedAt: new Date().toISOString(),
        },
      }, { delay: 60_000, jobId: String(new ObjectId()) });
      try {
        const response = await callExpressHandler(
          apiAudioPipelineLiveHandler,
          "http://localhost:3000/api/audio/pipeline/live",
          { headers },
        );
        expect(response.status).toBe(200);
        const data = await response.json();
        expect(data.jobs.delayed).toBe(1);
        expect(data.scheduler).toMatchObject({
          running: 0,
          limit: 1,
          reason: "waiting_retry",
        });

        // Another backend instance can hold the active job in its local FIFO.
        await job.remove();
        const other = new Worker(queue.name, null, {
          connection: redis,
          autorun: false,
        });
        const token = crypto.randomUUID();
        const remote = await queue.add("diarization", { type: "diarization" }, {
          jobId: String(new ObjectId()),
        });
        const running = await other.getNextJob(token, { block: false });
        try {
          if (!running) throw new Error("Expected active remote job");
          const status = async () => (await (await callExpressHandler(
            apiAudioPipelineLiveHandler,
            "http://localhost:3000/api/audio/pipeline/live",
            { headers },
          )).json()).scheduler;
          await running.updateProgress({ stage: "waiting_for_process" });
          expect(await status()).toMatchObject({
            running: 0,
            reason: "local_capacity",
          });
          await running.updateProgress({ stage: "dispatching" });
          expect((await status()).reason).toBe("checking");
        } finally {
          await running?.moveToCompleted({}, token, false);
          await other.close(true);
          await queue.remove(remote.id!);
        }

        // A pinned request can wait only in Mongo while some other route
        // is healthy and BullMQ is empty. It is neither stale nor idle.
        await db.collection("jobs").insertOne({
          type: "diarization",
          state: "waiting",
          queueAdmission: {
            state: "waiting_for_diarizator_slot",
            requestedProviderId: "offline",
          },
        });
        const admission = await callExpressHandler(
          apiAudioPipelineLiveHandler,
          "http://localhost:3000/api/audio/pipeline/live",
          { headers },
        );
        const waiting = await admission.json();
        expect(waiting.jobs.stalePersistedJobs).toBe(0);
        expect(waiting.scheduler).toMatchObject({
          running: 0,
          limit: 1,
          reason: "waiting_route",
        });
      } finally {
        if (await queue.getJob(job.id!)) await job.remove();
        invalidateExternalServicesHealthCache();
      }
    },
  ),
);
