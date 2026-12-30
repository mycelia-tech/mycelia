import { expect } from "@std/expect";
import diarization, {
  getDefaultDiarizationMaxSequenceChunks,
  schema,
} from "./diarization.ts";

Deno.test("diarization job can read its feature flag and speaker profiles", () => {
  expect(diarization.policies).toEqual([
    { resource: "config/read", action: "read", effect: "allow" },
    { resource: "db/configs", action: "read", effect: "allow" },
    { resource: "db/audio_chunks", action: "*", effect: "allow" },
    { resource: "db/diarizations", action: "read", effect: "allow" },
    { resource: "db/diarizations", action: "write", effect: "allow" },
    { resource: "db/diarizations", action: "update", effect: "allow" },
    { resource: "db/diarization_runs", action: "*", effect: "allow" },
    { resource: "db/diarization_campaigns", action: "*", effect: "allow" },
    {
      resource: "db/diarization_recording_leases",
      action: "*",
      effect: "allow",
    },
    {
      resource: "db/diarization_campaign_rate_samples",
      action: "*",
      effect: "allow",
    },
    { resource: "db/speaker_profiles", action: "read", effect: "allow" },
  ]);
});

Deno.test("diarization polls the historical backlog without live event sources", async () => {
  expect(diarization.triggers).toMatchObject({
    interval: 300,
    sources: [],
  });
  expect(typeof diarization.hasPendingWork).toBe("function");
  const data = await diarization.getTriggerJobData?.(
    {},
    "interval",
    { mongo: async () => [] },
  );
  expect(data).toMatchObject({
    type: "diarization",
    mode: "missing",
  });
  expect(data?.campaignId).toMatch(/^diarization-historical-/);
});

Deno.test("historical watchdog resumes an interrupted campaign", async () => {
  const data = await diarization.getTriggerJobData?.({}, "interval", {
    mongo: async (request) =>
      request.collection === "diarization_campaigns"
        ? [{
          campaignId: "campaign-existing",
          status: "interrupted",
          range: { start: new Date("2026-08-01"), end: new Date("2026-08-08") },
        }]
        : [],
  });

  expect(data).toMatchObject({
    campaignId: "campaign-existing",
    start: new Date("2026-08-01"),
    end: new Date("2026-08-08"),
  });
});

Deno.test("historical watchdog closes an exhausted range before routing", async () => {
  const updates: any[] = [];
  let audioFind = 0;
  const pending = await diarization.hasPendingWork?.({
    reason: "interval",
    mongo: async (request: any) => {
      if (
        request.collection === "diarization_campaigns" &&
        request.action === "find"
      ) {
        return [
          {
            campaignId: "campaign-global",
            status: "interrupted",
            range: { start: null, end: null },
          },
          {
            campaignId: "campaign-covered",
            status: "running",
            range: {
              start: new Date("2026-08-03"),
              end: new Date("2026-08-10"),
            },
            errorCount: 0,
          },
        ];
      }
      if (request.collection === "audio_chunks" && request.action === "find") {
        audioFind += 1;
        // No ready or unresolved work remains inside the fixed range. The
        // third lookup finds older historical work for a new campaign.
        return audioFind === 3 ? [{ _id: "older-pending" }] : [];
      }
      if (
        request.collection === "diarization_campaigns" &&
        request.action === "updateOne"
      ) {
        updates.push(request);
        return { matchedCount: 1, modifiedCount: 1 };
      }
      return [];
    },
  });

  expect(pending).toBe(true);
  expect(updates).toHaveLength(1);
  expect(updates[0].update.$set).toMatchObject({
    status: "completed",
    pendingChunks: 0,
    reconciliationReason: "no_unresolved_chunks_in_campaign_range",
  });
});

Deno.test("historical watchdog waits for delayed work without empty jobs", async () => {
  let audioFind = 0;
  const pending = await diarization.hasPendingWork?.({
    reason: "interval",
    mongo: async (request: any) => {
      if (
        request.collection === "diarization_campaigns" &&
        request.action === "find"
      ) {
        return [{
          campaignId: "campaign-waiting",
          status: "interrupted",
          range: { start: new Date("2026-08-03"), end: new Date("2026-08-10") },
        }];
      }
      if (request.collection === "audio_chunks" && request.action === "find") {
        audioFind += 1;
        return audioFind === 2 ? [{ _id: "delayed-retry" }] : [];
      }
      if (request.action === "updateOne") {
        throw new Error("delayed campaign must not be completed");
      }
      return [];
    },
  });

  expect(pending).toBe(false);
  expect(audioFind).toBe(2);
});

Deno.test("the selected campaign has ready speech even if a newer range is waiting", async () => {
  const campaigns = [
    { campaignId: "waiting", range: { start: new Date(3000), end: new Date(4000) } },
    { campaignId: "ready", range: { start: new Date(1000), end: new Date(2000) } },
  ];
  const mongo = async (request: any) => {
    if (request.collection === "diarization_campaigns") return campaigns;
    if (request.collection === "diarization_recording_leases") return [];
    const readyOnly = request.query.processing_by === null;
    return !readyOnly || +request.query.start?.$gte === 1000 ? [{ _id: "chunk" }] : [];
  };
  expect(await diarization.hasPendingWork?.({ reason: "startup", mongo })).toBe(true);
  const selected = await diarization.getTriggerJobData?.({}, "startup", { mongo });
  expect(selected).toMatchObject({
    campaignId: "ready",
    ...campaigns[1].range,
  });
});

Deno.test("diarization jobs are bounded and preserve the requested run", () => {
  expect(schema.parse({ type: "diarization" })).toMatchObject({
    type: "diarization",
    limit: 4,
    batchSize: 4,
    maxSequenceChunks: getDefaultDiarizationMaxSequenceChunks(),
    mode: "missing",
  });
  expect(schema.parse({
    type: "diarization",
    limit: 8,
    mode: "build_generation",
    runId: "run-1",
    campaignId: "campaign-1",
    originalId: "507f1f77bcf86cd799439011",
    maxSequenceChunks: 8,
  })).toMatchObject({
    limit: 8,
    mode: "build_generation",
    runId: "run-1",
    campaignId: "campaign-1",
    originalId: "507f1f77bcf86cd799439011",
    maxSequenceChunks: 8,
  });
  expect(schema.safeParse({ type: "diarization", batchSize: 33 }).success)
    .toBe(false);
  expect(
    schema.safeParse({ type: "diarization", maxSequenceChunks: 33 }).success,
  ).toBe(false);
});

Deno.test("diarization sequence window snapshots a bounded environment value", () => {
  expect(getDefaultDiarizationMaxSequenceChunks("0")).toBe(6);
  expect(getDefaultDiarizationMaxSequenceChunks("not-a-number")).toBe(6);
  expect(getDefaultDiarizationMaxSequenceChunks("8")).toBe(8);
  expect(getDefaultDiarizationMaxSequenceChunks("99")).toBe(32);
});
