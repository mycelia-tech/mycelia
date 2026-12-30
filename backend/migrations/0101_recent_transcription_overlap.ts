import type { Db } from "mongodb";
import { ensureIndexExists } from "@/utils/migrations.ts";

const name = "transcriptions_end_start_v1";

export async function up(db: Db) {
  // Recent windows have very few later ends. Let Mongo choose this short
  // scan plus a sort, or the start-first index for historical ranges.
  await ensureIndexExists(db, "transcriptions", { end: 1, start: 1 }, { name });
}

export async function down(db: Db) {
  const collection = db.collection("transcriptions");
  if (await collection.indexExists(name)) await collection.dropIndex(name);
}
