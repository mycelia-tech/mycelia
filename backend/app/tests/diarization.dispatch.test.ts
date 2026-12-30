import { expect } from "@std/expect";
import { ObjectId } from "bson";
import { DelayedError, Worker } from "bullmq";
import { stub } from "@std/testing/mock";
import { redis } from "@/lib/redis.ts";
import {
  enqueueJob,
  ensureManualDiarizatorSlot,
  getDiarizatorProviderLoad,
  getQueue,
  getReservedDiarizatorQueueJobCount,
} from "@/lib/jobs/queue.ts";
import { releaseStaleAudioChunkClaims } from "@/lib/jobs/audio-claim-reaper.ts";
import { processJob } from "@/lib/jobs/processor.ts";
import {
  enqueueDiarizationSlot,
  triggerManager,
} from "@/lib/jobs/trigger-manager.ts";
import { invalidateExternalServicesHealthCache } from "@/lib/jobs/service-health.ts";
import "@/lib/jobs/tests/fixtures.ts";
import diarization from "#/workers/diarization.ts";
import type { Db } from "mongodb";
import type { Auth } from "@/lib/auth/core.server.ts";
import {
  enqueueReservedRecording,
  needsManualHandoffRetry,
  NoRecordingAvailable,
  releaseRecording,
  reserveRecording,
} from "@/lib/jobs/diarization-dispatch.ts";
import { getMongoResource } from "@/lib/mongo/core.server.ts";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { up as workIndexes } from "#/migrations/0040_diarization_work_indexes.ts";
import { up as backlogIndex } from "#/migrations/0048_diarization_ready_backlog_index.ts";
import { up as leaseIndexes } from "#/migrations/0055_diarization_recording_leases.ts";

async function createIndexes(db: Db) {
  await workIndexes(db);
  await backlogIndex(db);
  await leaseIndexes(db);
}

function chunk(originalId: ObjectId, index: number) {
  return {
    original_id: originalId,
    index,
    start: new Date(index * 10_000),
    vad: { has_speech: true },
  };
}

const archive = { type: "diarization", mode: "missing", campaignId: "archive" };

Deno.test(
  "one recording with many ready chunks commits only one concurrent archive job",
  withFixtures(["Admin", "Mongo"], async (admin: Auth, { db }: { db: Db }) => {
    await createIndexes(db);
    const mongo = getMongoResource(admin);
    const original = new ObjectId();
    await db.collection("audio_chunks").insertMany(
      Array.from({ length: 100 }, (_, index) => chunk(original, index)),
    );
    const commits: string[] = [];
    const results = await Promise.allSettled(
      Array.from({ length: 3 }, () => {
        const id = new ObjectId().toHexString();
        return enqueueReservedRecording(mongo, archive, id, 3, async () => {
          commits.push(id);
          return id;
        });
      }),
    );
    expect(commits).toHaveLength(1);
    expect(results.filter((r) => r.status === "fulfilled")).toEqual([
      { status: "fulfilled", value: commits[0] },
    ]);
    for (const result of results) {
      if (result.status === "rejected") {
        expect(result.reason).toBeInstanceOf(NoRecordingAvailable);
      }
    }
    const lease = await db.collection("diarization_recording_leases")
      .findOne({ _id: original });
    expect(lease?.jobId).toBe(commits[0]);
  }),
);

Deno.test(
  "refill skips a campaign whose only recording already has a lease",
  withFixtures(["Admin", "Mongo"], async (admin: Auth, { db }: { db: Db }) => {
    await createIndexes(db);
    const mongo = getMongoResource(admin);
    const fresh = chunk(new ObjectId(), 1);
    const older = chunk(new ObjectId(), 0);
    await db.collection("audio_chunks").insertMany([fresh, older]);
    const select = (previousJobData?: Record<string, unknown>) =>
      diarization.getTriggerJobData!({}, "pool-refill", { mongo, previousJobData });
    const first = await select();
    expect(await select(first)).toEqual(first);
    const campaigns = db.collection("diarization_campaigns");
    await campaigns.insertMany([fresh, older].map(({ start }, index) => ({
      mode: "missing",
      campaignId: index ? "older" : "fresh",
      range: { start, end: start },
      updatedAt: start,
      status: "running",
    })));
    const selected = await select();
    expect(selected.campaignId).toBe("fresh");
    const lease = await reserveRecording(
      mongo, { ...archive, ...selected }, "first", "queued", 2,
    );
    expect(lease?.originalId).toEqual(fresh.original_id);
    expect(await diarization.hasPendingWork!({ mongo, reason: "startup" })).toBe(true);
    const next = await select(selected);
    expect(next.campaignId).toBe("older");
    // The manual reservation won after preflight. Try the stale selection
    // against the actual admission path, then reselect in the same slot.
    const attempts: unknown[] = [];
    const second = await enqueueDiarizationSlot(
      selected,
      async () => await select(selected),
      (data) => {
        attempts.push(data.campaignId);
        return enqueueReservedRecording(
          mongo, { ...archive, ...data }, "second", 2, async () => data.campaignId,
        );
      },
    );
    expect(attempts).toEqual(["fresh", "older"]);
    expect(second).toBe("older");
    const occupied = await db.collection("diarization_recording_leases")
      .findOne({ jobId: "second" });
    expect(occupied?._id).toEqual(older.original_id);
    expect(await diarization.hasPendingWork!({ mongo, reason: "startup" })).toBe(false);
    expect(await campaigns.countDocuments({ status: "running" })).toBe(2);
    await releaseRecording(mongo, lease!);
    expect((await select()).campaignId).toBe("fresh");
  }),
);

Deno.test(
  "failed enqueue frees the recording and delayed dispatch rechecks expired work",
  withFixtures(["Admin", "Mongo"], async (admin: Auth, { db }: { db: Db }) => {
    await createIndexes(db);
    const mongo = getMongoResource(admin);
    const chunks = db.collection("audio_chunks");
    const leases = db.collection("diarization_recording_leases");
    const first = new ObjectId();
    await chunks.insertOne(chunk(first, 0));
    const failedId = new ObjectId().toHexString();
    await expect(
      enqueueReservedRecording(mongo, archive, failedId, 1, async () => {
        throw new Error("queue unavailable");
      }),
    ).rejects.toThrow("queue unavailable");
    expect(await leases.countDocuments()).toBe(0);

    const id = new ObjectId().toHexString();
    await enqueueReservedRecording(mongo, archive, id, 1, async () => id);
    await leases.updateOne({ jobId: id }, { $set: { expiresAt: new Date(0) } });
    const expired = { success: true, processed: 0, recordingLeaseBusyOriginals: 1 };
    expect(await needsManualHandoffRetry(mongo, archive, expired)).toBe(true);
    expect(await needsManualHandoffRetry(mongo, archive, {
      ...expired,
      processed: 1,
    })).toBe(false);
    await chunks.updateOne({ original_id: first }, {
      $set: { diarized_at: new Date() },
    });
    expect(await needsManualHandoffRetry(mongo, archive, expired)).toBe(false);
    const second = new ObjectId();
    await chunks.insertOne(chunk(second, 1));
    const dispatch = await reserveRecording(mongo, archive, id, "dispatch", 1);
    expect(dispatch?.originalId.equals(second)).toBe(true);
  }),
);

Deno.test(
  "archive dispatch fills independent lanes and preserves ownership across handoff",
  withFixtures(["Admin", "Mongo"], async (admin: Auth, { db }: { db: Db }) => {
    await createIndexes(db);
    const mongo = getMongoResource(admin);
    const originals = [new ObjectId(), new ObjectId(), new ObjectId()];
    await db.collection("audio_chunks").insertMany(
      originals.flatMap((id) => [chunk(id, 0), chunk(id, 1)]),
    );
    const jobs = originals.map(() => new ObjectId().toHexString());
    const queued = await Promise.all(
      jobs.map((id) => reserveRecording(mongo, archive, id, "queued", 3)),
    );
    expect(queued.map((lease) => lease?.originalId.toHexString()).sort())
      .toEqual(originals.map((id) => id.toHexString()).sort());
    // A spare provider cannot run a second copy of an occupied recording.
    const extraJob = new ObjectId().toHexString();
    expect(await reserveRecording(mongo, archive, extraJob, "queued", 4))
      .toBeNull();

    const prior = queued[0]!;
    const dispatch = await reserveRecording(
      mongo,
      archive,
      jobs[0],
      "dispatch",
      3,
    );
    expect(dispatch?.originalId.equals(prior.originalId)).toBe(true);
    expect(dispatch?.owner).toBe(`dispatch:${jobs[0]}`);
    expect(dispatch?.token).not.toBe(prior.token);
    await releaseRecording(mongo, prior);
    const leases = db.collection("diarization_recording_leases");
    expect((await leases.findOne({ _id: prior.originalId }))?.token)
      .toBe(dispatch!.token);

    // A late cleanup from Deno cannot remove the lease adopted by Python.
    await leases.updateOne(
      { _id: prior.originalId, token: dispatch!.token },
      { $set: { owner: "python", token: "rotated" } },
    );
    await releaseRecording(mongo, dispatch!);
    expect((await leases.findOne({ _id: prior.originalId }))?.token)
      .toBe("rotated");
    await releaseRecording(mongo, queued[1]!);
    expect(await reserveRecording(mongo, archive, extraJob, "queued", 1))
      .toBeNull();
    const replacement = await reserveRecording(
      mongo,
      archive,
      extraJob,
      "queued",
      3,
    );
    expect(replacement?.originalId.equals(queued[1]!.originalId)).toBe(true);
  }),
);

Deno.test(
  "archive dispatch respects the cursor, range, retry and stale lease boundaries",
  withFixtures(["Admin", "Mongo"], async (admin: Auth, { db }: { db: Db }) => {
    await createIndexes(db);
    const mongo = getMongoResource(admin);
    const ready = new ObjectId();
    await db.collection("audio_chunks").insertMany([
      chunk(new ObjectId(), 0),
      chunk(new ObjectId(), 1),
      { ...chunk(new ObjectId(), 2), processing_by: "other" },
      { ...chunk(new ObjectId(), 3), diarized_at: new Date() },
      { ...chunk(new ObjectId(), 4), vad: { has_speech: false } },
      {
        ...chunk(new ObjectId(), 5),
        diarizationFailure: { status: "needs_attention" },
      },
      {
        ...chunk(new ObjectId(), 6),
        diarizationFailure: { retryAt: new Date(Date.now() + 60_000) },
      },
      chunk(ready, 7),
      chunk(new ObjectId(), 8),
    ]);
    await db.collection("diarization_recording_leases").insertOne({
      _id: ready,
      owner: "crashed",
      token: "expired",
      expiresAt: new Date(Date.now() - 1_000),
    });
    const data = {
      ...archive,
      start: new Date(0).toISOString(),
      cursor: new Date(10_000).toISOString(),
      end: new Date(70_000).toISOString(),
    };
    const claim = () =>
      reserveRecording(
        mongo,
        data,
        new ObjectId().toHexString(),
        "dispatch",
        3,
      );
    const lease = await claim();
    expect(lease?.originalId.equals(ready)).toBe(true);
    expect(await claim()).toBeNull();
  }),
);

Deno.test(
  "simultaneous dispatch and admission for disjoint ranges share the Eco budget",
  withFixtures(["Admin", "Mongo"], async (admin, { db }) => {
    await createIndexes(db);
    const mongo = getMongoResource(admin);
    const starts = [0, 1, 2].map((index) => chunk(new ObjectId(), index));
    await db.collection("audio_chunks").insertMany(starts);
    const winners = await Promise.all(
      starts.map(({ start }, index) =>
        reserveRecording(
          mongo,
          { ...archive, start, end: start },
          String(new ObjectId()),
          index === 0 ? "queued" : "dispatch",
          1,
        )
      ),
    );
    expect(winners.filter(Boolean)).toHaveLength(1);
    expect(await db.collection("diarization_recording_leases").countDocuments())
      .toBe(1);
  }),
);

Deno.test(
  "startup arms a wakeup for an interrupted reservation and later audio retry",
  withFixtures(["Admin", "Mongo"], async (admin, { db }) => {
    await createIndexes(db);
    const mongo = getMongoResource(admin);
    const recording = new ObjectId();
    const retryAt = new Date(Date.now() + 180_000);
    await db.collection("audio_chunks").insertMany([
      chunk(recording, 0),
      {
        ...chunk(new ObjectId(), 1),
        diarizationFailure: { status: "will_retry", retryAt },
      },
    ]);
    const lease = await reserveRecording(mongo, archive, "lost", "queued", 1);
    expect(lease?.originalId.equals(recording)).toBe(true);
    const leases = db.collection("diarization_recording_leases");
    const expiry = (await leases.findOne({ _id: recording }))!.expiresAt;
    const checks: number[] = [];
    expect(
      await diarization.hasPendingWork!({
        mongo,
        reason: "startup",
        scheduleRecheck: (ms) => checks.push(Date.now() + ms),
      }),
    ).toBe(true);
    expect(await reserveRecording(mongo, archive, "next", "queued", 1))
      .toBeNull();
    expect(checks).toHaveLength(2);
    expect(Math.abs(checks[0] - +expiry)).toBeLessThan(1000);
    expect(Math.abs(checks[1] - +retryAt)).toBeLessThan(1000);
    await leases.updateOne({ _id: recording }, {
      $set: { expiresAt: new Date(0) },
    });
    const next = await reserveRecording(mongo, archive, "next", "queued", 1);
    expect(next?.originalId.equals(recording)).toBe(true);
  }),
);

Deno.test(
  "clearing a stale Python claim requests a refill after the recording lease expires",
  withFixtures(["Admin", "Mongo"], async (admin: Auth, { db }: { db: Db }) => {
    await createIndexes(db);
    const mongo = getMongoResource(admin);
    const original = new ObjectId();
    await db.collection("audio_chunks").insertOne({
      ...chunk(original, 0),
      processing_by: "dead-worker",
      claimed_at: new Date(0),
    });
    expect(await reserveRecording(mongo, archive, "a", "queued", 1)).toBeNull();
    const events: string[] = [];
    const refill = (reason: string) => events.push(reason);
    expect(await releaseStaleAudioChunkClaims(mongo, refill)).toBe(1);
    expect(await releaseStaleAudioChunkClaims(mongo, refill)).toBe(0);
    expect(events).toEqual(["stale audio claims released"]);
    const lease = await reserveRecording(mongo, archive, "b", "queued", 1);
    expect(lease?.originalId.equals(original)).toBe(true);
  }),
);

async function setupEco(db: Db, providerConcurrency = 2) {
  await createIndexes(db);
  await db.collection("configs").insertOne({
    _id: new ObjectId("0".repeat(24)),
    diarizationMode: "eco",
    workers: { diarization: { concurrency: 2, triggerIntervalSeconds: 0 } },
    diarizationProfiles: {
      includeEnvironment: false,
      profiles: [{
        id: "fixture",
        name: "mock",
        baseUrl: "http://127.0.0.1:1",
        enabled: true,
        readinessMode: "strict",
        priority: 1,
        concurrency: providerConcurrency,
      }],
    },
  });
  invalidateExternalServicesHealthCache();
}

Deno.test(
  "a second offline health probe rearms diarization even with zero provider slots",
  withFixtures(
    ["Admin", "Mongo", "JobQueue", "MockFetch"],
    async (_, { db }, _queue, mock) => {
      await setupEco(db);
      await db.collection("audio_chunks").insertOne(chunk(new ObjectId(), 0));
      mock.addMock(
        /.*/,
        () => Response.json({ ready: false }, { status: 503 }),
      );
      const wakeups: number[] = [];
      using _retry = stub(triggerManager, "scheduleRecheck", (name, ms) => {
        if (name === "diarization") {
          wakeups.push(ms);
        }
      });
      try {
        await triggerManager.start();
        await triggerManager.triggerNow("diarization", "health retry");
        expect(wakeups).toEqual([60_000]);
        expect(
          await db.collection("jobs").countDocuments({ type: "diarization" }),
        ).toBe(0);
      } finally {
        await triggerManager.stop();
        invalidateExternalServicesHealthCache();
      }
    },
  ),
);

Deno.test(
  "Eco defers the same locked manual job until its requested range can run",
  withFixtures(
    ["Admin", "Mongo", "JobQueue", "MockFetch"],
    async (admin, { db }, _, mock) => {
      await setupEco(db, 1);
      let offline = false;
      mock.addMock(
        /.*/,
        () =>
          offline
            ? Response.json({ ready: false }, { status: 503 })
            : Response.json({
              ready: true,
              status: "ok",
              modelsLoaded: true,
              modelVersion: "lab",
              embeddingSpaceId: "space",
              modelId: "fixture",
              data: [{ id: "mock" }],
            }),
      );
      const mongo = getMongoResource(admin);
      const queue = getQueue("diarization");
      const jobId = String(new ObjectId());
      const a = chunk(new ObjectId(), 0);
      const b = chunk(new ObjectId(), 1);
      await db.collection("audio_chunks").insertMany([a, b]);
      const lease = await reserveRecording(
        mongo,
        { ...archive, end: a.start },
        "busy",
        "dispatch",
        1,
      );
      if (!lease) throw new Error("Expected a busy recording");
      const worker = new Worker(queue.name, null, {
        connection: redis,
        autorun: false,
      });
      const token = crypto.randomUUID();
      let active;
      try {
        const start = b.start.toISOString();
        const end = new Date(+b.start + 10_000).toISOString();
        const result = await enqueueJob(
          {
            type: "diarization",
            mode: "missing",
            start,
            end,
          },
          { jobId, priority: 7, trigger: { type: "manual" } },
          admin,
        );
        expect(result.id).toBe(jobId);
        active = await worker.getNextJob(token, { block: false });
        if (!active) throw new Error("Expected an active manual request");
        expect(active.id).toBe(jobId);
        const filter = { _id: new ObjectId(jobId) };
        await db.collection("jobs").updateOne(filter, {
          $set: { state: "active", startedAt: new Date() },
        });
        await expect(processJob(active)).rejects.toBeInstanceOf(DelayedError);
        expect(await active.getState()).toBe("delayed");
        expect(await db.collection("jobs").findOne(filter)).toMatchObject({
          state: "waiting",
          trigger: { type: "manual" },
          delayedRecovery: { reason: "diarization_recording_busy" },
        });
        expect(await getDiarizatorProviderLoad()).toEqual({});
        expect(await getReservedDiarizatorQueueJobCount("diarization")).toBe(0);
        await releaseRecording(mongo, lease);

        // With one attempt configured, an execution-time health error must
        // defer the original job again, not lose the manual range to failed.
        offline = true;
        invalidateExternalServicesHealthCache();
        await active.promote();
        active = await worker.getNextJob(token, { block: false });
        if (!active) throw new Error("Missing retry during outage");
        await db.collection("jobs").updateOne(filter, {
          $set: { state: "active", startedAt: new Date() },
        });
        await expect(processJob(active)).rejects.toBeInstanceOf(DelayedError);
        expect(await active.getState()).toBe("delayed");
        expect(await db.collection("jobs").findOne(filter)).toMatchObject({
          state: "waiting",
          trigger: { type: "manual" },
          delayedRecovery: { reason: "diarization_provider_unavailable" },
        });
        expect(await getDiarizatorProviderLoad()).toEqual({});

        // A different ready request can use the only provider while we wait.
        offline = false;
        invalidateExternalServicesHealthCache();
        const other = await enqueueJob(
          { type: "diarization", mode: "missing", end: a.start.toISOString() },
          { priority: 9, trigger: { type: "manual" } },
          admin,
        );
        expect(await getDiarizatorProviderLoad()).toEqual({ fixture: 1 });
        expect(await getReservedDiarizatorQueueJobCount("diarization")).toBe(1);
        await active.promote();
        active = await worker.getNextJob(token, { block: false });
        if (!active) throw new Error("Missing retry during contention");
        expect(active.id).toBe(jobId);
        await db.collection("jobs").updateOne(filter, {
          $set: { state: "active", startedAt: new Date() },
        });
        await expect(processJob(active)).rejects.toBeInstanceOf(DelayedError);
        expect(await getDiarizatorProviderLoad()).toEqual({ fixture: 1 });
        expect(await queue.remove(other.id!)).toBe(1);

        await active.promote();
        active = await worker.getNextJob(token, { block: false });
        if (!active) throw new Error("Missing deferred request");
        expect(active.id).toBe(jobId);
        expect(active.opts.priority).toBe(7);
        expect(active.data).toMatchObject({
          start,
          end,
          routingContext: { providerProfileId: "fixture" },
        });
        expect(await ensureManualDiarizatorSlot(active)).toBe(true);
        expect(await getDiarizatorProviderLoad()).toEqual({ fixture: 1 });
        expect(await getReservedDiarizatorQueueJobCount("diarization")).toBe(1);
        expect(active.data._diarizatorSlotReleased).toBeUndefined();
        const resumed = await reserveRecording(
          mongo,
          active.data,
          jobId,
          "dispatch",
          1,
        );
        expect(resumed?.originalId.equals(b.original_id)).toBe(true);
      } finally {
        if (active && await active.getState() === "active") {
          await active.moveToCompleted({}, token, false);
        }
        await worker.close(true);
        await queue.remove(jobId);
        await releaseRecording(mongo, lease);
        invalidateExternalServicesHealthCache();
      }
    },
  ),
);
