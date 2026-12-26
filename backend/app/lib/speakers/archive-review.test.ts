import { expect } from "@std/expect";
import { ObjectId } from "bson";
import { archiveReview, skipArchiveClip } from "./archive-review.ts";

Deno.test("review reads active clips in snapshot order with live decisions and no embeddings", async () => {
  const ids = Array.from({ length: 4 }, () => new ObjectId());
  const turns = ids.slice(0, 3).reverse().map((_id) => ({
    _id,
    original_id: new ObjectId(),
    start: new Date(0),
    end: new Date(14000),
    embedding: [1, 2],
  }));
  const result = await archiveReview(async (req) => {
    if (req.collection === "speaker_archive_reviews") {
      return {
        _id: new ObjectId(),
        profileId: "me",
        profileRevision: 3,
        groups: [ids.slice(0, 2).map((id) => ({ id: String(id) }))],
        samples: [{ id: String(ids[2]), similarity: .8 }, {
          id: String(ids[3]),
        }],
        skipped: [String(ids[1])],
      };
    }
    expect(req.query.lifecycleStatus).toBe("active");
    expect(req.options.projection.embedding).toBeUndefined();
    return turns;
  }, async (rows) => {
    rows[2].speakerIdentity = {
      state: "matched",
      profileId: "known",
      source: "manual_projection",
    };
    rows[0].speakerIdentity = {
      state: "rejected",
      source: "manual_projection",
    };
  });
  expect(result?.groups[0][0]).toMatchObject({
    confirmed: true,
    profileId: "known",
  });
  expect(result?.groups[0][0]).not.toHaveProperty("embedding");
  expect(result?.groups[0][1]).toMatchObject({ skipped: true });
  expect(result?.samples[0]).toMatchObject({ excluded: true, similarity: .8 });
  expect(result?.samples[1]).toEqual({ id: String(ids[3]), unavailable: true });
});
Deno.test("skipping and restoring touch only the active review and require clip membership", async () => {
  const reviewId = String(new ObjectId()), segmentId = String(new ObjectId());
  for (const skipped of [true, false]) {
    await skipArchiveClip(async (req) => {
      expect(req.collection).toBe("speaker_archive_reviews");
      expect(req.query.active).toBe(true);
      expect(req.query.$or).toHaveLength(2);
      expect(req.update).toEqual({
        [skipped ? "$addToSet" : "$pull"]: { skipped: segmentId },
      });
      return { matchedCount: 1 };
    }, { reviewId, segmentId, skipped });
  }
  await expect(
    skipArchiveClip(async () => ({ matchedCount: 0 }), {
      reviewId,
      segmentId,
      skipped: true,
    }),
  ).rejects.toThrow("Review changed");
});
