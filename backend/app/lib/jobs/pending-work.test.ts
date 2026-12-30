import { expect } from "@std/expect";
import { sift } from "@/lib/mongo/core.server.ts";
import vad from "#/workers/vad.ts";
import sequence from "#/workers/transcription_sequence_creator.ts";
import transcription from "#/workers/transcription.ts";
import extractor from "#/workers/conversationExtractorMerged.ts";
import summarization from "#/workers/summarization.ts";

import { hasIndexedPendingWork } from "./pending-work.ts";

Deno.test("pending-work lookup uses a bounded indexed find", async () => {
  const calls: any[] = [];
  const result = await hasIndexedPendingWork(async (input) => {
    calls.push(input);
    return [{ _id: "pending" }];
  }, {
    collection: "items",
    query: { state: "ready" },
    hint: "items_pending_v1",
  });

  expect(result).toBe(true);
  expect(calls).toEqual([{
    action: "find",
    collection: "items",
    query: { state: "ready" },
    options: {
      projection: { _id: 1 },
      limit: 1,
      hint: "items_pending_v1",
    },
  }]);
});

Deno.test("pending-work lookup returns false for an empty cursor", async () => {
  expect(
    await hasIndexedPendingWork(async () => [], {
      collection: "items",
      query: { state: "ready" },
    }),
  ).toBe(false);
});

for (
  const [worker, collection, updates] of [
    [vad, "audio_chunks", []],
    [sequence, "audio_chunks", ["vad", "vad.has_speech", "processing_by"]],
    [transcription, "transcription_sequences", ["state"]],
    [extractor, "conversation_chunks", ["state", "extractionRetryAfter", "processingStartedAt"]],
    [summarization, "objects", [
      "isConversation",
      "timeRanges",
      "timeRanges.0",
      "timeRanges.0.start",
      "timeRanges.0.end",
      "timeRanges.1",
      "summaries",
      "summaries.0.date",
      "_summarizationFailure",
      "_summarizationFailure.retryAfter",
    ]],
  ] as const
) {
  Deno.test(`${worker.name} accepts only relevant Mongo change metadata`, () => {
    const source = worker.triggers?.sources.find((s) =>
      s.channel === "mycelia:mongo:" + collection
    );
    if (!source?.filter) throw new Error("Missing worker trigger filter");
    const matches = sift(JSON.parse(JSON.stringify(source.filter)));
    const change = (operationType: string, ...changedFields: string[]) => ({
      event: "mongo.change",
      data: { collection, operationType, documentId: "id", changedFields },
    });
    expect(matches(change("insert"))).toBe(true);
    expect(matches(change("replace"))).toBe(true);
    expect(matches(change("delete"))).toBe(false);
    expect(matches(change("update", "updatedAt"))).toBe(false);
    expect(matches(change("update", "summaries.0.starred"))).toBe(false);
    expect(matches(change("update", "_summarizationClaim"))).toBe(false);
    expect(matches(change("update", "_summarizationFailure"))).toBe(worker === summarization);
    expect(matches({ ...change("insert"), event: "other" })).toBe(false);
    for (const field of updates) {
      expect(matches(change("update", field, "updatedAt"))).toBe(true);
    }
    if (worker === vad) {
      expect(matches(change("update", "vad.has_speech"))).toBe(false);
    }
  });
}
