import { expect } from "@std/expect";
import { ObjectId } from "bson";
import creator from "#/workers/transcription_sequence_creator.ts";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { Auth } from "@/lib/auth/core.server.ts";
import { getMongoResource } from "@/lib/mongo/core.server.ts";
import { createSequence } from "@/lib/transcription/create-sequence.server.ts";
import { getTranscriptionResource } from "@/lib/transcription/resource.server.ts";

Deno.test(
  "sequence publication rolls back on interruption and a retry cannot duplicate work",
  withFixtures(["Admin", "Mongo"], async (admin, { db }) => {
    const mongo = await getMongoResource(admin);
    const publish = await getTranscriptionResource(new Auth({
      principal: creator.name,
      policies: creator.policies,
    }));
    const restricted = await getTranscriptionResource(new Auth({
      principal: "transcriber",
      policies: [{ resource: "transcription/audio", action: "transcribe", effect: "allow" }],
    }));
    const originalId = new ObjectId();
    const chunkIds = [new ObjectId(), new ObjectId()];
    const chunks = db.collection("audio_chunks");
    const sequences = await db.createCollection("transcription_sequences");
    await chunks.insertMany(chunkIds.map((_id, index) => ({
      _id,
      original_id: originalId,
      start: new Date(index * 10_000),
      index,
      vad: { has_speech: true },
    })));
    const request = {
      action: "createSequence" as const,
      originalId,
      chunkIds,
      continuation: false,
      partial: false,
    };

    await expect(restricted(request)).rejects.toHaveProperty("status", 403);

    // Stop at the old crash boundary. A second reader must never see
    // unassigned ready work, even before the transaction aborts.
    for (const stopAt of ["insertOne", "updateMany"]) {
      let visible: number | undefined;
      await expect(createSequence(request, async (input) => {
        const result = await mongo(input);
        if (input.action === stopAt) {
          visible = await sequences.countDocuments();
          throw new Error("interrupted publication");
        }
        return result;
      }, db)).rejects.toThrow("interrupted publication");
      expect(visible).toBe(0);
      expect(await sequences.countDocuments()).toBe(0);
      expect(await chunks.countDocuments({ transcription_sequence_id: { $exists: true } })).toBe(0);
    }

    expect(await publish(request)).toMatchObject({ processed: 2 });
    await expect(publish(request)).rejects.toThrow("no longer available");
    expect(await sequences.countDocuments()).toBe(1);
    const ready = await sequences.findOne({ state: "ready" });
    expect(ready).toMatchObject({ fromIndex: 0, toIndex: 1 });
    expect(await chunks.countDocuments({ transcription_sequence_id: ready!._id })).toBe(2);
  }),
);

Deno.test(
  "incremental VAD holds the growing source without delaying another recording",
  withFixtures(["Admin", "Mongo", "MockCallResourceSDK"], async (_, { db }) => {
    const live = new ObjectId();
    const archive = new ObjectId();
    const chunks = db.collection("audio_chunks");
    const sequences = await db.createCollection("transcription_sequences");
    const now = Date.now();
    const run = () => creator.use({
      id: "live",
      data: { type: creator.name },
      updateProgress: async () => {},
    } as any);
    await chunks.insertOne({
      original_id: archive, index: 0, start: new Date(0), vad: { has_speech: true },
    });
    for (const index of [0, 1, 2]) {
      await chunks.insertOne({
        original_id: live, index, start: new Date(now - 30_000 + index * 10_000),
        ingested_at: new Date(now - 20_000 + index * 10_000),
        vad: { has_speech: true },
      });
      expect(await run()).toMatchObject({
        processed: index === 0 ? 1 : 0,
        recheckAt: now + 40_000 + index * 10_000,
        hasMore: false,
      });
      expect(await sequences.countDocuments({ original_id: live })).toBe(0);
    }
    expect(await sequences.countDocuments({ original_id: archive })).toBe(1);
    await chunks.insertOne({
      original_id: live, index: 3, start: new Date(now),
      ingested_at: new Date(now), vad: { has_speech: false },
    });
    expect(await run()).toMatchObject({ processed: 3, hasMore: false });
    expect(await sequences.findOne({ original_id: live }))
      .toMatchObject({ fromIndex: 0, toIndex: 2, chunk_count: 3 });
    expect(await run()).toMatchObject({ processed: 0, hasMore: false });
    expect(await sequences.countDocuments({ original_id: live })).toBe(1);
  }),
);
