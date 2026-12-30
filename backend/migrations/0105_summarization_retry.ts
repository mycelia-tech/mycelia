import type { Db } from "mongodb";
import { ensureIndexExists } from "@/utils/migrations.ts";

const name = "summarization_failure_retry_v1";

export async function up(db: Db) {
  // Only objects with a scheduled retry need a key for the next wakeup.
  await ensureIndexExists(db, "objects", {
    "_summarizationFailure.retryAfter": 1,
  }, { name, sparse: true });
}

export async function down(db: Db) {
  const collection = db.collection("objects");
  if (await collection.indexExists(name)) await collection.dropIndex(name);
}
