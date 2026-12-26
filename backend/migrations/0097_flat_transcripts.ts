import type { Db } from "mongodb";
import { ensureIndexExists } from "@/utils/migrations.ts";

async function replaceLookup(db: Db, flatOnly: boolean) {
  const previous = "legacy_transcript_lookup";
  const narrowed = "flat_transcripts_by_date";
  const collection = db.collection("transcriptions");
  await ensureIndexExists(db, "transcriptions", { start: -1, _id: -1 }, {
    name: flatOnly ? narrowed : previous,
    partialFilterExpression: {
      text: { $type: "string" },
      ...(flatOnly ? { segments: { $in: [null, []] } } : {}),
    },
  });
  const obsolete = flatOnly ? previous : narrowed;
  if (await collection.indexExists(obsolete)) await collection.dropIndex(obsolete);
}

export const up = (db: Db) => replaceLookup(db, true);
export const down = (db: Db) => replaceLookup(db, false);
