import { expect } from "@std/expect";
import { stub } from "@std/testing/mock";
import type { Job } from "bullmq";
import { EJSON, ObjectId } from "bson";
import { sift } from "@/lib/mongo/core.server.ts";
import { z } from "zod";
import type { JobData } from "@/lib/jobs/types.ts";
import capability, {
  buildSummarizationPendingQuery,
  buildSummarySourceRefs,
  getSummarizationRetryDelayMs,
  isTerminalSummarizationResponseError,
  parseSummaryTitleResponse,
  recordingUsage,
  schema,
  selectSummaryUtterances,
  transcriptOnlyReason,
  use,
} from "./summarization.ts";

Deno.test("summary prompt and receipt use only speech overlapping the requested recording", async () => {
  const time = (sec: number) => new Date(Date.UTC(2026, 0, 1) + sec * 1000);
  const start = time(0);
  const end = time(40);
  const records = [
    { _id: "left", start: time(-5), end: start, text: "Left." },
    {
      _id: "credit",
      start,
      end,
      segments: [
        { start: 0, end: 40, text: "Субтитры делал DimaTorzok." },
      ],
    },
    {
      _id: "overlap",
      start: time(-5),
      end: time(43),
      segments: [
        { start: 0, end: 5, text: "Before." },
        { start: 16, end: 17, text: "Что?" },
        { start: 45, end: 48, text: "After." },
      ],
    },
    { _id: "right", start: end, end: time(60), text: "Right." },
  ];
  let writes = 0;
  using _fetch = stub(globalThis, "fetch", (_request, init) => {
    const body = EJSON.parse(String(init?.body));
    if (body.action === "find" && body.collection === "transcriptions") {
      expect(body.query).toEqual({ start: { $lt: end }, end: { $gt: start } });
      return Promise.resolve(new Response(EJSON.stringify(records)));
    }
    expect(body.action).toBe("create");
    const entry = body.object.summaries[0];
    expect(entry.modelName).toBe("transcript-only");
    expect(entry.text).toBe(
      `[${time(11).toISOString()}]\nЧто?\n[${time(12).toISOString()}]`,
    );
    expect(entry.sourceRefs.transcriptionIds).toEqual(["overlap"]);
    expect(entry.sourceRefs.coverageStart).toBe(start.toISOString());
    expect(entry.sourceRefs.coverageEnd).toBe(end.toISOString());
    writes++;
    return Promise.resolve(
      new Response(EJSON.stringify({ insertedId: "object" })),
    );
  });
  const data = schema.parse({ type: "summarization", start, end });
  const result = await use({ id: "test", data } as unknown as Job<JobData>);
  expect(result.success).toBe(true);
  expect(writes).toBe(1);
});

Deno.test("an existing conversation without usable text gets a retry time and makes no inference call", async () => {
  const start = new Date("2026-01-01T00:00:00Z");
  const end = new Date(start.getTime() + 40_000);
  const id = "65b000000000000000000000";
  let failureSaved = false;
  using _fetch = stub(globalThis, "fetch", (_request, init) => {
    const body = EJSON.parse(String(init?.body));
    if (body.action === "get") {
      return Promise.resolve(
        Response.json({ _id: id, version: 1, timeRanges: [{ start, end }] }),
      );
    }
    if (body.action === "find") {
      return Promise.resolve(
        Response.json([{ start, end, text: "Субтитры делал DimaTorzok." }]),
      );
    }
    expect(body.action).toBe("update");
    expect(body.field).toBe("_summarizationFailure");
    expect(body.value.code).toBe("NO_TRANSCRIPT_TEXT");
    expect(Date.parse(body.value.retryAfter) - Date.parse(body.value.failedAt))
      .toBe(15 * 60_000);
    failureSaved = true;
    return Promise.resolve(Response.json({}));
  });
  const data = schema.parse({ type: "summarization", objectId: id });
  await expect(use({ id: "test", data } as unknown as Job<JobData>)).rejects
    .toThrow(
      "No usable transcript text in range",
    );
  expect(failureSaved).toBe(true);
});

Deno.test("summary selection clips crossing segments and requires containment for untimed legacy text", () => {
  const time = (sec: number) => new Date(sec * 1000);
  const docs = [
    {
      _id: "cut",
      start: time(0),
      end: time(100),
      segments: [
        { text: "No timestamp" },
        { start: 3, end: 8, text: "No word times" },
        {
          start: 3,
          end: 8,
          text: "Before. We agree!",
          words: [
            { start: 3, end: 4, word: "Before." },
            { start: 6, end: 7, word: " We" },
            { start: 7, end: 8, word: " agree!" },
          ],
        },
        {
          start: 12,
          end: 20,
          text: "Нет. Позже.",
          words: [
            { start: 12, end: 13, text: "Нет." },
            { start: 14, end: 20, text: " Позже." },
          ],
        },
        {
          start: 13,
          end: 19,
          text: "Edited text",
          words: [
            { start: 13, end: 14, word: "Deleted" },
            { start: 16, end: 19, word: " text" },
          ],
        },
        {
          start: 6,
          end: 13,
          text: "Outside",
          words: [{ start: 4, end: 6, word: "Outside" }],
        },
      ],
    },
    { _id: "whole", start: time(8), end: time(11), text: "Legacy text" },
    { _id: "partial", start: time(4), end: time(12), text: "Uncertain" },
    {
      _id: "legacy-credit",
      start: time(8),
      end: time(11),
      text: "Субтитры сделал DimaTorzok",
    },
  ];
  expect(selectSummaryUtterances(docs, time(5), time(15))).toEqual([
    { _id: "cut", start: 6000, end: 8000, text: "We agree!" },
    { _id: "whole", start: 8000, end: 11000, text: "Legacy text" },
    { _id: "cut", start: 12000, end: 13000, text: "Нет." },
  ]);
});

Deno.test("summary pages tied timestamps beyond 1000 and cites the last correction inside the clip", async () => {
  const start = new Date(5000);
  const end = new Date(105000);
  const rows = Array.from({ length: 1001 }, (_, i) => ({
    _id: new ObjectId(),
    start: new Date(Math.floor(i / 3) * 100),
    end: new Date(130000),
    segments: i === 1000
      ? [{
        start: 60,
        end: 90,
        text: "Correction: Friday. Unrelated.",
        words: [
          { start: 60, end: 61, word: "Correction:" },
          { start: 61, end: 62, word: " Friday." },
          { start: 74, end: 90, word: " Unrelated." },
        ],
      }]
      : [{ start: 6, end: 8, text: "Earlier proposal." }],
  }));
  let writes = 0;
  let pages = 0;
  using _fetch = stub(globalThis, "fetch", (_req, init) => {
    const body = EJSON.parse(String(init?.body));
    const reply = (value: unknown) =>
      Promise.resolve(new Response(EJSON.stringify(value)));
    if (body.action === "find") {
      expect(body.options.sort).toEqual({ start: 1, _id: 1 });
      expect(body.options.projection["segments.words.start"]).toBe(1);
      expect(body.options.projection["segments.words.word"]).toBe(1);
      if (++pages > 15) throw new Error("Repeated page");
      return reply(
        rows.filter(sift(body.query)).slice(0, body.options.limit ?? 1000),
      );
    }
    if (body.action === "completions") {
      const input = JSON.parse(body.messages[1].content);
      expect(input.transcript).toContain("[S1001] Correction: Friday.");
      expect(input.transcript).not.toContain("Unrelated");
      return reply({
        model: "small",
        choices: [{ message: { content: "Friday. [S1001]" } }],
      });
    }
    expect(body.action).toBe("create");
    const entry = body.object.summaries[0];
    expect(entry.sourceRefs.transcriptionIds).toEqual(
      rows.map((r) => String(r._id)),
    );
    expect(entry.text).toContain("/transcript?start=93300&end=95300");
    writes++;
    return reply({ insertedId: "created" });
  });
  const data = schema.parse({
    type: "summarization",
    start,
    end,
    recordingNotes: "Which day?",
  });
  await use({ id: "history", data } as unknown as Job<JobData>);
  expect(pages).toBeGreaterThan(1);
  expect(writes).toBe(1);
});

Deno.test("summary uses passthrough only for one short utterance or the configured short duration", () => {
  const utterance = { start: 1000, end: 2000, text: "Когда это было?" };
  expect(transcriptOnlyReason([utterance], 40, 10)).toContain(
    "Single brief utterance",
  );
  expect(transcriptOnlyReason([utterance], 40, 0)).toBeNull();
  expect(transcriptOnlyReason([utterance, utterance], 40, 10)).toBeNull();
  expect(
    transcriptOnlyReason([{ ...utterance, text: "Это было в среду." }], 40, 10),
  ).toBeNull();
  expect(transcriptOnlyReason([utterance, utterance], 5, 10)).toContain(
    "Short duration",
  );
});

Deno.test("summary pending query includes due failures and stale claims", () => {
  const now = new Date("2026-08-15T04:00:00.000Z");
  const query = buildSummarizationPendingQuery({
    now,
    claimStaleMs: 10 * 60 * 1000,
  }) as any;

  expect(query["timeRanges.1"]).toEqual({ $exists: false });
  expect(query["summaries.0.date"]).toEqual({ $exists: false });
  expect(query.$and[0].$or[2]).toEqual({
    "_summarizationClaim.startedAt": {
      $lte: "2026-08-15T03:50:00.000Z",
    },
  });
  expect(query.$or[2]).toEqual({
    "_summarizationFailure.retryAfter": {
      $lte: "2026-08-15T04:00:00.000Z",
    },
  });
});

Deno.test("summarization schema defaults and bounds batchSize", () => {
  const parsed = schema.parse({ type: "summarization" });
  expect(parsed.batchSize).toBe(25);

  expect(schema.safeParse({ type: "summarization", batchSize: 0 }).success)
    .toBe(false);
  expect(schema.safeParse({ type: "summarization", batchSize: 101 }).success)
    .toBe(false);

  // The Jobs page batch column auto-detects workers by these JSON schema
  // properties — guard the contract.
  const json = z.toJSONSchema(schema) as {
    properties: Record<string, Record<string, unknown>>;
  };
  expect(json.properties.batchSize.type).toBe("integer");
  expect(json.properties.batchSize.minimum).toBe(1);
  expect(json.properties.batchSize.maximum).toBe(100);
  expect(json.properties.batchSize.default).toBe(25);
});

Deno.test("combined summary+title response parses JSON and fenced JSON", () => {
  expect(parseSummaryTitleResponse(
    JSON.stringify({ summary: "We talked about cats.", title: ' "Cats" ' }),
  )).toEqual({ summary: "We talked about cats.", title: "Cats" });

  expect(parseSummaryTitleResponse(
    '```json\n{"summary": "S", "title": "T"}\n```',
  )).toEqual({ summary: "S", title: "T" });
});

Deno.test("combined summary+title response falls back on plain text", () => {
  // Model ignored the JSON contract → caller uses the whole text as summary.
  expect(parseSummaryTitleResponse("Just a plain summary.")).toBeNull();
  expect(parseSummaryTitleResponse('{"summary": "only summary"}')).toBeNull();
  expect(parseSummaryTitleResponse('{"title": "only title"}')).toBeNull();
});

Deno.test("summarization retries back off and remain bounded", () => {
  expect(getSummarizationRetryDelayMs(1)).toBe(15 * 60 * 1000);
  expect(getSummarizationRetryDelayMs(2)).toBe(30 * 60 * 1000);
  expect(getSummarizationRetryDelayMs(99)).toBe(24 * 60 * 60 * 1000);
});

Deno.test("summary source receipt records exact chunks and transcripts", () => {
  const refs = buildSummarySourceRefs(
    [
      { _id: "transcription-1" },
      { _id: { toString: () => "transcription-2" } },
      { _id: "transcription-1" },
    ],
    new Date("2026-07-28T10:00:00.000Z"),
    new Date("2026-07-28T10:05:00.000Z"),
    {
      conversationId: "conversation-1",
      conversationChunkIds: ["chunk-1", "chunk-1"],
      extractorJobId: "extractor-job-1",
    },
  );

  expect(refs).toEqual({
    schemaVersion: "v1",
    selection: "time_range_overlap",
    conversationId: "conversation-1",
    conversationChunkIds: ["chunk-1"],
    transcriptionIds: ["transcription-1", "transcription-2"],
    coverageStart: "2026-07-28T10:00:00.000Z",
    coverageEnd: "2026-07-28T10:05:00.000Z",
    extractorJobId: "extractor-job-1",
  });
});

Deno.test("terminal completion responses are quarantined", () => {
  expect(isTerminalSummarizationResponseError(
    'LLM_INVALID_RESPONSE: finish_reason: "content_filter: PROHIBITED_CONTENT"',
  ))
    .toBe(true);
  expect(isTerminalSummarizationResponseError(
    "LLM_EMPTY_RESPONSE: blocked by safety policy",
  ))
    .toBe(true);
});

Deno.test("provider-wide response and transport failures remain retryable", () => {
  expect(isTerminalSummarizationResponseError("LLM_INVALID_RESPONSE: bad"))
    .toBe(false);
  expect(isTerminalSummarizationResponseError("LLM_EMPTY_RESPONSE: empty"))
    .toBe(false);
  expect(isTerminalSummarizationResponseError("LLM API error (502)"))
    .toBe(false);
  expect(isTerminalSummarizationResponseError("connection refused"))
    .toBe(false);
});

Deno.test("an automatic 502 records the next attempt before releasing its claim", async () => {
  const start = new Date(1000);
  const end = new Date(31000);
  const id = "65b000000000000000000001";
  const conversation = { _id: id, version: 2, timeRanges: [{ start, end }] };
  const events: string[] = [];
  using _fetch = stub(globalThis, "fetch", (_request, init) => {
    const body = EJSON.parse(String(init?.body));
    switch (body.action) {
      case "list":
        return Promise.resolve(Response.json([conversation]));
      case "claimSummarization":
        return Promise.resolve(Response.json({ claimed: [id] }));
      case "get":
        return Promise.resolve(Response.json(conversation));
      case "find":
        return Promise.resolve(Response.json([{
          start, end, text: "We need to check the release tomorrow.",
        }]));
      case "completions":
        return Promise.resolve(new Response("Bad gateway", { status: 502 }));
      case "update":
        expect(body.field).toBe("_summarizationFailure");
        expect(body.value.code).toBe("LLM_PROVIDER_ERROR");
        expect(Date.parse(body.value.retryAfter) - Date.parse(body.value.failedAt))
          .toBe(getSummarizationRetryDelayMs(1));
        events.push("retry");
        return Promise.resolve(Response.json({}));
      case "releaseSummarization":
        events.push("release");
        return Promise.resolve(Response.json({}));
      default:
        throw new Error("Unexpected action " + body.action);
    }
  });
  const data = schema.parse({ type: "summarization" });
  await expect(use({ id: "outage", data } as unknown as Job<JobData>))
    .rejects.toThrow("Failed to call resource llm");
  expect(events).toEqual(["retry", "release"]);
});

Deno.test("hasPendingWork reports jobs worth starting, not just a boolean", async () => {
  const capability = (await import("./summarization.ts")).default;
  const calls: any[] = [];
  const fakeMongo = (pending: number, batchSize?: number) => (input: any) => {
    calls.push(input);
    if (input.action === "aggregate") {
      const limit = input.pipeline[1].$limit;
      return Promise.resolve(pending ? [{ pending: Math.min(pending, limit) }] : []);
    }
    if (input.action === "findOne" && input.collection === "workers") {
      return Promise.resolve(
        batchSize === undefined ? null : { defaultOverrides: { batchSize } },
      );
    }
    return Promise.resolve(null);
  };

  // An empty aggregate returns no count row.
  calls.length = 0;
  expect(
    await capability.hasPendingWork!({
      mongo: fakeMongo(0),
      reason: "test",
    }),
  ).toBe(0);
  expect(calls.length).toBe(2);
  const match = calls[1].pipeline[0].$match;
  expect(match["summaries.0.date"]).toEqual({ $exists: false });
  expect(match.isConversation).toBe(true);

  for (const freeSlots of [1, 2, 7]) {
    expect(await capability.hasPendingWork!({
      mongo: fakeMongo(100_000, 10),
      reason: "trigger",
      freeSlots,
    })).toBe(freeSlots);
    expect(calls.at(-1).pipeline.slice(1)).toEqual([
      { $limit: freeSlots * 10 },
      { $count: "pending" },
    ]);
  }

  // Backlog splits into ceil(pending / batchSize) jobs.
  expect(
    await capability.hasPendingWork!({
      mongo: fakeMongo(25, 10),
      reason: "test",
    }),
  ).toBe(3);

  // No operator override falls back to the schema default batch of 25.
  expect(
    await capability.hasPendingWork!({
      mongo: fakeMongo(26),
      reason: "test",
    }),
  ).toBe(2);

  // A single stray conversation still yields exactly one job.
  expect(
    await capability.hasPendingWork!({
      mongo: fakeMongo(1, 10),
      reason: "test",
    }),
  ).toBe(1);
});

Deno.test("regeneration appends a sourced version, keeping the selected model and the original star", async () => {
  const start = new Date(1000);
  const end = new Date(51000);
  const id = "65b000000000000000000000";
  const original = { text: "Old note", starred: true };
  const recordingNotes = "Please check timing";
  let writes = 0;
  let calls = 0;
  using _fetch = stub(globalThis, "fetch", (_request, init) => {
    const body = EJSON.parse(String(init?.body));
    const reply = (v: unknown) =>
      Promise.resolve(new Response(EJSON.stringify(v)));
    switch (body.action) {
      case "get":
        return reply({
          _id: id,
          version: 3,
          summaries: [original],
          timeRanges: [{ start, end }],
        });
      case "find":
        return reply([{
          _id: "a",
          asrVersion: "v3",
          start,
          end,
          segments: [
            { start: 0, end: 1, text: "Субтитры делал DimaTorzok." },
            { start: 5, end: 9, text: "Может, во вторник?" },
            { start: 15, end: 18, text: "Нет, в пятницу." },
          ],
        }]);
      case "completions": {
        calls++;
        expect(body.model).toBe("chosen");
        expect(body.provider_profile_id).toBe("pinned");
        expect(body.response_format).toBeUndefined();
        const input = JSON.parse(body.messages[1].content);
        expect(input.writtenNotes).toBe(recordingNotes);
        expect(input.transcript).toContain("[S2] Нет, в пятницу.");
        expect(body.messages[0].content).not.toContain(recordingNotes);
        return reply({
          model: "chosen",
          choices: [{ message: { content: "В пятницу. [S2]" } }],
        });
      }
      case "update":
        if (body.field === "summaries") {
          writes++;
          expect(body.value).toHaveLength(2);
          expect(body.value[0]).toEqual(original);
          expect(body.value[1]).toMatchObject({
            text: "В пятницу. [00:15](/transcript?start=16000&end=19000)",
            recordingNotes,
            promptName: "Recording Notes · Auto",
            sourceRefs: {
              transcriptionIds: ["a"],
              transcriptionVersions: ["v3"],
            },
          });
        }
        return reply({});
      default:
        throw new Error(body.action);
    }
  });
  const data = schema.parse({
    type: "summarization",
    objectId: id,
    model: "chosen",
    providerProfileId: "pinned",
    allowExisting: true,
    recordingNotes,
  });
  await use({ id: "test", data } as unknown as Job<JobData>);
  expect(calls).toBe(1);
  expect(writes).toBe(1);
});

Deno.test("keep reported usage when only one call includes tokens or a price", () => {
  const tokens = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
  const known = {
    promptTokens: 3,
    completionTokens: 2,
    totalTokens: 5,
    partial: true,
  };
  expect(recordingUsage({}, { usage: tokens, response_cost: 0.25 }))
    .toEqual({ ...known, cost: 0.25 });
  expect(
    recordingUsage({ usage: tokens, response_cost: 1 }, {
      response_cost: 0.25,
    }),
  )
    .toEqual({ ...known, cost: 1.25 });
  expect(recordingUsage({}, {})).toBeUndefined();
});

Deno.test("reject disjoint clips or out-of-bounds speech before transcript access", async () => {
  const id = "65b000000000000000000000";
  const first = { start: new Date(1000), end: new Date(5000) };
  const last = { start: new Date(9000), end: new Date(12000) };
  let ranges = [first, last];
  const actions: string[] = [];
  using _fetch = stub(globalThis, "fetch", (_request, init) => {
    const body = EJSON.parse(String(init?.body));
    actions.push(body.action);
    return Promise.resolve(Response.json({ _id: id, timeRanges: ranges }));
  });
  for (const times of [{}, first, { start: first.start, end: last.end }]) {
    if ("end" in times && times.end === last.end) ranges = [first];
    const data = schema.parse({
      type: "summarization",
      objectId: id,
      recordingNotes: "One clip",
      ...times,
    });
    await expect(use({ id: "test", data } as unknown as Job<JobData>)).rejects
      .toThrow("Export meeting");
  }
  expect(actions).toEqual(["get", "get", "get"]);
});

Deno.test("a shortened queued clip is skipped before reading or saving its speech", async () => {
  const start = new Date(1000);
  const end = new Date(61000);
  const id = "65b000000000000000000000";
  for (const when of ["queued", "loaded", "generating"]) {
    let changed = when === "queued";
    let reads = 0;
    let calls = 0;
    let writes = 0;
    const released: unknown[] = [];
    const full = { _id: id, version: 1, timeRanges: [{ start, end }] };
    using _fetch = stub(globalThis, "fetch", (_req, init) => {
      const body = EJSON.parse(String(init?.body));
      const reply = (v: unknown) =>
        Promise.resolve(new Response(EJSON.stringify(v)));
      switch (body.action) {
        case "list":
          return reply([full]);
        case "claimSummarization":
          return reply({ claimed: [id] });
        case "get":
          return reply(
            changed
              ? { ...full, timeRanges: [{ start, end: new Date(21000) }] }
              : full,
          );
        case "find":
          reads++;
          changed = when === "loaded";
          return reply([{
            start,
            end,
            text: "The meeting will be held tomorrow.",
          }]);
        case "completions":
          calls++;
          changed = true;
          return reply({
            model: "small",
            choices: [{ message: { content: "Tomorrow. [S1]" } }],
          });
        case "releaseSummarization":
          released.push({ ids: body.ids, jobId: body.jobId });
          return reply({ released: 1 });
        case "update":
          writes++;
          return reply({});
        default:
          throw new Error(body.action);
      }
    });
    const data = schema.parse({ type: "summarization" });
    const result = await use({ id: "batch", data } as unknown as Job<JobData>);
    expect(result).toMatchObject({ success: true, skipped: 1, processed: 0 });
    expect(reads).toBe(when === "queued" ? 0 : 1);
    expect(calls).toBe(when === "generating" ? 1 : 0);
    expect(writes).toBe(0);
    expect(released).toEqual([{ ids: [id], jobId: "batch" }]);
  }
});

Deno.test("rebase a conflicted append on fresh history without repeating inference", async () => {
  const start = new Date(1000);
  const end = new Date(61000);
  const id = "65b000000000000000000000";
  const other = { text: "Another version", jobId: "other", starred: true };
  let calls = 0;
  let writes = 0;
  using _fetch = stub(globalThis, "fetch", (_req, init) => {
    const body = EJSON.parse(String(init?.body));
    const reply = (v: unknown) =>
      Promise.resolve(new Response(EJSON.stringify(v)));
    switch (body.action) {
      case "get":
        return reply({
          _id: id,
          version: writes + 1,
          summaries: writes ? [other] : [],
          timeRanges: [{ start, end }],
        });
      case "find":
        return reply([{
          start,
          end,
          text: "We decided to release on Friday.",
        }]);
      case "completions":
        calls++;
        return reply({
          model: "small",
          choices: [{ message: { content: "Friday. [S1]" } }],
        });
      case "update":
        if (body.field === "summaries") {
          writes++;
          if (writes === 1) {
            return Promise.resolve(new Response("Conflict", { status: 409 }));
          }
          expect(body.version).toBe(2);
          expect(body.value[0]).toEqual(other);
          expect(body.value[1].jobId).toBe("retry");
        }
        return reply({});
      default:
        throw new Error(body.action);
    }
  });
  const data = schema.parse({
    type: "summarization",
    objectId: id,
    allowExisting: true,
  });
  await use({ id: "retry", data } as unknown as Job<JobData>);
  expect(calls).toBe(1);
  expect(writes).toBe(2);
});

Deno.test("written notes cannot bleed into a batch, including raw jobs from JSON manifests", async () => {
  const data = { type: "summarization", recordingNotes: "For one recording" };
  await expect(use({ id: "test", data } as unknown as Job<JobData>)).rejects
    .toThrow("Written notes require a single recording");
});

Deno.test("a new range gets a plain title and linked Markdown from one structured completion", async () => {
  const start = new Date(1000);
  const end = new Date(31000);
  let calls = 0;
  using _fetch = stub(globalThis, "fetch", (_request, init) => {
    const body = EJSON.parse(String(init?.body));
    if (body.action === "find") {
      return Promise.resolve(
        Response.json([{ start, end, text: "Сегодня идём в библиотеку." }]),
      );
    }
    if (body.action === "completions") {
      calls++;
      expect(body.response_format.json_schema.name).toBe("summary_with_title");
      expect(body.messages[0].content).toContain("Верни JSON");
      expect(body.messages[0].content).not.toContain("Return JSON");
      return Promise.resolve(Response.json({
        model: "local",
        choices: [{
          message: {
            content: JSON.stringify({
              summary: "Идём в библиотеку. [S1]",
              title: "Поход в библиотеку [S1]",
            }),
          },
        }],
      }));
    }
    expect(body.action).toBe("create");
    expect(body.object.name).toBe("Поход в библиотеку");
    expect(body.object.summaries[0].text).toBe(
      "Идём в библиотеку. [00:00](/transcript?start=1000&end=31000)",
    );
    return Promise.resolve(Response.json({ insertedId: "new" }));
  });
  const data = schema.parse({ type: "summarization", start, end });
  const result = await use({ id: "test", data } as unknown as Job<JobData>);
  expect(result.success).toBe(true);
  expect(calls).toBe(1);
});

Deno.test("Auto repairs leaked headings in a structured note before storing links and deriving metadata", async () => {
  const start = new Date(1000);
  const end = new Date(31000);
  let calls = 0;
  using _fetch = stub(globalThis, "fetch", (_request, init) => {
    const body = EJSON.parse(String(init?.body));
    if (body.action === "find") {
      return Promise.resolve(
        Response.json([{
          start,
          end,
          text: "The road is closed. I will notify Sam. Can we take the train?",
        }]),
      );
    }
    if (body.action === "completions") {
      calls++;
      expect(body.messages[0].content).not.toMatch(/\p{Script=Cyrillic}/u);
      expect(body.reasoning).toBe("off");
      expect(body.max_tokens).toBe(8192);
      return Promise.resolve(Response.json({
        model: "local",
        choices: [{
          message: {
            content: JSON.stringify({
              title: "Road closure",
              summary:
                "Road closed. [S1]\n\n## Задачи\n\n- [ ] Notify Sam. [S1]\n\n## Открытые вопросы\n\n- Can we take the train? [S1]",
            }),
          },
        }],
      }));
    }
    expect(body.action).toBe("create");
    expect(body.object.name).toBe("Road closure");
    const note = body.object.summaries[0].text;
    expect(note).not.toMatch(/\p{Script=Cyrillic}/u);
    expect(note).toContain("## Action items\n\n- [ ] Notify Sam.");
    expect(note).toContain(
      "## Open questions\n\n- Can we take the train? [00:00](/transcript?start=1000&end=31000)",
    );
    return Promise.resolve(Response.json({ insertedId: "new" }));
  });
  const data = schema.parse({
    type: "summarization",
    start,
    end,
    recordingNotes: "Пиши по-русски",
  });
  const result = await use({ id: "test", data } as unknown as Job<JobData>);
  expect(result.success).toBe(true);
  expect(calls).toBe(1);
});

Deno.test("an isolated language edit reuses the route and counts usage without replaying speech", async () => {
  const start = new Date(1000);
  const end = new Date(31000);
  for (const fail of [false, true]) {
    let calls = 0;
    const routing = {
      providerProfileId: "chosen",
      resolvedModel: "local",
      reasoning: "off",
    };
    using _fetch = stub(globalThis, "fetch", (_request, init) => {
      const body = EJSON.parse(String(init?.body));
      const reply = (data: unknown) => Promise.resolve(Response.json(data));
      if (body.action === "find") {
        return reply([{
          start,
          end,
          text: "Сегодня мы утвердили смету. Только для расшифровки.",
        }]);
      }
      if (body.action === "completions") {
        calls++;
        const first = calls === 1;
        if (!first) {
          expect(body.provider_profile_id).toBe("chosen");
          expect(body.model).toBe("local");
          expect(body.fallbackModel).toBe("");
          expect(body.reasoning).toBe("off");
          expect(body.messages[1].content).not.toContain(
            "Только для расшифровки",
          );
          expect(body.messages[1].content).toContain("budget");
        }
        return reply({
          model: "local",
          mycelia_routing: routing,
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          response_cost: 0.5,
          choices: [{
            finish_reason: !first && fail ? "length" : "stop",
            message: {
              content: first
                ? JSON.stringify({
                  title: "Смета",
                  summary: "Утвердили budget. [S1]",
                })
                : '{"w0":"смету"}',
            },
          }],
        });
      }
      expect(body.action).toBe("create");
      const entry = body.object.summaries[0];
      expect(entry.usage).toEqual({
        promptTokens: 20,
        completionTokens: 10,
        totalTokens: 30,
        cost: 1,
      });
      expect(entry.text).toContain(
        fail ? "Утвердили budget." : "Утвердили смету.",
      );
      return reply({ insertedId: "new" });
    });
    const data = schema.parse({ type: "summarization", start, end });
    const result = await use({ id: "test", data } as unknown as Job<JobData>);
    expect(result.success).toBe(true);
    expect(result.translationInference).toBeDefined();
    expect(z.fromJSONSchema(capability.outputSchema).safeParse(result).success)
      .toBe(true);
    expect(calls).toBe(2);
  }
});
