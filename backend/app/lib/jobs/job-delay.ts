import { DelayedError, type Job } from "bullmq";
import { ObjectId } from "bson";
import type { JobData } from "./types.ts";

const ACTIVE_EVENT_SETTLEMENT_ATTEMPTS = 40;
const ACTIVE_EVENT_SETTLEMENT_DELAY_MS = 25;

export type MongoOperation = (input: any) => Promise<any>;

/** Preserve the ID, priority and data on the original, still locked job. */
export async function deferActiveJob(
  job: Job<JobData>,
  mongo: MongoOperation,
  delayedMarker: { reason: string; retryAt: Date; recordedAt: Date },
): Promise<never> {
  if (!job.id || !ObjectId.isValid(job.id) || !job.token) {
    throw new Error("Active job is missing its queue identity");
  }
  const { retryAt, recordedAt: now } = delayedMarker;
  let marked = false;
  // QueueEvents marks Mongo active asynchronously. Wait briefly for that
  // durable transition so a late active event cannot overwrite our later
  // waiting marker after the BullMQ job has already moved to delayed.
  for (let attempt = 0; attempt < ACTIVE_EVENT_SETTLEMENT_ATTEMPTS; attempt++) {
    const markResult = await mongo({
      action: "updateOne",
      collection: "jobs",
      query: {
        _id: new ObjectId(job.id),
        type: job.data.type,
        state: "active",
      },
      update: {
        $set: {
          state: "waiting",
          delayedRecovery: delayedMarker,
          updatedAt: now,
        },
        $unset: {
          finishedAt: "",
          failedReason: "",
          cancelReason: "",
          result: "",
        },
      },
    });
    if (Number(markResult.modifiedCount ?? 0) === 1) {
      marked = true;
      break;
    }
    if (attempt + 1 < ACTIVE_EVENT_SETTLEMENT_ATTEMPTS) {
      await new Promise((resolve) =>
        setTimeout(resolve, ACTIVE_EVENT_SETTLEMENT_DELAY_MS)
      );
    }
  }
  if (!marked) {
    throw new Error("Job changed before delayed recovery");
  }

  // Keep the waiting marker if this response is ambiguous: a successful
  // Redis move followed by a transport error must not be rewritten active and
  // later cancelled as a long-running job. A definite failure is settled by
  // BullMQ's normal failed event.
  await job.moveToDelayed(retryAt.getTime(), job.token);

  throw new DelayedError();
}
