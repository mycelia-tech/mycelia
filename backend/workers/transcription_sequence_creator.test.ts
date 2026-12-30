import { expect } from "@std/expect";
import { stub } from "@std/testing/mock";
import { CLOSE_AFTER_MS, MAX_SEQUENCE_LENGTH } from "@/lib/transcription-constants.ts";
import transcriptionSequenceCreator, {
  transcriptionSequencePendingQuery,
} from "./transcription_sequence_creator.ts";

Deno.test("sequence creator preflight skips an empty backlog", async () => {
  const requests: any[] = [];
  const pending = await transcriptionSequenceCreator.hasPendingWork?.({
    reason: "interval:300s",
    mongo: (request) => {
      requests.push(request);
      return Promise.resolve([]);
    },
  });

  expect(pending).toBe(0);
  expect(requests).toEqual([{
    action: "find",
    collection: "audio_chunks",
    query: transcriptionSequencePendingQuery,
    options: {
      projection: { _id: 0, original_id: 1, index: 1, ingested_at: 1 },
      hint: "audio_chunks_sequence_pending_stats",
      limit: 30,
    },
  }]);
});

Deno.test("sequence creator preflight starts one job for pending work", async () => {
  const pending = await transcriptionSequenceCreator.hasPendingWork?.({
    reason: "new_speech_chunk",
    mongo: () => Promise.resolve([{ _id: "pending-chunk" }]),
  });

  expect(pending).toBe(1);
});

Deno.test("live speech waits through arrivals, then closes on silence, size or inactivity", async () => {
  const base = Date.UTC(2026, 3, 1);
  let now = base;
  using _clock = stub(Date, "now", () => now);
  const pending: { original_id: string; index: number; ingested_at: Date }[] = [];
  const checks: number[] = [];
  let silent = false;
  const eligible = () => transcriptionSequenceCreator.hasPendingWork!({
    reason: "new_speech_chunk",
    scheduleRecheck: (ms) => checks.push(now + ms),
    mongo: (request) => {
      if (request.action === "find") return Promise.resolve([...pending]);
      expect(request.action).toBe("findOne");
      expect(request.query).toEqual({ original_id: "source", index: pending.length });
      return Promise.resolve(silent ? { vad: { has_speech: false } } : null);
    },
  });
  for (const index of [0, 1, 2]) {
    now = base + index * 10_000;
    pending.push({ original_id: "source", index, ingested_at: new Date(now) });
    expect(await eligible()).toBe(0);
    expect(checks.at(-1)).toBe(now + CLOSE_AFTER_MS);
  }
  const deadline = checks.at(-1)!;
  now = checks[0];
  expect(await eligible()).toBe(0);
  expect(checks.at(-1)).toBe(deadline);
  silent = true;
  expect(await eligible()).toBe(1);
  silent = false;
  now = deadline;
  expect(await eligible()).toBe(1);
  while (pending.length < MAX_SEQUENCE_LENGTH) {
    pending.push({ original_id: "source", index: pending.length, ingested_at: new Date(now) });
  }
  expect(await eligible()).toBe(1);
});
