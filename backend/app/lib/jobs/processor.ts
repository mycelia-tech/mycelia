import type { Job } from "bullmq";
import type { JobData, JobResult } from "./types.ts";
import { fillWorkerDefaults } from "./worker-defaults.ts";
import { jobRegistry } from "./job-registry.ts";
import { signJWT } from "@/lib/auth/tokens.ts";
import { getServerAuth } from "@/lib/auth/core.server.ts";
import { EJSON, ObjectId } from "bson";
import { getMongoResource } from "@/lib/mongo/core.server.ts";
import { assertJobServicesHealthy } from "./service-health.ts";
import { getJobTimeoutMinutes, getJobTimeoutMs } from "./job-timeouts.ts";
import { isCancelledJobRecord } from "./job-state.ts";
import { getServerConfig } from "@/lib/config/serverConfig.server.ts";
import {
  archiveLimit,
  hasUnresolvedRecording,
  isArchiveDiarization,
  needsManualHandoffRetry,
  releaseRecording,
  reserveRecording,
} from "./diarization-dispatch.ts";
import { deferActiveJob, type MongoOperation } from "./job-delay.ts";
import {
  ensureManualDiarizatorSlot,
  releaseManualDiarizatorSlot,
} from "./queue.ts";
import { deferInProgressMediaEventJob } from "./media-event-in-progress-delay.ts";
import {
  jobProcessLimit,
  JobProcessPool,
  verifyWaitingJobLock,
  withJobChild,
} from "./job-process-pool.ts";

// Stable across subprocesses, fresh after a backend restart. A queued
// job may start before the trigger manager performs its startup checks.
const jobHostSession = crypto.randomUUID();
const processPool = new JobProcessPool(
  jobProcessLimit(Deno.env.get("JOB_PROCESS_LIMIT"), Deno.env.get("APP_MODE")),
);

// Include waiting jobs so the orphan reaper does not requeue them after a
// Redis restart. The execution timeout excludes time waiting for a slot.
export function isJobRunningLocally(jobId: string): boolean {
  return processPool.has(jobId);
}

export function jobExecutionElapsedMs(
  jobId: string,
  queueStart: number,
): number {
  return processPool.elapsedMs(jobId, queueStart);
}

export function isWaitingForProcess(jobId: string): boolean {
  return processPool.isWaiting(jobId);
}

export function cancelRunningJob(jobId: string): boolean {
  return processPool.cancel(jobId);
}

export async function processJob(job: Job<JobData>): Promise<JobResult> {
  if (!job.id) throw new Error("Missing job id");
  // API requests can reach a different backend than the worker holding
  // this job. Publish only the phase, without recording or process data.
  const reportWait = job.data.type === "diarization"
    ? () => job.updateProgress({ stage: "waiting_for_process" })
    : undefined;
  return await processPool.run(
    job.id,
    job.data.type,
    async (signal, waited) => {
      if (waited) {
        await verifyWaitingJobLock(job);
        signal.throwIfAborted();
        console.log(
          "[Processor] Admitted queued " + job.data.type + " job " + job.id,
        );
      }
      if (
        reportWait &&
        (waited || (job.progress as { stage?: string })?.stage === "waiting_for_process")
      ) {
        await job.updateProgress({ stage: "dispatching" }).catch((error) => {
          console.warn("[workers] Failed to report process admission", error);
        });
        signal.throwIfAborted();
      }
      return await executeJob(job, signal);
    },
    reportWait,
  );
}

async function deferManualDiarization(
  job: Job<JobData>,
  mongo: MongoOperation,
  signal: AbortSignal,
  reason: string,
): Promise<never> {
  signal.throwIfAborted();
  await releaseManualDiarizatorSlot(job);
  return await deferActiveJob(job, mongo, {
    reason,
    recordedAt: new Date(),
    retryAt: new Date(Date.now() + 15_000),
  });
}

async function executeJob(
  job: Job<JobData>,
  signal: AbortSignal,
): Promise<JobResult> {
  const jobType = job.data.type;
  const cancellationMongo = await getMongoResource(await getServerAuth());
  const cancellationRecord = await cancellationMongo({
    action: "findOne",
    collection: "jobs",
    query: { _id: new ObjectId(job.id) },
    options: { projection: { state: 1, "trigger.type": 1 } },
  });
  if (isCancelledJobRecord(cancellationRecord)) {
    throw new Error(`Job ${job.id} was cancelled before execution`);
  }

  // Re-check at execution time because a provider may have gone down after the
  // job entered the queue. This prevents expensive worker startup and a doomed
  // external API call. The source sequence/chunk/object remains retryable.
  const manualRange = cancellationRecord?.trigger?.type === "manual" &&
    isArchiveDiarization(job.data);
  if (manualRange) {
    // A manual range has no Python campaign to recover it before dispatch.
    // Keep the original job even if its route went offline during the wait.
    if (!await ensureManualDiarizatorSlot(job)) {
      return await deferManualDiarization(
        job,
        cancellationMongo,
        signal,
        "diarization_provider_unavailable",
      );
    }
  } else {
    await assertJobServicesHealthy(jobType);
  }

  // Apply default overrides from workers collection (fallback for legacy jobs)
  // NOTE: Worker defaults are now primarily applied at enqueue time in queue.ts
  // This fallback handles jobs enqueued before that change was deployed
  const { workerDiscovery } = await import("./worker-discovery.ts");
  const defaultOverrides = await workerDiscovery.getDefaultOverrides(jobType);

  const mergedJobData = { ...job.data };
  fillWorkerDefaults(mergedJobData, defaultOverrides, "execute");

  if (!isArchiveDiarization(mergedJobData)) {
    return await launchJob(job, signal, mergedJobData, cancellationMongo);
  }

  // Also cover legacy jobs, retries, delayed admission and work that waited
  // longer than its initial lease for a local process slot.
  const config = await getServerConfig();
  const lease = await reserveRecording(
    cancellationMongo,
    mergedJobData,
    job.id!,
    "dispatch",
    archiveLimit(
      config.diarizationMode,
      config.workers?.diarization?.concurrency,
    ),
  );
  if (!lease) {
    // A bounded manual request is not yet a campaign. Completing it here
    // would discard its range even if another route just occupied the limit.
    if (
      manualRange &&
      await hasUnresolvedRecording(cancellationMongo, mergedJobData)
    ) {
      return await deferManualDiarization(
        job,
        cancellationMongo,
        signal,
        "diarization_recording_busy",
      );
    }
    return {
      success: true,
      processed: 0,
      hasMore: false,
      message: "No independent recording available at dispatch",
    };
  }
  try {
    // Only the child receives the token. Never persist it in BullMQ, the job
    // history or a continuation, or turn archive work into a targeted job.
    return await launchJob(job, signal, {
      ...mergedJobData,
      dispatchOriginalId: lease.originalId.toHexString(),
      dispatchToken: lease.token,
    }, cancellationMongo, manualRange);
  } finally {
    // Python rotates the token before processing and releases its own lease.
    await releaseRecording(cancellationMongo, lease).catch((error) => {
      console.warn("[diarization] Dispatch cleanup deferred to expiry", error);
    });
  }
}

async function launchJob(
  job: Job<JobData>,
  signal: AbortSignal,
  mergedJobData: JobData,
  cancellationMongo: ReturnType<typeof getMongoResource>,
  manualDispatch = false,
): Promise<JobResult> {
  const jobType = job.data.type;
  const jobTimeoutMs = getJobTimeoutMs(jobType, job.data);
  const capability = jobRegistry.getOrThrow(jobType);
  const policies = [
    ...(capability.manifest.policies || []),
    { resource: `jobs/${job.id}`, action: "progressUpdate", effect: "allow" },
  ];

  // Token must outlive the job: long batches (summarization, transcription)
  // run past 15 minutes and still need to write results at the end.
  const jwtMarginMs = 5 * 60 * 1000;
  const token = await signJWT(
    jobType,
    `job:${job.id}`,
    policies,
    `${Math.ceil((jobTimeoutMs + jwtMarginMs) / 60_000)}m`,
  );

  const sdkPath = Deno.cwd();

  signal.throwIfAborted();
  const tmpDir = await Deno.makeTempDir({
    prefix: `mycelia-${job.id}-`,
  });

  // Get URLs from env vars
  const backendUrl = Deno.env.get("MYCELIA_BACKEND_INTERNAL_URL") ||
    "http://backend:5173";
  const pythonWorkerUrl = Deno.env.get("PYTHON_WORKER_URL") ||
    "http://python-worker:8000";

  const jobEnv: Record<string, string> = {
    MYCELIA_JWT: token,
    MYCELIA_URL: backendUrl,
    MYCELIA_WORKER_PATH: capability.path.href,
    MYCELIA_JOB_ID: job.id || "",
    MYCELIA_JOB_HOST_SESSION: jobHostSession,
    TMPDIR: tmpDir,
  };

  // Extract hostnames from URLs for network permissions
  const extractHostname = (url: string) => {
    try {
      const parsed = new URL(url);
      return `${parsed.hostname}:${
        parsed.port || (parsed.protocol === "https:" ? "443" : "80")
      }`;
    } catch {
      return url; // Fallback if parsing fails
    }
  };

  const allowedHosts = [
    extractHostname(backendUrl),
    extractHostname(pythonWorkerUrl),
    ...(capability.manifest.allowedHosts ?? []),
  ].join(",");

  const launcherPath = `${sdkPath}/app/lib/jobs/workerLauncher.ts`;

  const cmd = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "-E",
      "--config",
      `${sdkPath}/deno.json`,
      `--allow-read=${sdkPath},${sdkPath}/../myceliasdk,${tmpDir}`,
      `--allow-write=${tmpDir}`,
      `--allow-net=${allowedHosts}`,
      `--allow-run=ffmpeg`,
      `--allow-sys=hostname,osRelease`,
      launcherPath,
    ],
    env: jobEnv,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });

  return await withJobChild(
    cmd,
    signal,
    (child) =>
      processChild(
        job,
        child,
        mergedJobData,
        cancellationMongo,
        manualDispatch ? signal : undefined,
      ),
  );
}

async function processChild(
  job: Job<JobData>,
  child: Deno.ChildProcess,
  mergedJobData: JobData,
  mongo: Awaited<ReturnType<typeof getMongoResource>>,
  manualSignal?: AbortSignal,
): Promise<JobResult> {
  const jobType = job.data.type;
  const jobTimeoutMs = getJobTimeoutMs(jobType, job.data);
  // The child starts later. Share the parent clock without persisting a deadline
  // in the queue or accepting a deadline supplied by the caller.
  const executionDeadline = Date.now() + jobTimeoutMs;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let logQueue = Promise.resolve();

  const enqueueLog = (
    stream: "stdout" | "stderr" | "progress",
    text: string,
  ) => {
    if (!text) return;
    logQueue = logQueue.then(() =>
      mongo({
        action: "insertOne",
        collection: "job_logs",
        doc: {
          jobId: job.id,
          stream,
          text,
          timestamp: new Date(),
        },
      })
    ).catch((err) => {
      console.error(`[Processor] Failed to write log for job ${job.id}:`, err);
    });
  };

  const splitLines = (
    buffer: string,
    chunk: string,
  ): { lines: string[]; rest: string } => {
    const combined = buffer + chunk;
    const parts = combined.split(/\r?\n/);
    const rest = parts.pop() ?? "";
    const lines = parts.filter((line) => line.length > 0);
    return { lines, rest };
  };

  const writeInput = async () => {
    const writer = child.stdin.getWriter();
    try {
      await writer.write(new TextEncoder().encode(EJSON.stringify({
        ...mergedJobData,
        ...(jobType === "transcription" ? { executionDeadline } : {}),
        id: job.id,
      })));
      await writer.close();
    } finally {
      writer.releaseLock();
    }
  };

  let stdoutContent = "";
  let stderrContent = "";
  let stdoutBuffer = "";
  let stderrBuffer = "";

  const stdoutReader = child.stdout.getReader();
  const stderrReader = child.stderr.getReader();

  const readStdout = async () => {
    while (true) {
      const { done, value } = await stdoutReader.read();
      if (done) break;
      const chunk = new TextDecoder().decode(value);
      stdoutContent += chunk;
      const { lines, rest } = splitLines(stdoutBuffer, chunk);
      stdoutBuffer = rest;
      for (const line of lines) {
        if (line.startsWith("__PROGRESS__:")) {
          try {
            const progress = JSON.parse(line.slice("__PROGRESS__:".length));
            job.updateProgress(progress).catch((err) =>
              console.error(
                `[Processor] Failed to update progress for job ${job.id}:`,
                err,
              )
            );
          } catch {
            // Ignore malformed progress frames without treating them as worker errors.
          }
          enqueueLog("progress", line);
          continue;
        }
        // Print worker logs to server stdout (skip the final JSON result line)
        if (!line.startsWith("{") || !line.endsWith("}")) {
          console.log(`[${jobType}:${job.id}] ${line}`);
        }
        enqueueLog("stdout", line);
      }
    }
    if (stdoutBuffer.trim().length > 0) {
      enqueueLog("stdout", stdoutBuffer);
      stdoutBuffer = "";
    }
  };

  const readStderr = async () => {
    while (true) {
      const { done, value } = await stderrReader.read();
      if (done) break;
      const chunk = new TextDecoder().decode(value);
      stderrContent += chunk;
      const { lines, rest } = splitLines(stderrBuffer, chunk);
      stderrBuffer = rest;
      for (const line of lines) {
        if (line.startsWith("__PROGRESS__:")) {
          try {
            const progress = JSON.parse(line.slice("__PROGRESS__:".length));
            job.updateProgress(progress).catch((err) =>
              console.error(
                `[Processor] Failed to update progress for job ${job.id}:`,
                err,
              )
            );
          } catch {
            // Ignore parse errors for progress
          }
          enqueueLog("progress", line);
        } else {
          // Print worker stderr to server stderr (except progress updates)
          console.error(`[${jobType}:${job.id}] ${line}`);
          enqueueLog("stderr", line);
        }
      }
    }
    if (stderrBuffer.trim().length > 0) {
      enqueueLog("stderr", stderrBuffer);
      stderrBuffer = "";
    }
  };

  const runChild = async () => {
    await Promise.all([readStdout(), readStderr(), writeInput()]);

    const { code } = await child.status;

    await logQueue;

    if (code !== 0) {
      console.error(
        `[Worker Error] Job ${job.id} failed with code ${code}:`,
        stderrContent,
      );
      throw new Error(`Worker exited with code ${code}: ${stderrContent}`);
    }

    // Find the last line of output which should be the JSON result
    const lines = stdoutContent.trim().split("\n");
    const lastLine = lines[lines.length - 1];

    try {
      return JSON.parse(lastLine);
    } catch (err) {
      console.error("Failed to parse worker output:", stdoutContent);
      const message = err instanceof Error ? err.message : "Unknown error";
      throw new Error(`Failed to parse worker output: ${message}`);
    }
  };

  try {
    const result = await Promise.race([
      runChild(),
      new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => {
          reject(
            new Error(
              `Job timed out after ${
                getJobTimeoutMinutes(jobType, job.data)
              } minutes`,
            ),
          );
        }, jobTimeoutMs);
      }),
    ]);
    // The Python handoff can outlive its lease. The old token cannot
    // start a campaign and is never reused on the next delivery.
    if (
      manualSignal &&
      await needsManualHandoffRetry(mongo, mergedJobData, result)
    ) {
      return await deferManualDiarization(
        job,
        mongo,
        manualSignal,
        "diarization_handoff_expired",
      );
    }
    await deferInProgressMediaEventJob(job, result, mongo);

    // Persist completion here as well as in QueueEvents. An active BullMQ job
    // cannot be force-removed safely: its worker may still finish and commit
    // side effects after the queue record was cancelled/removed. In that case
    // BullMQ may never emit the global completed event, so Mongo would
    // otherwise remain incorrectly marked as cancelled.
    const jobDocs = await mongo({
      action: "find",
      collection: "jobs",
      query: { _id: new ObjectId(job.id) },
      options: { limit: 1 },
    });
    const previousState = jobDocs[0]?.state;
    const finishedAt = new Date();

    if (previousState === "cancelled") {
      console.warn(
        `[Processor] Job ${job.id} produced a result after cancellation; ` +
          "reconciling Mongo state to completed",
      );
    }

    await mongo({
      action: "updateOne",
      collection: "jobs",
      query: { _id: new ObjectId(job.id) },
      update: {
        $set: {
          state: "completed",
          finishedAt,
          result,
          updatedAt: finishedAt,
          ...(previousState === "cancelled"
            ? {
              completionReconciliation: {
                previousState,
                reconciledAt: finishedAt,
                reason: "worker_completed_after_cancellation",
              },
            }
            : {}),
        },
        $unset: {
          failedReason: "",
          cancelReason: "",
        },
      },
    });

    return result;
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
  }
}
