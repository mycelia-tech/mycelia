import { expect } from "@std/expect";
import { ObjectId } from "bson";
import type { Db } from "mongodb";
import type { Auth } from "@/lib/auth/core.server.ts";
import {
  enqueueReservedRecording,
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
    await chunks.updateOne({ original_id: first }, {
      $set: { diarized_at: new Date() },
    });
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
