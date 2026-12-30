import { expect } from "@std/expect";
import { type Db, ObjectId } from "mongodb";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { invalidateLateIdentitySource } from "@/lib/speakers/identity-source-index.ts";
import sourceIndex, { use } from "./speakerIdentitySourceIndex.ts";
import { getMongoResource } from "@/lib/mongo/core.server.ts";
import type { Auth } from "@/lib/auth/core.server.ts";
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

Deno.test(
  "source index reconciles late ObjectIds after downtime without rescanning on every append",
  withFixtures(["Admin", "Mongo"], async (admin: Auth, { db }: { db: Db }) => {
    const segments = db.collection("diarizations");
    const states = db.collection<any>("speaker_identity_source_index");
    await segments.createIndex({ lifecycleStatus: 1, _id: 1 }, {
      name: "speaker_identity_source_index_scan",
      partialFilterExpression: { embedding: { $exists: true } },
    });
    const row = () => ({
      _id: new ObjectId(),
      lifecycleStatus: "active",
      embedding: [1],
      runId: "a",
      embeddingSpaceId: "en",
      start: new Date(1000),
      end: new Date(2000),
    });
    const run = () => use({
      id: crypto.randomUUID(),
      data: { type: sourceIndex.name },
      updateProgress: () => Promise.resolve(),
    } as unknown as Parameters<typeof use>[0]);
    const mongo = getMongoResource(admin);
    const wake: number[] = [];
    const pending = (reason: string) => sourceIndex.hasPendingWork!({
      mongo,
      reason,
      scheduleRecheck: (delay) => wake.push(delay),
    });
    const snapshot = () => states.findOne({ _id: "active" });
    const late = row();
    const oldest = row();
    const low = row();
    const alone = row();
    const middle = row();
    await segments.insertMany([middle, { ...row(), runId: "" }]);
    expect((await run()).processed).toBe(2);
    const startup = "TriggerManager startup check";
    expect(await pending(startup)).toBe(false);
    // No change stream during the two writes. A normal forward scan sees
    // just the last row. An invalid legacy row is counted only by the cursor.
    await segments.insertMany([low, row()]);
    expect(await pending(startup)).toBe(1);
    expect((await run()).processed).toBe(4);
    expect((await snapshot()).publishedSourceSegments).toBe(3);
    expect(await pending(startup)).toBe(false);
    expect(wake.some((delay) => delay > 0 && delay <= 86_400_000)).toBe(true);

    await segments.insertOne(alone);
    await states.updateOne({ _id: "active" }, {
      $set: { lastFullScanAt: new Date(Date.now() - 86_401_000) },
      $unset: { lastPrefixCheckAt: "" },
    });
    expect(await pending("deferred work")).toBe(1);
    expect((await run()).processed).toBe(5);
    expect((await snapshot()).publishedSourceSegments).toBe(4);

    // Live changes are checked individually, before event debounce.
    const high = row();
    await segments.insertMany([late, high]);
    await invalidateLateIdentitySource(db, high);
    expect((await snapshot()).status).toBe("ready");
    await invalidateLateIdentitySource(db, late);
    expect((await snapshot()).fullScanRequired).toBe(true);
    expect(await pending("active_diarization_membership")).toBe(1);
    expect((await run()).processed).toBe(7);
    expect((await snapshot()).publishedSourceSegments).toBe(6);

    await segments.insertOne(oldest);
    await invalidateLateIdentitySource(db, oldest);
    expect(await pending("active_diarization_membership")).toBe(1);
    expect((await run()).processed).toBe(8);
    const final = await snapshot();
    expect(final.publishedSourceSegments).toBe(7);
    expect(final.publishedMaxSegmentId).toEqual(high._id);
    expect(final.fullScanRequired).toBeUndefined();

    // The first page has been read but its cursor is not yet durable.
    const fence = row();
    const concurrent = row();
    await states.updateOne({ _id: "active" }, {
      $set: { status: "blocked", activeBuild: { readThrough: concurrent._id } },
    });
    await invalidateLateIdentitySource(db, fence);
    const changed = await snapshot();
    expect(changed.dirtyEpoch).toBe(final.dirtyEpoch + 1);
    expect(changed.status).toBe("blocked");
  }),
);

Deno.test(
  "startup and direct redelivery detect inserts below an unfinished scan cursor",
  withFixtures(["Admin", "Mongo"], async (admin: Auth, { db }: { db: Db }) => {
    const segments = db.collection("diarizations");
    const states = db.collection<any>("speaker_identity_source_index");
    await segments.createIndex({ lifecycleStatus: 1, _id: 1 }, {
      name: "speaker_identity_source_index_scan",
      partialFilterExpression: { embedding: { $exists: true } },
    });
    const row = () => ({
      _id: new ObjectId(),
      lifecycleStatus: "active",
      embedding: [1],
      runId: "session",
      embeddingSpaceId: "space",
      start: new Date(1000),
      end: new Date(2000),
    });
    const run = (force = false) => use({
      id: crypto.randomUUID(),
      data: { type: sourceIndex.name, batchSize: 100, force },
      updateProgress: () => Promise.resolve(),
    } as unknown as Parameters<typeof use>[0]);
    const mongo = getMongoResource(admin);
    const snapshot = () => states.findOne({ _id: "active" });
    const late = row();
    const later = row();
    const beforeDispatch = row();
    await segments.insertMany(Array.from({ length: 101 }, row));
    // The real resource must not strip a count bound during validation.
    expect(await mongo({
      action: "count",
      collection: "diarizations",
      query: { lifecycleStatus: "active", embedding: { $exists: true } },
      options: { limit: 2, hint: "speaker_identity_source_index_scan", maxTimeMS: 15_000 },
    })).toBe(2);
    expect((await run()).hasMore).toBe(true);
    const partial = await snapshot();
    await segments.insertOne(late);
    await sourceIndex.hasPendingWork!({ mongo, reason: "TriggerManager startup check" });
    expect((await snapshot()).dirtyEpoch).toBe(partial.dirtyEpoch + 1);
    expect((await run()).hasMore).toBe(true);
    expect((await run()).hasMore).toBe(false);
    const full = await snapshot();
    expect(full.publishedSourceSegments).toBe(102);

    // Redelivery may win the race with the startup probe. An append on
    // top of a published seed includes the seed in its expected count.
    await segments.insertMany(Array.from({ length: 101 }, row));
    expect(await sourceIndex.hasPendingWork!({ mongo, reason: "insert" })).toBe(1);
    expect((await run()).hasMore).toBe(true);
    expect((await snapshot()).activeBuild.prefixScanned).toBe(102);
    await segments.insertOne(later);
    expect((await run()).hasMore).toBe(true);
    const rejected = await snapshot();
    expect(rejected.status).toBe("counting");
    expect(rejected.publishedRevision).toBe(full.publishedRevision);
    expect(rejected.fullScanRequired).toBe(true);
    expect((await run()).hasMore).toBe(true);
    expect((await run()).hasMore).toBe(true);
    expect((await run()).hasMore).toBe(false);
    const ready = await snapshot();
    expect(ready.publishedSourceSegments).toBe(204);

    // The next append was queued in the old process. The new process
    // skips startup preflight because that waiting job occupies its slot.
    await segments.insertOne(row());
    expect(await sourceIndex.hasPendingWork!({ mongo, reason: "insert" })).toBe(1);
    await states.updateOne({ _id: "active" }, {
      $set: { publishedHostSession: "previous-backend", queuedJobId: "waiting" },
    });
    expect((await snapshot()).activeBuild).toBeUndefined();
    await segments.insertOne(beforeDispatch);
    expect((await run()).hasMore).toBe(true);
    expect((await snapshot()).publishedRevision).toBe(ready.publishedRevision);
    expect((await snapshot()).fullScanRequired).toBe(true);
    expect((await run()).hasMore).toBe(true);
    expect((await run()).hasMore).toBe(true);
    expect((await run()).hasMore).toBe(false);
    const recovered = await snapshot();
    expect(recovered.publishedHostSession).toBe(ready.publishedHostSession);
    expect(recovered.publishedSourceSegments).toBe(206);
    await segments.insertOne(row());
    expect(await sourceIndex.hasPendingWork!({ mongo, reason: "insert" })).toBe(1);
    expect((await run()).totalProcessed).toBe(1);
    expect((await snapshot()).publishedSourceSegments).toBe(207);
  }),
);
