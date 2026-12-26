import { ObjectId } from "bson";
import { cosineSimilarity } from "./calibration.ts";
import { TIMELINE_SPEAKER_SEGMENT_PROJECTION } from "./timeline-queries.ts";

type Mongo = (request: any) => Promise<any>;
type Turn = {
  _id: ObjectId;
  original_id?: ObjectId;
  original?: ObjectId;
  start: Date;
  end: Date;
  embedding?: number[];
  embeddingSpaceId?: string;
  speakerIdentity?: {
    state?: string;
    profileId?: unknown;
    validity?: string;
    source?: string;
    selectedProfileState?: string;
    excludedProfileIds?: unknown[];
  };
};
const pageSize = 240;

export function participantId(turn: Turn) {
  const identity = turn.speakerIdentity;
  if (
    !identity?.profileId || identity.validity === "stale" ||
    identity.validity === "provisional" ||
    identity.selectedProfileState === "unclassified"
  ) return null;
  return identity.state === "matched" || identity.state === "identified"
    ? String(identity.profileId)
    : null;
}

function clip(turn: Turn) {
  return {
    id: String(turn._id),
    originalId: String(turn.original_id ?? turn.original),
    start: turn.start,
    end: turn.end,
    confirmed: turn.speakerIdentity?.source === "manual_projection",
  };
}

// Search the evidence indexes first, then resolve current manual overrides and
// model heads on the active segments. A replaced run can have different IDs.
export async function participantTurns(
  mongo: Mongo,
  profileId: string,
  before?: string,
  confirmedOnly = false,
) {
  const profile = new ObjectId(profileId);
  const cursor = before ? { $lt: new ObjectId(before) } : {};
  const labels: { originalId: ObjectId; start: Date; end: Date }[] =
    await mongo({
      action: "aggregate",
      collection: "speaker_annotations",
      pipeline: [
        { $match: { profileId: profile, originalId: { $type: "objectId" } } },
        { $project: { originalId: 1, start: 1, end: 1, _id: 0 } },
      ],
      options: { maxTimeMS: 8000 },
    });
  // Bound query planning and keep each lookup covered by the recording index.
  // Every global top-N id must also occur in the top N of one of its batches.
  const ids: { _id: ObjectId }[] = [];
  for (let offset = 0; offset < labels.length; offset += 48) {
    const batch = await mongo({
      action: "find",
      collection: "diarizations",
      query: {
        $or: labels.slice(offset, offset + 48).map((label) => ({
          original_id: label.originalId,
          lifecycleStatus: "active",
          start: { $lt: label.end },
          end: { $gt: label.start },
          ...(before ? { _id: cursor } : {}),
        })),
      },
      options: {
        projection: { _id: 1 },
        hint: "voice_recording_intervals",
        sort: { _id: -1 },
        limit: pageSize + 1,
        maxTimeMS: 8000,
      },
    });
    ids.push(...batch);
  }
  const heads = await mongo({
    action: "find",
    collection: "identity_model_set_heads",
    query: {},
    options: { projection: { activeModelSetId: 1 } },
  });
  const activeIds = heads.map((head: any) => head.activeModelSetId).filter(
    Boolean,
  );
  const automatic = !confirmedOnly && activeIds.length
    ? await mongo({
      action: "find",
      collection: "speaker_identity_projections",
      query: {
        modelSetId: { $in: activeIds },
        resolution: "identified",
        complete: true,
        profileId: { $in: [profileId, profile] },
        ...(before ? { segmentId: cursor } : {}),
      },
      options: {
        projection: { segmentId: 1 },
        limit: pageSize + 1,
        sort: { segmentId: -1 },
      },
    })
    : [];
  const allIds = [
    ...new Set<string>([
      ...ids.map((item: any) => String(item._id)),
      ...automatic.map((item: any) => String(item.segmentId)),
    ]),
  ].sort().reverse();
  const segments: Turn[] = allIds.length
    ? await mongo({
      action: "find",
      collection: "diarizations",
      query: {
        lifecycleStatus: "active",
        _id: { $in: allIds.slice(0, pageSize).map((id) => new ObjectId(id)) },
      },
      options: {
        projection: TIMELINE_SPEAKER_SEGMENT_PROJECTION,
        sort: { start: -1 },
      },
    })
    : [];
  return {
    segments,
    next: allIds.length > pageSize ? allIds[pageSize - 1] : null,
  };
}

type Transcript = {
  _id: ObjectId;
  original: ObjectId;
  start: Date;
  end: Date;
  segments?: {
    start: number;
    end: number;
    text: string;
    words?: { start: number; end: number; word?: string; text?: string }[];
  }[];
};

// Segment boundaries can span several voices. Keep such excerpts clearly
// separate from words timed inside a turn, even on manually labelled clips.
export function speechExcerpt(
  turn: Turn,
  docs: Transcript[],
  neighbors: Turn[] = [],
) {
  const parts: string[] = [];
  let context = false;
  for (const doc of docs) {
    if (
      String(doc.original) !== String(turn.original_id ?? turn.original) ||
      +doc.start >= +turn.end || +doc.end <= +turn.start
    ) continue;
    const start = (+turn.start - +doc.start) / 1000;
    const end = (+turn.end - +doc.start) / 1000;
    for (const s of doc.segments ?? []) {
      if (
        !(s.start < end && s.end > start && s.end > s.start) || !s.text?.trim()
      ) continue;
      const clean = (value: string) => value.replace(/\s/g, "");
      const words = s.words;
      if (
        words?.length && words.every((w, i) =>
          Number.isFinite(w.start) && Number.isFinite(w.end) &&
          w.start >= (i ? words[i - 1].end : s.start) && w.end <= s.end &&
          w.end > w.start
        ) && clean(
            words.map((w) =>
              w.word ?? w.text ?? ""
            ).join(""),
          ) === clean(s.text)
      ) {
        const pieces = [];
        for (const w of words) {
          if (w.end <= start || w.start >= end) continue;
          const from = +doc.start + w.start * 1000;
          const until = +doc.start + w.end * 1000;
          if (
            w.start < start || w.end > end || neighbors.some((other) =>
              String(other._id) !== String(turn._id) &&
              String(other.original_id ?? other.original) ===
                String(doc.original) &&
              +other.start < until && +other.end > from
            )
          ) context = true;
          pieces.push((w.word ?? w.text ?? "").trim());
        }
        if (pieces.length) parts.push(pieces.join(" "));
      } else {
        context = true;
        parts.push(s.text.trim());
      }
    }
  }
  return parts.length ? { text: parts.join(" "), context } : {};
}

// A cursor page can span years after a reimport. Bound the time-only
// fallback for legacy records and combine repeated conversations once.
export async function participantActivity(mongo: Mongo, turns: Turn[]) {
  const groups: Turn[][] = [];
  for (const turn of [...turns].sort((a, b) => +a.start - +b.start)) {
    const group = groups.at(-1);
    if (!group || +turn.start - +group[0].start >= 14 * 86400000) {
      groups.push([turn]);
    } else group.push(turn);
  }
  const clips = [];
  const conversations = new Map<
    string,
    Awaited<ReturnType<typeof activityWindow>>["conversations"][number]
  >();
  for (const group of groups.reverse()) {
    const window = await activityWindow(mongo, group.reverse());
    clips.push(...window.clips);
    for (const c of window.conversations) {
      const prior = conversations.get(c.id);
      if (prior) prior.turnIds.push(...c.turnIds);
      else conversations.set(c.id, c);
    }
  }
  return { clips, conversations: [...conversations.values()] };
}

async function activityWindow(mongo: Mongo, turns: Turn[]) {
  if (!turns.length) return { clips: [], conversations: [] };
  const ids = [
    ...new Set(turns.map((t) => String(t.original_id ?? t.original))),
  ]
    .filter(ObjectId.isValid).map((id) => new ObjectId(id));
  const start = new Date(Math.min(...turns.map((t) => +t.start)));
  const end = new Date(Math.max(...turns.map((t) => +t.end)));
  // Use source indexes instead of planning hundreds of overlapping time-range
  // branches against the entire objects collection. Include old unscoped chunks.
  const [chunks, transcripts]: [
    { _id: ObjectId; transcriptionIds?: ObjectId[] }[],
    Transcript[],
  ] = await Promise.all([
    mongo({
      action: "aggregate",
      collection: "conversation_chunks",
      pipeline: [
        {
          $match: {
            original_id: { $in: [...ids, null] },
            start: { $lt: end },
            end: { $gt: start },
          },
        },
        { $project: { transcriptionIds: 1 } },
      ],
      options: { maxTimeMS: 8000 },
    }),
    mongo({
      action: "aggregate",
      collection: "transcriptions",
      pipeline: [
        {
          $match: {
            original: { $in: ids },
            start: { $lt: end },
            end: { $gt: start },
          },
        },
        { $sort: { start: 1, _id: 1 } },
        {
          $project: {
            start: 1,
            end: 1,
            original: 1,
            "segments.start": 1,
            "segments.end": 1,
            "segments.text": 1,
            "segments.words": 1,
          },
        },
      ],
      options: { maxTimeMS: 8000 },
    }),
  ]);
  // Resolve overlaps against the entire active recording, including other
  // speakers, unlabelled intervals and segments outside this profile page.
  const timed = new Set(
    transcripts.filter((doc) => doc.segments?.some((s) => s.words?.length))
      .map((doc) => String(doc.original)),
  );
  const sourcesWithWords = ids.filter((id) => timed.has(String(id)));
  const neighbors: Turn[] = sourcesWithWords.length
    ? await mongo({
      action: "aggregate",
      collection: "diarizations",
      pipeline: [
        {
          $match: {
            original_id: { $in: sourcesWithWords },
            lifecycleStatus: "active",
            start: { $lt: end },
            end: { $gt: start },
          },
        },
        { $project: { original_id: 1, start: 1, end: 1 } },
      ],
      options: { maxTimeMS: 8000 },
    })
    : [];
  const clips = turns.map((turn) => ({
    ...clip(turn),
    ...speechExcerpt(
      turn,
      transcripts,
      neighbors.filter((other) =>
        +other.start < +turn.end && +other.end > +turn.start
      ),
    ),
  }));
  const sources = new Map(
    chunks.map(
      (chunk) => [
        String(chunk._id),
        new Set((chunk.transcriptionIds ?? []).map(String)),
      ],
    ),
  );
  const objects: {
    _id: ObjectId;
    chunkId?: string;
    name: string;
    timeRanges: { start: Date; end: Date }[];
  }[] = await mongo({
    action: "aggregate",
    collection: "objects",
    pipeline: [
      {
        $match: {
          isConversation: true,
          deleted: { $ne: true },
          "metadata.extractedWith.chunkId": {
            $in: [null, ...chunks.flatMap((c) => [c._id, String(c._id)])],
          },
          timeRanges: {
            $elemMatch: { start: { $lt: end }, end: { $gt: start } },
          },
        },
      },
      {
        $project: {
          name: 1,
          timeRanges: 1,
          chunkId: "$metadata.extractedWith.chunkId",
        },
      },
    ],
    options: { maxTimeMS: 8000 },
  });
  return {
    clips,
    conversations: objects.flatMap((item) => {
      const allowed = sources.get(String(item.chunkId));
      if (item.chunkId && !allowed) return [];
      const matching = clips.filter((turn) =>
        item.timeRanges.some((range) => {
          const from = Math.max(+turn.start, +range.start);
          const until = Math.min(+turn.end, +range.end);
          return from < until && transcripts.some((doc) =>
            (!allowed || allowed.has(String(doc._id))) &&
            String(doc.original) === turn.originalId &&
            +doc.start < until && +doc.end > from
          );
        })
      );
      return matching.length
        ? [{
          id: String(item._id),
          name: item.name,
          timeOnly: !allowed,
          turnIds: matching.map((turn) => turn.id),
        }]
        : [];
    }),
  };
}

export async function discoveryTurns(mongo: Mongo, before?: string) {
  const segments: Turn[] = await mongo({
    action: "find",
    collection: "diarizations",
    query: {
      lifecycleStatus: "active",
      ...(before ? { _id: { $lt: new ObjectId(before) } } : {}),
    },
    options: {
      sort: { _id: -1 },
      limit: pageSize + 1,
      projection: { ...TIMELINE_SPEAKER_SEGMENT_PROJECTION, embedding: 1 },
    },
  });
  const next = segments.length > pageSize
    ? String(segments[pageSize - 1]._id)
    : null;
  return { segments: segments.slice(0, pageSize), next };
}

type KnownVoice = {
  _id: ObjectId;
  embeddingSpaceId: string;
  embedding: number[];
};

export function groupUnknownTurns(turns: Turn[], voices: KnownVoice[] = []) {
  const groups: {
    seed: Turn;
    clips: (ReturnType<typeof clip> & { similarProfileId?: string })[];
  }[] = [];
  const byDuration = [...turns].sort((a, b) =>
    (+b.end - +b.start) - (+a.end - +a.start)
  );
  for (const turn of byDuration) {
    if (
      participantId(turn) ||
      turn.speakerIdentity?.source === "manual_projection" ||
      !ObjectId.isValid(turn.original_id ?? turn.original ?? "") ||
      !turn.embedding?.length ||
      !turn.embeddingSpaceId || turn.embeddingSpaceId === "legacy-unknown" ||
      +turn.end - +turn.start < 3000
    ) continue;
    const group = groups.find(({ seed }) =>
      seed.embeddingSpaceId === turn.embeddingSpaceId &&
      cosineSimilarity(seed.embedding!, turn.embedding!) >= 0.65
    );
    const matches = voices.filter((voice) =>
      voice.embeddingSpaceId === turn.embeddingSpaceId &&
      voice.embedding?.length
    )
      .map((voice) => ({
        id: String(voice._id),
        score: cosineSimilarity(voice.embedding, turn.embedding!),
      }))
      .sort((a, b) => b.score - a.score);
    const candidate = matches[0];
    const similarProfileId = candidate?.score >= 0.65 &&
        candidate.score - (matches[1]?.score ?? -1) >= 0.1
      ? candidate.id
      : undefined;
    const item = { ...clip(turn), similarProfileId };
    if (group) group.clips.push(item);
    else groups.push({ seed: turn, clips: [item] });
  }
  return groups.map((group) => group.clips).sort((a, b) => b.length - a.length);
}

// The person document owns names, Telegram links and relationships. Keep a
// single reference on the voice so changes to that document stay visible.
export async function linkVoicePerson(
  mongo: Mongo,
  input: {
    profileId: string;
    personId: string | null;
    previousPersonId: string | null;
  },
  check?: () => void,
) {
  const personId = input.personId ? new ObjectId(input.personId) : null;
  if (personId) {
    const person = await mongo({
      action: "findOne",
      collection: "objects",
      query: {
        _id: personId,
        isPerson: true,
        deleted: { $ne: true },
        mergedInto: null,
      },
      options: { projection: { _id: 1 } },
    });
    if (!person) throw new Error("Person unavailable. Select another person.");
  }
  check?.();
  const result = await mongo({
    action: "updateOne",
    collection: "speaker_profiles",
    query: {
      _id: new ObjectId(input.profileId),
      personId: input.previousPersonId
        ? new ObjectId(input.previousPersonId)
        : null,
      archivedAt: null,
      lifecycleStatus: { $ne: "archived" },
      status: { $ne: "archived" },
    },
    update: personId ? { $set: { personId } } : { $unset: { personId: "" } },
  });
  if (result.matchedCount !== 1) {
    throw new Error("Voice link changed. Refresh and try again.");
  }
  return { personId: input.personId };
}
