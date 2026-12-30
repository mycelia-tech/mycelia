import { expect } from "@std/expect";
import { stub } from "@std/testing/mock";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { redis } from "@/lib/redis.ts";
import { enqueueJob, getQueue } from "@/lib/jobs/queue.ts";
import { getContinuationJobData } from "@/lib/jobs/job-chain.ts";
import { invalidateExternalServicesHealthCache } from "@/lib/jobs/service-health.ts";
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

Deno.test(
  "new STT batches can reserve a healthy fallback without retargeting the running job",
  withFixtures(["Admin", "Mongo", "MockFetch"], async (admin, _, mock) => {
    const providers = [1, 2].map((priority) => ({
      id: crypto.randomUUID(),
      name: "STT " + priority,
      model: "whisper",
      enabled: true,
      baseUrl: "https://stt-" + priority + ".invalid",
      apiKey: "test",
      priority,
      concurrency: 2,
      source: "transcription_profile" as const,
    }));
    using _profiles = stub(
      TranscriptionResource.prototype,
      "getInferenceProviders",
      () => Promise.resolve(providers),
    );
    mock.addMock(/.*/, () => Response.json({ data: [{ id: "whisper" }] }));
    const key = "mycelia:stt:backoff:" + providers[0].id;
    const ids: string[] = [];
    const queue = getQueue("transcription");
    invalidateExternalServicesHealthCache();
    try {
      const first = await enqueueJob({ type: "transcription", batchSize: 2 }, {
        trigger: { type: "auto" },
      }, admin);
      ids.push(first.id!);
      expect(first.data.routingContext?.providerProfileId).toBe(providers[0].id);
      new TranscriptionBackoff(redis).observe(providers[0].id, 429);
      expect(await redis.pttl(key)).toBeGreaterThan(0);
      const data = getContinuationJobData(first.data) as typeof first.data;
      const second = await enqueueJob(data, {
        trigger: { type: "auto", reason: "hasMore" },
      }, admin);
      ids.push(second.id!);
      expect(second.data.routingContext?.providerProfileId).toBe(providers[1].id);
      expect(second.data.batchSize).toBe(2);
      expect(first.data.routingContext?.providerProfileId).toBe(providers[0].id);
    } finally {
      invalidateExternalServicesHealthCache();
      await redis.del(key);
      for (const id of ids) await queue.remove(id);
    }
  }),
);
