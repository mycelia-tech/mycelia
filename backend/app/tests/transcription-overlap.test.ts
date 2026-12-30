import { expect } from "@std/expect";
import type { Db } from "mongodb";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { down, up } from "#/migrations/0100_transcription_overlap.ts";
import * as recent from "#/migrations/0101_recent_transcription_overlap.ts";

Deno.test(
  "compound transcript index keeps interval boundaries and long overlaps",
  withFixtures(["Mongo"], async ({ db }: { db: Db }) => {
    const c = db.collection("transcriptions");
    await c.createIndex({ start: 1 });
    await c.insertMany(
      [[0, 10], [0, 100], [10, 20], [15, 22], [20, 30]].map(([start, end]) => ({
        start: new Date(start),
        end: new Date(end),
      })),
    );
    await up(db);
    await up(db);
    await recent.up(db);
    await recent.up(db);
    const q = { start: { $lt: new Date(20) }, end: { $gt: new Date(10) } };
    for (const limit of [1000, 5000]) {
      for (
        const hint of [
          "transcriptions_start_end_v1",
          "transcriptions_end_start_v1",
          null,
        ]
      ) {
        const cursor = c.find(q).sort({ start: 1 }).limit(limit);
        const docs = await (hint ? cursor.hint(hint) : cursor).toArray();
        expect(docs.map((d) => +d.start)).toEqual([0, 10, 15]);
      }
    }
    await recent.down(db);
    expect(await c.indexExists("transcriptions_end_start_v1")).toBe(false);
    await down(db);
    expect(await c.indexExists("start_1")).toBe(true);
    expect(await c.indexExists("transcriptions_start_end_v1")).toBe(false);
  }),
);
