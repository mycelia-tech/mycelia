import { expect } from "@std/expect";
import { Auth } from "@/lib/auth/core.server.ts";
import { getObjectsResource } from "./resource.server.ts";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { getMongoResource } from "@/lib/mongo/core.server.ts";
import { correctObjectListCategories } from "@/lib/mongo/changeStream.worker.ts";
import { buildUntypedScanFilters } from "#/workers/entityTyping.ts";
import catalogJob from "#/workers/objectListCatalogBackfill.ts";
import { up as upgradeCatalog, down as downgradeCatalog } from "#/migrations/0104_entity_typing_catalog.ts";
import { OBJECT_LIST_INDEXES } from "../../../migrations/0051_object_list_catalog.ts";

async function warmMongo(db: any): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await db.command({ ping: 1 });
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw lastError;
}

Deno.test(
  "object list catalog preserves section semantics and cursor pagination",
  withFixtures(["Admin", "Mongo"], async (admin: Auth, { db }) => {
    await warmMongo(db);
    await Promise.all([
      db.collection("objects").createIndex(
        { "relationship.subject": 1 },
        { name: "relationship_subject_1", sparse: true },
      ),
      db.collection("objects").createIndex(
        { "relationship.object": 1 },
        { name: "relationship_object_1", sparse: true },
      ),
    ]);
    const objects = getObjectsResource(admin);
    const alpha = await objects({
      action: "create",
      object: {
        name: "Alpha",
        isPerson: true,
        isEvent: true,
        customPayload: "must not be returned by listCards",
        metadata: { internal: "must not be returned by listCards" },
      },
    });
    const beta = await objects({
      action: "create",
      object: {
        name: "Beta",
        details: "endpoint details must not be nested in relationship cards",
        isPerson: true,
      },
    });
    await objects({
      action: "create",
      object: { name: "Gamma", isPerson: true },
    });
    const tag = await objects({
      action: "create",
      object: { name: "Important", isTag: true },
    });
    await objects({
      action: "create",
      object: {
        name: "tagged",
        isRelationship: true,
        relationship: {
          subject: alpha.insertedId,
          object: tag.insertedId,
          symmetrical: false,
        },
      },
    });
    await objects({
      action: "create",
      object: {
        name: "knows",
        isRelationship: true,
        relationship: {
          subject: alpha.insertedId,
          object: beta.insertedId,
          symmetrical: false,
        },
      },
    });

    const first = await objects({
      action: "listCards",
      section: "person",
      sort: "name",
      limit: 2,
    });
    expect(first.items.map((item: any) => item.name)).toEqual([
      "Alpha",
      "Beta",
    ]);
    expect(first.items[0].tags.map((item: any) => item.name)).toEqual([
      "Important",
    ]);
    expect(first.items[0]._listCategories).toBeUndefined();
    expect(first.items[0].customPayload).toBeUndefined();
    expect(first.items[0].metadata).toBeUndefined();
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toEqual(expect.any(String));

    const second = await objects({
      action: "listCards",
      section: "person",
      sort: "name",
      cursor: first.nextCursor,
      limit: 2,
    });
    expect(second.items.map((item: any) => item.name)).toEqual(["Gamma"]);
    expect(second.hasMore).toBe(false);

    const tagged = await objects({
      action: "listCards",
      section: "person",
      filters: { tagIds: [tag.insertedId.toString()], tagMode: "and" },
      limit: 9,
    });
    expect(tagged.items.map((item: any) => item.name)).toEqual(["Alpha"]);

    const tagOptions = await objects({
      action: "listTagOptions",
      ids: [tag.insertedId.toString()],
      limit: 1,
    });
    expect(tagOptions.items.map((item: any) => item.name)).toEqual([
      "Important",
    ]);
    expect(tagOptions.items[0]._listCategories).toBeUndefined();

    const relationships = await objects({
      action: "listCards",
      section: "relationship",
      sort: "name",
      limit: 9,
    });
    const knows = relationships.items.find((item: any) =>
      item.name === "knows"
    );
    expect(knows.subjectObject.name).toBe("Alpha");
    expect(knows.objectObject.name).toBe("Beta");
    expect(knows.subjectObject.customPayload).toBeUndefined();
    expect(knows.objectObject.details).toBeUndefined();

    const split = await objects({
      action: "split",
      sourceId: alpha.insertedId.toString(),
      newObject: { name: "Alpha split" },
      edgeIdsToMove: [],
      aliasesToMove: [],
      version: 1,
    });
    const splitDoc = await objects({
      action: "get",
      id: split.newId.toString(),
    });
    expect(splitDoc._listCategories).toBeUndefined();
    expect(
      (await db.collection("objects").findOne({ _id: split.newId }))
        ?._listCategories,
    ).toEqual(["person", "event"]);
    const merged = await objects({
      action: "merge",
      winnerId: alpha.insertedId.toString(),
      loserIds: [split.newId.toString()],
      version: 2,
    });
    expect(merged.winner._listCategories).toBeUndefined();
    expect(
      (await db.collection("objects").findOne({ _id: alpha.insertedId }))
        ?._listCategories,
    ).toEqual(["person", "event"]);

    const updated = await objects({
      action: "update",
      id: beta.insertedId.toString(),
      version: 1,
      field: "isPerson",
      value: null,
    });
    expect(updated._listCategories).toBeUndefined();
    expect(
      (await db.collection("objects").findOne({ _id: beta.insertedId }))
        ?._listCategories,
    ).toEqual(["other"]);

    await expect(objects({
      action: "create",
      object: {
        name: "Rejected internal field",
        _listCategories: ["person"],
      },
    } as any)).rejects.toThrow("Internal object projection fields");
    await expect(objects({
      action: "create",
      object: {
        name: "Rejected dotted internal field",
        "_listCategories.0": "person",
      },
    } as any)).rejects.toThrow("Internal object projection fields");
    await expect(objects({
      action: "update",
      id: beta.insertedId.toString(),
      version: 2,
      field: "_listCategories",
      value: ["person"],
    } as any)).rejects.toThrow("Internal object projection fields");

    const repair = await objects({
      action: "repairListCatalog",
      batchSize: 1000,
    });
    expect(repair.ready).toBe(true);
    expect(OBJECT_LIST_INDEXES.map((index) => index.name)).toEqual([
      "objects_list_category_updated_v1",
      "objects_list_category_name_v1",
      "objects_list_category_created_v1",
      "objects_starred_updated_v1",
    ]);
  }),
);

Deno.test(
  "object counts expose independent freshness and preserve orphan values",
  withFixtures(["Admin", "Mongo"], async (admin: Auth, { db }) => {
    await warmMongo(db);
    const objects = getObjectsResource(admin);
    const linked = await objects({
      action: "create",
      object: { name: "Linked", isPerson: true },
    });
    const target = await objects({
      action: "create",
      object: { name: "Target", isPlace: true },
    });
    await objects({ action: "create", object: { name: "Orphan" } });
    await objects({
      action: "create",
      object: {
        name: "visits",
        isRelationship: true,
        relationship: {
          subject: linked.insertedId,
          object: target.insertedId,
          symmetrical: false,
        },
      },
    });

    const [counts, ...joined] = await Promise.all(
      Array.from(
        { length: 10 },
        () => objects({ action: "getCounts", forceRefresh: true }),
      ),
    );
    expect(counts.person).toBe(1);
    expect(counts.place).toBe(1);
    expect(counts.other).toBe(1);
    expect(counts.orphaned).toBe(1);
    expect(counts.meta.typeCounts.status).toBe("fresh");
    expect(counts.meta.orphaned.status).toBe("fresh");
    expect(joined.every((row: any) => row.orphaned === 1)).toBe(true);
  }),
);

Deno.test(
  "entity typing backlog follows the stored marker, including other results and manual flags",
  withFixtures(["Admin", "Mongo"], async (admin: Auth, { db }) => {
    await warmMongo(db);
    const objects = getObjectsResource(admin);
    const { insertedId } = await objects({
      action: "create",
      object: {
        name: "Example",
        metadata: { aiProvenance: { source: "original" } },
      },
    });
    const id = insertedId.toString();
    const marker = "metadata.aiProvenance.entityTyping";
    const other = { task: "entity_typing", type: "other", setFlag: null };
    const pending = () =>
      db.collection("objects").countDocuments({
        _id: insertedId,
        _entityTypingPending: true,
      });
    let { version } = await objects({ action: "get", id });
    async function update(field: string, value: unknown) {
      const result = await objects({
        action: "update",
        id,
        version,
        field,
        value,
      });
      version = result.version;
      return result;
    }

    expect(await pending()).toBe(1);
    const classified = await update(marker, other);
    expect(classified.metadata.aiProvenance).toEqual({
      source: "original",
      entityTyping: other,
    });
    const stored = await db.collection("objects").findOne({ _id: insertedId });
    expect(stored?._listCategories).toEqual(["other"]);
    expect(await pending()).toBe(0);
    await update(marker, null);
    expect(await pending()).toBe(1);
    await update("metadata.aiProvenance", { entityTyping: other });
    expect(await pending()).toBe(0);
    await update("metadata", {});
    expect(await pending()).toBe(1);
    await update(marker + ".type", "other");
    expect(await pending()).toBe(0);
    await update(marker + ".type", null);
    expect(await pending()).toBe(0); // MongoDB preserves the empty parent.
    await update("isPlace", false);
    await update(marker, null);
    expect(await pending()).toBe(0);
    await update("isPlace", null);
    expect(await pending()).toBe(1);
    await update("isPlace", true);
    expect(await pending()).toBe(0);
  }),
);

Deno.test(
  "v2 upgrade discards the old cursor, resumes batches and only publishes a verified backlog",
  withFixtures(["Admin", "Mongo"], async (admin: Auth, { db }) => {
    await warmMongo(db);
    const mongo = getMongoResource(admin);
    const objects = getObjectsResource(admin);
    const rows = db.collection("objects");
    const state = db.collection("object_list_state");
    const snapshots = db.collection("jobs_dashboard_snapshots");
    const catalog = { _id: "catalog" };
    const saved = { _id: "exact_backlog:v1" };
    const updatedAt = new Date(1);
    const classified = {
      name: "Already processed",
      _listCategories: ["other"],
      _entityTypingPending: true,
      metadata: { aiProvenance: { entityTyping: { type: "other" } } },
      updatedAt,
    };
    const { insertedIds } = await rows.insertMany([
      classified,
      { name: "Unprocessed" },
      { name: "Manual", isPerson: false },
      { name: "  " },
      { name: "Marker", metadata: { aiProvenance: { entityTyping: null } } },
    ]);
    await state.insertOne({
      ...catalog,
      schemaVersion: 2,
      ready: true,
      entityTypingReady: true,
      lastBackfilledId: insertedIds[4],
    });
    await snapshots.insertOne({
      ...saved,
      data: {
        backlogs: {
          entity_typing: {
            ready: 23,
            readyStatus: "exact",
            readyAsOf: new Date(),
          },
          tagger: { ready: 4 },
        },
      },
    });
    const pending = () =>
      catalogJob.hasPendingWork!({ mongo, reason: "startup" });
    const step = () => objects({ action: "repairListCatalog", batchSize: 2 });
    await upgradeCatalog(db);
    expect(await pending()).toBe(1);
    expect(await state.findOne(catalog)).toMatchObject({
      schemaVersion: 3,
      entityTypingReady: false,
      lastBackfilledId: null,
    });
    expect((await snapshots.findOne(saved))?.data.backlogs).toMatchObject({
      entity_typing: { ready: null, readyStatus: "unavailable" },
      tagger: { ready: 4 },
    });
    expect(await step()).toMatchObject({ processed: 2, ready: false });
    await upgradeCatalog(db);
    expect(await pending()).toBe(1);
    expect((await state.findOne(catalog))?.lastBackfilledId).toEqual(
      insertedIds[1],
    );
    expect(await rows.findOne({ _id: insertedIds[0] })).toMatchObject({
      _entityTypingPending: false,
      updatedAt,
      metadata: classified.metadata,
    });
    expect(await step()).toMatchObject({ processed: 2, ready: false });
    // Interleave drift behind the cursor. Category parity alone cannot catch this.
    await rows.updateOne({ _id: insertedIds[0] }, {
      $set: { _entityTypingPending: true },
    });
    expect(await step()).toMatchObject({
      ready: false,
      lastBackfilledId: null,
      validation: { pendingMismatched: 1 },
    });
    expect((await state.findOne(catalog))?.entityTypingReady).toBe(false);
    await step();
    await step();
    expect(await step()).toMatchObject({
      ready: true,
      validation: { pendingMismatched: 0 },
    });
    expect(await pending()).toBe(0);
    const scan = await rows.find(buildUntypedScanFilters(false)).toArray();
    const flagged = await rows.find({ _entityTypingPending: true }).toArray();
    expect(flagged).toEqual(scan);
    expect(flagged.map((row: any) => row.name)).toEqual(["Unprocessed"]);
    // Replaying this migration must not reset a validated catalog or a fresh metric.
    await snapshots.updateOne(saved, {
      $set: {
        "data.backlogs.entity_typing": {
          catalogSchemaVersion: 3,
          ready: 1,
          readyStatus: "exact",
        },
      },
    });
    await upgradeCatalog(db);
    expect((await state.findOne(catalog))?.entityTypingReady).toBe(true);
    expect((await snapshots.findOne(saved))?.data.backlogs.entity_typing.ready)
      .toBe(1);
    await downgradeCatalog(db);
    expect(await state.findOne(catalog)).toMatchObject({
      schemaVersion: 2,
      entityTypingReady: false,
      lastBackfilledId: null,
    });
    await upgradeCatalog(db);
    expect(await pending()).toBe(0);
    expect(await rows.countDocuments()).toBe(5);
  }),
);

Deno.test(
  "catalog corrector rechecks typing inputs before repairing external writes",
  withFixtures(["Admin", "Mongo"], async (admin: Auth, { db }) => {
    const objects = getObjectsResource(admin);
    const rows = db.collection("objects");
    const { insertedId } = await objects({
      action: "create",
      object: { name: "Unclassified" },
    });
    const before = await rows.findOne({ _id: insertedId });
    const marker = "metadata.aiProvenance.entityTyping";
    await rows.updateOne({ _id: insertedId }, {
      $set: { [marker]: { type: "other" } },
    });
    const stale = { ...before, _entityTypingPending: false };
    await correctObjectListCategories(db, "update", stale);
    const corrected = await rows.findOne({ _id: insertedId });
    expect(corrected?._entityTypingPending).toBe(false);
    expect(corrected?.updatedAt).toEqual(before?.updatedAt);
    expect(await correctObjectListCategories(db, "update", corrected)).toBe(
      false,
    );
    await expect(objects({
      action: "update",
      id: String(insertedId),
      version: 1,
      field: "_entityTypingPending",
      value: true,
    })).rejects.toThrow("Internal object projection fields");
  }),
);

Deno.test(
  "catalog validation and the typing scan agree on Unicode whitespace",
  withFixtures(["Admin", "Mongo"], async (admin: Auth, { db }) => {
    await warmMongo(db);
    const rows = db.collection("objects");
    const names = [
      "\t\n\v\f\r ", "\u00a0", "\u1680", "\u2000", "\u2007", "\u200a",
      "\u2028", "\u2029", "\u202f", "\u205f", "\u3000", "\ufeff",
      "\u00a0Задача\u202f", "会议", "A", "\u200b",
    ];
    await rows.insertMany(names.map((name) => ({ name })));
    const expected = names.filter((name) => name.trim() !== "").sort();
    const result = await getObjectsResource(admin)({
      action: "repairListCatalog",
      batchSize: 100,
    });
    expect(result).toMatchObject({
      ready: true,
      validation: { pendingMismatched: 0 },
    });
    for (const query of [
      buildUntypedScanFilters(false),
      buildUntypedScanFilters(true),
      { _entityTypingPending: true },
    ]) {
      const hits = await rows.find(query).toArray();
      expect(hits.map((row: any) => row.name).sort()).toEqual(expected);
    }
  }),
);
