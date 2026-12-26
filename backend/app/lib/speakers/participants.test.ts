import { expect } from "@std/expect";
import { ObjectId } from "bson";
import {
  groupUnknownTurns,
  participantActivity,
  participantId,
  speechExcerpt,
} from "./participants.ts";

const turn = {
  _id: new ObjectId(),
  original_id: new ObjectId(),
  start: new Date(1000),
  end: new Date(14000),
  embedding: [1, 0],
  embeddingSpaceId: "model-a",
};

Deno.test("group only compatible unassigned embeddings and return no vectors", () => {
  const known = {
    ...turn,
    speakerIdentity: { state: "matched", profileId: "one" },
  };
  const groups = groupUnknownTurns([turn, { ...turn, _id: new ObjectId() }, {
    ...turn,
    embeddingSpaceId: "model-b",
  }, known]);
  expect(groups.map((group) => group.length)).toEqual([2, 1]);
  expect(groups[0][0]).not.toHaveProperty("embedding");
  expect(
    participantId({
      ...turn,
      speakerIdentity: { ...known.speakerIdentity, validity: "stale" },
    }),
  ).toBeNull();
});

Deno.test("existing speaker hints require both the space and a clear margin", () => {
  const voice = {
    _id: new ObjectId(),
    embeddingSpaceId: "model-a",
    embedding: [1, 0],
  };
  expect(groupUnknownTurns([turn], [voice])[0][0].similarProfileId).toBe(
    String(voice._id),
  );
  expect(
    groupUnknownTurns([turn], [voice, { ...voice, _id: new ObjectId() }])[0][0]
      .similarProfileId,
  ).toBeUndefined();
  expect(
    groupUnknownTurns([turn], [{
      ...voice,
      embeddingSpaceId: "different",
    }])[0][0].similarProfileId,
  ).toBeUndefined();
});

Deno.test("only link speech to the overlapping transcript in the conversation's own source chunk", async () => {
  const chunkId = new ObjectId();
  const record = {
    _id: new ObjectId(),
    name: "Meeting",
    chunkId,
    timeRanges: [{ start: turn.start, end: turn.end }],
  };
  const transcriptionId = new ObjectId();
  const data: Record<string, unknown[]> = {
    objects: [record],
    conversation_chunks: [{
      _id: chunkId,
      transcriptionIds: [transcriptionId],
    }],
    transcriptions: [{
      _id: transcriptionId,
      original: new ObjectId(),
      start: turn.start,
      end: turn.end,
    }],
  };
  const mongo = async ({ collection }: { collection: string }) =>
    data[collection];
  expect((await participantActivity(mongo, [turn])).conversations).toHaveLength(
    0,
  );
  data.transcriptions = [{
    _id: transcriptionId,
    original: turn.original_id,
    start: turn.start,
    end: turn.end,
  }];
  expect((await participantActivity(mongo, [turn])).conversations).toHaveLength(
    1,
  );
  data.transcriptions = [{
    _id: transcriptionId,
    original: turn.original_id,
    start: turn.end,
    end: new Date(30000),
  }];
  expect((await participantActivity(mongo, [turn])).conversations).toHaveLength(
    0,
  );
});

Deno.test("clip text stays inside the source, respects open boundaries and marks context", () => {
  const transcript = {
    _id: new ObjectId(),
    original: turn.original_id,
    start: new Date(0),
    end: new Date(30000),
    segments: [
      { start: 0, end: 1, text: "before" },
      {
        start: 0,
        end: 16,
        text: "one two three",
        words: [
          { start: 0, end: 1, word: "one" },
          { start: 2, end: 3, word: "two" },
          { start: 14, end: 16, word: "three" },
        ],
      },
      { start: 14, end: 17, text: "after" },
    ],
  };
  expect(speechExcerpt(turn, [transcript])).toEqual({
    text: "two",
    context: false,
  });
  expect(speechExcerpt(turn, [{ ...transcript, original: new ObjectId() }]))
    .toEqual({});
  expect(
    speechExcerpt(turn, [{
      ...transcript,
      segments: [{ start: 0, end: 17, text: "edited text" }],
    }]),
  ).toEqual({ text: "edited text", context: true });
});

Deno.test("overlap, boundary and invalid word timing cannot produce unqualified words", () => {
  const doc = {
    _id: new ObjectId(),
    original: turn.original_id,
    start: new Date(0),
    end: new Date(20000),
    segments: [{
      start: 1,
      end: 5,
      text: "hello",
      words: [{ start: 2, end: 3, word: "hello" }],
    }],
  };
  const other = { ...turn, _id: new ObjectId(), start: new Date(2000) };
  expect(speechExcerpt(turn, [doc], [turn, other])).toEqual({
    text: "hello",
    context: true,
  });
  expect(speechExcerpt(other, [doc], [turn, other]).context).toBe(true);
  expect(
    speechExcerpt(turn, [doc], [{ ...other, original_id: new ObjectId() }])
      .context,
  ).toBe(false);
  for (const [start, end] of [[2, 2], [2, 6], [0.5, 2]]) {
    const bad = {
      ...doc,
      segments: [{
        ...doc.segments[0],
        words: [{ start, end, word: "hello" }],
      }],
    };
    expect(speechExcerpt(turn, [bad])).toEqual({
      text: "hello",
      context: true,
    });
  }
  expect(speechExcerpt({ ...turn, start: new Date(2500) }, [doc]).context).toBe(
    true,
  );
  expect(speechExcerpt({ ...turn, start: new Date(3100) }, [doc])).toEqual({});
});

Deno.test("activity fetches competing turns beyond the selected profile page", async () => {
  const foreign = { ...turn, _id: new ObjectId() };
  const mongo = async ({ collection }: { collection: string }) => {
    if (collection === "transcriptions") {
      return [{
        ...turn,
        original: turn.original_id,
        segments: [{
          start: 0,
          end: 3,
          text: "hi",
          words: [{ start: 1, end: 2, word: "hi" }],
        }],
      }];
    }
    return collection === "diarizations" ? [foreign] : [];
  };
  const result = await participantActivity(mongo, [turn]);
  expect(result.clips[0].context).toBe(true);
});

Deno.test("sparse recordings are queried in bounded windows and shared conversations merged", async () => {
  const id = new ObjectId();
  const later = {
    ...turn,
    _id: new ObjectId(),
    start: new Date(86400000 * 365),
    end: new Date(86400000 * 365 + 1000),
  };
  const windows: number[] = [];
  const mongo = async ({ collection, pipeline }: any) => {
    if (collection === "objects") {
      return [{ _id: id, name: "same", timeRanges: [turn, later] }];
    }
    if (collection === "transcriptions") {
      const match = pipeline[0].$match;
      windows.push(+match.start.$lt - +match.end.$gt);
      return [{ ...turn, original: turn.original_id }, {
        ...later,
        original: turn.original_id,
      }];
    }
    return [];
  };
  const result = await participantActivity(mongo, [turn, later]);
  expect(windows).toEqual([1000, 13000]);
  expect(result.conversations[0].turnIds).toEqual([
    String(later._id),
    String(turn._id),
  ]);
});
