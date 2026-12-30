import { redis } from "@/lib/redis.ts";
import { debounce } from "@std/async/debounce";
import {
  JobCapability,
  jobRegistry,
  JobRegistryEntry,
  JobTriggerSource,
} from "./job-registry.ts";
import {
  drainWaitingDiarizatorJobs,
  enqueueJob,
  getDiarizatorCapacitySnapshot,
  getReservedDiarizatorQueueJobCount,
} from "./queue.ts";
import { EnqueueJobOptions } from "./types.ts";
import { getServerAuth } from "@/lib/auth/core.server.ts";
import { getMongoResource, sift } from "@/lib/mongo/core.server.ts";
import { getServerConfig } from "@/lib/config/serverConfig.server.ts";
import { normalizeWorkerConcurrency } from "./worker-concurrency.ts";
import { getContinuationPriority } from "./job-chain.ts";
import { archiveLimit, NoRecordingAvailable } from "./diarization-dispatch.ts";
import { ObjectId } from "bson";

// Logging helper for consistent format
const log = (level: string, msg: string, data?: Record<string, unknown>) => {
  const timestamp = new Date().toISOString();
  const dataStr = data ? ` ${JSON.stringify(data)}` : "";
  console.log(`[TRIGGER-MGR] ${timestamp} ${level}: ${msg}${dataStr}`);
};

export async function buildTriggeredJobData(
  capability: JobRegistryEntry,
  payload: unknown,
  reason: string,
  mongo: (input: any) => Promise<any>,
  previousJobData?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return await capability.getTriggerJobData?.(payload, reason, {
    mongo,
    previousJobData,
  }) ?? {
    type: capability.manifest.name,
  };
}

// A competing manual job can take the last recording between selection
// and admission. Try one different campaign before deferring the refill.
export async function enqueueDiarizationSlot<T>(
  selected: Record<string, unknown>,
  reselect: () => Promise<Record<string, unknown>>,
  enqueue: (data: Record<string, unknown>) => Promise<T>,
): Promise<T> {
  try {
    return await enqueue(selected);
  } catch (error) {
    if (!(error instanceof NoRecordingAvailable)) throw error;
    const next = await reselect();
    if (next.campaignId === selected.campaignId) throw error;
    return await enqueue(next);
  }
}

export function isHealthBlockedEnqueueError(message: string): boolean {
  return message.includes("health check") ||
    message.includes("No healthy STT provider profiles are available") ||
    message.includes("No healthy diarizator route is available");
}

export function isCapacityBlockedEnqueueError(message: string): boolean {
  return message.includes("concurrency slots are reserved") ||
    message.includes("has no free concurrency slots") ||
    message.includes("route reservation is temporarily busy");
}

export function getTriggerFreeSlots(
  maxConcurrency: number,
  activeJobs: number,
  pendingWork?: boolean | number,
): number {
  const available = Math.max(0, maxConcurrency - activeJobs);
  return typeof pendingWork === "number"
    ? Math.min(available, Math.max(0, Math.floor(pendingWork)))
    : available;
}

export function getDiarizatorTriggerFreeSlots(
  maxConcurrency: number,
  reservedDiarizationJobs: number,
  freeProviderSlots: number,
  pendingWork?: boolean | number,
): number {
  return Math.min(
    freeProviderSlots,
    getTriggerFreeSlots(
      maxConcurrency,
      reservedDiarizationJobs,
      pendingWork,
    ),
  );
}

export function acquireTriggerRun(
  triggersInFlight: Set<string>,
  jobName: string,
): boolean {
  if (triggersInFlight.has(jobName)) return false;
  triggersInFlight.add(jobName);
  return true;
}

export class TriggerManager {
  private isRunning = false;
  private subscribers = new Map<string, any>();
  private debouncers = new Map<string, any>();
  private intervals = new Map<string, ReturnType<typeof setInterval>>();
  private rechecks = new Map<string, {
    due: number;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private triggersInFlight = new Set<string>();

  constructor(private registry: typeof jobRegistry) {}

  async triggerNow(
    jobName: string,
    reason: string,
    payload?: unknown,
  ): Promise<boolean> {
    if (!this.isRunning) return false;
    const capability = this.registry.get(jobName);
    if (!capability?.manifest.triggers) return false;
    await this.checkAndTrigger(capability, reason, payload);
    return true;
  }

  async start() {
    if (this.isRunning) return;
    this.isRunning = true;

    log("INFO", `Starting trigger manager`);

    const capabilities = this.registry.list();
    const triggeredCapabilities = capabilities.filter((cap) =>
      cap.manifest.triggers
    );
    log("INFO", `Found capabilities with triggers`, {
      total: capabilities.length,
      withTriggers: triggeredCapabilities.length,
      names: triggeredCapabilities.map((c) => c.manifest.name),
    });

    for (const cap of triggeredCapabilities) {
      await this.setupTriggers(cap);
    }
  }

  private async setupTriggers(cap: JobRegistryEntry) {
    const triggers = cap.manifest.triggers;
    const { name } = cap.manifest;
    if (!triggers) return;

    const isTest = Deno.env.get("DENO_ENV") === "test";
    const debounceMs = isTest ? 10 : (triggers.debounceMs || 5000);

    log("INFO", `Setting up triggers`, {
      jobName: name,
      sourceCount: triggers.sources?.length || 0,
      debounceMs,
      intervalSeconds: triggers.interval,
      sources: triggers.sources?.map((s) => s.name),
    });

    const handleTrigger = debounce(
      async (reason: string, payload?: unknown) => {
        log("DEBUG", `Debounced trigger fired`, { jobName: name, reason });
        await this.checkAndTrigger(cap, reason, payload);
      },
      debounceMs,
    );

    this.debouncers.set(name, handleTrigger);

    for (const source of triggers.sources) {
      await this.setupRedisTrigger(
        cap,
        source,
        (payload) => handleTrigger(source.name, payload),
      );
    }

    if (!isTest && triggers.interval && triggers.interval > 0) {
      if (!this.intervals.has(name)) {
        const defaultSeconds = triggers.interval;
        log("INFO", `Setting up interval trigger`, {
          jobName: name,
          intervalSeconds: defaultSeconds,
        });
        // A self-rescheduling timeout reads the operator-configured interval
        // before every cycle, so changes in worker config apply without a
        // restart. A configured 0 disables scheduled runs (event triggers
        // still fire); the timer then re-checks the config every 5 minutes.
        const scheduleNext = async () => {
          let seconds = defaultSeconds;
          try {
            const config = await getServerConfig();
            const configured = config?.workers?.[name]?.triggerIntervalSeconds;
            if (typeof configured === "number" && configured >= 0) {
              seconds = configured;
            }
          } catch {
            // Keep the capability default when config storage is unavailable.
          }
          if (seconds <= 0) {
            this.intervals.set(name, setTimeout(scheduleNext, 300_000));
            return;
          }
          const timerId = setTimeout(() => {
            log("DEBUG", `Interval trigger fired`, {
              jobName: name,
              intervalSeconds: seconds,
            });
            this.checkAndTrigger(cap, `interval:${seconds}s`);
            void scheduleNext();
          }, seconds * 1000);
          this.intervals.set(name, timerId);
        };
        void scheduleNext();
      }
    }

    // Initial check on startup (skipped in tests to avoid interference)
    if (!isTest) {
      log("INFO", `Running startup check`, { jobName: name });
      await this.checkAndTrigger(cap, "TriggerManager startup check");
    }
  }

  private async setupRedisTrigger(
    cap: JobRegistryEntry,
    source: JobTriggerSource,
    onTrigger: (payload: any) => void,
  ) {
    const channel = source.channel;
    if (!channel) {
      log("WARN", `Missing channel for trigger`, {
        jobName: cap.manifest.name,
      });
      return;
    }

    let subscriber = this.subscribers.get(channel);
    if (!subscriber) {
      subscriber = redis.duplicate();
      await subscriber.connect();
      this.subscribers.set(channel, subscriber);

      log("INFO", `Subscribing to Redis channel`, {
        channel,
        jobName: cap.manifest.name,
      });
      await subscriber.subscribe(channel);
    }

    subscriber.on("message", async (chan: string, message: string) => {
      if (chan !== channel) return;
      try {
        const payload = JSON.parse(message);
        // Use sift to evaluate the filter if it exists
        const matches = !source.filter || sift(source.filter)(payload);
        if (matches) {
          log("INFO", `Redis event received`, {
            channel,
            jobName: cap.manifest.name,
            triggerName: source.name,
            eventType: payload?.event,
            documentState: payload?.data?.document?.state,
          });
          onTrigger(payload);
        } else {
          log("DEBUG", `Redis event filtered out`, {
            channel,
            jobName: cap.manifest.name,
            triggerName: source.name,
            eventType: payload?.event,
          });
        }
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        log("ERROR", `Error in Redis trigger`, {
          jobName: cap.manifest.name,
          channel,
          error: errorMsg,
        });
      }
    });
  }

  private async checkAndTrigger(
    cap: JobRegistryEntry,
    reason: string,
    payload?: unknown,
  ) {
    const jobName = cap.manifest.name;
    const retryBusy = () => {
      if (cap.manifest.triggers?.retryWhenBusy) {
        this.scheduleRecheck(jobName, 5000, "busy trigger");
      }
    };
    if (!acquireTriggerRun(this.triggersInFlight, jobName)) {
      log("DEBUG", `Skipping overlapping trigger`, { jobName, reason });
      retryBusy();
      return;
    }
    try {
      const auth = await getServerAuth();
      const mongo = await getMongoResource(auth);

      // Runtime concurrency is operator-configurable. The manifest value is a
      // legacy discovery hint and must not silently pin every trigger to one
      // job while the BullMQ worker is configured for more.
      const config = await getServerConfig();
      const configured = config?.workers?.[jobName];
      if (jobName === "diarization" && configured?.paused) return;
      const maxConcurrency = jobName === "diarization"
        ? archiveLimit(config.diarizationMode, configured?.concurrency)
        : normalizeWorkerConcurrency(jobName, configured?.concurrency);
      let diarizatorRuntime = jobName === "diarization"
        ? await Promise.all([
          getReservedDiarizatorQueueJobCount("diarization"),
          getDiarizatorCapacitySnapshot(auth),
        ]).then(([reservedJobs, capacity]) => ({ reservedJobs, capacity }))
        : undefined;
      if (diarizatorRuntime?.capacity.free) {
        try {
          // Interval/startup checks are watchdogs, not competing producers.
          // Give already-persisted priority/FIFO continuations the newly free
          // route before synthesizing another archive-wide job.
          await drainWaitingDiarizatorJobs({
            reason: `trigger.preflight:${reason}`,
            auth,
          });
        } catch (error) {
          const message = error instanceof Error
            ? error.message
            : String(error);
          if (message.includes("admission drain is temporarily busy")) {
            this.scheduleRecheck(jobName, 5_000, "busy admission");
            log("DEBUG", "Skipping trigger while admission drain is active", {
              jobName,
              reason,
            });
            return;
          }
          throw error;
        }
        diarizatorRuntime = await Promise.all([
          getReservedDiarizatorQueueJobCount("diarization"),
          getDiarizatorCapacitySnapshot(auth),
        ]).then(([reservedJobs, capacity]) => ({ reservedJobs, capacity }));
      }
      // Persisted admission-waiting jobs do not reserve a BullMQ/GPU slot.
      // For diarization, use the queue reservation and route-capacity truth so
      // a hard-pinned waiting job cannot suppress work on another free GPU.
      const activeJobs = diarizatorRuntime?.reservedJobs ?? await mongo({
        action: "count",
        collection: "jobs",
        query: {
          type: jobName,
          state: { $in: ["waiting", "active"] },
        },
      }) as number;

      if (activeJobs >= maxConcurrency) {
        log("DEBUG", `Skipping trigger - max concurrency reached`, {
          jobName,
          reason,
          activeJobs,
          maxConcurrency,
        });
        retryBusy();
        return;
      }

      const implementation = await this.registry.loadImplementation(jobName);
      let pendingWork: boolean | number | undefined;
      if (implementation.hasPendingWork) {
        pendingWork = await implementation.hasPendingWork({
          mongo,
          reason,
          freeSlots: maxConcurrency - activeJobs,
          scheduleRecheck: (delay) => this.scheduleRecheck(jobName, delay),
        });
        if (!pendingWork) {
          log("DEBUG", `Skipping trigger - no pending work`, {
            jobName,
            reason,
          });
          return;
        }
      }

      // Fill every free runtime slot. Discovery workers use atomic source
      // claims, while STT additionally reserves a provider-profile slot for
      // each queued job. A worker reporting a numeric backlog caps the
      // fan-out so no slot is burned on a job that would find nothing.
      const freeSlots = diarizatorRuntime
        ? getDiarizatorTriggerFreeSlots(
          maxConcurrency,
          activeJobs,
          diarizatorRuntime.capacity.free,
          pendingWork,
        )
        : getTriggerFreeSlots(
          maxConcurrency,
          activeJobs,
          pendingWork,
        );
      if (diarizatorRuntime && freeSlots === 0) {
        // A prior health retry can arrive while the pool is still offline.
        // No enqueue is attempted in this branch, so no exception will rearm it.
        this.scheduleHealthRetry(jobName);
        return;
      }
      log("INFO", `Enqueuing jobs`, { jobName, reason, freeSlots });
      const triggeredJobData = await buildTriggeredJobData(
        implementation,
        payload,
        reason,
        mongo,
      );
      const automaticIdentity = triggeredJobData.type === "speakerIdentity" &&
        triggeredJobData.campaignMode === "classify_automatic" &&
        typeof triggeredJobData.campaignId === "string";
      const reservedIdentityJobId = automaticIdentity
        ? new ObjectId().toString()
        : undefined;
      if (automaticIdentity) {
        const reserved = await mongo({
          action: "updateOne",
          collection: "speaker_identity_campaigns",
          query: {
            campaignId: triggeredJobData.campaignId,
            active: true,
            status: "queued",
            currentJobId: { $exists: false },
          },
          update: {
            $set: {
              currentJobId: reservedIdentityJobId,
              firstJobId: reservedIdentityJobId,
              updatedAt: new Date(),
            },
          },
        }) as any;
        if (reserved?.matchedCount !== 1) {
          throw new Error(
            "Automatic speaker identity campaign lost its queue reservation",
          );
        }
      }
      const enqueueOptions: EnqueueJobOptions = {
        ...(reservedIdentityJobId ? { jobId: reservedIdentityJobId } : {}),
        priority: getContinuationPriority(triggeredJobData),
        trigger: {
          type: "auto",
          reason,
        },
      };
      const retainAutomaticIdentityReservation = async (
        failureReason: string,
      ) => {
        if (
          triggeredJobData.type !== "speakerIdentity" ||
          triggeredJobData.campaignMode !== "classify_automatic" ||
          typeof triggeredJobData.campaignId !== "string"
        ) return;
        await mongo({
          action: "updateOne",
          collection: "speaker_identity_campaigns",
          query: { campaignId: triggeredJobData.campaignId, active: true },
          update: {
            $set: {
              status: "queued",
              reservationRecoveryError: failureReason,
              updatedAt: new Date(),
            },
          },
        });
      };
      const reselect = () =>
        buildTriggeredJobData(implementation, payload, reason, mongo, triggeredJobData);
      const enqueue = (data: Record<string, unknown>) =>
        enqueueJob(data as any, enqueueOptions);
      let enqueued = 0;
      for (let index = 0; index < freeSlots; index += 1) {
        try {
          // Each queued lease can exhaust its campaign before Python
          // claims the first chunk. Re-evaluate every independent slot.
          const job = diarizatorRuntime
            ? await enqueueDiarizationSlot(
              index === 0 ? triggeredJobData : await reselect(),
              reselect,
              enqueue,
            )
            : await enqueue(triggeredJobData);
          enqueued += 1;
          if (
            reservedIdentityJobId && String(job.id) !== reservedIdentityJobId
          ) {
            throw new Error(
              "Speaker identity queue returned a different job id",
            );
          }
        } catch (error) {
          if (error instanceof NoRecordingAvailable) {
            // A competing admission may have taken the lock or created a
            // lease after the preflight. Do not depend on a completion event.
            if (!enqueued) this.scheduleHealthRetry(jobName);
            break;
          }
          const message = error instanceof Error
            ? error.message
            : String(error);
          if (!isCapacityBlockedEnqueueError(message)) {
            await retainAutomaticIdentityReservation(message);
            throw error;
          }
          if (!enqueued) retryBusy();
          log("DEBUG", "Provider capacity reached while filling worker slots", {
            jobName,
            reason,
            enqueued,
          });
          break;
        }
      }
      if (enqueued === 0) {
        await retainAutomaticIdentityReservation(
          "No worker slot accepted the automatic campaign",
        );
      }
      log("INFO", `Jobs enqueued successfully`, {
        jobName,
        reason,
        enqueued,
      });
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      log("ERROR", `Error triggering job`, {
        jobName,
        reason,
        error: errorMsg,
      });
      // A health-blocked enqueue retries on a short timer instead of waiting
      // out the full trigger interval, so work resumes shortly after the
      // provider recovers. One pending retry per job.
      if (isHealthBlockedEnqueueError(errorMsg)) {
        this.scheduleHealthRetry(jobName);
      }
    } finally {
      this.triggersInFlight.delete(jobName);
    }
  }

  // Coalesce notifications, retaining the earliest deadline. Each check
  // re-reads Mongo so a busy slot or a later retry can arm the next wakeup.
  scheduleRecheck(jobName: string, delayMs: number, reason = "deferred work") {
    if (!this.isRunning || !Number.isFinite(delayMs)) return;
    const delay = Math.min(Math.max(Math.ceil(delayMs), 1000), 2_147_483_647);
    const due = Date.now() + delay;
    const previous = this.rechecks.get(jobName);
    if (previous && previous.due <= due) return;
    if (previous) clearTimeout(previous.timer);
    const timer = setTimeout(() => {
      if (this.rechecks.get(jobName)?.timer !== timer) return;
      this.rechecks.delete(jobName);
      this.triggerNow(jobName, reason).catch(() => {});
    }, delay);
    this.rechecks.set(jobName, { due, timer });
  }

  // A hasMore enqueue runs outside checkAndTrigger. With interval zero, a
  // blocked continuation can be the final notification for this backlog.
  // Retry discovery only, never replay the completed job or its audio.
  retryBlockedContinuation(jobName: string, error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (isHealthBlockedEnqueueError(message)) {
      this.scheduleHealthRetry(jobName);
    } else if (isCapacityBlockedEnqueueError(message)) {
      this.scheduleRecheck(jobName, 5_000, "busy continuation");
    }
  }

  scheduleHealthRetry(jobName: string) {
    this.scheduleRecheck(jobName, 60_000, "health retry");
  }

  async stop() {
    log("INFO", `Stopping trigger manager`, {
      debouncers: this.debouncers.size,
      intervals: this.intervals.size,
      subscribers: this.subscribers.size,
    });
    this.isRunning = false;

    for (const [name, debouncer] of this.debouncers) {
      debouncer.clear();
    }
    this.debouncers.clear();

    for (const [name, intervalId] of this.intervals) {
      clearInterval(intervalId);
    }
    this.intervals.clear();

    for (const { timer } of this.rechecks.values()) {
      clearTimeout(timer);
    }
    this.rechecks.clear();

    for (const [channel, subscriber] of this.subscribers) {
      try {
        await subscriber.unsubscribe();
        await subscriber.quit();
        log("DEBUG", `Closed Redis subscriber`, { channel });
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        log("ERROR", `Error closing Redis subscriber`, {
          channel,
          error: errorMsg,
        });
      }
    }
    this.subscribers.clear();
    log("INFO", `Trigger manager stopped`);
  }
}

export const triggerManager = new TriggerManager(jobRegistry);
