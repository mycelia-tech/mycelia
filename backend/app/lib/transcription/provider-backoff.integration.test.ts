import { expect } from "@std/expect";
import { stub } from "@std/testing/mock";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { redis } from "@/lib/redis.ts";
import { enqueueJob } from "@/lib/jobs/queue.ts";
import {
  TranscriptionBackoff,
  transcriptionBackoff,
} from "./provider-backoff.ts";
import { TranscriptionResource } from "./resource.server.ts";

Deno.test(
  "a peer backend honors the shared STT pause before reserving a pinned continuation",
  withFixtures(["Admin", "Mongo"], async (admin, { db }) => {
    const profile = {
      id: crypto.randomUUID(),
      name: "Test",
      model: "whisper",
      enabled: true,
      baseUrl: "https://stt.example",
      apiKey: "test",
      priority: 1,
      concurrency: 1,
      source: "transcription_profile" as const,
    };
    using _profiles = stub(
      TranscriptionResource.prototype,
      "getInferenceProviders",
      () => Promise.resolve([profile]),
    );
    const key = "mycelia:stt:backoff:" + profile.id;
    const sender = new TranscriptionBackoff(redis);
    try {
      sender.observe(profile.id, 429);
      const ttl = await redis.pttl(key);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(300000);
      await expect(enqueueJob(
        {
          type: "transcription",
          routingContext: {
            providerProfileId: profile.id,
            resolvedAt: new Date().toISOString(),
          },
        },
        { trigger: { type: "auto", reason: "hasMore" } },
        admin,
      ))
        .rejects.toThrow("No healthy STT provider profiles are available");
      expect(await db.collection("jobs").countDocuments()).toBe(0);
      await redis.pexpire(key, 0);
      expect(await transcriptionBackoff.forEnqueue([profile])).toEqual([
        profile,
      ]);
    } finally {
      await redis.del(key);
    }
  }),
);
