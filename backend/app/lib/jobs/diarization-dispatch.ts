import { ObjectId } from "bson";
import { ExecutionError } from "redlock";
import { redlock } from "@/lib/redis.ts";
import type { getMongoResource } from "@/lib/mongo/core.server.ts";
import type { JobData, JobResult } from "./types.ts";
import { jobProcessLimit } from "./job-process-pool.ts";
import { normalizeWorkerConcurrency } from "./worker-concurrency.ts";

type Mongo = ReturnType<typeof getMongoResource>;
export type DiarizationMode = "eco" | "auto" | "turbo";

const collection = "diarization_recording_leases";
const reservationMs = 120_000;

interface Reservation {
  originalId: ObjectId;
  owner: string;
  token: string;
}

interface ActiveLease {
  _id: ObjectId;
  jobId: string;
  owner: string;
  token: string;
}

export function isArchiveDiarization(data: JobData): boolean {
  return data.type === "diarization" && !data.originalId &&
    (data.mode === undefined || data.mode === "missing");
}

export function archiveLimit(
  mode: DiarizationMode = "auto",
  concurrency: unknown,
  localLimit = jobProcessLimit(
    Deno.env.get("JOB_PROCESS_LIMIT"),
    Deno.env.get("APP_MODE"),
  ),
): number {
  const maximum = normalizeWorkerConcurrency("diarization", concurrency);
  if (mode === "eco") return 1;
  if (!localLimit) return maximum;
  const budget = mode === "auto" ? Math.max(1, localLimit - 1) : localLimit;
  return Math.min(maximum, budget);
}

/** Normal backpressure at admission. No job was persisted or submitted. */
export class NoRecordingAvailable extends Error {
  constructor() {
    super("No free diarization recording");
  }
}

function pendingQuery(data: JobData) {
  const start: Record<string, Date> = {};
  if (data.start) start.$gte = new Date(data.start as string);
  if (data.end) start.$lte = new Date(data.end as string);
  if (data.cursor) start.$gt = new Date(data.cursor as string);
  return {
    "vad.has_speech": true,
    diarized_at: null,
    "diarizationFailure.status": { $ne: "needs_attention" },
    ...(Object.keys(start).length ? { start } : {}),
  };
}

function readyQuery(data: JobData, now: Date) {
  return {
    ...pendingQuery(data),
    processing_by: null,
    "diarizationFailure.retryAt": { $not: { $gt: now } },
  };
}

/** A claimed or temporarily backed-off chunk still belongs to the request. */
export async function hasUnresolvedRecording(mongo: Mongo, data: JobData) {
  return Boolean(
    await mongo({
      action: "findOne",
      collection: "audio_chunks",
      query: { ...pendingQuery(data), original_id: { $type: "objectId" } },
      options: {
        projection: { _id: 1 },
        hint: "audio_chunks_diarization_pending_v2",
        maxTimeMS: 5_000,
      },
    }),
  );
}

// An expired token is reported as a successful, empty batch. Before the
// first campaign exists it is the manual job that owns the requested range.
export async function needsManualHandoffRetry(
  mongo: Mongo,
  data: JobData,
  result: JobResult,
) {
  return result.success === true && result.processed === 0 &&
    Number(result.recordingLeaseBusyOriginals) > 0 &&
    await hasUnresolvedRecording(mongo, data);
}

// Match the Python cursor's lower-bound proof. The backlog index rules out
// a long prefix of retries without hydrating chunks. Its order is by retry
// state first, so a first hit alone does not establish the oldest start.
async function nextRecording(
  mongo: Mongo,
  ready: ReturnType<typeof readyQuery>,
  excluded: ObjectId[],
): Promise<ObjectId | undefined> {
  const query = {
    ...ready,
    original_id: { $type: "objectId", $nin: excluded },
  };
  let earliest: Date | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const hit = await mongo({
      action: "findOne",
      collection: "audio_chunks",
      query: earliest
        ? { ...query, start: { ...ready.start, $lt: earliest } }
        : query,
      options: {
        projection: { _id: 0, start: 1 },
        hint: "audio_chunks_diarization_ready_backlog_v1",
        maxTimeMS: 5_000,
      },
    });
    if (!hit) {
      if (!earliest) return;
      query.start = { ...ready.start, $gte: earliest };
      break;
    }
    if (!(hit.start instanceof Date)) break;
    earliest = hit.start;
  }
  const next = await mongo({
    action: "findOne",
    collection: "audio_chunks",
    query,
    options: {
      projection: { _id: 0, original_id: 1 },
      hint: "audio_chunks_diarization_pending_v2",
      sort: { start: 1 },
      maxTimeMS: 5_000,
    },
  });
  return next?.original_id;
}

export async function releaseRecording(mongo: Mongo, lease: Reservation) {
  await mongo({
    action: "deleteOne",
    collection,
    query: { _id: lease.originalId, owner: lease.owner, token: lease.token },
  });
}

export async function releaseQueuedRecording(mongo: Mongo, jobId: string) {
  await mongo({
    action: "deleteOne",
    collection,
    query: { jobId, owner: "queued:" + jobId },
  });
}

/** A failed or ambiguous enqueue may only release its own unadopted lease. */
export async function enqueueReservedRecording<T>(
  mongo: Mongo,
  data: JobData,
  jobId: string,
  limit: number,
  commit: () => Promise<T>,
): Promise<T> {
  const lease = await reserveRecording(mongo, data, jobId, "queued", limit);
  if (!lease) throw new NoRecordingAvailable();
  try {
    return await commit();
  } catch (error) {
    await releaseRecording(mongo, lease);
    throw error;
  }
}

/**
 * Every archive admission shares this lock, including manual dispatch and
 * redelivery. Unique recording IDs alone cannot enforce a pool-wide limit.
 * Release it before enqueue or any external call. Only Mongo sees the queued
 * token. Rotate it at dispatch and re-evaluate expired work.
 */
export async function reserveRecording(
  mongo: Mongo,
  data: JobData,
  jobId: string,
  phase: "queued" | "dispatch",
  limit: number,
): Promise<Reservation | null> {
  let selected: Reservation | null | undefined;
  try {
    return await redlock.using(
      ["mycelia:lock:archive-recording-admission:v1"],
      30_000,
      async (signal) => {
        selected = await claimUnderLock(
          mongo,
          data,
          jobId,
          phase,
          limit,
          signal,
        );
        return selected;
      },
    );
  } catch (error) {
    // The lease, if committed, is authoritative even if lock release failed.
    if (selected !== undefined) return selected;
    if (error instanceof ExecutionError) return null;
    throw error;
  }
}

async function claimUnderLock(
  mongo: Mongo,
  data: JobData,
  jobId: string,
  phase: "queued" | "dispatch",
  limit: number,
  signal: AbortSignal,
): Promise<Reservation | null> {
  const now = new Date();
  const active: ActiveLease[] = await mongo({
    action: "find",
    collection,
    query: { expiresAt: { $gt: now } },
    options: {
      projection: { _id: 1, jobId: 1, owner: 1, token: 1 },
      maxTimeMS: 2_000,
    },
  });
  const own = active.find((lease) => lease.jobId === jobId);
  if (own && (phase !== "dispatch" || own.owner !== "queued:" + jobId)) {
    return null;
  }
  const owner = phase + ":" + jobId;
  const token = crypto.randomUUID();
  const update = {
    $set: {
      owner,
      token,
      jobId,
      campaignId: data.campaignId ?? null,
      expiresAt: new Date(now.getTime() + reservationMs),
      updatedAt: now,
    },
  };
  const ready = readyQuery(data, now);
  if (own) {
    const candidate = await mongo({
      action: "findOne",
      collection: "audio_chunks",
      query: { ...ready, original_id: own._id },
      options: { projection: { _id: 1 }, maxTimeMS: 5_000 },
    });
    if (signal.aborted) return null;
    if (candidate && active.length <= limit) {
      const renewed = await mongo({
        action: "findOneAndUpdate",
        collection,
        query: {
          _id: own._id,
          owner: own.owner,
          token: own.token,
          jobId,
          expiresAt: { $gt: new Date() },
        },
        update,
        options: { returnDocument: "after" },
      });
      return renewed ? { originalId: own._id, owner, token } : null;
    }
    await releaseRecording(mongo, { ...own, originalId: own._id });
  }

  // Exclude entire recordings in the index lookup. A long first recording
  // must not hide later independent work behind a fixed page of chunks.
  const excluded = active.filter((lease) => lease !== own).map((l) => l._id);
  while (excluded.length < limit) {
    const originalId = await nextRecording(mongo, ready, excluded);
    if (!originalId || signal.aborted) return null;
    const doc = await mongo({
      action: "findOneAndUpdate",
      collection,
      query: { _id: originalId, expiresAt: { $lte: now } },
      update: { ...update, $setOnInsert: { createdAt: now } },
      options: { upsert: true, returnDocument: "after" },
    });
    if (doc instanceof Response) {
      // MongoResource maps only a duplicate lease _id to a 409.
      if (doc.status !== 409) throw new Error("Recording reservation failed");
      excluded.push(originalId);
      continue;
    }
    if (doc?.token !== token) throw new Error("Recording reservation lost");
    return { originalId, owner, token };
  }
  return null;
}
