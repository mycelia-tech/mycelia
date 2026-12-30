import type { Job } from "bullmq";
import { deferActiveJob, type MongoOperation } from "./job-delay.ts";
import { MEDIA_EVENT_RUN_CLAIM_LEASE_MS } from "@/lib/media-events/run-claim.server.ts";
import type { JobData, JobResult } from "./types.ts";

const RETRY_SETTLEMENT_MARGIN_MS = 1_000;
const MAX_ACCEPTED_RETRY_DELAY_MS = MEDIA_EVENT_RUN_CLAIM_LEASE_MS +
  60_000;
export function mediaEventInProgressRetryAt(
  result: JobResult,
  now = new Date(),
): Date | null {
  if (result.inProgress !== true) return null;

  const requested = typeof result.retryAt === "string"
    ? new Date(result.retryAt)
    : null;
  const requestedMs = requested?.getTime();
  const latestAccepted = now.getTime() + MAX_ACCEPTED_RETRY_DELAY_MS;
  if (
    requestedMs !== undefined && Number.isFinite(requestedMs) &&
    requestedMs <= latestAccepted
  ) {
    return new Date(
      Math.max(
        now.getTime() + RETRY_SETTLEMENT_MARGIN_MS,
        requestedMs + RETRY_SETTLEMENT_MARGIN_MS,
      ),
    );
  }

  return new Date(
    now.getTime() + MEDIA_EVENT_RUN_CLAIM_LEASE_MS +
      RETRY_SETTLEMENT_MARGIN_MS,
  );
}

/**
 * Keep the stable BullMQ job alive when its durable media-event run is still
 * leased by an earlier process. The caller must invoke this before persisting
 * normal completion; this function throws BullMQ's DelayedError after moving
 * the active job so it cannot also be marked completed.
 */
export async function deferInProgressMediaEventJob(
  job: Job<JobData>,
  result: JobResult,
  mongo: MongoOperation,
  now = new Date(),
): Promise<false> {
  if (job.data.type !== "mediaEventAggregation") return false;
  const retryAt = mediaEventInProgressRetryAt(result, now);
  if (!retryAt) return false;
  const delayedMarker = {
    reason: "media_event_run_in_progress",
    retryAt,
    recordedAt: now,
    ...(typeof result.runId === "string" ? { runId: result.runId } : {}),
  };
  return await deferActiveJob(job, mongo, delayedMarker);
}
