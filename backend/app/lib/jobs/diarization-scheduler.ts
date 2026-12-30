import type { ServerConfig } from "@myceliasdk/config.ts";
import { archiveLimit } from "./diarization-dispatch.ts";
import { normalizeWorkerConcurrency } from "./worker-concurrency.ts";

interface SchedulerInput {
  config: Pick<ServerConfig, "workers" | "diarizationMode">;
  paused: boolean;
  leases: { jobId: string; owner: string }[];
  activeIds: string[] | null;
  queued: number;
  delayed?: number;
  providerBusy: boolean;
  awaitingRoute?: boolean;
  healthySlots: number | null;
  nextRetryAt?: Date;
  checkedAt: Date;
  isWaitingForProcess: (jobId: string) => boolean;
}

/** A BullMQ job can still be waiting for a local process or for Python. */
export function getSchedulerStatus(input: SchedulerInput) {
  const { config, activeIds, leases, healthySlots } = input;
  const mode = config.diarizationMode ?? "auto";
  const configured = normalizeWorkerConcurrency(
    "diarization",
    config.workers?.diarization?.concurrency,
  );
  const budget = archiveLimit(mode, configured);
  const limit = Math.min(budget, healthySlots ?? configured);
  const running = activeIds === null
    ? null
    : leases.filter((lease) =>
      activeIds.includes(lease.jobId) &&
      lease.owner !== "queued:" + lease.jobId &&
      lease.owner !== "dispatch:" + lease.jobId
    ).length;
  // A manual request may be sleeping outside a campaign. Its next attempt
  // is independent of the campaign's retry time.
  const nextRetryAt = !input.delayed && input.nextRetryAt &&
      input.nextRetryAt > input.checkedAt
    ? input.nextRetryAt
    : null;

  function reason() {
    if (input.paused || config.workers?.diarization?.paused) return "paused";
    if (healthySlots === null || !activeIds || running === null) {
      return "unavailable";
    }
    if (healthySlots === 0) return "no_provider";
    if (activeIds.some(input.isWaitingForProcess)) return "local_capacity";
    if (running >= budget && budget < configured) return "mode_limit";
    if (activeIds.length > running) return "checking";
    if (running >= limit) return "running";
    if (input.awaitingRoute) return "waiting_route";
    if (input.providerBusy) return "provider_busy";
    if (input.queued) return "checking";
    if (input.delayed || nextRetryAt) return "waiting_retry";
    if (leases.length) return "recordings_busy";
    return "no_work";
  }
  return { mode, limit, running, reason: reason(), nextRetryAt };
}
