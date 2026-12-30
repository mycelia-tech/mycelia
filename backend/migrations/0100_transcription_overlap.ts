import type { Db } from "mongodb";
import { ensureIndexExists } from "@/utils/migrations.ts";

const name = "transcriptions_start_end_v1";

export async function up(db: Db) {
  // Keep start-only indexes for existing timeline hints. Both overlap bounds
  // can be evaluated from these keys before fetching large transcript bodies.
  await ensureIndexExists(db, "transcriptions", { start: 1, end: 1 }, { name });
}

export async function down(db: Db) {
  const collection = db.collection("transcriptions");
  if (await collection.indexExists(name)) await collection.dropIndex(name);
}
