import { expect } from "@std/expect";
import { ObjectId } from "bson";
import { Queue, Worker } from "bullmq";
import { getMongoResource } from "@/lib/mongo/core.server.ts";
import { redis } from "@/lib/redis.ts";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { cancelExpiredJobIfUnlocked } from "./timeout-reaper.ts";

Deno.test(
  "the shared queue lock protects a stale-looking active job on another backend",
  withFixtures(["Admin", "Mongo"], async (admin, { db }) => {
    const name = "locks-" + crypto.randomUUID();
    const queue = new Queue(name, { connection: redis });
    const worker = new Worker(name, null, {
      connection: redis,
      autorun: false,
    });
    const mongo = await getMongoResource(admin);
    const job = {
      _id: new ObjectId(),
      state: "active",
      startedAt: new Date(0),
    };
    const token = crypto.randomUUID();
    try {
      await db.collection("jobs").insertOne(job);
      await queue.add("pending", {}, { jobId: job._id.toString() });
      const locked = await worker.getNextJob(token, { block: false });
      if (!locked) throw new Error("Failed to acquire the test job");
      expect(await cancelExpiredJobIfUnlocked(queue, mongo, job)).toBe(false);
      const query = { _id: job._id };
      expect((await db.collection("jobs").findOne(query))?.state).toBe(
        "active",
      );
      await locked.moveToCompleted({}, token, false);
      expect(await locked.getState()).toBe("completed");
    } finally {
      await worker.close(true);
      await queue.close();
    }
  }),
);
