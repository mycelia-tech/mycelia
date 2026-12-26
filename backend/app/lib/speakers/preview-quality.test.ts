import { expect } from "@std/expect";
import { ObjectId } from "bson";
import {
  previewTurnSimilarity,
  selectionContext,
} from "./preview-quality.server.ts";

const id = String(new ObjectId());
const range = {
  target: "selection" as const,
  originalId: id,
  start: new Date(1000),
  end: new Date(10010),
};

Deno.test("Only exact active intervals can supply similarity for a selection", async () => {
  const turn = { ...range, _id: new ObjectId() };
  const find = async (request: any) => {
    expect(request.query.lifecycleStatus).toBe("active");
    expect(request.options.limit).toBe(2);
    expect(request.query.$or[0].original_id.toString()).toBe(id);
    return [turn];
  };
  expect((await selectionContext(find, range)).segmentId).toBe(
    String(turn._id),
  );
  expect(
    (await selectionContext(find, { ...range, start: new Date(999) }))
      .segmentId,
  ).toBeUndefined();
  expect((await selectionContext(async () => [turn, turn], range)).excluded)
    .toBe("multiple");
  for (const ms of [9009, 45001, -400, NaN]) {
    expect(
      (await selectionContext(() => {
        throw Error("must not query");
      }, { ...range, end: new Date(1000 + ms) })).excluded,
    ).toBe("duration");
  }
});

Deno.test("Similarity compares only compatible nonzero vectors and returns no embeddings", async () => {
  const compare = (embedding: number[], space = "a") =>
    previewTurnSimilarity(
      async ({ collection }) =>
        collection === "speaker_profiles"
          ? { embedding, embeddingSpaceId: space, revision: 5 }
          : { embedding: [0, 1], embeddingSpaceId: "a" },
      { segmentId: id, profileId: id },
    );
  expect(await compare([3, 4])).toEqual({ similarity: .8, revision: 5 });
  expect(await compare([3, 4], "b")).toEqual({ similarity: null });
  for (const vector of [[0, 0], [1], [NaN, 1]]) {
    expect(await compare(vector)).toEqual({ similarity: null });
  }
});
