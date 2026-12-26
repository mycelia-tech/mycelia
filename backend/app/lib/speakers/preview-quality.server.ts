import { ObjectId } from "bson";
import { env } from "#/env.ts";
import type { Auth } from "@/lib/auth/core.server.ts";
import { getFsResource } from "@/lib/mongo/fs.server.ts";
import { readIntervalWav } from "@/routes/api.audio.wav.ts";

import { cosineSimilarity } from "./calibration.ts";

type Mongo = (request: any) => Promise<any>;
type Selection = {
  target: "selection";
  originalId: string;
  start: Date;
  end: Date;
};

export async function previewTurnSimilarity(
  mongo: Mongo,
  input: { segmentId: string; profileId: string },
) {
  const projection = { embedding: 1, embeddingSpaceId: 1 };
  const [turn, profile] = await Promise.all([
    mongo({
      action: "findOne",
      collection: "diarizations",
      query: { _id: new ObjectId(input.segmentId), lifecycleStatus: "active" },
      options: { projection },
    }),
    mongo({
      action: "findOne",
      collection: "speaker_profiles",
      query: {
        _id: new ObjectId(input.profileId),
        lifecycleStatus: { $ne: "archived" },
        archivedAt: null,
      },
      options: { projection: { ...projection, revision: 1 } },
    }),
  ]);
  const valid = (v: unknown) =>
    Array.isArray(v) && v.length > 0 && v.every(Number.isFinite) &&
    v.some((x) => x !== 0);
  if (
    !turn?.embeddingSpaceId ||
    turn.embeddingSpaceId !== profile?.embeddingSpaceId ||
    !valid(turn.embedding) || !valid(profile.embedding) ||
    turn.embedding.length !== profile.embedding.length
  ) return { similarity: null };
  return {
    similarity: cosineSimilarity(profile.embedding, turn.embedding),
    revision: profile.revision,
  };
}

export async function selectionContext(mongo: Mongo, input: Selection) {
  const { start, end } = input;
  const duration = +end - +start;
  if (!(duration >= 9010 && duration <= 45000)) return { excluded: "duration" };
  const id = new ObjectId(input.originalId);
  const turns = await mongo({
    action: "find",
    collection: "diarizations",
    query: {
      lifecycleStatus: "active",
      $or: [{ original_id: id }, { original: id }],
      start: { $lt: end },
      end: { $gt: start },
    },
    options: { projection: { start: 1, end: 1 }, limit: 2 },
  });
  if (turns.length > 1) return { excluded: "multiple" };
  const exact = turns.length === 1 && +turns[0].start === +start &&
    +turns[0].end === +end;
  return { segmentId: exact ? String(turns[0]._id) : undefined };
}

export async function previewVoiceQuality(
  auth: Auth,
  mongo: Mongo,
  input: Selection | { target: "segment" | "sample"; id: string },
) {
  let segmentId: string | undefined;
  let audio: Uint8Array | null;
  if (input.target === "selection") {
    const context = await selectionContext(mongo, input);
    if (context.excluded) return context;
    segmentId = context.segmentId;
    audio = await readIntervalWav(
      auth,
      input.start,
      input.end,
      new ObjectId(input.originalId),
    );
  } else if (input.target === "sample") {
    const _id = new ObjectId(input.id);
    const fs = await getFsResource(auth);
    const [file] = await fs({
      action: "find",
      bucket: "voice_samples",
      query: { _id },
    });
    if (!file || file.length > 16_000_000) {
      throw new Error("Sample unavailable or too large");
    }
    audio = await fs({
      action: "download",
      bucket: "voice_samples",
      id: input.id,
    });
  } else {
    const _id = new ObjectId(input.id);
    const turn = await mongo({
      action: "findOne",
      collection: "diarizations",
      query: { _id, lifecycleStatus: "active" },
      options: {
        projection: { start: 1, end: 1, original_id: 1, original: 1 },
      },
    });
    const original = turn?.original_id ?? turn?.original;
    if (!turn || !ObjectId.isValid(original)) {
      throw new Error("Active source unavailable");
    }
    const duration = +turn.end - +turn.start;
    if (!(duration >= 9010 && duration <= 45000)) {
      return { excluded: "duration" };
    }
    const other = await mongo({
      action: "findOne",
      collection: "diarizations",
      query: {
        lifecycleStatus: "active",
        _id: { $ne: _id },
        ...(turn.original_id ? { original_id: original } : { original }),
        start: { $lt: turn.end },
        end: { $gt: turn.start },
      },
      options: { projection: { _id: 1 } },
    });
    if (other) return { excluded: "overlap" };
    audio = await readIntervalWav(
      auth,
      turn.start,
      turn.end,
      new ObjectId(original),
    );
  }
  if (!audio?.length) throw new Error("Audio unavailable");
  const result = await fetch(`${env.PYTHON_WORKER_URL}/voice-quality`, {
    method: "POST",
    body: new Uint8Array(audio),
    signal: AbortSignal.timeout(45_000),
    headers: { "Content-Type": "application/octet-stream" },
  });
  if (!result.ok) throw new Error("Voice quality measurement unavailable");
  return { quality: await result.json(), segmentId };
}
