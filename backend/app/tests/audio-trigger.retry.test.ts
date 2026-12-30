import { delay } from "@std/async/delay";
import { expect } from "@std/expect";
import { ObjectId } from "bson";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { triggerManager } from "@/lib/jobs/trigger-manager.ts";
import { getMongoResource } from "@/lib/mongo/core.server.ts";
import { up as audioPipelineIndexes } from "#/migrations/0021_audio_pipeline_stats_indexes.ts";
import { up as pendingWorkIndexes } from "#/migrations/0049_pending_work_contract_indexes.ts";
import extractor from "#/workers/conversationExtractorMerged.ts";
import transcription from "#/workers/transcription.ts";

Deno.test(
  "a VAD event during the last active builder job is retried without another event",
  withFixtures(["Admin", "Mongo"], async (_, { db }) => {
    // Use the real hinted indexes without replaying every unrelated migration.
    await audioPipelineIndexes(db);
    const type = "transcription_sequence_creator";
    const jobs = db.collection("jobs");
    const { insertedId } = await jobs.insertOne({ type, state: "active" });
    await db.collection("audio_chunks").insertOne({
      original_id: new ObjectId(),
      index: 0,
      start: new Date(),
      vad: { has_speech: true },
    });
    await triggerManager.start();
    try {
      expect(await triggerManager.triggerNow(type, "new_speech_chunk")).toBe(true);
      expect(await jobs.countDocuments({ type })).toBe(1);
      await jobs.updateOne({ _id: insertedId }, { $set: { state: "completed" } });
      const deadline = performance.now() + 15_000;
      while (performance.now() < deadline) {
        if (await jobs.findOne({ type, state: "waiting" })) break;
        await delay(100);
      }
      expect(await jobs.countDocuments({ type, state: "waiting" })).toBe(1);
    } finally {
      await triggerManager.stop();
    }
  }),
);

Deno.test(
  "a lone failed sequence and a stale claim wake after the grace period on restart",
  withFixtures(["Admin", "Mongo"], async (admin, { db }) => {
    await pendingWorkIndexes(db);
    const mongo = await getMongoResource(admin);
    const sequences = db.collection("transcription_sequences");
    const now = Date.now();
    await sequences.insertMany([
      { state: "error", updatedAt: new Date(now - 60_000) },
      { state: "completed", updatedAt: new Date(1) },
    ]);
    const checks: number[] = [];
    const pending = () => transcription.hasPendingWork!({
      mongo,
      reason: "startup",
      scheduleRecheck: (ms) => checks.push(Date.now() + ms),
    });
    expect(await pending()).toBe(0);
    expect(checks).toHaveLength(1);
    expect(Math.abs(checks[0] - (now + 29 * 60_000 + 1))).toBeLessThan(1000);
    await sequences.insertOne({ state: "processing", updatedAt: new Date(now - 120_000) });
    expect(await pending()).toBe(0);
    expect(checks[1]).toBeLessThan(checks[0]);
    await sequences.updateOne({ state: "error" }, { $set: { updatedAt: new Date(0) } });
    expect(await pending()).toBe(1);
  }),
);

Deno.test(
  "extraction restarts at the earliest error or stale processing deadline",
  withFixtures(["Admin", "Mongo"], async (admin, { db }) => {
    await pendingWorkIndexes(db);
    const mongo = getMongoResource(admin);
    const chunks = db.collection("conversation_chunks");
    const now = Date.now();
    const checks: number[] = [];
    const pending = () =>
      extractor.hasPendingWork!({
        mongo,
        reason: "startup",
        scheduleRecheck: (ms) => checks.push(Date.now() + ms),
      });
    await chunks.insertMany([
      { state: "error", extractionRetryAfter: new Date(now + 900_000) },
      { state: "error", extractionRetryAfter: new Date(now + 300_000) },
      { state: "completed", extractionRetryAfter: new Date(now + 1_000) },
    ]);
    expect(await pending()).toBe(false);
    expect(Math.abs(checks[0] - now - 300_000)).toBeLessThan(1000);
    await chunks.insertOne({
      state: "processing",
      processingStartedAt: new Date(now - 540_000),
    });
    expect(await pending()).toBe(false);
    expect(Math.abs(checks[1] - now - 60_001)).toBeLessThan(1000);
    await chunks.updateOne({ state: "error" }, {
      $set: { extractionRetryAfter: new Date(0) },
    });
    expect(await pending()).toBe(true);
    expect(checks).toHaveLength(2);
  }),
);
