import { expect } from "@std/expect";
import { stub } from "@std/testing/mock";
import type { Auth } from "@/lib/auth/core.server.ts";
import { isHealthBlockedEnqueueError } from "@/lib/jobs/trigger-manager.ts";
import {
  isSttProviderFailure,
  TranscriptionBackoff,
  transcriptionBackoff,
} from "./provider-backoff.ts";
import { TranscriptionResource } from "./resource.server.ts";

Deno.test("a busy route pauses other ready sequences across backends until the marker expires", async () => {
  let now = 0;
  const keys = new Map<string, number>();
  const store = {
    status: "ready",
    set(key: string, value: string, unit: "PX", ttl: number) {
      expect(value).toBe("1");
      expect(unit).toBe("PX");
      keys.set(key, now + ttl);
      return Promise.resolve("OK");
    },
    mget(...ids: string[]) {
      return Promise.resolve(
        ids.map((id) => (keys.get(id) ?? 0) > now ? "1" : null),
      );
    },
  };
  const owner = new TranscriptionBackoff(store, () => now);
  const peer = new TranscriptionBackoff(store, () => now);
  const profile = { id: "busy" };
  const other = { id: "other" };
  for (const status of [401, 403, 404, 429, 500, 503]) {
    expect(isSttProviderFailure("Failed to transcribe: HTTP " + status)).toBe(true);
    expect(isSttProviderFailure("File ASR preflight failed: HTTP " + status)).toBe(true);
    const ready = ["A", "B"];
    const sent = [];
    for (const t of [0, 5000, 60000, 299999, 300000]) {
      now = status * 1_000_000 + t;
      try {
        await (t === 5000 ? peer : owner).forEnqueue([profile]);
        sent.push(ready.shift());
        if (!t) owner.observe(profile.id, status);
      } catch (err) {
        expect(isHealthBlockedEnqueueError(String(err))).toBe(true);
        expect(await peer.forEnqueue([profile, other])).toEqual([other]);
        expect(ready).toEqual(["B"]);
      }
      expect(sent).toEqual(t < 300000 ? ["A"] : ["A", "B"]);
    }
  }
  expect(isSttProviderFailure("Failed to transcribe: HTTP 400")).toBe(false);
  expect(isSttProviderFailure("File download: HTTP 403")).toBe(false);
  owner.observe(profile.id, 400);
  expect(await owner.forEnqueue([profile])).toEqual([profile]);
  store.status = "reconnecting";
  owner.observe(profile.id, 429);
  await expect(owner.forEnqueue([profile])).rejects.toThrow("No healthy STT");
});

for (
  const [model, status] of [
    ["whisper", 401],
    ["whisper", 403],
    ["whisper", 404],
    ["whisper", 429],
    ["gigaam-v4-rnnt", 503],
  ] as const
) {
  Deno.test(`HTTP ${status} from ${model} blocks a second enqueue even with a healthy model list`, async () => {
    const profile = {
      id: "profile-" + model + "-" + status,
      name: "Test",
      model,
      enabled: true,
      baseUrl: "https://stt.example",
      apiKey: "test",
      priority: 1,
      concurrency: 1,
      source: "transcription_profile" as const,
    };
    const resource = new TranscriptionResource();
    using _providers = stub(
      resource,
      "getInferenceProviders",
      () => Promise.resolve([profile]),
    );
    let posts = 0;
    using _fetch = stub(globalThis, "fetch", (url, init) => {
      if (String(url).endsWith("/models")) {
        return Promise.resolve(Response.json({ data: [{ id: model }] }));
      }
      expect(init?.method).toBe("POST");
      posts++;
      return Promise.resolve(new Response(null, { status }));
    });
    expect(await transcriptionBackoff.forEnqueue([profile])).toEqual([profile]);
    await expect(resource.use({
      action: "transcribe",
      file: new Uint8Array([1]),
      providerProfileId: profile.id,
      model,
    }, {} as Auth)).rejects.toThrow("Failed to transcribe: HTTP " + status);
    await expect(transcriptionBackoff.forEnqueue([profile])).rejects.toThrow(
      "No healthy STT",
    );
    expect(posts).toBe(1);
  });
}
