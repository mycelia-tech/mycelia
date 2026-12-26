import type { Db } from "mongodb";
import { ensureIndexExists } from "@/utils/migrations.ts";

const collection = "speaker_identity_projections";
const name = "speaker_identity_coverage_check";

// The worker reconciles each frozen partition by both segment ID and the
// recording time cutoff. Include start so the count can stay in the index.
export async function up(db: Db) {
  await ensureIndexExists(db, collection, {
    modelSetId: 1,
    runId: 1,
    embeddingSpaceId: 1,
    segmentId: 1,
    start: 1,
  }, { name });
}

export async function down(db: Db) {
  const projections = db.collection(collection);
  if (await projections.indexExists(name)) await projections.dropIndex(name);
}
