import { up as installFlatIndex } from "#/migrations/0097_flat_transcripts.ts";
import { up as installDirectoryIndexes } from "#/migrations/0096_voice_directory.ts";
import { getObjectsResource } from "@/lib/objects/resource.server.ts";
import { expect } from "@std/expect";
import { ObjectId } from "bson";
import { ResourceManager } from "@/lib/auth/resources.ts";
import { Auth } from "@/lib/auth/core.server.ts";
import {
  getMongoResource,
  withMongoUpdateTransaction,
} from "@/lib/mongo/core.server.ts";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { SpeakerSegmentsResource } from "./resource.server.ts";
import { participantActivity, participantTurns } from "./participants.ts";
import { resumeBlockedSourceIndex } from "./identity-source-index.ts";

Deno.test(
  "voice directory reads only the correct source, links existing people and rejects stale edits",
  withFixtures(["Admin", "Mongo"], async (auth: Auth) => {
    const mongo = await getMongoResource(auth);
    const resource = new SpeakerSegmentsResource();
    const profileId = String(new ObjectId()), personId = String(new ObjectId());
    const original = new ObjectId(), other = new ObjectId();
    const start = new Date(1000), end = new Date(9000);
    await mongo({
      action: "insertOne",
      collection: "speaker_profiles",
      doc: { _id: new ObjectId(profileId), revision: 3 },
    });
    await mongo({
      action: "insertOne",
      collection: "objects",
      doc: { _id: new ObjectId(personId), isPerson: true, name: "Ava" },
    });
    const request = {
      action: "link-person" as const,
      profileId,
      personId,
      previousPersonId: null,
    };
    await resource.use(request, auth);
    await expect(resource.use(request, auth)).rejects.toThrow("changed");
    await expect(
      resource.use({
        ...request,
        previousPersonId: personId,
        personId: String(other),
      }, auth),
    ).rejects.toThrow("unavailable");
    const profile = await mongo({
      action: "findOne",
      collection: "speaker_profiles",
      query: { _id: new ObjectId(profileId) },
    });
    expect(String(profile.personId)).toBe(personId);
    expect(profile.revision).toBe(3);
    await resource.use({
      ...request,
      previousPersonId: personId,
      personId: null,
    }, auth);
    for (const id of [original, other]) {
      const chunk = new ObjectId(), transcript = new ObjectId();
      const text = id === original ? "expected" : "unrelated";
      await mongo({
        action: "insertOne",
        collection: "transcriptions",
        doc: {
          _id: transcript,
          original: id,
          start,
          end,
          segments: [{ start: 1, end: 3, text }],
        },
      });
      await mongo({
        action: "insertOne",
        collection: "conversation_chunks",
        doc: {
          _id: chunk,
          original_id: id,
          start,
          end,
          transcriptionIds: [transcript],
        },
      });
      await mongo({
        action: "insertOne",
        collection: "objects",
        doc: {
          isConversation: true,
          name: text,
          timeRanges: [{ start, end }],
          metadata: { extractedWith: { chunkId: String(chunk) } },
        },
      });
    }
    const page = await participantActivity(mongo, [{
      _id: new ObjectId(),
      original_id: original,
      start,
      end,
    }]);
    expect(page.conversations.map((c) => c.name)).toEqual(["expected"]);
    expect(page.clips[0].text).toBe("expected");
  }),
);

Deno.test(
  "resuming a single observed failure keeps progress and cannot replay",
  withFixtures(["Admin", "Mongo"], async (auth: Auth) => {
    const mongo = await getMongoResource(auth);
    const blockedAt = new Date(5000);
    await mongo({
      action: "insertOne",
      collection: "speaker_identity_source_index",
      doc: {
        _id: "active",
        status: "blocked",
        blockedAt,
        dirtyEpoch: 2,
        activeBuild: { scannedSegments: 500 },
      },
    });
    await expect(resumeBlockedSourceIndex(mongo, new Date(4000))).rejects
      .toThrow("changed");
    const state = await resumeBlockedSourceIndex(mongo, blockedAt);
    expect(state.status).toBe("counting");
    expect(state.dirtyEpoch).toBe(2);
    expect(state.activeBuild.scannedSegments).toBe(500);
    await expect(resumeBlockedSourceIndex(mongo, blockedAt)).rejects.toThrow(
      "changed",
    );
  }),
);

Deno.test(
  "merging people keeps the voice linked to the canonical person",
  withFixtures(["Admin", "Mongo"], async (auth: Auth) => {
    const mongo = await getMongoResource(auth);
    const objects = getObjectsResource(auth);
    const first = await objects({
      action: "create",
      object: { name: "Ava", isPerson: true },
    });
    const second = await objects({
      action: "create",
      object: { name: "Ava Smith", isPerson: true },
    });
    const profile = new ObjectId();
    await mongo({
      action: "insertOne",
      collection: "speaker_profiles",
      doc: { _id: profile, personId: first.insertedId, revision: 2 },
    });
    await objects({
      action: "merge",
      winnerId: String(second.insertedId),
      loserIds: [String(first.insertedId)],
    });
    const saved = await mongo({
      action: "findOne",
      collection: "speaker_profiles",
      query: { _id: profile },
    });
    expect(String(saved.personId)).toBe(String(second.insertedId));
    expect(saved.revision).toBe(2);
  }),
);

Deno.test(
  "a concurrent merge cannot leave a voice linked to a removed person",
  withFixtures(["Admin", "Mongo"], async (auth: Auth) => {
    const mongo = await getMongoResource(auth);
    const objects = getObjectsResource(auth);
    const profile = new ObjectId();
    const create = async (name: string) =>
      (await objects({ action: "create", object: { isPerson: true, name } }))
        .insertedId;
    const loser = await create("A"), winner = await create("B");
    await mongo({
      action: "insertOne",
      collection: "speaker_profiles",
      doc: { _id: profile },
    });
    const [linked, merged] = await Promise.allSettled([
      new SpeakerSegmentsResource().use({
        action: "link-person",
        profileId: String(profile),
        personId: String(loser),
        previousPersonId: null,
      }, auth),
      objects({
        action: "merge",
        winnerId: String(winner),
        loserIds: [String(loser)],
      }),
    ]);
    expect(merged.status).toBe("fulfilled");
    const saved = await mongo({
      action: "findOne",
      collection: "speaker_profiles",
      query: { _id: profile },
    });
    if (linked.status === "fulfilled") {
      expect(String(saved.personId)).toBe(String(winner));
      await expect(objects({ action: "delete", id: String(winner) })).rejects
        .toThrow("Unlink");
    } else {
      expect(linked.reason.message).toContain("unavailable");
      expect(saved.personId).toBeUndefined();
    }
  }),
);

Deno.test(
  "repair updates and index invalidation roll back together on a failed check",
  withFixtures(["Admin", "Mongo"], async (auth: Auth, { db }) => {
    const mongo = await getMongoResource(auth);
    const id = new ObjectId();
    const query = { _id: id };
    const collection = "diarizations";
    await mongo({
      action: "insertOne",
      collection,
      doc: { ...query, lifecycleStatus: "superseded" },
    });
    const change = async () => {
      await mongo({
        action: "updateMany",
        collection,
        query,
        update: { $set: { lifecycleStatus: "active" } },
      });
      await mongo({
        action: "updateOne",
        collection: "speaker_identity_source_index",
        query: { _id: "active" },
        update: { $set: { status: "counting" } },
        options: { upsert: true },
      });
    };
    await expect(withMongoUpdateTransaction(async () => {
      await change();
      throw Error("mismatched count");
    }, db)).rejects.toThrow("mismatched count");
    const segment = () => mongo({ action: "findOne", collection, query });
    const index = () =>
      mongo({
        action: "findOne",
        collection: "speaker_identity_source_index",
        query: { _id: "active" },
      });
    expect((await segment()).lifecycleStatus).toBe("superseded");
    expect(await index()).toBeNull();
    await withMongoUpdateTransaction(change, db);
    expect((await segment()).lifecycleStatus).toBe("active");
    expect((await index()).status).toBe("counting");
  }),
);

Deno.test(
  "manual and automatic candidates page without gaps or duplicate IDs",
  withFixtures(["Admin", "Mongo"], async (auth: Auth, { db }) => {
    const mongo = await getMongoResource(auth);
    await installDirectoryIndexes(db);
    const source = new ObjectId(), profile = new ObjectId();
    const modelSetId = "search-test";
    const turns = Array.from({ length: 251 }, (_, i) => ({
      _id: new ObjectId(),
      original_id: source,
      start: new Date(i * 1000),
      end: new Date(i * 1000 + 500),
      lifecycleStatus: "active",
    }));
    await mongo({
      action: "insertMany",
      collection: "diarizations",
      docs: turns,
    });
    await mongo({
      action: "insertMany",
      collection: "speaker_annotations",
      docs: turns.slice(0, 110).map((t) => ({
        profileId: profile,
        originalId: source,
        start: t.start,
        end: t.end,
      })),
    });
    await mongo({
      action: "insertOne",
      collection: "identity_model_set_heads",
      doc: { embeddingSpaceId: "x", activeModelSetId: modelSetId },
    });
    await mongo({
      action: "insertMany",
      collection: "speaker_identity_projections",
      docs: turns.slice(100).map((t) => ({
        modelSetId,
        segmentId: t._id,
        resolution: "identified",
        profileId: String(profile),
        complete: true,
      })),
    });
    const first = await participantTurns(mongo, String(profile));
    expect(first.segments.length).toBe(240);
    const second = await participantTurns(mongo, String(profile), first.next!);
    expect(second.next).toBeNull();
    expect([...first.segments, ...second.segments].map((t) => String(t._id)))
      .toEqual(turns.map((t) => String(t._id)).reverse());
    expect(
      (await participantTurns(mongo, String(profile), undefined, true)).segments
        .length,
    ).toBe(110);
  }),
);

Deno.test(
  "flat transcript lookup excludes ordinary ASR records and keeps missing or empty segments",
  withFixtures(["Admin", "Mongo"], async (_auth: Auth, { db }) => {
    await installDirectoryIndexes(db);
    await installFlatIndex(db);
    const docs = db.collection("transcriptions");
    await docs.insertMany([
      { text: "flat" },
      { text: "empty", segments: [] },
      { text: "segmented", segments: [{ text: "segmented" }] },
    ]);
    const cursor = docs.find({
      text: { $type: "string" },
      segments: { $in: [null, []] },
      "segments.0": { $exists: false },
    }).hint("flat_transcripts_by_date");
    const stats = (await cursor.explain("executionStats")).executionStats;
    expect(stats.totalDocsExamined).toBe(2);
    expect(stats.nReturned).toBe(2);
  }),
);

Deno.test("activity permission grants neither person edits nor index or archive changes", async () => {
  const manager = new ResourceManager();
  const resource = new SpeakerSegmentsResource();
  const reader = new Auth({
    principal: "activity-reader",
    policies: [{
      effect: "allow",
      resource: "speaker-segments",
      action: "participant-activity",
    }],
  });
  const profileId = String(new ObjectId());
  await manager.ensureAllowed(
    reader,
    ...resource.extractActions({
      action: "participant-activity",
      profileId,
    }),
  );
  for (
    const request of [
      {
        action: "link-person",
        profileId,
        previousPersonId: null,
        personId: String(new ObjectId()),
      },
      { action: "resume-source-index", blockedAt: new Date() },
      {
        action: "repair-empty-activation",
        runId: "test",
        confirmation: "test",
      },
    ] as const
  ) {
    const actions = resource.extractActions(
      resource.schemas.request.parse(request),
    );
    const result = await manager.ensureAllowed(reader, ...actions).catch((e) =>
      e
    );
    expect(result).toBeInstanceOf(Response);
    expect(result.status).toBe(403);
  }
});

Deno.test(
  "manual Telegram links survive person merges and prevent accidental deletion",
  withFixtures(["Admin", "Mongo"], async (auth: Auth) => {
    const { archiveDB, tables } = await import("../telegram/db.ts");
    const { links } = tables(await archiveDB());
    const objects = getObjectsResource(auth);
    const create = async (name: string) =>
      String((await objects({ action: "create", object: { name, isPerson: true } })).insertedId);
    const winnerId = await create("Taylor"), loser = await create("T.");
    const merge = () => objects({ action: "merge", winnerId, loserIds: [loser] });
    await links.insertMany([{ _id: "42", personId: loser }, { _id: "43", personId: winnerId }]);
    try {
      await expect(merge()).rejects.toThrow("conflicting Telegram");
      await links.deleteOne({ _id: "43" });
      await merge();
      expect((await links.findOne({ _id: "42" }))?.personId).toBe(winnerId);
      await expect(objects({ action: "delete", id: winnerId })).rejects.toThrow("Unlink the Telegram");
      await links.deleteOne({ _id: "42" });
      expect((await objects({ action: "delete", id: winnerId })).deletedCount).toBe(1);
    } finally {
      await links.deleteMany({ personId: { $in: [winnerId, loser] } });
    }
  }),
);
