import { ObjectId } from "bson";
import { TIMELINE_SPEAKER_SEGMENT_PROJECTION } from "./timeline-queries.ts";
import { participantId } from "./participants.ts";

type Mongo = (input: any) => Promise<any>;
type Entry = {
  id: string;
  quality?: {
    model: string;
    speech: number;
    background: number;
    overall: number;
  };
  similarity?: number;
};
type Review = {
  _id: ObjectId;
  profileId: string;
  profileRevision: number;
  groups: Entry[][];
  samples: Entry[];
  skipped: string[];
};

const collection = "speaker_archive_reviews";
const active = { version: 1, active: true };

// The snapshot contains references and scores only. Always resolve current
// annotations and lifecycle before offering a clip for review.
export async function archiveReview(
  mongo: Mongo,
  resolve: (
    turns: any[],
    range: { start: Date; end: Date },
  ) => Promise<unknown>,
) {
  const review: Review | null = await mongo({
    action: "findOne",
    collection,
    query: active,
    options: { sort: { _id: -1 } },
  });
  if (!review) return null;
  const ids = [...review.groups.flat(), ...review.samples].map(
    (entry) => new ObjectId(entry.id),
  );
  const turns: any[] = ids.length
    ? await mongo({
      action: "find",
      collection: "diarizations",
      query: { _id: { $in: ids }, lifecycleStatus: "active" },
      options: {
        projection: TIMELINE_SPEAKER_SEGMENT_PROJECTION,
        limit: ids.length,
      },
    })
    : [];
  if (turns.length) {
    await resolve(turns, {
      start: new Date(Math.min(...turns.map((t) => +t.start))),
      end: new Date(Math.max(...turns.map((t) => +t.end))),
    });
  }
  const current = new Map(turns.map((t) => [String(t._id), t]));
  const skipped = new Set(review.skipped);
  function entry({ id, quality, similarity }: Entry) {
    const turn = current.get(id);
    const source = turn?.original_id ?? turn?.original;
    if (!turn || !ObjectId.isValid(source)) return { id, unavailable: true };
    const identity = turn.speakerIdentity;
    const manual = identity?.source === "manual_projection";
    const profileId = participantId(turn);
    return {
      id,
      originalId: String(source),
      start: turn.start,
      end: turn.end,
      confirmed: manual && Boolean(profileId),
      excluded: manual && !profileId,
      profileId,
      skipped: skipped.has(id),
      quality,
      similarity,
    };
  }
  return {
    id: String(review._id),
    profileId: review.profileId,
    profileRevision: review.profileRevision,
    groups: review.groups.map((group) => group.map(entry)),
    samples: review.samples.map(entry),
  };
}

// Skipping is reversible and never becomes a negative voice label.
export async function skipArchiveClip(mongo: Mongo, input: {
  reviewId: string;
  segmentId: string;
  skipped: boolean;
}) {
  const result = await mongo({
    action: "updateOne",
    collection,
    query: {
      ...active,
      _id: new ObjectId(input.reviewId),
      $or: [
        { groups: { $elemMatch: { $elemMatch: { id: input.segmentId } } } },
        { "samples.id": input.segmentId },
      ],
    },
    update: input.skipped
      ? { $addToSet: { skipped: input.segmentId } }
      : { $pull: { skipped: input.segmentId } },
  });
  if (!result.matchedCount) {
    throw new Error("Review changed. Refresh the queue.");
  }
  return { skipped: input.skipped };
}
