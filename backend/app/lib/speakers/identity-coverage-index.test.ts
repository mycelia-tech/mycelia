import { expect } from "@std/expect";
import { ObjectId } from "bson";
import type { Auth } from "@/lib/auth/core.server.ts";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { down, up } from "#/migrations/0098_speaker_identity_coverage.ts";

Deno.test(
  "coverage check respects both frozen cutoffs without fetching projections",
  withFixtures(["Admin", "Mongo"], async (_auth: Auth, { db }) => {
    const projections = db.collection("speaker_identity_projections");
    const partition = {
      modelSetId: "set",
      runId: "run",
      embeddingSpaceId: "space",
    };
    const start = new Date(1000);
    const cutoff = new Date(2000);
    const segmentId = new ObjectId();
    await projections.insertMany([
      { ...partition, segmentId, start },
      { ...partition, segmentId: new ObjectId(), start },
      { ...partition, segmentId: ObjectId.createFromTime(0), start: cutoff },
      {
        ...partition,
        runId: "other",
        segmentId: ObjectId.createFromTime(1),
        start,
      },
    ]);
    await up(db);
    await up(db);
    const match = {
      ...partition,
      segmentId: { $lte: segmentId },
      start: { $lt: cutoff },
    };
    const hint = "speaker_identity_coverage_check";
    expect(await projections.countDocuments(match, { hint })).toBe(1);
    const plan = await projections.aggregate(
      [{ $match: match }, { $count: "n" }],
      { hint },
    ).explain("executionStats");
    const stats = plan.executionStats ?? plan.stages[0].$cursor.executionStats;
    expect(stats.totalDocsExamined).toBe(0);
    await down(db);
    expect(await projections.indexExists(hint)).toBe(false);
    expect(await projections.countDocuments({})).toBe(4);
  }),
);
