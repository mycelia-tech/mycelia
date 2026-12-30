// Set DENO_ENV to test to use shorter debounce
Deno.env.set("DENO_ENV", "test");

import { expect } from "@std/expect";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { getMongoResource } from "@/lib/mongo/core.server.ts";
import { ObjectId } from "bson";
import type { Db } from "mongodb";
import { up as sequenceRange } from "#/migrations/0008_update_transcription_sequences_range.ts";
import { up as chunkLookup } from "#/migrations/0009_audio_chunks_original_index.ts";
import { up as pendingChunks } from "#/migrations/0089_audio_sequence_pending_start_index.ts";
import transcription_sequence_creator from "#/workers/transcription_sequence_creator.ts";

Deno.test(
  "Sequence Creator - Single chunk with neighbor (index-1)",
  withFixtures([
    "Admin",
    "Mongo",
    "Migrations",
    "MockCallResourceSDK",
  ], async (admin, mongo) => {
    const { db } = mongo;
    const mongoResource = await getMongoResource(admin);

    await db.createCollection("audio_chunks");
    await db.createCollection("transcription_sequences");

    const originalId = new ObjectId();

    const chunk4Start = new Date();
    // Insert chunk 4 (NO SPEECH)
    await mongoResource({
      action: "insertOne",
      collection: "audio_chunks",
      doc: {
        _id: new ObjectId(),
        original_id: originalId,
        index: 4,
        start: chunk4Start,
        vad: { has_speech: false },
        data: new Uint8Array([0]),
      },
    });

    // Insert chunk 5 (HAS SPEECH)
    const chunk5Id = new ObjectId();
    const chunk5Start = new Date(chunk4Start.getTime() + 9800);
    await mongoResource({
      action: "insertOne",
      collection: "audio_chunks",
      doc: {
        _id: chunk5Id,
        original_id: originalId,
        index: 5,
        start: chunk5Start,
        vad: { has_speech: true },
        data: new Uint8Array([0]),
      },
    });

    // Run worker
    await transcription_sequence_creator.use({
      data: { type: "transcription_sequence_creator" },
      updateProgress: async () => {},
    } as any);

    // Verify: Should create 1 sequence with 2 chunks (4 and 5)
    const sequences = await db.collection("transcription_sequences").find({}).toArray();
    expect(sequences.length).toBe(1);
    expect(sequences[0].fromIndex).toBe(4);
    expect(sequences[0].toIndex).toBe(5);
    expect(sequences[0].chunk_count).toBe(2);
    
    // The actual neighbor start is the origin for ASR timestamps.
    expect(sequences[0].start.getTime()).toBe(chunk4Start.getTime());

    // Both chunks should be marked with sequence ID
    const markedChunks = await db.collection("audio_chunks")
      .find({ transcription_sequence_id: sequences[0]._id })
      .toArray();
    expect(markedChunks.length).toBe(2);
    
    const indices = markedChunks.map((c: any) => c.index).sort();
    expect(indices).toEqual([4, 5]);
  }),
);

Deno.test(
  "Sequence Creator - Single chunk at index 0 (no neighbor)",
  withFixtures([
    "Admin",
    "Mongo",
    "Migrations",
    "MockCallResourceSDK",
  ], async (admin, mongo) => {
    const { db } = mongo;
    const mongoResource = await getMongoResource(admin);

    await db.createCollection("audio_chunks");
    await db.createCollection("transcription_sequences");

    const originalId = new ObjectId();

    // Insert chunk 0 (HAS SPEECH)
    await mongoResource({
      action: "insertOne",
      collection: "audio_chunks",
      doc: {
        _id: new ObjectId(),
        original_id: originalId,
        index: 0,
        start: new Date(Date.now()),
        vad: { has_speech: true },
        data: new Uint8Array([0]),
      },
    });

    // Run worker
    await transcription_sequence_creator.use({
      data: { type: "transcription_sequence_creator" },
      updateProgress: async () => {},
    } as any);

    // Verify: Should create 1 sequence with only 1 chunk (0)
    const sequences = await db.collection("transcription_sequences").find({}).toArray();
    expect(sequences.length).toBe(1);
    expect(sequences[0].fromIndex).toBe(0);
    expect(sequences[0].toIndex).toBe(0);
    expect(sequences[0].chunk_count).toBe(1);
  }),
);

// The first two cases above run the full migration chain. The incremental
// cases only need the range, neighbor lookup and pending-work indexes.
async function createSequenceIndexes(db: Db) {
  await sequenceRange(db, db.client);
  await chunkLookup(db, db.client);
  await pendingChunks(db);
}

Deno.test(
  "Sequence Creator - incremental VAD updates never replay earlier speech",
  withFixtures(["Admin", "Mongo", "MockCallResourceSDK"], async (_admin, { db }: { db: Db }) => {
    await createSequenceIndexes(db);
    const original_id = new ObjectId();
    const chunks = db.collection("audio_chunks");
    const arrive = async (...indices: number[]) => {
      await chunks.insertMany(indices.map((index) => ({
        original_id,
        index,
        start: new Date(index * 10000),
        vad: { has_speech: true },
      })));
      const result = await transcription_sequence_creator.use({
        data: { type: "transcription_sequence_creator" },
        updateProgress: async () => {},
      } as any);
      expect(result.processed).toBe(indices.length);
    };

    await arrive(0, 1);
    await arrive(2);
    await arrive(3);
    const sequences = await db.collection("transcription_sequences")
      .find({ original_id }).sort({ fromIndex: 1 }).toArray();
    expect(sequences.map((s) => [s.fromIndex, s.toIndex, s.chunk_count]))
      .toEqual([[0, 1, 2], [2, 2, 1], [3, 3, 1]]);
    for (const s of sequences) {
      expect(await chunks.countDocuments({ transcription_sequence_id: s._id }))
        .toBe(s.chunk_count);
    }
  }),
);

Deno.test(
  "Sequence Creator - ignore absent, busy, invalid or already assigned neighbors",
  withFixtures(["Admin", "Mongo", "MockCallResourceSDK"], async (_admin, { db }: { db: Db }) => {
    await createSequenceIndexes(db);
    const cases = [
      { original_id: new ObjectId() },
      { processing_by: "other" },
      { transcription_sequence_id: null },
      { transcription_sequence_id: new ObjectId() },
      { transcribed_at: new Date() },
      { vad: null },
      { vad: { has_speech: false, error: "decode failed" } },
    ];
    for (const fields of cases) {
      const original_id = new ObjectId();
      await db.collection("audio_chunks").insertMany([
        { original_id, index: 0, start: new Date(0), vad: { has_speech: false }, ...fields },
        { original_id, index: 1, start: new Date(10000), vad: { has_speech: true } },
      ]);
    }
    const result = await transcription_sequence_creator.use({
      data: { type: "transcription_sequence_creator" },
      updateProgress: async () => {},
    } as any);
    expect(result.processed).toBe(cases.length);
    expect(await db.collection("transcription_sequences").countDocuments({
      fromIndex: 1, toIndex: 1, start: new Date(10000), chunk_count: 1,
    })).toBe(cases.length);
  }),
);
