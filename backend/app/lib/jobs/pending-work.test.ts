import { expect } from "@std/expect";
import { sift } from "@/lib/mongo/core.server.ts";
import { hasIndexedPendingWork, pendingWorkChangeFilter } from "./pending-work.ts";

Deno.test("pending-work lookup uses a bounded indexed find", async () => {
  const calls: any[] = [];
  const result = await hasIndexedPendingWork(async (input) => {
    calls.push(input);
    return [{ _id: "pending" }];
  }, {
    collection: "items",
    query: { state: "ready" },
    hint: "items_pending_v1",
  });

  expect(result).toBe(true);
  expect(calls).toEqual([{
    action: "find",
    collection: "items",
    query: { state: "ready" },
    options: {
      projection: { _id: 1 },
      limit: 1,
      hint: "items_pending_v1",
    },
  }]);
});

Deno.test("pending-work lookup returns false for an empty cursor", async () => {
  expect(
    await hasIndexedPendingWork(async () => [], {
      collection: "items",
      query: { state: "ready" },
    }),
  ).toBe(false);
});

Deno.test("audio workers accept metadata-only inserts and relevant field updates", () => {
  const change = (operationType: string, ...changedFields: string[]) => ({
    event: "mongo.change",
    data: { operationType, documentId: "id", changedFields },
  });
  const vad = sift(pendingWorkChangeFilter());
  const sequence = sift(pendingWorkChangeFilter("vad", "vad.has_speech"));
  const ready = sift(pendingWorkChangeFilter("state"));
  for (const matches of [vad, sequence, ready]) {
    expect(matches(change("insert"))).toBe(true);
    expect(matches(change("replace"))).toBe(true);
    expect(matches(change("delete"))).toBe(false);
    expect(matches(change("update", "updatedAt"))).toBe(false);
  }
  expect(vad(change("update", "vad.has_speech"))).toBe(false);
  expect(sequence(change("update", "vad.has_speech", "vad.prob"))).toBe(true);
  expect(sequence(change("update", "vad"))).toBe(true);
  expect(ready(change("update", "state"))).toBe(true);
});
