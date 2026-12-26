import type { Db } from "mongodb";
import { ensureIndexExists } from "@/utils/migrations.ts";

const indexes = [
  ["speaker_identity_projections", "voice_profile_segments", {
    modelSetId: 1,
    resolution: 1,
    complete: 1,
    profileId: 1,
    segmentId: -1,
  }],
  ["objects", "voice_person_name", { isPerson: 1, name: 1, _id: 1 }, {
    isPerson: true,
  }],
  ["transcriptions", "legacy_transcript_lookup", { start: -1, _id: -1 }, {
    text: { $type: "string" },
  }],
  ["diarizations", "voice_recording_intervals", {
    original_id: 1,
    lifecycleStatus: 1,
    start: 1,
    end: 1,
    _id: 1,
  }],
] as const;

export async function up(db: Db) {
  for (const [collection, name, keys, partialFilterExpression] of indexes) {
    await ensureIndexExists(
      db,
      collection,
      keys,
      partialFilterExpression ? { name, partialFilterExpression } : { name },
    );
  }
}

export async function down(db: Db) {
  for (const [collection, name] of indexes) {
    const c = db.collection(collection);
    if (await c.indexExists(name)) await c.dropIndex(name);
  }
}
