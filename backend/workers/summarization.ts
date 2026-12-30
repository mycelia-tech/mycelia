import type { Job } from "bullmq";
import { z } from "zod";
import type { JobData, JobResult } from "@/lib/jobs/types.ts";
import { getJobTimeoutMs } from "@/lib/jobs/job-timeouts.ts";
import { MAX_WORKER_CONCURRENCY } from "@/lib/jobs/worker-concurrency.ts";
import { pendingWorkChangeFilter } from "@/lib/jobs/pending-work.ts";
import {
  AUTO_NOTES,
  buildRecordingInput,
  formatRecordingTranscript,
  linkRecordingSources,
  stripRecordingSources,
} from "@/lib/jobs/recording-notes.ts";
import { planRecordingTranslation } from "@/lib/jobs/recording-translation.ts";
import { localizeAutoHeadings } from "@/lib/jobs/recording-language.ts";
import { env } from "#/env.ts";
import { callResource } from "@myceliasdk/resources.ts";
import { clipTranscriptSegment } from "@myceliasdk/word-alignment.ts";
import { zDateOrString, zObjectId } from "@myceliasdk/zod-json-schema.ts";
import type { JobCapability } from "@/lib/jobs/job-registry.ts";
import type { MongoRequest, MongoResponse } from "@/lib/mongo/core.server.ts";
import type {
  ObjectsRequest,
  ObjectsResponse,
} from "@/lib/objects/resource.server.ts";
import {
  getInferenceProvenance,
  type InferenceProvenance,
  summarizeInferenceUsage,
} from "@/lib/llm/provenance.ts";
import { getChatCompletionText } from "@/lib/llm/completion-response.ts";
import {
  buildJsonSchemaResponseFormat,
  resolveWorkerFallbackModel,
} from "@/lib/llm/worker-response.ts";
import { createPromptCacheSessionId } from "@/lib/llm/prompt-cache-session.ts";
import { isSubtitleCreditArtifact } from "@/lib/transcription-filters.ts";

/** Job type name */
export const name = "summarization";

/** Schema for summarization job data */
export const schema = z.object({
  type: z.literal("summarization"),
  start: zDateOrString().optional(),
  end: zDateOrString().optional(),
  prompt: z.string()
    .default(AUTO_NOTES.text)
    .describe(
      "System prompt for the summarization. This guides how the AI analyzes the conversation.",
    ),
  promptName: z.string().optional()
    .describe("Name of the prompt template used (for display in UI)"),
  recordingNotes: z.string().trim().max(4000).optional()
    .describe("Optional written context for this recording only"),
  model: z.string()
    .default("small")
    .describe(
      "LLM model alias to use for summarization (e.g., 'small', 'large', 'gpt-4o')",
    ),
  fallbackModel: z.string().optional()
    .describe(
      "Optional model retried once after a primary LLM error; leave empty to use the provider route's configured fallback",
    ),
  maxTokens: z.number().int().min(256).max(32768).default(8192)
    .describe(
      "Output-token cap per summary call; a truncated response fails loudly with LLM_TRUNCATED_RESPONSE",
    ),
  reasoning: z.enum(["off", "default", "on"]).default("off")
    .describe(
      "Reasoning/thinking mode for the LLM call; recorded in provenance for later analysis",
    ),
  providerProfileId: z.string().optional()
    .describe(
      "Pin the LLM call to one provider profile (no cross-provider failover)",
    ),
  objectId: zObjectId().nullish(),
  allowExisting: z.boolean().default(false)
    .describe(
      "Append a new summary version even when the conversation already has summaries",
    ),
  retryNow: z.boolean().default(false)
    .describe(
      "Manual recovery: retry failed conversations immediately instead of waiting for backoff",
    ),
  minDurationForLlm: z.number()
    .default(10)
    .describe(
      "Minimum duration in seconds to use LLM. Shorter periods and single utterances of up to three words use the transcript directly. Set to zero to always use LLM.",
    ),
  batchSize: z.number().int().min(1).max(100).default(25)
    .describe(
      "Conversations processed per automatic batch job. Ignored for manual (single-conversation) jobs.",
    ),
}).superRefine((value, ctx) => {
  const hasStart = value.start != null;
  const hasEnd = value.end != null;
  if (value.recordingNotes && !value.objectId && !hasStart) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Written notes require a single recording or range",
      path: ["recordingNotes"],
    });
  }
  if (hasStart !== hasEnd) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "start and end must both be provided together",
      path: hasStart ? ["end"] : ["start"],
    });
  }
});

export type SummarizationJobData = z.infer<typeof schema>;

// Older clips can contain ISO strings instead of BSON dates. Invalid values
// should skip that clip, not abort the entire pending-work query.
function conversationBoundary(path: string) {
  return {
    $convert: {
      input: { $cond: [{ $isArray: path }, { $first: path }, null] },
      to: "date",
      onError: null,
      onNull: null,
    },
  };
}

export function buildSummarizationPendingQuery({
  now = new Date(),
  claimStaleMs = getJobTimeoutMs(name, {}),
  retryNow = false,
}: {
  now?: Date;
  claimStaleMs?: number;
  retryNow?: boolean;
} = {}): Record<string, unknown> {
  return {
    isConversation: true,
    "summaries.0.date": { $exists: false },
    // Filter before the sorted batch limit. A page of newly opened or
    // malformed conversations must not starve older, complete recordings.
    "timeRanges.0.start": { $exists: true },
    "timeRanges.0.end": { $exists: true },
    "timeRanges.1": { $exists: false },
    $expr: {
      $let: {
        vars: {
          start: conversationBoundary("$timeRanges.start"),
          end: conversationBoundary("$timeRanges.end"),
        },
        in: { $and: [
          { $ne: ["$$start", null] },
          { $lt: ["$$start", "$$end"] },
        ] },
      },
    },
    $and: [{
      $or: [
        { _summarizationClaim: { $exists: false } },
        { _summarizationClaim: null },
        {
          "_summarizationClaim.startedAt": {
            $lte: new Date(now.getTime() - claimStaleMs).toISOString(),
          },
        },
      ],
    }],
    $or: [
      { "_summarizationFailure.status": { $ne: "failed" } },
      { "_summarizationFailure.retryAfter": { $exists: false } },
      {
        "_summarizationFailure.retryAfter": {
          $lte: retryNow ? "9999-12-31T23:59:59.999Z" : now.toISOString(),
        },
      },
    ],
  };
}

export const summarySourceRefsSchema = z.object({
  schemaVersion: z.literal("v1"),
  selection: z.literal("time_range_overlap"),
  conversationId: z.string().optional(),
  conversationChunkIds: z.array(z.string()),
  transcriptionIds: z.array(z.string()),
  transcriptionVersions: z.array(z.string()).optional(),
  coverageStart: z.string(),
  coverageEnd: z.string(),
  extractorJobId: z.string().optional(),
});

export type SummarySourceRefs = z.infer<typeof summarySourceRefsSchema>;

type SummarySourceContext = {
  conversationId?: string;
  conversationChunkIds?: string[];
  extractorJobId?: string;
};

function stringId(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value;
  if (
    value && typeof (value as { toString?: unknown }).toString === "function"
  ) {
    const result = (value as { toString(): string }).toString();
    return result && result !== "[object Object]" ? result : null;
  }
  return null;
}

export function buildSummarySourceRefs(
  transcripts: Array<{ _id?: unknown; asrVersion?: string }>,
  start: Date,
  end: Date,
  context: SummarySourceContext = {},
): SummarySourceRefs {
  const sources = new Map<string, string>();
  for (const transcript of transcripts) {
    const id = stringId(transcript._id);
    if (id) sources.set(id, transcript.asrVersion ?? "original");
  }
  return {
    schemaVersion: "v1",
    selection: "time_range_overlap",
    conversationId: context.conversationId,
    conversationChunkIds: Array.from(
      new Set((context.conversationChunkIds ?? []).filter(Boolean)),
    ),
    transcriptionIds: [...sources.keys()],
    ...(transcripts.some((t) => t.asrVersion)
      ? { transcriptionVersions: [...sources.values()] }
      : {}),
    coverageStart: start.toISOString(),
    coverageEnd: end.toISOString(),
    extractorJobId: context.extractorJobId,
  };
}

function getConversationSourceContext(obj: any): SummarySourceContext {
  const conversationId = stringId(obj?._id) ?? undefined;
  const chunkId = stringId(obj?.metadata?.extractedWith?.chunkId);
  const extractorJobId = stringId(obj?.metadata?.extractedWith?.jobId) ??
    undefined;
  return {
    conversationId,
    conversationChunkIds: chunkId ? [chunkId] : [],
    extractorJobId,
  };
}

function hasNoSummaries(obj: any): boolean {
  return !Array.isArray(obj?.summaries) || obj.summaries.length === 0;
}

function getConversationRange(obj: any): { start: Date; end: Date } | null {
  // Never turn disjoint clips into a range containing unrelated speech.
  if (!Array.isArray(obj?.timeRanges) || obj.timeRanges.length !== 1) {
    return null;
  }
  const clip = obj.timeRanges[0];
  if (clip?.start == null || clip.end == null) return null;
  const start = new Date(clip.start);
  const end = new Date(clip.end);
  return start < end ? { start, end } : null;
}

async function loadSummaryUtterances(
  jwt: string,
  myceliaUrl: string,
  start: Date,
  end: Date,
): Promise<SummaryUtterance[]> {
  // A find without a limit stops silently at 1000 documents. Advance by
  // both keys so equal starts survive page breaks, even across API replicas.
  const limit = 100;
  const utterances: SummaryUtterance[] = [];
  let after: Pick<SummaryTranscript, "start" | "_id"> | undefined;
  while (true) {
    const page: SummaryTranscript[] = await callResource<
      MongoRequest,
      MongoResponse
    >("mongo", {
      action: "find",
      collection: "transcriptions",
      query: {
        start: { $lt: end, ...(after ? { $gte: after.start } : {}) },
        end: { $gt: start },
        ...(after
          ? {
            $or: [
              { start: { $gt: after.start } },
              { start: after.start, _id: { $gt: after._id } },
            ],
          }
          : {}),
      },
      options: {
        sort: { start: 1, _id: 1 },
        limit,
        projection: {
          _id: 1,
          start: 1,
          end: 1,
          asrVersion: 1,
          text: 1,
          "segments.start": 1,
          "segments.end": 1,
          "segments.text": 1,
          "segments.words.start": 1,
          "segments.words.end": 1,
          "segments.words.word": 1,
          "segments.words.text": 1,
        },
      },
    }, { jwt, myceliaUrl });
    // Discard the large per-word arrays after processing each page.
    for (const line of selectSummaryUtterances(page, start, end)) {
      utterances.push(line);
    }
    if (page.length < limit) break;
    const last = page[page.length - 1];
    if (
      !stringId(last._id) || !Number.isFinite(+new Date(last.start)) ||
      (after && stringId(last._id) === stringId(after._id))
    ) {
      throw new Error("Cannot advance transcript selection");
    }
    after = { start: last.start, _id: last._id };
  }
  return utterances.sort((a, b) => a.start - b.start);
}

type SummaryTranscript = {
  _id?: unknown;
  asrVersion?: string;
  start: Date | string;
  end: Date | string;
  text?: string;
  segments?: {
    start?: number;
    end?: number;
    text?: string;
    words?: { start: number; end: number; word?: string; text?: string }[];
  }[];
};

type SummaryUtterance = {
  _id?: unknown;
  asrVersion?: string;
  start: number;
  end: number;
  text: string;
};

export function selectSummaryUtterances(
  transcripts: SummaryTranscript[],
  start: Date,
  end: Date,
): SummaryUtterance[] {
  const rangeStart = start.getTime();
  const rangeEnd = end.getTime();
  const selected: SummaryUtterance[] = [];
  for (const doc of transcripts) {
    const docStart = new Date(doc.start).getTime();
    const docEnd = new Date(doc.end).getTime();
    if (!(docStart < rangeEnd && docEnd > rangeStart && docStart < docEnd)) {
      continue;
    }
    const segments = doc.segments?.length ? doc.segments : [{ text: doc.text }];
    for (const segment of segments) {
      if (!segment.text || isSubtitleCreditArtifact(segment.text.trim())) continue;
      const excerpt = clipTranscriptSegment(
        segment,
        { start: docStart, end: docEnd },
        { start: rangeStart, end: rangeEnd },
      );
      if (!excerpt || isSubtitleCreditArtifact(excerpt.text)) continue;
      selected.push({
        _id: doc._id,
        ...(doc.asrVersion ? { asrVersion: doc.asrVersion } : {}),
        start: excerpt.start,
        end: excerpt.end,
        text: excerpt.text,
      });
    }
  }
  return selected.sort((a, b) => a.start - b.start);
}

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

export function isSingleBriefUtterance(
  utterances: SummaryUtterance[],
): boolean {
  if (utterances.length !== 1) return false;
  let words = 0;
  for (const part of wordSegmenter.segment(utterances[0].text)) {
    if (part.isWordLike && ++words > 3) return false;
  }
  return words > 0;
}

export function transcriptOnlyReason(
  utterances: SummaryUtterance[],
  durationSeconds: number,
  minDurationForLlm: number,
): string | null {
  if (durationSeconds < minDurationForLlm) {
    return "Short duration - transcript used directly";
  }
  return minDurationForLlm > 0 && isSingleBriefUtterance(utterances)
    ? "Single brief utterance - transcript used directly"
    : null;
}

function createTranscriptSummaryEntry(
  promptText: string,
  reason: string,
  jobData: SummarizationJobData,
  jobId: string,
  sourceRefs: SummarySourceRefs,
) {
  return {
    text: promptText.trim(),
    model: "passthrough",
    modelName: "transcript-only",
    date: new Date(),
    prompt: reason,
    promptName: jobData.promptName,
    jobId,
    sourceRefs,
    provenance: {
      task: "summarization",
      requestedModel: "passthrough",
      resolvedModel: "transcript-only",
      fallbackUsed: false,
    },
  };
}

type ReportedUsage = {
  response_cost?: number | null;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
};

// A provider may report the price and token counts independently. Add only
// reported amounts, marking incomplete totals rather than inferring a price.
export function recordingUsage(...responses: ReportedUsage[]) {
  if (!responses.some((r) => r.usage || r.response_cost != null)) return;
  const hasCost = responses.some((r) => r.response_cost != null);
  const partial = responses.some((r) =>
    r.usage?.prompt_tokens == null || r.usage.completion_tokens == null ||
    r.usage.total_tokens == null || (hasCost && r.response_cost == null)
  );
  const sum = (read: (r: ReportedUsage) => number | undefined | null) =>
    responses.reduce((total, r) => total + (read(r) ?? 0), 0);
  return {
    promptTokens: sum((r) => r.usage?.prompt_tokens),
    completionTokens: sum((r) => r.usage?.completion_tokens),
    totalTokens: sum((r) => r.usage?.total_tokens),
    ...(hasCost ? { cost: sum((r) => r.response_cost) } : {}),
    ...(partial ? { partial: true } : {}),
  };
}

function createLLMSummaryEntry(
  summary: string,
  completion: any,
  systemPrompt: string,
  jobData: SummarizationJobData,
  jobId: string,
  sourceRefs: SummarySourceRefs,
  translation?: ReportedUsage,
) {
  const provenance = getInferenceProvenance(
    completion,
    jobData.model || "small",
    resolveWorkerFallbackModel(
      jobData.fallbackModel,
      "SUMMARIZATION_FALLBACK_MODEL",
    ),
  );
  return {
    text: summary,
    model: jobData.model || "small",
    modelName: completion.model,
    requestedModel: provenance.requestedModel,
    resolvedModel: provenance.resolvedModel,
    fallbackModel: provenance.fallbackModel,
    fallbackUsed: provenance.fallbackUsed,
    providerBaseUrl: provenance.providerBaseUrl,
    provenance: {
      task: "summarization",
      ...provenance,
    },
    date: new Date(),
    prompt: systemPrompt,
    promptName: jobData.promptName ??
      (jobData.prompt === AUTO_NOTES.text ? AUTO_NOTES.name : undefined),
    ...(jobData.recordingNotes
      ? { recordingNotes: jobData.recordingNotes }
      : {}),
    usage: translation
      ? recordingUsage(completion, translation)
      : recordingUsage(completion),
    jobId,
    sourceRefs,
  };
}

class RecordingChanged extends Error {
  constructor() {
    super("Recording range changed. Select the current clip and try again.");
  }
}

function checkCoverage(object: unknown, start: Date, end: Date) {
  const clip = getConversationRange(object);
  if (!clip || start < clip.start || end > clip.end) {
    throw new RecordingChanged();
  }
}

async function updateObjectSummaries(
  existingObjectId: string,
  summaryEntry: { sourceRefs: SummarySourceRefs; jobId: string },
  allowExisting: boolean,
  jwt: string,
  myceliaUrl: string,
): Promise<{ objectId: string; title: string; skipped: boolean }> {
  const objectId = existingObjectId.toString();
  const { coverageStart, coverageEnd } = summaryEntry.sourceRefs;
  // A star edit may win the optimistic write. Re-read the history once and
  // reuse the same result. Never retry generation or overwrite newer versions.
  for (let attempt = 0;; attempt++) {
    const current = await callResource<ObjectsRequest, ObjectsResponse>(
      "objects",
      { action: "get", id: objectId },
      { jwt, myceliaUrl },
    );
    checkCoverage(current, new Date(coverageStart), new Date(coverageEnd));
    const title = current.name || "Conversation";
    const history = current.summaries ?? [];
    if (
      (!allowExisting && !hasNoSummaries(current)) ||
      history.some((s: { jobId?: string }) => s.jobId === summaryEntry.jobId)
    ) {
      return { objectId, title, skipped: true };
    }
    try {
      await callResource<ObjectsRequest, ObjectsResponse>("objects", {
        action: "update",
        id: objectId,
        version: current.version ?? 0,
        field: "summaries",
        value: [...history, summaryEntry],
      }, { jwt, myceliaUrl });
      return { objectId, title, skipped: false };
    } catch (error) {
      if (
        attempt || !(error instanceof Error) ||
        !("status" in error && error.status === 409 ||
          error.message.includes("Object was modified by another user"))
      ) {
        throw error;
      }
    }
  }
}

async function createConversationWithSummary(
  title: string,
  summaryEntry: any,
  start: Date,
  end: Date,
  metadata: Record<string, unknown>,
  jwt: string,
  myceliaUrl: string,
): Promise<string> {
  const resultObject = await callResource<ObjectsRequest, ObjectsResponse>(
    "objects",
    {
      action: "create",
      object: {
        isConversation: true,
        name: title,
        summaries: [summaryEntry],
        timeRanges: [{ start, end }],
        metadata,
      },
    },
    { jwt, myceliaUrl },
  );

  return resultObject.insertedId.toString();
}

/**
 * Parse the combined {summary, title} response. Returns null when the model
 * ignored the JSON contract, in which case the caller treats the whole text
 * as the summary and derives a title locally.
 */
export function parseSummaryTitleResponse(
  content: string,
): { summary: string; title: string } | null {
  let cleaned = content.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/, "").replace(/```\s*$/, "");
  }
  const jsonStart = cleaned.indexOf("{");
  const jsonEnd = cleaned.lastIndexOf("}");
  if (jsonStart === -1 || jsonEnd <= jsonStart) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(jsonStart, jsonEnd + 1));
    const summary = typeof parsed.summary === "string"
      ? parsed.summary.trim()
      : "";
    const title = typeof parsed.title === "string"
      ? parsed.title.trim().replace(/^["'\s]+|["'\s]+$/g, "").slice(0, 200)
      : "";
    if (!summary || !title) return null;
    return { summary, title };
  } catch {
    return null;
  }
}

function deriveTitleFromPrompt(promptText: string): string {
  const firstLine =
    promptText.split("\n").find((line) =>
      !line.startsWith("[") && line.trim()
    ) || "Brief conversation";
  return firstLine.slice(0, 100).trim();
}

// ============================================================================
// Claim Mechanism (prevents duplicate LLM work in auto mode)
// ============================================================================

const SUMMARIZATION_RETRY_BASE_MS = 15 * 60 * 1000;
const SUMMARIZATION_RETRY_MAX_MS = 24 * 60 * 60 * 1000;

export function getSummarizationRetryDelayMs(attempt: number): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  return Math.min(
    SUMMARIZATION_RETRY_BASE_MS * 2 ** (safeAttempt - 1),
    SUMMARIZATION_RETRY_MAX_MS,
  );
}

export function isTerminalSummarizationResponseError(message: string): boolean {
  const isCompletionResponseError = message.includes("LLM_INVALID_RESPONSE") ||
    message.includes("LLM_EMPTY_RESPONSE");
  return isCompletionResponseError &&
    /(content_filter|prohibited_content|safety)/i.test(message);
}

export function isProviderSummarizationResponseError(message: string): boolean {
  return message.includes("LLM_INVALID_RESPONSE") ||
    message.includes("LLM_EMPTY_RESPONSE") ||
    message.includes("Failed to call resource llm") ||
    message.includes("LLM API error");
}

async function setSummarizationFailure(
  objectId: string,
  failure: Record<string, unknown> | null,
  jwt: string,
  myceliaUrl: string,
): Promise<void> {
  try {
    const obj = await callResource<ObjectsRequest, ObjectsResponse>("objects", {
      action: "get",
      id: objectId,
    }, { jwt, myceliaUrl }) as any;
    if (!obj) return;
    let value: Record<string, unknown> | null = failure;
    if (failure?.status === "failed") {
      const previousAttempts = Number(obj._summarizationFailure?.attempts) || 0;
      const attempts = previousAttempts + 1;
      const failedAt = new Date();
      value = {
        ...failure,
        attempts,
        failedAt: failedAt.toISOString(),
        retryAfter: new Date(
          failedAt.getTime() + getSummarizationRetryDelayMs(attempts),
        ).toISOString(),
      };
    }
    await callResource<ObjectsRequest, ObjectsResponse>("objects", {
      action: "update",
      id: objectId,
      version: obj.version ?? 0,
      field: "_summarizationFailure",
      value,
    }, { jwt, myceliaUrl });
  } catch (error) {
    console.warn(
      `[summarization] Failed to update failure status for ${objectId}:`,
      error,
    );
  }
}

async function releaseClaim(
  objectId: string,
  jobId: string,
  jwt: string,
  myceliaUrl: string,
): Promise<void> {
  try {
    // A stale worker must not clear a newer owner's claim.
    await callResource<ObjectsRequest, ObjectsResponse>("objects", {
      action: "releaseSummarization",
      ids: [objectId],
      jobId,
    }, { jwt, myceliaUrl });
  } catch {
    // Best effort - claim will time out eventually.
  }
}

async function summarizeConversationRange(
  job: Job<JobData>,
  jobData: SummarizationJobData,
  start: Date,
  end: Date,
  existingObjectId: string | null | undefined,
  sourceContext: SummarySourceContext,
  jwt: string,
  myceliaUrl: string,
): Promise<JobResult> {
  console.log(
    `[summarization] Job ${job.id}: processing time range ${start.toISOString()} to ${end.toISOString()} (${
      Math.round((end.getTime() - start.getTime()) / 1000 / 60)
    }min)`,
  );
  if (existingObjectId) {
    console.log(
      `[summarization] Job ${job.id}: updating existing object ${existingObjectId}`,
    );
  }
  const jobId = job.id ?? "unknown";

  const checkCurrentClip = async () => {
    if (!existingObjectId) return;
    const current = await callResource<ObjectsRequest, ObjectsResponse>(
      "objects",
      { action: "get", id: existingObjectId.toString() },
      { jwt, myceliaUrl },
    );
    checkCoverage(current, start, end);
  };
  // Targets in a batch may have been queued long before this turn.
  if (!jobData.objectId) await checkCurrentClip();
  const utterances = await loadSummaryUtterances(jwt, myceliaUrl, start, end);
  if (utterances.length === 0) {
    const message = "No usable transcript text in range";
    if (existingObjectId) {
      await setSummarizationFailure(
        existingObjectId,
        {
          status: "failed",
          code: "NO_TRANSCRIPT_TEXT",
          message,
          jobId,
        },
        jwt,
        myceliaUrl,
      );
    }
    return { success: false, message };
  }
  console.log(
    `[summarization] Job ${job.id}: found ${utterances.length} utterances`,
  );
  const sourceRefs = buildSummarySourceRefs(
    utterances,
    start,
    end,
    {
      ...sourceContext,
      conversationId: existingObjectId?.toString() ??
        sourceContext.conversationId,
    },
  );
  const modelAlias = jobData.model || "small";
  const minDurationForLlm = jobData.minDurationForLlm ?? 10;
  const durationSeconds = (end.getTime() - start.getTime()) / 1000;

  const reason = transcriptOnlyReason(
    utterances,
    durationSeconds,
    minDurationForLlm,
  );
  if (reason && !jobData.recordingNotes) {
    const promptText = formatRecordingTranscript(utterances);
    console.log(`[summarization] Job ${job.id}: ${reason}`);
    const summaryEntry = createTranscriptSummaryEntry(
      promptText,
      reason,
      jobData,
      jobId,
      sourceRefs,
    );

    if (existingObjectId) {
      const updateResult = await updateObjectSummaries(
        existingObjectId.toString(),
        summaryEntry,
        jobData.allowExisting,
        jwt,
        myceliaUrl,
      );
      if (updateResult.skipped) {
        return {
          success: true,
          objectId: updateResult.objectId,
          message: "Summaries already present, skipping",
        };
      }

      return {
        success: true,
        objectId: updateResult.objectId,
        title: updateResult.title,
        start: start.toISOString(),
        end: end.toISOString(),
        description: promptText.trim(),
        sourceRefs,
      };
    }

    const title = deriveTitleFromPrompt(promptText);
    const objectId = await createConversationWithSummary(
      title,
      summaryEntry,
      start,
      end,
      {
        source: "summarization_job",
        jobId,
        ...(durationSeconds < minDurationForLlm ? { shortDuration: true } : {}),
      },
      jwt,
      myceliaUrl,
    );

    return {
      success: true,
      objectId,
      title,
      start: start.toISOString(),
      end: end.toISOString(),
      description: promptText.trim(),
      sourceRefs,
    };
  }

  // Ask for a new conversation title in the same language and completion.
  const wantsTitle = !existingObjectId;
  const { system: combinedSystemPrompt, user: promptText, cited, language } =
    buildRecordingInput(
      jobData.prompt || AUTO_NOTES.text,
      utterances,
      jobData.recordingNotes,
      wantsTitle,
    );
  const responseFormat = wantsTitle
    ? buildJsonSchemaResponseFormat(
      "summary_with_title",
      z.object({ summary: z.string(), title: z.string() })
        .toJSONSchema() as Record<string, unknown>,
    )
    : undefined;

  console.log(
    `[summarization] Job ${job.id}: calling LLM for summary${
      wantsTitle ? "+title" : ""
    } (prompt ${promptText.length} chars, model=${modelAlias})`,
  );
  const summaryFallbackModel = resolveWorkerFallbackModel(
    jobData.fallbackModel,
    "SUMMARIZATION_FALLBACK_MODEL",
  );
  await checkCurrentClip();
  const completion = await callResource<any, any>("llm", {
    action: "completions",
    model: modelAlias,
    // Omit rather than pass undefined: EJSON turns undefined into null.
    ...(summaryFallbackModel ? { fallbackModel: summaryFallbackModel } : {}),
    ...(jobData.providerProfileId
      ? { provider_profile_id: jobData.providerProfileId }
      : {}),
    ...(jobData.maxTokens ? { max_tokens: jobData.maxTokens } : {}),
    reasoning: jobData.reasoning ?? "off",
    category: "summarization",
    session_id: createPromptCacheSessionId("summarization-body", {
      system: combinedSystemPrompt,
      responseFormat: responseFormat ?? {},
      // A/B runs with different reasoning modes must not share sessions.
      reasoning: jobData.reasoning ?? "off",
    }),
    ...(responseFormat ? { response_format: responseFormat } : {}),
    messages: [
      { role: "system", content: combinedSystemPrompt },
      { role: "user", content: promptText },
    ],
  }, { jwt, myceliaUrl });

  const rawContent = getChatCompletionText(completion, {
    requestedModel: modelAlias,
    resolvedModel: completion?.mycelia_routing?.resolvedModel ??
      completion?.model,
    purpose: "conversation summary",
    maxTokens: jobData.maxTokens,
  });
  const combined = wantsTitle ? parseSummaryTitleResponse(rawContent) : null;
  let note = localizeAutoHeadings(combined?.summary ?? rawContent, language);
  let noteTitle = combined?.title ?? "";
  const plan = planRecordingTranslation(note, noteTitle, language);
  const route = completion.mycelia_routing;
  let translation;
  // A language edit must never send an excerpt to another route. If the
  // provider cannot perform it, keep the complete original note.
  if (plan && route?.providerProfileId && route.resolvedModel) {
    await checkCurrentClip();
    try {
      const maxTokens = Math.min(512, jobData.maxTokens);
      translation = await callResource<any, any>("llm", {
        action: "completions",
        category: "summarization",
        model: route.resolvedModel,
        provider_profile_id: route.providerProfileId,
        fallbackModel: "",
        reasoning: "off",
        max_tokens: maxTokens,
        messages: plan.messages,
        response_format: buildJsonSchemaResponseFormat(
          "translate_note_fragments",
          plan.schema,
        ),
      }, { jwt, myceliaUrl });
      const translated = getChatCompletionText(translation, {
        requestedModel: route.resolvedModel,
        purpose: "recording language",
        maxTokens,
      });
      ({ note, title: noteTitle } = plan.apply(translated));
    } catch {
      console.warn(
        `[summarization] Job ${job.id}: could not translate stray words, keeping original note`,
      );
    }
  }
  const summary = cited ? linkRecordingSources(note, utterances, start) : note;
  if (!summary) throw new Error("LLM_EMPTY_RESPONSE: no summary text");
  console.log(
    `[summarization] Job ${job.id}: LLM returned summary (${summary.length} chars)`,
  );

  const summaryEntry = createLLMSummaryEntry(
    summary,
    completion,
    combinedSystemPrompt,
    jobData,
    jobId,
    sourceRefs,
    translation,
  );
  const translationInference = translation
    ? getInferenceProvenance(translation, route.resolvedModel)
    : undefined;

  if (existingObjectId) {
    const updateResult = await updateObjectSummaries(
      existingObjectId.toString(),
      summaryEntry,
      jobData.allowExisting,
      jwt,
      myceliaUrl,
    );
    if (updateResult.skipped) {
      return {
        success: true,
        objectId: updateResult.objectId,
        message: "Summaries already present, skipping",
      };
    }

    return {
      success: true,
      objectId: updateResult.objectId,
      title: updateResult.title,
      start: start.toISOString(),
      end: end.toISOString(),
      description: summary,
      sourceRefs,
      inference: summaryEntry.provenance,
      ...(translationInference ? { translationInference } : {}),
    };
  }

  // Title comes from the combined call above; a model that ignored the JSON
  // contract falls back to a locally derived title.
  const stripSources = (text: string) =>
    cited ? stripRecordingSources(text) : text;
  const title = stripSources(noteTitle) ||
    deriveTitleFromPrompt(stripSources(note));
  (summaryEntry as any).titleProvenance = {
    ...summaryEntry.provenance,
    task: "summary_title",
    ...(combined ? {} : { derived: true }),
  };
  console.log(
    `[summarization] Job ${job.id}: title ${
      combined ? "from combined call" : "derived locally"
    }: "${title}"`,
  );

  const objectId = await createConversationWithSummary(
    title,
    summaryEntry,
    start,
    end,
    {
      source: "summarization_job",
      jobId,
    },
    jwt,
    myceliaUrl,
  );

  return {
    success: true,
    objectId,
    title,
    start: start.toISOString(),
    end: end.toISOString(),
    description: summary,
    sourceRefs,
    inference: summaryEntry.provenance,
    ...(translationInference ? { translationInference } : {}),
  };
}

type SummaryTarget = {
  start: Date;
  end: Date;
  objectId?: string;
  sourceContext: SummarySourceContext;
};

async function resolveTargets(
  jobData: SummarizationJobData,
  jobId: string,
  jwt: string,
  myceliaUrl: string,
): Promise<
  {
    targets: SummaryTarget[];
    failure?: JobResult;
    mode: "manual" | "auto";
    hasMore?: boolean;
  }
> {
  const { start: startStr, end: endStr, objectId: existingObjectId } = jobData;

  const requested = startStr != null && endStr != null
    ? { start: new Date(startStr), end: new Date(endStr) }
    : undefined;
  if (requested && !(requested.start < requested.end)) {
    throw new Error("Select a valid recording range");
  }

  if (existingObjectId) {
    const objectId = existingObjectId.toString();
    const currentObject = await callResource<ObjectsRequest, ObjectsResponse>(
      "objects",
      { action: "get", id: objectId },
      { jwt, myceliaUrl },
    );
    if (!currentObject) {
      return {
        targets: [],
        failure: { success: false, objectId, message: "Object not found" },
        mode: "manual",
      };
    }
    const range = getConversationRange(currentObject);
    if (
      !range ||
      (requested &&
        (requested.start < range.start || requested.end > range.end))
    ) {
      throw new Error(
        "Select a range inside a single recording. Use Export meeting for multiple clips.",
      );
    }
    return {
      targets: [{
        ...(requested ?? range),
        objectId,
        sourceContext: getConversationSourceContext(currentObject),
      }],
      mode: "manual",
    };
  }
  if (requested) {
    return { targets: [{ ...requested, sourceContext: {} }], mode: "manual" };
  }

  const BATCH_LIMIT = jobData.batchSize ?? 25;
  // Fetch extra candidates: concurrent jobs list the same top of the queue
  // (same sort), so without the surplus the whole batch could already be
  // claimed by siblings. x8 covers the maximum worker concurrency the UI
  // allows.
  const FETCH_LIMIT = Math.min(BATCH_LIMIT * 8, 200);
  const claimStaleMs = getJobTimeoutMs(name, jobData);
  const conversations = await callResource<ObjectsRequest, ObjectsResponse>(
    "objects",
    {
      action: "list",
      filters: buildSummarizationPendingQuery({
        claimStaleMs,
        retryNow: jobData.retryNow,
      }),
      options: {
        limit: FETCH_LIMIT + 1,
        sort: { updatedAt: -1 },
      },
    },
    { jwt, myceliaUrl },
  ) as any[];

  const hasMore = (conversations || []).length > BATCH_LIMIT;
  const targets = (conversations || []).slice(0, FETCH_LIMIT)
    .map((conversation) => {
      const range = getConversationRange(conversation);
      if (!range) return null;
      return {
        start: range.start,
        end: range.end,
        objectId: conversation._id?.toString(),
        sourceContext: getConversationSourceContext(conversation),
      };
    })
    .filter(Boolean) as SummaryTarget[];

  // Claim the batch upfront in chunks until the quota is met. The bulk
  // claim is atomic per document, so each conversation is won by exactly
  // one concurrent job and batch slots are never burned on claim races.
  const staleBefore = new Date(Date.now() - claimStaleMs).toISOString();
  const claimedTargets: SummaryTarget[] = [];
  let cursor = 0;
  while (claimedTargets.length < BATCH_LIMIT && cursor < targets.length) {
    const chunk = targets.slice(
      cursor,
      cursor + (BATCH_LIMIT - claimedTargets.length),
    );
    cursor += chunk.length;
    const res = await callResource<ObjectsRequest, ObjectsResponse>(
      "objects",
      {
        action: "claimSummarization",
        ids: chunk.map((t) => t.objectId).filter(Boolean) as string[],
        jobId,
        staleBefore,
      },
      { jwt, myceliaUrl },
    ) as { claimed?: string[] };
    const won = new Set(res?.claimed ?? []);
    claimedTargets.push(
      ...chunk.filter((t) => t.objectId && won.has(t.objectId)),
    );
  }
  console.log(
    `[summarization] Job ${jobId}: claimed ${claimedTargets.length}/${BATCH_LIMIT} conversation(s) from a window of ${targets.length}`,
  );

  return { targets: claimedTargets, mode: "auto", hasMore };
}

async function processConversation(
  job: Job<JobData>,
  jobData: SummarizationJobData,
  target: SummaryTarget,
  jwt: string,
  myceliaUrl: string,
): Promise<JobResult> {
  return summarizeConversationRange(
    job,
    jobData,
    target.start,
    target.end,
    target.objectId,
    target.sourceContext,
    jwt,
    myceliaUrl,
  );
}

/** Process the summarization job */
export async function use(job: Job<JobData>): Promise<JobResult> {
  // The queue validates a JSON manifest, which cannot express the single-
  // recording refinement on written notes. Check it before claiming any work.
  const jobData = job.data.recordingNotes
    ? schema.parse(job.data)
    : job.data as SummarizationJobData;
  const jwt = Deno.env.get("MYCELIA_JWT")!;
  const myceliaUrl = env.MYCELIA_URL;

  const { targets, failure, mode, hasMore } = await resolveTargets(
    jobData,
    job.id ?? "unknown",
    jwt,
    myceliaUrl,
  );
  if (failure) return failure;

  if (mode === "manual") {
    if (targets.length === 0) {
      throw new Error("Summarization has no valid targets");
    }
    let result: JobResult;
    try {
      result = await processConversation(
        job,
        jobData,
        targets[0],
        jwt,
        myceliaUrl,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        targets[0].objectId &&
        isTerminalSummarizationResponseError(message)
      ) {
        await setSummarizationFailure(
          targets[0].objectId,
          {
            status: "failed",
            code: "LLM_CONTENT_FILTERED",
            message: message.slice(0, 1000),
            requestedModel: jobData.model || "small",
            jobId: job.id ?? "unknown",
            failedAt: new Date().toISOString(),
          },
          jwt,
          myceliaUrl,
        );
      }
      throw error;
    }
    if (!result.success) {
      throw new Error(
        String(result.message ?? "Summarization did not produce a result"),
      );
    }
    if (targets[0].objectId) {
      await setSummarizationFailure(
        targets[0].objectId,
        null,
        jwt,
        myceliaUrl,
      );
    }
    return result;
  }

  if (targets.length === 0) {
    console.log(
      `[summarization] Job ${job.id}: NO conversations missing summaries`,
    );
    return {
      success: true,
      processed: 0,
      skipped: 0,
      hasMore: false,
      message: "No conversations missing summaries",
    };
  }

  let processed = 0;
  let skipped = 0;
  const errors: string[] = [];
  const summaries: Array<{
    objectId: string;
    title?: string;
    sourceRefs?: SummarySourceRefs;
  }> = [];
  const inferenceRuns: InferenceProvenance[] = [];
  const skips: string[] = [];
  const jobId = job.id ?? "unknown";
  const batchLimit = jobData.batchSize ?? 25;
  // Targets were claimed upfront in resolveTargets; if this job dies before
  // reaching some of them, release those claims instead of leaving them to
  // expire by staleness.
  const unprocessed = new Set(
    targets.map((t) => t.objectId).filter(Boolean) as string[],
  );
  const releaseRemainingClaims = async () => {
    if (unprocessed.size === 0) return;
    try {
      await callResource<ObjectsRequest, ObjectsResponse>("objects", {
        action: "releaseSummarization",
        ids: [...unprocessed],
        jobId,
      }, { jwt, myceliaUrl });
    } catch (releaseError) {
      console.warn(
        `[summarization] Job ${jobId}: failed to release ${unprocessed.size} claim(s):`,
        releaseError,
      );
    }
  };

  for (const target of targets) {
    if (processed >= batchLimit) break;
    if (target.objectId) unprocessed.delete(target.objectId);

    try {
      const result = await processConversation(
        job,
        jobData,
        target,
        jwt,
        myceliaUrl,
      );
      if (result.success) {
        processed++;
        if (target.objectId) {
          await setSummarizationFailure(
            target.objectId,
            null,
            jwt,
            myceliaUrl,
          );
          await releaseClaim(target.objectId, jobId, jwt, myceliaUrl);
        }
        if (
          typeof result.objectId === "string" &&
          typeof result.title === "string"
        ) {
          summaries.push({
            objectId: result.objectId,
            title: result.title,
            sourceRefs: result.sourceRefs as SummarySourceRefs | undefined,
          });
        }
        if (result.translationInference) {
          inferenceRuns.push(
            result.translationInference as InferenceProvenance,
          );
        }
        if (result.inference) {
          inferenceRuns.push(result.inference as InferenceProvenance);
          // Live routing info for the jobs list while the batch is active.
          try {
            await job.updateProgress({
              ...(typeof job.progress === "object" && job.progress !== null
                ? job.progress as Record<string, unknown>
                : {}),
              processed,
              skipped,
              inference: summarizeInferenceUsage(inferenceRuns),
            });
          } catch {
            // Progress updates are best-effort.
          }
        }
      } else {
        if (target.objectId) {
          await releaseClaim(target.objectId, jobId, jwt, myceliaUrl);
        }
        skipped++;
        errors.push(
          String(
            result.message ??
              `Conversation ${
                target.objectId ?? "unknown"
              } produced no summary`,
          ),
        );
      }
    } catch (error) {
      if (error instanceof RecordingChanged && target.objectId) {
        await releaseClaim(target.objectId, jobId, jwt, myceliaUrl);
        skipped++;
        skips.push(target.objectId + ": recording changed");
        continue;
      }
      console.error(
        `[summarization] Job ${job.id}: failed to summarize conversation ${
          target.objectId ?? "unknown"
        }`,
        error,
      );
      const errorMessage = error instanceof Error
        ? error.message
        : String(error);
      const filtered = isTerminalSummarizationResponseError(errorMessage);
      const providerError = isProviderSummarizationResponseError(errorMessage);
      if (target.objectId) {
        // Publish retry eligibility while this job still holds the claim.
        // A restart or a change notification can reconstruct the deadline.
        if (filtered || providerError) {
          await setSummarizationFailure(
            target.objectId,
            {
              status: "failed",
              code: filtered ? "LLM_CONTENT_FILTERED" : "LLM_PROVIDER_ERROR",
              message: filtered
                ? errorMessage.slice(0, 1000)
                : "Summary provider temporarily unavailable",
              requestedModel: jobData.model || "small",
              jobId,
            },
            jwt,
            myceliaUrl,
          );
        }
        await releaseClaim(target.objectId, jobId, jwt, myceliaUrl);
      }
      if (filtered) {
        skipped++;
        errors.push(errorMessage);
        continue;
      }
      if (providerError) {
        await releaseRemainingClaims();
        throw error;
      }
      skipped++;
      errors.push(errorMessage);
    }
  }

  await releaseRemainingClaims();

  if (processed === 0) {
    if (errors.length === 0 && skipped > 0) {
      // Everything raced with another job or was summarized meanwhile —
      // nothing failed, there is simply no work left in this batch.
      return {
        success: true,
        processed,
        skipped,
        skips,
        summaries,
        hasMore: hasMore ?? false,
        message:
          `All ${skipped} candidate(s) changed, were already summarized or were claimed by other jobs`,
      };
    }
    const firstError = errors[0] ?? "No conversation could be summarized";
    throw new Error(
      `Summarization processed 0 of ${targets.length} conversation(s); ${skipped} skipped or failed. ${firstError}`,
    );
  }

  const inference = summarizeInferenceUsage(inferenceRuns);
  return {
    success: true,
    processed,
    skipped,
    skips: skips.slice(0, 25),
    summaries,
    hasMore: hasMore ?? false,
    errors: errors.slice(0, 10),
    // Compact routing summary so the jobs list can show the provider and
    // model that actually served this job.
    ...(inference ? { inference } : {}),
  };
}

const capability: JobCapability = {
  name,
  maxConcurrency: 1,
  inputSchema: z.toJSONSchema(schema, { io: "input" }),
  outputSchema: z.toJSONSchema(z.object({
    success: z.boolean(),
    objectId: z.string().optional(),
    title: z.string().optional(),
    start: z.string().optional(),
    end: z.string().optional(),
    description: z.string().optional(),
    sourceRefs: summarySourceRefsSchema.optional(),
    processed: z.number().optional(),
    skipped: z.number().optional(),
    summaries: z.array(z.object({
      objectId: z.string(),
      title: z.string().optional(),
      sourceRefs: summarySourceRefsSchema.optional(),
    })).optional(),
    hasMore: z.boolean().optional(),
    message: z.string().optional(),
    errors: z.array(z.string()).optional(),
    skips: z.array(z.string()).optional().describe(
      "Benign per-conversation skips (already summarized or claimed).",
    ),
    translationInference: z.record(z.string(), z.unknown()).optional(),
    inference: z.record(z.string(), z.unknown()).optional().describe(
      "Compact LLM routing summary: provider and model that served this job.",
    ),
  })),
  policies: [
    { resource: "db/transcriptions", action: "read", effect: "allow" },
    { resource: "llm/chat", action: "completions", effect: "allow" },
    { resource: "objects", action: "*", effect: "allow" },
  ],
  use,
  // A failure or a process crash can leave the only clip ineligible. Time
  // passing creates no change event, so recover these deadlines on startup
  // and after each failure, even when interval polling is disabled.
  hasPendingWork: async ({ mongo, scheduleRecheck, freeSlots = MAX_WORKER_CONCURRENCY }) => {
    if (freeSlots <= 0) return 0;
    const overrides = await mongo({
      action: "findOne",
      collection: "workers",
      query: { name },
      options: { projection: { "defaultOverrides.batchSize": 1 } },
    });
    const size = overrides?.defaultOverrides?.batchSize;
    const batch = Number.isInteger(size) && size >= 1 && size <= 100 ? size : 25;
    const leaseMs = getJobTimeoutMs(name, { batchSize: batch });
    const now = new Date();
    if (scheduleRecheck) {
      const clocks = [
        ["_summarizationFailure.retryAfter", 0],
        ["_summarizationClaim.startedAt", leaseMs],
      ] as const;
      const deadlines = await Promise.all(clocks.map(async ([field, offset]) => {
        const next = await mongo({
          action: "findOne",
          collection: "objects",
          query: {
            [field]: { $gt: new Date(now.getTime() - offset).toISOString() },
          },
          // Both clocks have sparse indexes. Do not collect or sort the backlog.
          options: { sort: { [field]: 1 }, projection: { _id: 0, [field]: 1 } },
        });
        const raw = field === "_summarizationFailure.retryAfter"
          ? next?._summarizationFailure?.retryAfter
          : next?._summarizationClaim?.startedAt;
        return typeof raw === "string" && Number.isFinite(Date.parse(raw))
          ? Date.parse(raw) + offset : Infinity;
      }));
      const due = Math.min(...deadlines);
      if (Number.isFinite(due)) scheduleRecheck(due + 1 - Date.now());
    }

    // Count only the matching rows needed to fill this pass. Preserve the exact
    // eligibility predicate used by the worker without materializing objects.
    const [result] = await mongo({
      action: "aggregate",
      collection: "objects",
      pipeline: [
        { $match: buildSummarizationPendingQuery({ now, claimStaleMs: leaseMs }) },
        { $limit: batch * freeSlots },
        { $count: "pending" },
      ],
    });
    return Math.ceil((result?.pending ?? 0) / batch);
  },
  triggers: {
    retryWhenBusy: true,
    sources: [
      {
        channel: "mycelia:mongo:objects",
        name: "conversation_missing_summary",
        // Change streams carry field names only. The indexed preflight
        // reschedules failures while ignoring claim-only changes.
        filter: pendingWorkChangeFilter(
          "isConversation",
          "timeRanges",
          "timeRanges.0",
          "timeRanges.0.start",
          "timeRanges.0.end",
          "timeRanges.1",
          "summaries",
          "summaries.0",
          "summaries.0.date",
          "_summarizationFailure",
          "_summarizationFailure.retryAfter",
        ),
      },
    ],
    debounceMs: 5000,
    // Revisit historical conversations that were created while this worker or
    // the inference provider was unavailable. TriggerManager only enqueues the
    // check when this worker has no active/waiting job.
    interval: 300,
  },
};

export default capability;
