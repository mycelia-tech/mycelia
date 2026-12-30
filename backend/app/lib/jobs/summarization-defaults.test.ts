import { expect } from "@std/expect";
import { sharedWorkerDefaults } from "@myceliasdk/workers.ts";
import { fillWorkerDefaults } from "./worker-defaults.ts";
import { applySummarizationDefaults } from "./summarization-defaults.ts";

const configured = {
  prompt: {
    id: "prompt-v7",
    name: "sky summariser v7",
    text: "Sky Summarizer Prompt (v7)",
  },
  defaultModel: "small",
};

Deno.test("configured default prompt wins over stale worker prompt snapshot", () => {
  const result = applySummarizationDefaults(
    { type: "summarization" },
    {
      prompt: "Sky Summarizer Prompt (v5)",
      model: "small",
    },
    configured,
  );

  expect(result).toMatchObject({
    prompt: "Sky Summarizer Prompt (v7)",
    promptName: "sky summariser v7",
    model: "small",
  });
});

Deno.test("explicit summary job values remain authoritative", () => {
  const result = applySummarizationDefaults(
    {
      type: "summarization",
      prompt: "Custom prompt",
      promptName: "Custom",
      model: "custom-model",
    },
    { prompt: "Worker prompt", model: "large" },
    configured,
  );

  expect(result).toMatchObject({
    prompt: "Custom prompt",
    promptName: "Custom",
    model: "custom-model",
  });
});

Deno.test("prompt metadata never overrides the summaries model route", () => {
  const result = applySummarizationDefaults(
    { type: "summarization" },
    { model: "small" },
    {
      prompt: {
        name: "Default prompt",
        text: "Prompt text",
        model: "large",
      } as any,
      defaultModel: "medium",
    },
  );

  expect(result.model).toBe("small");
});

Deno.test("active preset default is used when no prompt or worker model exists", () => {
  const result = applySummarizationDefaults(
    { type: "summarization" },
    undefined,
    {
      prompt: { name: "Default prompt", text: "Prompt text" },
      defaultModel: "small",
    },
  );

  expect(result.model).toBe("small");
});

const perRecording = {
  recordingNotes: "For the team meeting only",
  objectId: "111111111111111111111111",
  start: "2026-12-30T00:00:00Z",
  end: "2026-12-30T00:01:00Z",
};
const storedOverrides = { ...perRecording, model: "small", batchSize: 7 };

Deno.test("automatic summaries never inherit recording identity, bounds or notes", () => {
  const batch = { type: "summarization" };
  const result = applySummarizationDefaults(batch, storedOverrides, {});
  expect(result).toEqual({ ...batch, model: "small", batchSize: 7 });
});

Deno.test("worker defaults cannot attach a timeline note to an existing object", () => {
  const range = {
    type: "summarization",
    start: perRecording.start,
    end: perRecording.end,
    recordingNotes: "In this clip only",
  };
  const result = applySummarizationDefaults(range, storedOverrides, {});
  expect(result).toEqual({ ...range, model: "small", batchSize: 7 });
});

Deno.test("an explicit object cannot inherit another recording's notes or bounds", () => {
  const object = {
    type: "summarization",
    objectId: "222222222222222222222222",
    model: "large",
  };
  const result = applySummarizationDefaults(object, storedOverrides, {});
  expect(result).toEqual({ ...object, batchSize: 7 });
});

Deno.test("legacy execution never restores a recording target or notes from settings", () => {
  const data = { type: "summarization", model: "large" };
  const queued = applySummarizationDefaults(data, undefined, {});
  fillWorkerDefaults(queued, storedOverrides, "execute");
  expect(queued).toEqual({ ...data, batchSize: 7 });
  const explicit = { ...data, ...perRecording, recordingNotes: "Keep me" };
  const copy = { ...explicit };
  fillWorkerDefaults(copy, storedOverrides, "execute");
  expect(copy).toEqual({ ...explicit, batchSize: 7 });
});

Deno.test("worker settings filter only per-recording summary fields", () => {
  const settings = { ...storedOverrides, "objectId.value": "legacy" };
  expect(sharedWorkerDefaults("summarization", settings)).toEqual({
    model: "small",
    batchSize: 7,
  });
  expect(sharedWorkerDefaults("vad", settings)).toEqual(settings);
  const other = { type: "vad", start: undefined };
  fillWorkerDefaults(other, { start: perRecording.start }, "execute");
  expect(other.start).toBeUndefined();
  fillWorkerDefaults(other, { start: perRecording.start }, "enqueue");
  expect(other.start).toBe(perRecording.start);
});

Deno.test("the worker settings API rejects per-recording overrides before saving", async () => {
  const { workerDiscovery } = await import("@/lib/jobs/worker-discovery.ts");
  for (const [key, value] of Object.entries(perRecording)) {
    await expect(
      workerDiscovery.updateDefaultOverrides("summarization", { [key]: value }),
    ).rejects.toThrow("Set recording notes and targets on an individual job");
  }
});
