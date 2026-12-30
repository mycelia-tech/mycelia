import { getJobTimeoutMs } from "@/lib/jobs/job-timeouts.ts";
import { fileRequestLimit, supportsFileTransport } from "@/lib/transcription/file-transport.ts";
import { z } from "zod";
import { Binary, ObjectId } from "bson";
import type { JobCapability } from "@/lib/jobs/job-registry.ts";
import { env } from "#/env.ts";
import { callResource } from "@myceliasdk/resources.ts";
import {
  combineChunks,
  combinedWavDurationSeconds,
} from "@/lib/audio-combiner.ts";
import { filterSegments } from "@/lib/transcription-filters.ts";
import { getTriggerTiming } from "@/lib/jobs/trigger-config.ts";
import { hasIndexedPendingWork, pendingWorkChangeFilter } from "@/lib/jobs/pending-work.ts";

// Logging helper
const log = (level: string, msg: string, data?: Record<string, unknown>) => {
  const timestamp = new Date().toISOString();
  const dataStr = data ? ` ${JSON.stringify(data)}` : "";
  console.log(`[TRANSCRIPTION] ${timestamp} ${level}: ${msg}${dataStr}`);
};

type PreparedAudio = {
  audio: Uint8Array;
  preparationMs: number;
};

type BatchSequence = {
  sequenceId: string;
  sequenceStart?: string;
  audioDuration: number;
  audioPreparationMs: number;
  prefetchWaitMs: number;
  inferenceMs: number;
  prefetched: boolean;
};

type SequenceResult = Record<string, any>;

/**
 * A transcription job can process several sequences.  Its final result must
 * describe the complete batch rather than whichever sequence happened to run
 * last: an empty final sequence must not hide earlier saved transcriptions.
 */
export function aggregateBatchTranscriptionResult(
  lastResult: SequenceResult | undefined,
  sequenceResults: SequenceResult[],
): SequenceResult {
  const fallback = lastResult || { status: "success" };
  const transcribed = sequenceResults.filter((result) =>
    result?.result === "transcribed" ||
    Boolean(result?.transcriptionId) ||
    Number(result?.wordCount) > 0 ||
    Number(result?.segmentCount) > 0
  );

  // Preserve the per-sequence empty result when the whole batch was empty.
  if (transcribed.length === 0) return fallback;

  const latestTranscribed = transcribed.at(-1)!;
  const total = (field: string) =>
    sequenceResults.reduce(
      (sum, result) => sum + (Number(result?.[field]) || 0),
      0,
    );

  return {
    ...fallback,
    result: "transcribed",
    transcriptionId: latestTranscribed.transcriptionId ?? null,
    wordCount: total("wordCount"),
    textLength: total("textLength"),
    segmentCount: total("segmentCount"),
    audioSize: total("audioSize"),
    textPreview: latestTranscribed.textPreview ?? fallback.textPreview,
  };
}

export const schema = z.object({
  type: z.literal("transcription"),
  sequenceId: z.string().optional(),
  batchSize: z.number().int().min(1).max(32).optional(),
  // Queue-level timeout tuning is persisted with each job so the timeout
  // remains reproducible if settings change while a batch is running.
  batchTimeoutBaseSeconds: z.number().int().min(60).max(1800).optional(),
  batchTimeoutPerSequenceSeconds: z.number().int().min(15).max(300).optional(),
});

const sequenceGraceMs = 30 * 60 * 1000;
const claimIndex = "transcription_sequences_claimable_work_v1";

export function buildTranscriptionSequenceClaimQuery(now = new Date()) {
  const staleBefore = new Date(now.getTime() - sequenceGraceMs);
  return {
    $or: [
      { state: "ready" },
      { state: "error", updatedAt: { $lt: staleBefore } },
      // A worker can die after the atomic claim and before it persists a
      // terminal state. Reclaim those sequences after the same grace period
      // used for retryable errors so they cannot remain processing forever.
      { state: "processing", updatedAt: { $lt: staleBefore } },
    ],
  };
}

export function buildTranscribedChunkQuery(sequence: any) {
  return { transcription_sequence_id: sequence._id };
}

// Only bypass the short-interjection heuristic when the selected adapter
// confirms speech detection. Artifact and timestamp checks still apply.
export function filterRecognizedSegments(
  segments: Parameters<typeof filterSegments>[0],
  duration: number,
  metadata?: {
    requestedModel?: string;
    engine?: string;
    vad?: string;
    whisperVadFilter?: boolean;
  },
) {
  const detected = metadata?.whisperVadFilter === true ||
    (metadata?.requestedModel === "gigaam-v4-rnnt" &&
      metadata.engine === "gigaam" && metadata.vad === "gigaam");
  return filterSegments(segments, duration, detected);
}

// Keep the claim until the dependent chunk write succeeds. If it fails,
// the normal error path can still release this sequence for recovery.
export async function completeEmptySequence(
  mongo: (input: any) => Promise<any>,
  sequence: any,
  owner: { _id: unknown; state: string; processedByJobId: string },
) {
  await mongo({
    action: "updateMany",
    collection: "audio_chunks",
    query: buildTranscribedChunkQuery(sequence),
    update: { $set: { transcribed_at: new Date() } },
  });

  const terminal = await mongo({
    action: "updateOne",
    collection: "transcription_sequences",
    query: owner,
    update: {
      $set: { state: "empty", updatedAt: new Date() },
      $unset: { processedByJobId: "", error: "" },
    },
  });
  if (terminal?.matchedCount !== 1) {
    throw new Error("Lost sequence claim");
  }
}

const capability: JobCapability = {
  name: "transcription",
  inputSchema: z.toJSONSchema(schema, { io: "input" }),
  outputSchema: z.toJSONSchema(z.object({
    status: z.literal("success"),
    result: z.string().optional(),
    reason: z.string().optional(),
    processed: z.number().optional(),
    hasMore: z.boolean().optional(),
    transcriptionId: z.string().nullable().optional(),
    audioDuration: z.number().optional(),
    inferenceMs: z.number().optional(),
    audioSize: z.number().optional(),
    wordCount: z.number().optional(),
    textLength: z.number().optional(),
    segmentCount: z.number().optional(),
    textPreview: z.string().optional(),
    sequenceStart: z.string().optional(),
    batchSize: z.number().optional(),
    batchSequences: z.array(z.any()).optional(),
  })),
  policies: [
    { resource: "db/audio_chunks", action: "read", effect: "allow" },
    { resource: "db/audio_chunks", action: "update", effect: "allow" },
    { resource: "db/transcription_sequences", action: "read", effect: "allow" },
    {
      resource: "db/transcription_sequences",
      action: "update",
      effect: "allow",
    },
    { resource: "db/transcriptions", action: "write", effect: "allow" },
    { resource: "transcription/audio", action: "transcribe", effect: "allow" },
  ],
  // Runtime concurrency is configured in Jobs. Provider-aware queue routing
  // reserves each profile's slots before a job can reach this worker.
  maxConcurrency: 8,
  hasPendingWork: async ({ mongo, scheduleRecheck }) => {
    const collection = "transcription_sequences";
    const now = Date.now();
    if (await hasIndexedPendingWork(mongo, {
      collection,
      query: buildTranscriptionSequenceClaimQuery(new Date(now)),
      hint: claimIndex,
    })) return 1;

    // Advancing the clock produces no change stream event. Recover the next
    // retry (or stale claim) from Mongo, including after a backend restart.
    if (scheduleRecheck) {
      const [next] = await mongo({
        action: "find",
        collection,
        query: {
          state: { $in: ["error", "processing"] },
          updatedAt: { $gte: new Date(now - sequenceGraceMs) },
        },
        options: {
          hint: claimIndex,
          sort: { updatedAt: 1 },
          projection: { _id: 0, updatedAt: 1 },
          limit: 1,
        },
      });
      if (next) {
        // The claim predicate uses a strict less-than comparison.
        scheduleRecheck(+new Date(next.updatedAt) + sequenceGraceMs + 1 - Date.now());
      }
    }
    return 0;
  },
  use: async (job) => {
    const { executionDeadline } = job.data as { executionDeadline?: number };
    const batchEnd = executionDeadline ??
      Date.now() + getJobTimeoutMs("transcription", job.data);

    const { sequenceId, batchSize: requestedBatchSize } = job.data as z.infer<
      typeof schema
    >;
    const jwt = Deno.env.get("MYCELIA_JWT")!;
    const myceliaUrl = env.MYCELIA_URL as string;
    const mongo = (input: any) =>
      callResource("mongo", input, { jwt, myceliaUrl });
    const transcriptionResource = (input: any) => {
      const model = input.model ?? "";
      if (model && !supportsFileTransport(model)) {
        return callResource("transcription", input, { jwt, myceliaUrl });
      }
      // Keep the local HTTP hop within the batch too. Leave five seconds
      // after the remote cutoff for the backend to return its response.
      // Only the backend knows which model an unpinned job will use.
      // Pass it the file cutoff without imposing a Photon limit on Whisper.
      const deadline = model
        ? Math.min(batchEnd - 30_000, Date.now() + fileRequestLimit(model))
        : batchEnd - 30_000;
      if ((model ? deadline : batchEnd) <= Date.now()) {
        throw new Error("No time left for transcription");
      }
      return callResource("transcription", {
        ...input,
        transportDeadline: deadline,
      }, {
        jwt,
        myceliaUrl,
        signal: AbortSignal.timeout(
          Math.max(1, (model ? deadline + 5_000 : batchEnd) - Date.now()),
        ),
      });
    };
    const providerProfileId = job.data.routingContext?.providerProfileId;
    const providerProfileName = job.data.routingContext?.providerProfileName;
    const providerModel = job.data.routingContext?.model;
    const batchSize = env.TRANSCRIPTION_BATCHING_ENABLED
      ? requestedBatchSize ?? env.TRANSCRIPTION_BATCH_SIZE
      : 1;
    let progressState: Record<string, unknown> = {};
    const updateProgress = async (updates: Record<string, unknown>) => {
      progressState = { ...progressState, ...updates };
      await job.updateProgress(progressState);
    };

    /**
     * Fetch and normalize audio without touching the GPU. When a batch has a
     * following sequence, this runs while Whisper is transcribing the current
     * one so the next ASR request can begin immediately.
     */
    const prepareSequenceAudio = async (
      sequence: any,
    ): Promise<PreparedAudio> => {
      const preparationStartedAt = Date.now();
      const seqId = sequence?._id?.toString() || "unknown";
      log("INFO", `Preparing sequence audio`, {
        sequenceId: seqId,
        original_id: sequence.original_id?.toString(),
        fromIndex: sequence.fromIndex,
        toIndex: sequence.toIndex,
      });

      const chunks = await mongo({
        action: "find",
        collection: "audio_chunks",
        query: {
          original_id: sequence.original_id,
          index: { $gte: sequence.fromIndex, $lte: sequence.toIndex },
        },
        options: { sort: { index: 1 } },
      }) as any[];

      log("INFO", `Fetched chunks`, {
        sequenceId: seqId,
        chunkCount: chunks.length,
      });
      if (chunks.length === 0) {
        throw new Error("No chunks found for sequence range");
      }

      log("INFO", `Combining audio chunks`, {
        sequenceId: seqId,
        chunkCount: chunks.length,
      });
      const combinedAudio = await combineChunks(chunks);
      log("INFO", `Audio combined`, {
        sequenceId: seqId,
        audioBytes: combinedAudio.length,
      });
      return {
        audio: combinedAudio,
        preparationMs: Date.now() - preparationStartedAt,
      };
    };

    // Core processing logic (assumes state is already "processing")
    const processSequenceCore = async (
      mongo: any,
      transcriptionResource: any,
      job: any,
      sequence: any,
      preparedAudio?: Promise<PreparedAudio>,
      onInferenceStarted?: () => void,
    ) => {
      const seqId = sequence?._id?.toString() || "unknown";
      log("INFO", `Processing sequence`, {
        sequenceId: seqId,
        state: sequence?.state,
        chunkCount: sequence?.chunk_count,
        fromIndex: sequence?.fromIndex,
        toIndex: sequence?.toIndex,
      });

      await updateProgress({
        stage: "processing",
        sequenceId: sequence._id.toString(),
        sequenceStart: sequence.start?.toISOString?.() || sequence.start,
        chunkCount: sequence.chunk_count,
      });

      try {
        await updateProgress({
          stage: "fetching_chunks",
          sequenceId: sequence._id.toString(),
          sequenceStart: sequence.start?.toISOString?.() || sequence.start,
          chunkCount: sequence.chunk_count,
        });
        await updateProgress({
          stage: "combining_audio",
          chunkCount: sequence.chunk_count,
          sequenceStart: sequence.start?.toISOString?.() || sequence.start,
        });
        // 3-4. Fetch and normalize audio. For the second and later sequence in
        // a batch this work started while the preceding ASR request was active.
        const awaitingPrefetchAt = Date.now();
        const prepared = preparedAudio
          ? await preparedAudio
          : await prepareSequenceAudio(sequence);
        const prefetchWaitMs = preparedAudio
          ? Date.now() - awaitingPrefetchAt
          : 0;
        const combinedAudio = prepared.audio;

        await updateProgress({
          stage: "transcribing",
          audioSize: combinedAudio.length,
          audioPreparationMs: prepared.preparationMs,
          prefetchWaitMs,
          sequenceStart: sequence.start?.toISOString?.() || sequence.start,
        });
        // 5. Call transcription API
        // Language can be configured via TRANSCRIPTION_LANGUAGE env var (default: "auto")
        // This prevents faster-whisper from failing on language detection with short audio
        const language = env.TRANSCRIPTION_LANGUAGE;
        log("INFO", `Calling transcription API`, {
          sequenceId: seqId,
          audioBytes: combinedAudio.length,
          language,
          myceliaUrl,
        });
        onInferenceStarted?.();
        const transcriptStart = Date.now();
        const transcript = await transcriptionResource({
          action: "transcribe",
          file: new Binary(combinedAudio),
          fileName: "combined.wav",
          fileType: "audio/wav",
          language,
          providerProfileId,
          model: providerModel,
        });
        const transcriptDuration = Date.now() - transcriptStart;
        // An old request can finish after the stale claim has been reassigned.
        // Renew atomically before any transcript or chunk writes, then guard
        // the terminal state with the same owner.
        const owner = {
          _id: sequence._id,
          state: "processing",
          processedByJobId: job.id,
        };
        const renewed = await mongo({
          action: "updateOne",
          collection: "transcription_sequences",
          query: owner,
          update: { $set: { updatedAt: new Date() } },
        });
        if (renewed?.matchedCount !== 1) throw new Error("Lost sequence claim");
        log("INFO", `Transcription API returned`, {
          sequenceId: seqId,
          durationMs: transcriptDuration,
          hasSegments: !!(transcript as any)?.segments,
          segmentCount: (transcript as any)?.segments?.length,
          hasText: !!(transcript as any)?.text,
          textLength: (transcript as any)?.text?.length,
        });

        // Validate transcript response structure
        if (!transcript || typeof transcript !== "object") {
          throw new Error(
            `Invalid transcript response: expected object, got ${typeof transcript}`,
          );
        }
        if ("error" in transcript) {
          throw new Error(
            `Transcription API error: ${(transcript as any).error}`,
          );
        }
        if (!("segments" in transcript) && !("text" in transcript)) {
          throw new Error(
            `Invalid transcript response: missing segments or text field. Got: ${
              JSON.stringify(transcript).slice(0, 200)
            }`,
          );
        }

        // 6. Filter segments
        const segments = (transcript as any).segments || [];
        log("INFO", `Filtering segments`, {
          sequenceId: seqId,
          rawSegmentCount: segments.length,
        });
        const filteredSegments = filterRecognizedSegments(
          segments,
          combinedWavDurationSeconds(combinedAudio),
          (transcript as any).metadata,
        );
        log("INFO", `Segments filtered`, {
          sequenceId: seqId,
          rawCount: segments.length,
          filteredCount: filteredSegments.length,
          removedCount: segments.length - filteredSegments.length,
        });

        if (filteredSegments.length === 0) {
          log("WARN", `No speech detected after filtering`, {
            sequenceId: seqId,
            rawSegmentCount: segments.length,
          });
          await updateProgress({
            stage: "empty_result",
            sequenceStart: sequence.start?.toISOString?.() || sequence.start,
          });
          await completeEmptySequence(mongo, sequence, owner);

          return {
            status: "success",
            result: "empty",
            processed: 1,
            transcriptionId: null,
            audioDuration: 0,
            wordCount: 0,
            segmentCount: 0,
            sequenceStart: sequence.start?.toISOString?.() || sequence.start,
          };
        }

        const duration = filteredSegments[filteredSegments.length - 1].end;
        await updateProgress({
          stage: "saving_result",
          duration,
          sequenceStart: sequence.start?.toISOString?.() || sequence.start,
        });

        // 7. Save transcription result
        const transcriptionText = filteredSegments.map((s: any) => s.text).join(
          " ",
        );
        log("INFO", `Saving transcription`, {
          sequenceId: seqId,
          duration,
          segmentCount: filteredSegments.length,
          textLength: transcriptionText.length,
          textPreview: transcriptionText.slice(0, 100),
        });

        // Calculate word count
        const wordCount = transcriptionText.split(/\s+/).filter((w: string) =>
          w.length > 0
        ).length;

        const responseMetadata = (transcript as any).metadata &&
            typeof (transcript as any).metadata === "object"
          ? (transcript as any).metadata
          : {};
        const transcriptionDoc = {
          original: sequence.original_id,
          start: sequence.start,
          duration: duration,
          end: new Date(sequence.start.getTime() + duration * 1000),
          segments: filteredSegments,
          text: transcriptionText,
          createdAt: new Date(),
          // Metadata for display
          metadata: {
            ...responseMetadata,
            model: responseMetadata.model || "whisper",
            processingTimeMs: transcriptDuration,
            wordCount,
            segmentCount: filteredSegments.length,
            language: language || "auto",
            jobId: job.id,
            providerProfileId,
            providerProfileName,
          },
        };

        const insertResult = await mongo({
          action: "insertOne",
          collection: "transcriptions",
          doc: transcriptionDoc,
        });
        const transcriptionId = insertResult?.insertedId?.toString() || null;
        log("INFO", `Transcription saved`, {
          sequenceId: seqId,
          transcriptionId,
        });

        // 8. Mark chunks as transcribed
        // Sequence creation leaves the overlap chunk unassigned until the next
        // sequence owns it. Mark exactly the chunks owned by this sequence;
        // index arithmetic previously left one assigned chunk pending for every
        // full sequence.
        const chunksToMarkQuery = buildTranscribedChunkQuery(sequence);

        log("INFO", `Marking chunks as transcribed`, {
          sequenceId: seqId,
          fromIndex: sequence.fromIndex,
          toIndex: sequence.toIndex,
        });

        await mongo({
          action: "updateMany",
          collection: "audio_chunks",
          query: chunksToMarkQuery,
          update: { $set: { transcribed_at: new Date() } },
        });

        // 9. Mark sequence as completed
        const terminal = await mongo({
          action: "updateOne",
          collection: "transcription_sequences",
          query: owner,
          update: {
            $set: { state: "completed", updatedAt: new Date() },
            $unset: { processedByJobId: "", error: "" },
          },
        });
        if (terminal?.matchedCount !== 1) {
          throw new Error("Lost sequence claim");
        }

        log("INFO", `Sequence completed successfully`, {
          sequenceId: seqId,
          duration,
          textPreview: transcriptionText.slice(0, 50),
        });

        await updateProgress({ stage: "completed" });
        return {
          status: "success",
          result: "transcribed",
          processed: 1,
          transcriptionId,
          audioDuration: duration,
          audioSize: combinedAudio.length,
          wordCount,
          textLength: transcriptionText.length,
          segmentCount: filteredSegments.length,
          textPreview: transcriptionText.slice(0, 200),
          sequenceStart: sequence.start?.toISOString?.() || sequence.start,
          audioPreparationMs: prepared.preparationMs,
          prefetchWaitMs,
          inferenceMs: transcriptDuration,
          prefetched: Boolean(preparedAudio),
          providerProfileId,
          providerProfileName,
        };
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        const errorStack = error instanceof Error ? error.stack : undefined;
        log("ERROR", `Transcription failed`, {
          sequenceId: seqId,
          error: errorMsg,
          stack: errorStack,
        });

        // Reset sequence state to ready (or error) so it can be retried
        await mongo({
          action: "updateOne",
          collection: "transcription_sequences",
          query: {
            _id: sequence._id,
            state: "processing",
            processedByJobId: job.id,
          },
          update: {
            $set: { state: "error", error: errorMsg, updatedAt: new Date() },
            $unset: { processedByJobId: "" },
          },
        });

        throw error;
      }
    };

    // Both targeted and automatic work must win the same atomic claim.
    const claimSequence = async (id?: string) =>
      await mongo({
        action: "findOneAndUpdate",
        collection: "transcription_sequences",
        query: id
          ? { _id: new ObjectId(id), state: { $in: ["ready", "error"] } }
          : buildTranscriptionSequenceClaimQuery(),
        update: {
          $set: {
            state: "processing",
            processedByJobId: job.id,
            updatedAt: new Date(),
          },
          $unset: { error: "" },
        },
        options: { sort: { start: -1 }, returnDocument: "before" },
      }) as any;

    if (sequenceId) {
      const sequence = await claimSequence(sequenceId);
      if (!sequence) {
        return {
          status: "skipped",
          reason: "Sequence not found or not in processable state",
        };
      }
      return await processSequenceCore(
        mongo,
        transcriptionResource,
        job,
        sequence,
      );
    } else {
      log("INFO", `Looking for ready sequences`, { batchSize });
      const releasePrefetch = async (sequence: any) => {
        await mongo({
          action: "updateOne",
          collection: "transcription_sequences",
          query: {
            _id: sequence._id,
            state: "processing",
            processedByJobId: job.id,
          },
          update: {
            $set: { state: "ready", updatedAt: new Date() },
            $unset: { processedByJobId: "" },
          },
        });
      };
      let sequence = await claimSequence();
      let preparedAudio: Promise<PreparedAudio> | undefined;
      let processed = 0;
      let lastResult: any;
      const sequenceResults: SequenceResult[] = [];
      const batchSequences: BatchSequence[] = [];
      let totalAudioDuration = 0;
      let totalInferenceMs = 0;

      await updateProgress({
        stage: sequence ? "batch_starting" : "idle",
        batchSize,
        processedInBatch: 0,
        batchSequences,
        prefetch: { state: "not_started" },
      });

      const photon = fileRequestLimit(providerModel ?? "") === 540_000;
      const nextBudget = (photon ? 450_000 : 15_000) + 30_000;
      while (sequence && processed < batchSize) {
        let prefetchedSequence: any;
        let prefetchedAudio: Promise<PreparedAudio> | undefined;
        let prefetchPromise: Promise<void> | undefined;

        const prefetchNext = () => {
          if (prefetchPromise || processed + 1 >= batchSize) return;
          if (photon && batchEnd - Date.now() < nextBudget) return;
          prefetchPromise = (async () => {
            const prefetchStartedAt = Date.now();
            await updateProgress({
              prefetch: {
                state: "claiming",
                startedAt: new Date().toISOString(),
              },
            });
            prefetchedSequence = await claimSequence();
            if (prefetchedSequence) {
              prefetchedAudio = prepareSequenceAudio(prefetchedSequence);
              // Observe rejection even while progress storage is pending.
              void prefetchedAudio.catch(() => undefined);
              log("INFO", `Prefetching next sequence while Whisper is busy`, {
                sequenceId: prefetchedSequence._id?.toString(),
              });
              await updateProgress({
                prefetch: {
                  state: "preparing_audio",
                  sequenceId: prefetchedSequence._id?.toString(),
                  startedAt: new Date().toISOString(),
                },
              });
              void prefetchedAudio.then((prepared) =>
                updateProgress({
                  prefetch: {
                    state: "ready",
                    sequenceId: prefetchedSequence._id?.toString(),
                    preparationMs: prepared.preparationMs,
                    elapsedMs: Date.now() - prefetchStartedAt,
                    readyAt: new Date().toISOString(),
                  },
                })
              ).catch((error) =>
                updateProgress({
                  prefetch: {
                    state: "failed",
                    sequenceId: prefetchedSequence._id?.toString(),
                    elapsedMs: Date.now() - prefetchStartedAt,
                    error: error instanceof Error
                      ? error.message
                      : String(error),
                  },
                })
              ).catch(() => undefined); // progress is best effort
            } else {
              await updateProgress({ prefetch: { state: "no_more_work" } });
            }
          })();
          // Observe immediately, retaining the original promise so the batch
          // still propagates the failure after the current result is saved.
          void prefetchPromise.catch(() => undefined);
        };

        try {
          lastResult = await processSequenceCore(
            mongo,
            transcriptionResource,
            job,
            sequence,
            preparedAudio,
            prefetchNext,
          );
          processed += lastResult.processed || 0;
          sequenceResults.push(lastResult);
          totalAudioDuration += Number(lastResult.audioDuration) || 0;
          totalInferenceMs += Number(lastResult.inferenceMs) || 0;
          batchSequences.push({
            sequenceId: sequence._id.toString(),
            sequenceStart: sequence.start?.toISOString?.() || sequence.start,
            audioDuration: Number(lastResult.audioDuration) || 0,
            audioPreparationMs: lastResult.audioPreparationMs ?? 0,
            prefetchWaitMs: lastResult.prefetchWaitMs ?? 0,
            inferenceMs: lastResult.inferenceMs ?? 0,
            prefetched: lastResult.prefetched === true,
          });
          await updateProgress({
            processedInBatch: processed,
            batchSequences: [...batchSequences],
          });
          await prefetchPromise;
        } catch (error) {
          // A sequence claimed solely for prefetch must remain available if
          // the current request fails; otherwise it would be stranded in
          // "processing" until stale-work recovery runs.
          await prefetchPromise?.catch((prefetchError) => {
            log("WARN", `Next-sequence prefetch failed`, {
              error: prefetchError instanceof Error
                ? prefetchError.message
                : String(prefetchError),
            });
          });
          if (prefetchedSequence) await releasePrefetch(prefetchedSequence);
          throw error;
        }

        // Defer the next request to a fresh batch if the previous call used
        // its time. In particular, do not start Photon with a short FIFO budget.
        if (prefetchedSequence && batchEnd - Date.now() < nextBudget) {
          await releasePrefetch(prefetchedSequence);
          break;
        }
        sequence = prefetchedSequence;
        preparedAudio = prefetchedAudio;
      }

      const remainingCount = await mongo({
        action: "count",
        collection: "transcription_sequences",
        query: buildTranscriptionSequenceClaimQuery(),
      }) as number;
      const hasMore = remainingCount > 0;

      log("INFO", `Batch completed`, {
        batchSize,
        processed,
        hasMore,
        remainingCount,
      });
      return {
        ...aggregateBatchTranscriptionResult(lastResult, sequenceResults),
        processed,
        // Unlike the final sequence result, these totals describe all audio
        // handled by this job and the actual STT request time for the batch.
        audioDuration: totalAudioDuration,
        inferenceMs: totalInferenceMs,
        batchSize,
        batchSequences,
        hasMore,
      };
    }
  },
  triggers: {
    retryWhenBusy: true,
    sources: [
      {
        channel: "mycelia:mongo:transcription_sequences",
        name: "sequence_ready",
        filter: pendingWorkChangeFilter("state"),
      },
    ],
    ...getTriggerTiming("transcription"),
  },
};

export default capability;
