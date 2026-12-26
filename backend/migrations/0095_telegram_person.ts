import type { Db } from "mongodb";
import { ensureIndexExists } from "@/utils/migrations.ts";
const name = "telegram_person_lookup";
export async function up(db: Db) {
  await ensureIndexExists(db, "objects", { "messenger.telegram.id": 1 }, {
    name,
    sparse: true,
  });
}
export async function down(db: Db) {
  const c = db.collection("objects");
  if (await c.indexExists(name)) await c.dropIndex(name);
}
