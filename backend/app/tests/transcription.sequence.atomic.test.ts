import { expect } from "@std/expect";
import { ObjectId } from "bson";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { getMongoResource } from "@/lib/mongo/core.server.ts";
import { createSequence } from "@/lib/transcription/create-sequence.server.ts";
import { getTranscriptionResource } from "@/lib/transcription/resource.server.ts";

Deno.test(
  "sequence publication rolls back on interruption and a retry cannot duplicate work",
  withFixtures(["Admin", "Mongo"], async (admin, { db }) => {
    const mongo = await getMongoResource(admin);
    const publish = await getTranscriptionResource(admin);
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
