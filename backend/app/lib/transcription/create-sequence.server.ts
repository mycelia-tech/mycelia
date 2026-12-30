import { ObjectId } from "bson";
import type { Db } from "mongodb";
import { z } from "zod";
import { TIMELINE_DENSITY_SOURCE_WRITE_TIMEOUT_MS } from "@/lib/timeline/density-write.ts";
import { zObjectId } from "@myceliasdk/zod-json-schema.ts";
import { MAX_GAP_MS, MAX_SEQUENCE_LENGTH } from "@/lib/transcription-constants.ts";
import {
  type getMongoResource,
  withMongoUpdateTransaction,
} from "@/lib/mongo/core.server.ts";

export const createSequenceRequest = z.object({
  action: z.literal("createSequence"),
  originalId: zObjectId(),
  chunkIds: z.array(zObjectId()).min(1).max(MAX_SEQUENCE_LENGTH),
  partial: z.boolean(),
  continuation: z.boolean(),
});

type Chunk = {
  _id: ObjectId;
  index: number;
  start: Date;
  vad?: { has_speech?: boolean; error?: string };
};

// A ready sequence must never become visible to ASR before its ownership
// records. Derive the range from authorized Mongo reads, not client metadata.
export async function createSequence(
  input: z.infer<typeof createSequenceRequest>,
  mongo: Awaited<ReturnType<typeof getMongoResource>>,
  db: Db,
) {
  if (input.partial && input.chunkIds.length !== MAX_SEQUENCE_LENGTH) {
    throw new Error("Invalid partial sequence length");
  }
  const available = {
    original_id: input.originalId,
    processing_by: null,
    transcribed_at: null,
    transcription_sequence_id: { $exists: false },
  };
  return await withMongoUpdateTransaction(async () => {
    const chunks = await mongo({
      action: "find",
      collection: "audio_chunks",
      query: { ...available, _id: { $in: input.chunkIds } },
      options: {
        projection: { _id: 1, index: 1, start: 1, "vad.has_speech": 1, "vad.error": 1 },
        sort: { index: 1 },
        limit: input.chunkIds.length,
      },
    }) as Chunk[];
    if (chunks.length !== input.chunkIds.length) {
      throw new Error("Sequence chunks are no longer available");
    }
    for (const [i, chunk] of chunks.entries()) {
      const leadingSilence = i === 0 && chunks.length === 2 &&
        chunk.vad?.has_speech === false && chunk.vad.error == null;
      const gap = i ? +new Date(chunk.start) - +new Date(chunks[i - 1].start) : 0;
      if (
        (!leadingSilence && chunk.vad?.has_speech !== true) ||
        !Number.isInteger(chunk.index) || chunk.start == null ||
        !Number.isFinite(+new Date(chunk.start)) ||
        (i && (chunk.index !== chunks[i - 1].index + 1 || gap < 0 || gap > MAX_GAP_MS))
      ) throw new Error("Invalid sequence of audio chunks");
    }

    const sequenceId = new ObjectId();
    const first = chunks[0];
    const last = chunks[chunks.length - 1];
    await mongo({
      action: "insertOne",
      collection: "transcription_sequences",
      doc: {
        _id: sequenceId,
        original_id: input.originalId,
        fromIndex: first.index,
        toIndex: last.index,
        chunk_count: chunks.length,
        start: first.start,
        end: last.start,
        state: "ready",
        createdAt: new Date(),
        is_continuation: input.continuation,
      },
    });

    // The overlap is input context here and belongs to the continuation.
    const owned = input.partial ? chunks.slice(1) : chunks;
    const result = await mongo({
      action: "updateMany",
      collection: "audio_chunks",
      query: { ...available, _id: { $in: owned.map((chunk) => chunk._id) } },
      update: { $set: { transcription_sequence_id: sequenceId } },
    }) as { matchedCount: number };
    if (result.matchedCount !== owned.length) {
      throw new Error("Sequence ownership changed during assignment");
    }
    return { processed: owned.length };
  }, db, { timeoutMS: TIMELINE_DENSITY_SOURCE_WRITE_TIMEOUT_MS });
}
