import { ObjectId } from "bson";
import {
  durationMs,
  type MeetingRange,
  mergeRanges,
} from "@myceliasdk/meeting.ts";
import { normalizeEmoji } from "../extraction/shared.ts";
import { type Auth, getServerAuth } from "../auth/core.server.ts";
import { defaultResourceManager } from "../auth/resources.ts";
import { getMongoResource } from "../mongo/core.server.ts";
import type { ObjectsRequest } from "./resource.server.ts";

type CreateRequest = Extract<ObjectsRequest, { action: "create" }>;
type Clip = {
  icon?: { text?: string };
  timeRanges?: { start: Date; end?: Date }[];
};

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function firstTitleEmoji(text: unknown) {
  if (typeof text !== "string") return;
  // Text symbols like ™ can precede the actual emoji in a title.
  for (const { segment } of graphemes.segment(text)) {
    if (segment !== "🫥" && /^\p{RGI_Emoji}$/v.test(segment)) return segment;
  }
}

async function meetingReader(caller: Auth) {
  // Mongo policies, including deny and row filters, always take precedence.
  // Never retry a failed read with elevated permissions.
  if (
    caller.policies.some((p) =>
      defaultResourceManager.matchPolicy(p, ["db", "objects"], "read")
    )
  ) return getMongoResource(caller);

  // An objects-only client can read through the same permission as objects.get.
  await defaultResourceManager.ensureAllowed(caller, {
    path: ["objects"],
    actions: ["read"],
  });
  return getMongoResource(await getServerAuth());
}

// Only count complete conversations. A clipped conversation's icon might
// describe a topic outside the selection, including a break between clips.
function dominantEmoji(clips: Clip[], selection: MeetingRange[]) {
  const coverage = new Map<string, MeetingRange[]>();
  for (const clip of clips) {
    const emoji = normalizeEmoji(clip.icon?.text);
    if (!emoji || emoji === "🫥" || !clip.timeRanges?.length) continue;
    const times = clip.timeRanges.map(({ start, end }) => ({
      start: +start,
      end: end ? +end : NaN,
    }));
    if (
      !times.every((t) =>
        t.start < t.end &&
        selection.some((r) => r.start <= t.start && t.end <= r.end)
      )
    ) continue;
    const parts = coverage.get(emoji) ?? [];
    parts.push(...times);
    coverage.set(emoji, parts);
  }

  // Duplicate or overlapping clips with one emoji should only count once.
  const scores = Array.from(coverage, ([emoji, times]) => {
    const ranges = mergeRanges(times);
    return { emoji, duration: durationMs(ranges), start: ranges[0].start };
  });
  scores.sort((a, b) =>
    b.duration - a.duration || a.start - b.start ||
    a.emoji.localeCompare(b.emoji)
  );
  return scores[0]?.emoji;
}

export async function meetingEmojiOnCreate(
  { object, meetingSourceIds }: CreateRequest,
  caller: Auth,
): Promise<string | undefined> {
  if (
    object.icon || object.isConversation !== true ||
    !object.timeRanges?.length ||
    !Array.isArray(object.summaries) ||
    !object.summaries.some((s) =>
      s?.model === "meeting" ||
      (Array.isArray(s?.exportRanges) && s.exportRanges.length)
    )
  ) return;

  const titleEmoji = firstTitleEmoji(object.name);
  if (titleEmoji) return titleEmoji;
  const fallback = "🤝";
  if (object.timeRanges.length > 200 || meetingSourceIds?.length === 0) {
    return fallback;
  }
  try {
    const selection = mergeRanges(object.timeRanges.map(({ start, end }) => ({
      start: +start,
      end: end ? +end : NaN,
    })));
    // Explicit selection excludes unchecked conversations even at the same
    // time. For a time-only export, avoid recycling previous meeting cards.
    const read = await meetingReader(caller);
    const clips = await read({
      action: "find",
      collection: "objects",
      query: {
        isConversation: true,
        "icon.text": { $type: "string" },
        ...(meetingSourceIds
          ? {
            _id: { $in: meetingSourceIds.map((id) => new ObjectId(id)) },
          }
          : {
            "summaries.model": { $ne: "meeting" },
            "summaries.exportRanges.0": { $exists: false },
            $or: selection.map(({ start, end }) => ({
              timeRanges: {
                $elemMatch: {
                  start: { $gte: new Date(start), $lt: new Date(end) },
                  end: { $lte: new Date(end) },
                },
              },
            })),
          }),
      },
      options: {
        projection: { _id: 0, "icon.text": 1, timeRanges: 1 },
        limit: 501,
        maxTimeMS: 1500,
      },
    });
    if (clips.length > 500) return fallback;
    return dominantEmoji(clips, selection) ?? fallback;
  } catch {
    // A timeout or a create-only caller must still be able to save a meeting.
    return fallback;
  }
}
