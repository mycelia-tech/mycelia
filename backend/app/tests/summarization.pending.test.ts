import { expect } from "@std/expect";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { getMongoResource } from "@/lib/mongo/core.server.ts";
import {
  down as dropRetryIndex,
  up as retryIndex,
} from "#/migrations/0105_summarization_retry.ts";
import { getJobTimeoutMs } from "@/lib/jobs/job-timeouts.ts";
import summarization, {
  buildSummarizationPendingQuery,
} from "#/workers/summarization.ts";

Deno.test(
  "summary batches find completed clips behind a full page of open clips",
  withFixtures(["Admin", "Mongo"], async (admin, { db }) => {
    const mongo = await getMongoResource(admin);
    const start = new Date(1_000);
    const end = new Date(5_000);
    const clips = [
      ...Array.from({ length: 8 }, () => [{ start }]),
      [{ end }],
      [{ start, end: null }],
      [{ start: "invalid", end }],
      [{ start, end: start }],
      [{ start: end, end: start }],
      [{ start, end }, { start, end }],
      [{ start, end }],
      [{ start: start.toISOString(), end: end.toISOString() }],
    ];
    await db.collection("objects").insertMany(
      clips.map((timeRanges, index) => ({
        isConversation: true,
        updatedAt: new Date(100_000 - index),
        timeRanges,
      })),
    );
    const query = buildSummarizationPendingQuery();
    expect(await mongo({ action: "count", collection: "objects", query }))
      .toBe(2);
    const page = await mongo({
      action: "find",
      collection: "objects",
      query,
      options: { sort: { updatedAt: -1 }, limit: 1 },
    });
    expect(page).toMatchObject([{ timeRanges: [{ start, end }] }]);
  }),
);

Deno.test(
  "startup and failure events wake a lone summary after retry or stale claim",
  withFixtures(["Admin", "Mongo"], async (admin, { db }) => {
    const mongo = getMongoResource(admin);
    const objects = db.collection("objects");
    const { insertedId } = await objects.insertOne({
      isConversation: true,
      timeRanges: [{ start: new Date(1000), end: new Date(2000) }],
    });
    await retryIndex(db);
    await retryIndex(db);
    const delays: number[] = [];
    const check = (reason: string) =>
      summarization.hasPendingWork!({
        mongo,
        reason,
        freeSlots: 1,
        scheduleRecheck: (ms) => delays.push(ms),
      });
    const fail = (time: number) =>
      objects.updateOne({ _id: insertedId }, {
        $set: {
          _summarizationFailure: {
            status: "failed",
            code: "NO_TRANSCRIPT_TEXT",
            retryAfter: new Date(time).toISOString(),
          },
        },
      });
    const due = Date.now() + 15 * 60_000;
    await fail(due);
    for (const reason of ["mongo.change", "startup"]) {
      const before = Date.now();
      expect(await check(reason)).toBe(0);
      const delay = delays.pop()!;
      expect(delay).toBeGreaterThanOrEqual(due - Date.now());
      expect(delay).toBeLessThanOrEqual(due - before + 1);
    }
    await fail(Date.now() - 1);
    expect(await check("deferred work")).toBe(1);
    expect(delays).toEqual([]);
    const claimTimeout = getJobTimeoutMs("summarization", {});
    const claimedAt = Date.now() - claimTimeout + 60_000;
    await objects.updateOne({ _id: insertedId }, {
      $set: {
        _summarizationClaim: { startedAt: new Date(claimedAt).toISOString() },
      },
    });
    expect(await check("startup")).toBe(0);
    expect(delays).toHaveLength(1);
    expect(delays[0]).toBeGreaterThan(0);
    expect(delays[0]).toBeLessThanOrEqual(60_001);
    await db.collection("workers").updateOne(
      { name: "summarization" },
      { $set: { defaultOverrides: { batchSize: 100 } } },
      { upsert: true },
    );
    const largeBatchStart = Date.now() - 50 * 60_000;
    await objects.updateOne({ _id: insertedId }, {
      $set: {
        _summarizationClaim: { startedAt: new Date(largeBatchStart).toISOString() },
      },
    });
    delays.length = 0;
    const before = Date.now();
    expect(await check("startup")).toBe(0);
    const until = largeBatchStart + getJobTimeoutMs("summarization", { batchSize: 100 });
    expect(delays).toHaveLength(1);
    expect(delays[0]).toBeGreaterThanOrEqual(until - Date.now());
    expect(delays[0]).toBeLessThanOrEqual(until - before + 1);
    await dropRetryIndex(db);
    await dropRetryIndex(db);
  }),
);
