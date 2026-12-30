import type { ObjectId } from "bson";

/**
 * Another backend can own the lock while its job waits for a process slot.
 * Only that owner can measure execution time and enforce its child timeout.
 * BullMQ checks the lock and removes the job atomically in Redis.
 */
export async function cancelExpiredJobIfUnlocked(
  queue: { remove(id: string): Promise<number> },
  mongo: (input: any) => Promise<any>,
  job: { _id: ObjectId; startedAt: Date | string },
): Promise<boolean> {
  if (await queue.remove(job._id.toString()) !== 1) return false;
  const now = new Date();
  const result = await mongo({
    action: "updateOne",
    collection: "jobs",
    query: { _id: job._id, state: "active", startedAt: job.startedAt },
    update: {
      $set: {
        state: "cancelled",
        cancelReason: "timeout",
        failedReason: "timeout",
        finishedAt: now,
        updatedAt: now,
      },
    },
  });
  return result.modifiedCount === 1;
}
