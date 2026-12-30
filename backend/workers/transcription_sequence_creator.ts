import { pendingWorkChangeFilter } from "@/lib/jobs/pending-work.ts";
import { z } from "zod";
import type { ObjectId } from "mongodb";
import type { JobCapability } from "@/lib/jobs/job-registry.ts";
import { env } from "#/env.ts";
import { callResource } from "@myceliasdk/resources.ts";

import {
  CLOSE_AFTER_MS,
  MAX_GAP_MS,
  MAX_SEQUENCE_LENGTH,
} from "@/lib/transcription-constants.ts";
import { mongoCursor } from "@/lib/mongo/cursor.ts";
import { getTriggerTiming } from "@/lib/jobs/trigger-config.ts";

export const schema = z.object({
  type: z.literal("transcription_sequence_creator"),
});

interface SpeechSequence {
  originalId: ObjectId;
  chunks: any[]; // Chunks in reverse chronological order (as added)
  isPartial: boolean; // True if sequence was split due to reaching MAX_LENGTH
  isContinuation: boolean; // True if this is a continuation of a previous sequence
}

export const transcriptionSequencePendingQuery = {
  "vad.has_speech": true,
  transcribed_at: { $eq: null },
  processing_by: { $eq: null },
  // The null bound skips assigned sequences in the index. The existence check
  // keeps explicitly null values out of the queue.
  transcription_sequence_id: { $eq: null, $exists: false },
  original_id: { $exists: true, $ne: null },
} as const;

type PendingChunk = {
  original_id: ObjectId;
  index: number;
  ingested_at?: Date;
};

// A live source sends chunks faster than a sentence necessarily ends.
// Hold the growing tail until a real pause, a full window or an idle minute.
// Legacy chunks without ingestion times keep their immediate eligibility.
async function tailDeadline(
  mongo: (input: any) => Promise<any>,
  newest: PendingChunk,
): Promise<number | undefined> {
  if (newest.ingested_at == null) return;
  const deadline = +new Date(newest.ingested_at) + CLOSE_AFTER_MS;
  if (!Number.isFinite(deadline) || deadline <= Date.now()) return;
  const next = await mongo({
    action: "findOne",
    collection: "audio_chunks",
    query: {
      original_id: newest.original_id,
      index: newest.index + 1,
    },
    options: { projection: { "vad.has_speech": 1, "vad.error": 1 } },
  });
  if (next?.vad?.has_speech === false && next.vad.error == null) return;
  return deadline;
}

function getLastChunk(seq: SpeechSequence) {
  return seq.chunks[seq.chunks.length - 1];
}

function getSequenceStart(seq: SpeechSequence): Date {
  return new Date(getLastChunk(seq).start);
}

function getMinIndex(seq: SpeechSequence): number {
  return getLastChunk(seq).index;
}

async function* getSpeechSequences(
  mongo: any,
  limit: number | null = null,
): AsyncIterableIterator<SpeechSequence> {
  const sequencesById = new Map<string, SpeechSequence>();
  let yielded = 0;

  const cursor = mongoCursor(
    mongo,
    "audio_chunks",
    transcriptionSequencePendingQuery,
    {
      sort: { start: -1 }, // DESCENDING - newest first
      projection: {
        _id: 1,
        original_id: 1,
        start: 1,
        index: 1,
        vad: 1,
        ingested_at: 1,
        transcription_sequence_id: 1,
      },
    },
    200, // batch size
  );

  for await (const chunk of cursor) {
    if (limit !== null && yielded >= limit) {
      break;
    }

    if (!chunk || !chunk.vad?.has_speech) {
      continue;
    }

    const originalId = chunk.original_id;
    if (!originalId) {
      continue;
    }

    const originalIdStr = originalId.toString();
    const chunkStart = new Date(chunk.start);

    // Check for stale sequences (time gap > MAX_GAP_MS from current processing position)
    for (const [key, seq] of Array.from(sequencesById.entries())) {
      const seqStart = getSequenceStart(seq);
      const gapMs = seqStart.getTime() - chunkStart.getTime();

      if (gapMs > MAX_GAP_MS) {
        // Yield stale sequence unless it's a single-chunk continuation
        if (!seq.isContinuation || seq.chunks.length > 1) {
          yield seq;
          yielded++;
        }
        sequencesById.delete(key);
      }
    }

    const existingSeq = sequencesById.get(originalIdStr);

    // Check index continuity
    if (existingSeq) {
      const minIndex = getMinIndex(existingSeq);
      const expectedIndex = minIndex - 1; // Going backwards in time

      if (chunk.index !== expectedIndex) {
        // Index gap detected - yield the existing sequence and start fresh
        yield existingSeq;
        sequencesById.delete(originalIdStr);
        yielded++;
      }
    }

    // Get or create sequence for this original_id
    let seq = sequencesById.get(originalIdStr);
    if (!seq) {
      seq = {
        originalId: originalId,
        chunks: [],
        isPartial: false,
        isContinuation: false,
      };
      sequencesById.set(originalIdStr, seq);
    }

    // Add chunk to sequence (appending as we go backwards in time)
    seq.chunks.push(chunk);

    // Check if sequence exceeded maximum length
    if (seq.chunks.length > MAX_SEQUENCE_LENGTH) {
      // We have 31 chunks. The 31st chunk is the 'chunk' we just added.
      // The 30th chunk is the overlap chunk.
      const newChunk = seq.chunks.pop()!;
      const overlapChunk = seq.chunks[seq.chunks.length - 1];

      seq.isPartial = true;
      yield seq;
      yielded++;

      // Create continuation sequence with overlap chunk + the chunk we popped
      const continuationSeq: SpeechSequence = {
        originalId: originalId,
        chunks: [overlapChunk, newChunk],
        isPartial: false,
        isContinuation: true,
      };
      sequencesById.set(originalIdStr, continuationSeq);
    }
  }

  // Yield all remaining sequences
  for (const seq of sequencesById.values()) {
    yield seq;
  }
}

/**
 * Create database records for a sequence and update chunks.
 *
 * For partial sequences (isPartial=true):
 * - Mark all chunks EXCEPT the overlap chunk (last added)
 */
async function persistSequence(
  mongo: any,
  seq: SpeechSequence,
): Promise<number> {
  // Chunks are in reverse chronological order, reverse to get chronological
  const chunksInOrder = [...seq.chunks].reverse();
  const first = chunksInOrder[0];
  if (chunksInOrder.length === 1 && first.index > 0) {
    // ASR reads every chunk in the inclusive index range. A speech chunk
    // arriving later must not replay its predecessor from an earlier job.
    const neighbors = await mongo({
      action: "find",
      collection: "audio_chunks",
      query: { original_id: seq.originalId, index: first.index - 1 },
      options: {
        limit: 2,
        projection: {
          _id: 1,
          index: 1,
          start: 1,
          "vad.has_speech": 1,
          "vad.error": 1,
          processing_by: 1,
          transcribed_at: 1,
          transcription_sequence_id: 1,
        },
      },
    });
    const previous = neighbors[0];
    if (
      neighbors.length === 1 && previous.vad?.has_speech === false &&
      previous.vad.error == null && previous.processing_by == null &&
      previous.transcribed_at == null &&
      !("transcription_sequence_id" in previous) && previous.start != null
    ) {
      const gap = +new Date(first.start) - +new Date(previous.start);
      if (gap > 0 && gap <= MAX_GAP_MS) chunksInOrder.unshift(previous);
    }
  }

  // Publish the ready work and assign its chunks in a single server
  // transaction. A retry never sees a ready sequence with unowned audio.
  const result = await callResource("transcription", {
    action: "createSequence",
    originalId: seq.originalId,
    chunkIds: chunksInOrder.map((chunk) => chunk._id),
    partial: seq.isPartial,
    continuation: seq.isContinuation,
  }, {
    jwt: Deno.env.get("MYCELIA_JWT")!,
    myceliaUrl: Deno.env.get("MYCELIA_URL")!,
  }) as { processed: number };
  return result.processed;
}

const capability: JobCapability = {
  name: "transcription_sequence_creator",
  inputSchema: z.toJSONSchema(schema, { io: "input" }),
  outputSchema: z.toJSONSchema(z.object({
    status: z.literal("success"),
    processed: z.number(),
    hasMore: z.boolean(),
    recheckAt: z.number().optional(),
  })),
  policies: [
    { resource: "transcription/audio", action: "createSequence", effect: "allow" },
    { resource: "db/audio_chunks", action: "read", effect: "allow" },
    { resource: "db/audio_chunks", action: "update", effect: "allow" },
    {
      resource: "db/transcription_sequences",
      action: "write",
      effect: "allow",
    },
  ],
  maxConcurrency: 1,
  hasPendingWork: async ({ mongo, scheduleRecheck }) => {
    const pending = await mongo({
      action: "find",
      collection: "audio_chunks",
      query: transcriptionSequencePendingQuery,
      options: {
        projection: { _id: 0, original_id: 1, index: 1, ingested_at: 1 },
        hint: "audio_chunks_sequence_pending_stats",
        limit: MAX_SEQUENCE_LENGTH,
      },
    }) as PendingChunk[];
    if (!pending.length) return 0;
    // Avoid starting a subprocess per chunk for a single live recording.
    // A larger or mixed backlog is grouped and checked again by the worker.
    if (scheduleRecheck && pending.length < MAX_SEQUENCE_LENGTH) {
      pending.sort((a, b) => b.index - a.index);
      const newest = pending[0];
      if (pending.every((c, i) =>
        String(c.original_id) === String(newest.original_id) &&
        c.index === newest.index - i
      )) {
        const deadline = await tailDeadline(mongo, newest);
        if (deadline != null) {
          scheduleRecheck(deadline - Date.now());
          return 0;
        }
      }
    }
    return 1;
  },
  use: async (job) => {
    const jwt = Deno.env.get("MYCELIA_JWT")!;
    const myceliaUrl = Deno.env.get("MYCELIA_URL")!;
    const mongo = (input: any) =>
      callResource("mongo", input, { jwt, myceliaUrl });

    console.log(`[transcription_sequence_creator] Job ${job.id}: starting`);

    let processedCount = 0;
    let sequencesCreated = 0;
    let hasMore = false;
    let recheckAt: number | undefined;
    const maxSequences = 30;

    for await (const seq of getSpeechSequences(mongo, maxSequences + 1)) {
      if (sequencesCreated >= maxSequences) {
        hasMore = true;
        break;
      }

      if (!seq.isPartial && !seq.isContinuation && seq.chunks.length < MAX_SEQUENCE_LENGTH) {
        const deadline = await tailDeadline(mongo, seq.chunks[0]);
        if (deadline != null) {
          recheckAt = Math.min(recheckAt ?? deadline, deadline);
          continue;
        }
      }
      const seqStart = getSequenceStart(seq);
      const firstChunk = seq.chunks[0];
      const lastChunk = getLastChunk(seq);
      console.log(
        `[transcription_sequence_creator] Job ${job.id}: creating sequence for original ${seq.originalId} - ${seq.chunks.length} chunks (idx ${lastChunk.index}-${firstChunk.index}), start: ${seqStart.toISOString()}`,
      );

      processedCount += await persistSequence(mongo, seq);
      sequencesCreated++;

      await job.updateProgress({
        processed: processedCount,
        sequencesCreated,
      });
    }

    return {
      status: "success",
      processed: processedCount,
      hasMore,
      ...(recheckAt != null ? { recheckAt } : {}),
    };
  },
  triggers: {
    retryWhenBusy: true,
    sources: [
      {
        channel: "mycelia:mongo:audio_chunks",
        name: "new_speech_chunk",
        filter: pendingWorkChangeFilter("vad", "vad.has_speech", "processing_by"),
      },
    ],
    ...getTriggerTiming("transcription_sequence_creator"),
  },
};

export default capability;
