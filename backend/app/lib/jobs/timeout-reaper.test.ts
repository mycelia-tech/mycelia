import { expect } from "@std/expect";
import { ObjectId } from "bson";
import { cancelExpiredJobIfUnlocked } from "./timeout-reaper.ts";

const job = { _id: new ObjectId(), startedAt: new Date(0) };

Deno.test("remote maintenance leaves a locked job waiting for a process slot alone", async () => {
  const mongo = () => {
    throw new Error("must not cancel in Mongo while another backend owns it");
  };
  const queue = {
    remove(id: string) {
      expect(id).toBe(job._id.toString());
      return Promise.resolve(0);
    },
  };
  expect(await cancelExpiredJobIfUnlocked(queue, mongo, job)).toBe(false);
  await expect(cancelExpiredJobIfUnlocked(
    {
      remove: () => Promise.reject(new Error("Redis unavailable")),
    },
    mongo,
    job,
  )).rejects.toThrow("Redis unavailable");
});

Deno.test("timeout only notifies for the active attempt that actually expired", async () => {
  const queue = { remove: () => Promise.resolve(1) };
  for (const modifiedCount of [0, 1]) {
    const cancelled = await cancelExpiredJobIfUnlocked(queue, (request) => {
      expect(request.query).toEqual({ ...job, state: "active" });
      expect(request.update.$set).toMatchObject({
        state: "cancelled",
        cancelReason: "timeout",
      });
      return Promise.resolve({ modifiedCount });
    }, job);
    expect(cancelled).toBe(modifiedCount === 1);
  }
});
