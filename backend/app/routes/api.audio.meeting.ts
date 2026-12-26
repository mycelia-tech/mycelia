import type { Request, Response } from "express";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { listSpeakerTurns } from "@myceliasdk/word-alignment.ts";
import { defaultResourceManager } from "@/lib/auth/resources.ts";
import { authenticateOr401 } from "@/lib/auth/core.server.ts";
import { getMongoResource } from "@/lib/mongo/core.server.ts";
import {
  meetingText,
  type MeetingTurn,
  meetingZip,
  planAudio,
  type Transcript,
} from "@/lib/audio/meeting.ts";
import {
  chunkDigest,
  encodeMeeting,
  measureChunks,
} from "@/lib/audio/meeting-audio.ts";
import {
  durationMs,
  maxMeetingMs,
  type MeetingPreview,
  mergeRanges,
} from "@myceliasdk/meeting.ts";

const timestamp = z.number().int().min(-8640000000000000).max(8640000000000000);
const input = z.object({
  action: z.enum(["preview", "zip", "audio"]),
  ranges: z.array(
    z.object({ start: timestamp, end: timestamp }).refine((r) =>
      r.start < r.end
    ),
  ).min(1).max(200),
  originalId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
  revision: z.string().max(64).optional(),
  recap: z.string().max(200000).optional(),
  compact: z.boolean().optional(),
  includeConfirmedNames: z.boolean().optional(),
});
type Chunk = { _id: ObjectId; start: Date; original_id: ObjectId };
type Source = { _id: ObjectId; name?: string; start: Date; duration?: number };

export async function meetingHandler(req: Request, res: Response) {
  const auth = await authenticateOr401(req, res);
  const mongo = getMongoResource(auth);
  res.set("Cache-Control", "private, no-store");
  const parsed = input.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid meeting selection" });
  }
  const { action, revision, recap } = parsed.data;
  const originalId = parsed.data.originalId?.toLowerCase();
  const ranges = mergeRanges(parsed.data.ranges);
  if (durationMs(ranges) > maxMeetingMs) {
    return res.status(400).json({ error: "Select up to six hours of audio" });
  }
  const windows = (before: number) =>
    mergeRanges(ranges.map((r) => ({ ...r, start: r.start - before })))
      .map((r) => ({
        start: { $gte: new Date(r.start), $lt: new Date(r.end) },
      }));
  const chunks = await mongo({
    action: "find",
    collection: "audio_chunks",
    query: { $or: windows(10000) },
    options: {
      projection: { start: 1, original_id: 1 },
      sort: { start: 1 },
      limit: 5001,
    },
  }) as Chunk[];
  if (chunks.length > 5000) {
    return res.status(400).json({
      error: "Too many chunks. Choose a shorter range.",
    });
  }
  const ids = [
    ...new Set(
      chunks.map((c) => String(c.original_id)).filter(ObjectId.isValid),
    ),
  ];
  const files = ids.length
    ? await mongo({
      action: "find",
      collection: "source_files",
      query: { _id: { $in: ids.map((id) => new ObjectId(id)) } },
      options: {
        projection: { start: 1, duration: 1, name: 1 },
        limit: ids.length,
      },
    }) as Source[]
    : [];
  const byId = new Map(files.map((f) => [String(f._id), f]));
  const load = async (batch: string[]) => {
    const data = await mongo({
      action: "find",
      collection: "audio_chunks",
      query: {
        _id: { $in: batch.map((id) => new ObjectId(id)) },
        ...(originalId ? { original_id: new ObjectId(originalId) } : {}),
      },
      options: { projection: { data: 1 } },
    }) as { _id: ObjectId; data: Uint8Array | { buffer: Uint8Array } }[];
    const bytes = new Map(
      data.map(
        (c) => [
          String(c._id),
          c.data instanceof Uint8Array ? c.data : c.data.buffer,
        ],
      ),
    );
    return batch.map((id) => {
      const value = bytes.get(id);
      if (!value?.length) throw new Error("Audio unavailable during export");
      return value;
    });
  };
  // Keep the selector populated from metadata. Unselected sources must
  // never be fetched or decoded, even when their timestamps overlap.
  const chosen = originalId
    ? chunks.filter((c) => String(c.original_id) === originalId)
    : chunks;
  const measured = await measureChunks(
    chosen.map((c) => String(c._id)),
    load,
    () => res.destroyed,
  );
  const audible = chosen.filter((c) => measured.get(String(c._id))!.ms > 0);
  const starts = new Set(
    audible.map((c) => String(c.original_id) + ":" + (+c.start)),
  );
  const sourceEnd = (source: string) => {
    const file = byId.get(source);
    return file?.duration && file.start
      ? +file.start + Math.round(file.duration * 1000)
      : Infinity;
  };
  const parts = audible.map((c) => {
    const source = String(c.original_id);
    const start = +c.start;
    const { ms } = measured.get(String(c._id))!;
    // Segmented Opus has a 6.5ms encoder delay. Only bridge that rounding
    // gap between consecutive full slots of the SAME continuous recording.
    // A standalone tail must never grow into the following recording.
    const slot = ms >= 9993 && starts.has(source + ":" + (start + 10000))
      ? 10000
      : ms;
    return {
      id: String(c._id),
      source,
      start,
      end: Math.min(start + slot, sourceEnd(source)),
    };
  }).filter((p) => ranges.some((r) => p.start < r.end && p.end > r.start));
  const alternatives = originalId
    ? ids
    : [...new Set(parts.map((p) => p.source))];
  const sources = alternatives.map((id, i) => ({
    id,
    name: byId.get(id)?.name || `Recording ${i + 1}`,
  }));
  const plan = planAudio(parts, ranges);
  const docs = plan.clips.length && !plan.conflict
    ? await mongo({
      action: "find",
      collection: "transcriptions",
      query: {
        $or: windows(3600_000),
        end: { $gt: new Date(ranges[0].start) },
        ...(originalId
          ? {
            $and: [{
              $or: [{ original: new ObjectId(originalId) }, {
                original_id: new ObjectId(originalId),
              }],
            }],
          }
          : {}),
      },
      options: {
        projection: {
          start: 1,
          end: 1,
          original: 1,
          original_id: 1,
          segments: 1,
          text: 1,
        },
        sort: { start: 1 },
        limit: 5001,
      },
    }) as Transcript[]
    : [];
  if (docs.length > 5000) {
    return res.status(400).json({
      error: "Too many transcripts. Choose a shorter range.",
    });
  }
  const selected = docs.filter((d) => {
    const id = d.original_id ?? d.original;
    return id != null &&
      plan.coverage.some((part) =>
        part.source === String(id) && part.start < +d.end && part.end > +d.start
      );
  });
  const sourceIds = new Set(
    selected.map((d) => String(d.original_id ?? d.original)).filter(
      ObjectId.isValid,
    ),
  );
  const includeNames = parsed.data.includeConfirmedNames === true;
  const turns: MeetingTurn[] = [];
  if (sourceIds.size) {
    type Row = {
      _id: ObjectId;
      original_id?: ObjectId;
      original?: ObjectId;
      start: Date;
      end: Date;
      runId?: string;
      speaker?: string;
      speakerIdentity?: {
        source?: string;
        state?: string;
        validity?: string;
        profileId?: unknown;
      };
    };
    const rows = new Map<string, Row>();
    const list = includeNames
      ? defaultResourceManager.getResource<
        unknown,
        { segments: Row[] }
      >("speaker-segments", auth)
      : undefined;
    const ids = [...sourceIds].map((id) => new ObjectId(id));
    for (const range of ranges) {
      const batch = await listSpeakerTurns<Row>(
        range.start,
        range.end,
        async (start, end, limit) => {
          if (!list) {
            return await mongo({
              action: "find",
              collection: "diarizations",
              query: {
                lifecycleStatus: "active",
                $or: [{ original_id: { $in: ids } }, {
                  original: { $in: ids },
                }],
                start: { $lt: end },
                end: { $gt: start },
              },
              options: {
                sort: { start: 1 },
                limit,
                maxTimeMS: 8000,
                projection: {
                  original_id: 1,
                  original: 1,
                  start: 1,
                  end: 1,
                  runId: 1,
                  speaker: 1,
                },
              },
            }) as Row[];
          }
          const result = await list({
            action: "list",
            start,
            end,
            view: "timeline",
            limit,
          });
          if (result instanceof globalThis.Response) {
            throw new Error("Cannot read speaker turns");
          }
          return result.segments;
        },
      );
      for (const row of batch) {
        if (
          plan.coverage.some((part) =>
            part.source === String(row.original_id ?? row.original) &&
            part.start < +row.end && part.end > +row.start
          )
        ) {
          rows.set(String(row._id), row);
        }
      }
    }
    const labelId = (row: Row) => {
      const identity = row.speakerIdentity;
      return includeNames && identity?.source === "manual_projection" &&
          identity.state === "matched" &&
          identity.validity !== "stale"
        ? String(identity.profileId)
        : "";
    };
    const confirmedIds = [
      ...new Set([...rows.values()].map(labelId).filter(ObjectId.isValid)),
    ];
    const profiles = confirmedIds.length
      ? await mongo({
        action: "find",
        collection: "speaker_profiles",
        query: {
          _id: { $in: confirmedIds.map((id) => new ObjectId(id)) },
          archivedAt: null,
          lifecycleStatus: { $ne: "archived" },
          status: { $ne: "archived" },
        },
        options: { projection: { name: 1 }, limit: confirmedIds.length },
      }) as { _id: ObjectId; name?: string }[]
      : [];
    const names = new Map(profiles.map((p) => [String(p._id), p.name]));
    for (const row of rows.values()) {
      turns.push({
        source: String(row.original_id ?? row.original),
        runId: row.runId,
        speaker: row.speaker,
        start: +row.start,
        end: +row.end,
        confirmedName: names.get(labelId(row)),
      });
    }
  }
  const coverage = plan.coverage.map((part) => ({
    ...part,
    atSourceEnd: part.end === sourceEnd(part.source),
  }));
  const text = meetingText(selected, coverage, turns, includeNames);
  const preview: MeetingPreview = {
    sources,
    gaps: plan.gaps,
    conflict: plan.conflict,
    transcript: text.transcript,
    // Never do a second database read between review and generation.
    ...(includeNames && action === "preview"
      ? {
        anonymousTranscript:
          meetingText(selected, coverage, turns, false).transcript,
      }
      : {}),
    omitted: text.omitted,
    speakers: text.speakers,
    revision: createHash("sha256").update(
      JSON.stringify([
        ranges,
        plan.clips,
        plan.coverage,
        plan.clips.map((c) => measured.get(c.id)?.digest),
        includeNames,
        text,
      ]),
    ).digest("hex"),
  };
  if (action === "preview") return res.json(preview);
  if (plan.conflict) {
    return res.status(409).json({
      error: "Choose a single recording for overlapping sources",
    });
  }
  if (!plan.clips.length) {
    return res.status(404).json({ error: "No audio in this selection" });
  }
  if (revision !== preview.revision) {
    return res.status(409).json({
      error: "Audio or transcript changed. Refresh the preview.",
    });
  }
  const audio = await encodeMeeting(
    plan,
    async (batch) => {
      const data = await load(batch);
      if (
        data.some((value, i) =>
          chunkDigest(value) !== measured.get(batch[i])?.digest
        )
      ) {
        throw new Error("Audio changed during export. Refresh the preview.");
      }
      return data;
    },
    () => res.destroyed,
    parsed.data.compact,
  );
  const isZip = action === "zip";
  const payload = isZip ? meetingZip(audio, text, recap ?? "") : audio;
  res.set("Content-Type", isZip ? "application/zip" : "audio/mp4");
  res.set(
    "Content-Disposition",
    `attachment; filename="meeting.${isZip ? "zip" : "m4a"}"`,
  );
  return res.send(
    Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength),
  );
}
