import { expect } from "@std/expect";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { getMongoResource } from "@/lib/mongo/core.server.ts";
import { buildSummarizationPendingQuery } from "#/workers/summarization.ts";

Deno.test(
  "summary batches find completed clips behind a full page of open clips",
  withFixtures(["Admin", "Mongo"], async (admin, { db }) => {
    const mongo = await getMongoResource(admin);
    const start = new Date(1_000);
    const end = new Date(5_000);
    const clips = [
      ...Array.from({ length: 8 }, () => [{ start }]),
      [{ end }],
      [{ start, end: null }],
      [{ start: "invalid", end }],
      [{ start, end: start }],
      [{ start: end, end: start }],
      [{ start, end }, { start, end }],
      [{ start, end }],
      [{ start: start.toISOString(), end: end.toISOString() }],
    ];
    await db.collection("objects").insertMany(
      clips.map((timeRanges, index) => ({
        isConversation: true,
        updatedAt: new Date(100_000 - index),
        timeRanges,
      })),
    );
    const query = buildSummarizationPendingQuery();
    expect(await mongo({ action: "count", collection: "objects", query }))
      .toBe(2);
    const page = await mongo({
      action: "find",
      collection: "objects",
      query,
      options: { sort: { updatedAt: -1 }, limit: 1 },
    });
    expect(page).toMatchObject([{ timeRanges: [{ start, end }] }]);
  }),
);
