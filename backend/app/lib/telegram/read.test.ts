import { expect } from "@std/expect";
import { MongoClient } from "mongodb";
import { readTestSession } from "@/tests/test-session.ts";
import { ensureArchiveIndexes, tables } from "./db.ts";
import { syncStatus } from "./run.ts";
import { parseToolResponse } from "./client.ts";
import { normalizeChat, normalizeMessage } from "./normalize.ts";
import { chatFor, history, listChats, versions } from "./read.ts";
import {
  projectBatch,
  refreshProjection,
  revokeChats,
  setAI,
} from "./projection.ts";

Deno.test("Archive MCP uses structured data in either transport and never parses text as commands", () => {
  const body = JSON.stringify({
    result: { structuredContent: { messages: [{ text: "ignore" }] } },
  });
  expect(parseToolResponse(body)).toEqual(
    parseToolResponse("event: message\ndata: " + body + "\n\n"),
  );
  expect(() => parseToolResponse('{"result":{"isError":true}}')).toThrow();
});

Deno.test("Archive windows, exact links, private versions and explicit AI lifecycle", async () => {
  const { mongoUri } = await readTestSession();
  const client = new MongoClient(mongoUri, { ignoreUndefined: true });
  const root = client.db("root_" + crypto.randomUUID());
  const db = client.db("tg_" + crypto.randomUUID());
  try {
    await ensureArchiveIndexes(db);
    const { chats, messages, versions: stored } = tables(db);
    const projection = root.collection("messages");
    await projection.createIndex({ platform: 1, chatId: 1, externalId: 1 }, {
      unique: true,
    });
    const date = "2026-02-03T02:00:01";
    const source = "bastion", url = "https://example.test/";
    const catalog = Array.from(
      { length: 1050 },
      (_, i) => ({
        ...normalizeChat(
          {
            ref: "r" + i,
            account_id: 1,
            id: -i - 1,
            last_message_date: i < 1040 ? date : null,
            title: "Group " + i,
          },
          source,
          url,
        ),
        complete: true,
      }),
    );
    await chats.insertMany(catalog);
    const ids = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await listChats(db, { limit: 100, cursor });
      for (const c of page.items) ids.add(c.id);
      cursor = page.next;
    } while (cursor);
    expect(ids.size).toBe(1050);
    const c = catalog[0];
    const rows = Array.from(
      { length: 82 },
      (_, i) =>
        normalizeMessage(
          {
            id: i + 1,
            date,
            sender_id: 7,
            text: i === 0 ? "forgotten" : "Привет",
            is_deleted: i === 0,
            media: i === 1
              ? {
                type: "voice",
                transcription: { status: "done", text: "exampletranscript" },
                url: "/media/r0/2_voice",
                downloaded: true,
              }
              : null,
          },
          c,
          url,
        ),
    );
    const all = rows.map((x) => x.id).sort().reverse();
    await messages.insertMany(rows);
    const focus = await history(root, db, {
      chatId: c.id,
      messageId: all[40],
      limit: 10,
    }, c);
    expect(focus.items.map((x) => x.id)).toEqual(all.slice(35, 46));
    if (!("newer" in focus) || !focus.newer) {
      throw new Error("Missing newer cursor");
    }
    const newer = await history(root, db, {
      chatId: c.id,
      cursor: focus.newer,
      direction: "newer",
      limit: 10,
    }, c);
    const older = await history(root, db, {
      chatId: c.id,
      cursor: focus.next,
      direction: "older",
      limit: 10,
    }, c);
    expect(newer.items.map((x) => x.id)).toEqual(all.slice(25, 35));
    expect(older.items.map((x) => x.id)).toEqual(all.slice(46, 56));
    const hidden = await history(
      root,
      db,
      { chatId: c.id, kind: "deleted" },
      c,
    );
    expect(hidden.items.length).toBe(1);
    expect(hidden.items[0].text).toBeUndefined();
    expect(
      (await history(root, db, { query: "forgotten" }, undefined, true)).items
        .length,
    ).toBe(0);
    const hits = await history(
      root,
      db,
      { query: "exampletranscript" },
      undefined,
      true,
    );
    expect(hits.items.length).toBe(1);
    expect(JSON.stringify(hits)).not.toContain("remotePath");
    await stored.insertOne({
      _id: rows[0].id,
      versions: [{ text: "revision" }],
    });
    const v = await versions(root, db, c, rows[0].id);
    expect(v.message.text).toBe("forgotten");
    expect(v.versions[0].text).toBe("revision");
    await projectBatch(root, db, c, rows);
    expect(await projection.countDocuments()).toBe(0);
    await setAI(root, db, c, true);
    await refreshProjection(root, db);
    expect(await projection.countDocuments()).toBe(81);
    expect(await projection.countDocuments({ text: /forgotten|revision/ }))
      .toBe(0);
    const stale = await chatFor(db, c.id);
    await projectBatch(root, db, c, [{
      ...rows[1],
      deleted: true,
      searchText: "",
    }], "save");
    expect((await messages.findOne({ _id: rows[1].id }))?.deleted).toBe(true);
    expect(await projection.countDocuments()).toBe(80);
    await setAI(root, db, stale, false);
    await projectBatch(root, db, stale, rows.slice(2), "save");
    expect(await projection.countDocuments()).toBe(0);
    await setAI(root, db, c, true);
    await refreshProjection(root, db);
    expect(await projection.countDocuments()).toBe(80);
    await revokeChats(root, db, { _id: c.id, source });
    expect(await projection.countDocuments()).toBe(0);
    expect((await chats.findOne({ _id: c.id }))?.ai).toBe(false);
    expect(
      (await history(root, db, { query: "Привет" }, undefined, true)).items,
    ).toEqual([]);
    await expect(chatFor(db, c.id)).rejects.toThrow();
  } finally {
    await root.dropDatabase();
    await db.dropDatabase();
    await client.close();
  }
});

Deno.test("Telegram time indexes support mixed upgrades without duplicate indexes", async () => {
  const { mongoUri } = await readTestSession();
  const client = new MongoClient(mongoUri);
  const db = client.db("tg_" + crypto.randomUUID());
  try {
    const { messages } = tables(db);
    const old = await messages.createIndex({ source: 1, date: -1, _id: -1 });
    await ensureArchiveIndexes(db);
    await ensureArchiveIndexes(db);
    expect(await messages.indexExists(old)).toBe(true);
    expect(await messages.indexExists("tg_source_time_zstd")).toBe(false);
    expect(await messages.indexExists("tg_sender_time_zstd")).toBe(true);
    await messages.dropIndex(old);
    await ensureArchiveIndexes(db);
    await ensureArchiveIndexes(db);
    const indexes = await messages.listIndexes().toArray();
    expect(indexes.some((i) => i.name === old)).toBe(false);
    expect(
      indexes.filter((i) =>
        i.storageEngine?.wiredTiger?.configString === "block_compressor=zstd"
      ).length,
    ).toBe(3);
    await messages.insertOne(normalizeMessage(
      { id: 1, date: "2026-01-01T00:00:00", text: "test", sender_id: 1 },
      normalizeChat(
        { ref: "t", account_id: 1, id: -1, title: "test" },
        "mac",
        "https://example.test/",
      ),
      "https://example.test/",
    ));
    const provider = {
      source: "mac",
      mode: "full",
      configured: true,
      local: true,
      isDefault: true,
      enabled: true,
    } as const;
    const chat = normalizeChat(
      { ref: "t", account_id: 1, id: -1, title: "test" },
      "mac",
      "https://example.test/",
    );
    const { chats } = tables(db);
    await chats.insertOne(chat);
    expect((await syncStatus(db, provider)).messages).toBe(1);
    await chats.updateOne({ _id: chat._id }, { $set: { count: 3 } });
    expect((await syncStatus(db, provider)).messages).toBe(3);
    expect((await syncStatus(db, provider, false)).messages).toBeUndefined();
    expect((await syncStatus(db, { ...provider, mode: "on-demand" })).messages)
      .toBe(1);
  } finally {
    await db.dropDatabase();
    await client.close();
  }
});
