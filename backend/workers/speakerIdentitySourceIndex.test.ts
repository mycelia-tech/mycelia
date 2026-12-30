import { expect } from "@std/expect";
import { type Db, ObjectId } from "mongodb";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { use } from "./speakerIdentitySourceIndex.ts";
import { getContinuationJobData } from "@/lib/jobs/job-chain.ts";
import { fillWorkerDefaults } from "@/lib/jobs/worker-defaults.ts";
import type { JobData } from "@/lib/jobs/types.ts";

Deno.test(
  "published source prefix is reused exactly once across batches and retries",
  withFixtures(["Mongo"], async ({ db }: { db: Db }) => {
    const segments = db.collection("diarizations");
    const state = db.collection<any>("speaker_identity_source_index");
    const batches = db.collection("speaker_identity_source_batches");
    const partitions = db.collection("speaker_identity_source_partitions");
    await segments.createIndex({ lifecycleStatus: 1, _id: 1 }, {
      name: "speaker_identity_source_index_scan",
      partialFilterExpression: { embedding: { $exists: true } },
    });
    await batches.createIndex({ buildId: 1, batchKey: 1 }, { unique: true });
    const row = (i: number) => ({
      _id: new ObjectId(),
      runId: i % 2 ? "a" : "b",
      embeddingSpaceId: "space",
      embedding: [1],
      lifecycleStatus: "active",
      start: new Date(i * 1000),
      end: new Date(i * 1000 + 500),
    });
    const data = { type: "speakerIdentitySourceIndex", batchSize: 100 };
    const run = (
      input: Record<string, unknown> = data,
      jobId: string = crypto.randomUUID(),
    ) =>
      use(
        {
          data: input,
          id: jobId,
          updateProgress: () => Promise.resolve(),
        } as unknown as Parameters<typeof use>[0],
      ) as Promise<any>;
    const snapshot = async () => (await state.findOne({ _id: "active" }))!;
    const dirty = async (membership = false) => {
      await state.updateOne({ _id: "active" }, {
        $set: { status: "counting", dirtyReason: "new_active_segment" },
        $inc: { dirtyEpoch: 1, membershipRevision: membership ? 1 : 0 },
      });
    };
    await segments.insertMany([row(1), row(2)]);
    expect((await run()).totalProcessed).toBe(2);
    const first = await snapshot();
    await segments.insertMany(
      Array.from({ length: 100 }, (_, i) => row(i + 3)),
    );
    await dirty();
    const next = await run();
    expect(next.hasMore).toBe(true);
    expect(next.totalProcessed).toBe(100);
    expect((await snapshot()).publishedBuildId).toBe(first.publishedBuildId);
    await segments.insertOne(row(103));
    expect((await run()).totalProcessed).toBe(101);
    const appended = await snapshot();
    expect(appended.publishedSourceSegments).toBe(103);
    expect(appended.lastFullScanAt).toEqual(first.lastFullScanAt);
    expect(await partitions.countDocuments({ buildId: first.publishedBuildId }))
      .toBe(2);
    const summaries = async (buildId: string) =>
      await partitions.find({ buildId }, {
        projection: {
          _id: 0,
          runId: 1,
          embeddingSpaceId: 1,
          sourceSegments: 1,
          start: 1,
          end: 1,
          maxSegmentId: 1,
        },
      }).sort({ runId: 1 }).toArray();
    const expected = await summaries(appended.publishedBuildId);
    const forced = { ...data, force: true };
    const start = await run(forced);
    expect(start.hasMore).toBe(true);
    const continuation = getContinuationJobData(forced, start) as JobData;
    for (const phase of ["enqueue", "execute"] as const) {
      fillWorkerDefaults(continuation, { force: true }, phase);
    }
    expect((await run(continuation)).totalProcessed).toBe(103);
    expect(await summaries((await snapshot()).publishedBuildId)).toEqual(
      expected,
    );

    // A malformed row still advances the cursor, but contributes no summary.
    await segments.insertOne({ ...row(104), runId: "" });
    await dirty();
    expect((await run()).totalProcessed).toBe(1);
    const malformed = await snapshot();
    expect(malformed.publishedSourceSegments).toBe(103);
    // Simulate interruption after saving the delta, before cursor advancement.
    const delta = row(105);
    await segments.insertOne(delta);
    await dirty();
    const base = await snapshot();
    const id = crypto.randomUUID();
    const seed = await summaries(base.publishedBuildId);
    await state.updateOne({ _id: "active" }, {
      $set: {
        activeBuild: {
          buildId: id,
          dirtyEpoch: base.dirtyEpoch,
          cursor: base.publishedMaxSegmentId,
          seed,
          lastFullScanAt: base.lastFullScanAt,
        },
      },
    });
    await batches.insertOne({
      buildId: id,
      batchKey: String(base.publishedMaxSegmentId),
      cursorAfter: delta._id,
      sourceSegments: 1,
      partitions: [...seed, {
        runId: "a",
        embeddingSpaceId: "space",
        start: delta.start,
        end: delta.end,
        sourceSegments: 1,
        maxSegmentId: delta._id,
      }],
    });
    await segments.insertOne(row(106));
    // Recovery uses a different limit and sees one more row than the saved batch.
    const retry = await run({ type: data.type });
    expect(retry.totalProcessed).toBe(1);
    expect(retry.hasMore).toBe(true);
    expect((await snapshot()).activeBuild.cursor).toEqual(delta._id);
    expect((await snapshot()).publishedBuildId).toBe(base.publishedBuildId);
    expect((await run()).totalProcessed).toBe(2);
    expect((await snapshot()).publishedSourceSegments).toBe(105);

    await segments.updateOne({ _id: delta._id }, {
      $set: { lifecycleStatus: "retired" },
    });
    await dirty(true);
    expect((await run()).hasMore).toBe(true);
    expect((await run()).totalProcessed).toBe(105);
    expect((await snapshot()).publishedSourceSegments).toBe(104);

    // A repeated force delivery continues the same build, then an epoch
    // change must not downgrade an operator's full rebuild into an append.
    const forceId = crypto.randomUUID();
    const partial = await run(forced, forceId);
    expect(partial.hasMore).toBe(true);
    const resumed = await run(forced, forceId);
    expect(resumed.buildId).toBe(partial.buildId);
    expect(resumed.totalProcessed).toBe(105);
    expect((await run(forced, forceId)).processed).toBe(0);
    expect((await snapshot()).publishedBuildId).toBe(partial.buildId);
    await run(forced);
    await dirty();
    const restarted = await run();
    expect(restarted.hasMore).toBe(true);
    expect(restarted.processed).toBe(100);
    expect((await run()).totalProcessed).toBe(105);
    expect((await snapshot()).fullScanRequired).toBeUndefined();

    // A saved final empty batch shares its key with the next append. Never
    // loop on that key or skip the new row by advancing a stale cursor.
    const final = await snapshot();
    const emptyId = crypto.randomUUID();
    const cursor = final.publishedMaxSegmentId;
    await dirty();
    const epoch = (await snapshot()).dirtyEpoch;
    await state.updateOne({ _id: "active" }, {
      $set: {
        activeBuild: {
          buildId: emptyId,
          dirtyEpoch: epoch,
          cursor,
          lastFullScanAt: final.lastFullScanAt,
        },
      },
    });
    await batches.insertOne({
      buildId: emptyId,
      batchKey: String(cursor),
      cursorAfter: cursor,
      sourceSegments: 0,
      partitions: await summaries(final.publishedBuildId),
    });
    await segments.insertOne(row(107));
    expect((await run()).hasMore).toBe(false);
    expect((await snapshot()).publishedMaxSegmentId).toEqual(cursor);
    await dirty();
    expect((await run()).totalProcessed).toBe(1);
    expect((await snapshot()).publishedSourceSegments).toBe(105);
  }),
);
