import { expect } from "@std/expect";
import { type Filter, MongoClient } from "mongodb";
import { readTestSession } from "@/tests/test-session.ts";
import { type ChatDoc, type MessageDoc } from "./normalize.ts";
import { syncChat, syncTelegram } from "./sync.ts";

class Fixture {
  publicUrl = "https://viewer.example/";
  date = "2026-12-12T12:00:00.123456";
  rows = Array.from({ length: 255 }, (_, i) => ({
    id: 255 - i,
    chat_id: -42,
    date: this.date,
    sender_id: 7,
    text: "message " + (255 - i),
    version_count: i === 1 ? 1 : 0,
    is_deleted: 0,
  }));
  statsDate = this.date;
  revoked = false;
  hasEvent = false;
  folder = true;
  reads = 0;
  async get(path: string, params: Record<string, any> = {}) {
    const chat = {
      ref: "chat",
      account_id: 1,
      id: -42,
      title: "Fixture",
      type: "group",
      last_synced_message_id: this.rows[0].id,
      last_message_date: this.date,
    };
    if (path === "/api/chats") {
      return this.revoked
        ? { chats: [], total: 0 }
        : { chats: [chat], total: 1 };
    }
    if (path === "/api/chats/chat" && !this.revoked) return chat;
    if (path === "/api/folders") {
      return {
        folders: this.folder ? [{ id: 3, title: "Folder", chat_count: 1 }] : [],
      };
    }
    if (path === "/api/changes") {
      return {
        changes: this.hasEvent
          ? [{ chat: { ref: "chat" }, message_id: 254 }]
          : [],
      };
    }
    if (path === "/api/chats/chat/messages/254/versions") {
      return [{ text: "first draft", message_id: 254 }];
    }
    if (path === "/api/chats/chat/stats") {
      return {
        messages: this.rows.length,
        first_message_date: this.date,
        last_message_date: this.statsDate,
      };
    }
    if (path === "/api/chats/chat/messages") {
      this.reads++;
      if (params.before_date) expect(params.before_date).toBe(this.date);
      return this.rows.filter((row) =>
        !params.before_id || row.id < params.before_id
      ).slice(0, params.limit);
    }
    throw new Error("Unexpected request " + path);
  }
}

Deno.test("Telegram archive resumes a durable page, reconciles changes and revokes missing grants", async () => {
  const { mongoUri } = await readTestSession();
  const client = new MongoClient(mongoUri, { ignoreUndefined: true });
  const db = client.db("archive_test_" + crypto.randomUUID());
  const archive = new Fixture();
  const opts = { db, client: archive, source: "bastion" as const, maxPages: 1 };
  const chats = db.collection<ChatDoc>("chats");
  const messages = db.collection<MessageDoc>("messages");
  const state = db.collection<
    { _id: string; lastCatalog: string; lastDelta: string }
  >("state");
  try {
    await syncTelegram(opts);
    expect(await messages.countDocuments()).toBe(250);
    expect((await chats.findOne({}))?.cursor?.id).toBe(6);
    expect((await chats.findOne({}))?.folders).toEqual([3]);
    expect(await db.collection("versions").countDocuments()).toBe(1);
    // A projection rejection leaves the cursor untouched. A replay must
    // update those same five rows, including when the worker has restarted.
    await expect(syncTelegram({
      ...opts,
      onMessages: async () => {
        throw new Error("simulated crash");
      },
    }))
      .rejects.toThrow("simulated crash");
    expect((await chats.findOne({}))?.cursor?.id).toBe(6);
    await chats.updateOne({}, { $unset: { retryAt: "" } });
    await syncTelegram(opts);
    expect(await messages.countDocuments()).toBe(255);
    const chat = await chats.findOne({});
    expect(chat?.verified).toBe(true);
    expect(chat?.complete).toBe(true);

    archive.rows[1].is_deleted = 1;
    archive.hasEvent = true;
    archive.rows.unshift({ ...archive.rows[0], id: 256 });
    archive.statsDate = "2026-12-12T13:00:00";
    await state.updateOne({ _id: "bastion" }, { $unset: { lastDelta: "" } });
    await syncTelegram(opts);
    expect(await messages.countDocuments()).toBe(256);
    expect((await messages.findOne({ messageId: 254 }))?.searchText).toBe("");
    expect((await chats.findOne({}))?.mismatch).toBe(true);
    await chats.updateOne({}, { $set: { ai: true } });
    archive.folder = false;
    archive.revoked = true;
    await state.updateOne({ _id: "bastion" }, { $unset: { lastCatalog: "" } });
    await syncTelegram(opts);
    expect((await chats.findOne({}))?.revoked).toBe(true);
    expect((await chats.findOne({}))?.ai).toBe(false);
    expect((await chats.findOne({}))?.folders).toEqual([]);

    archive.revoked = false;
    archive.statsDate = archive.date;
    const mac = { ...opts, source: "mac" as const, mode: "on-demand" as const };
    const reads = archive.reads;
    await syncTelegram(mac);
    expect(archive.reads).toBe(reads);
    await syncChat(mac, "chat");
    expect(await messages.countDocuments({ source: "mac" })).toBe(250);
    expect(await messages.countDocuments({ source: "bastion" })).toBe(256);
  } finally {
    await db.dropDatabase();
    await client.close();
  }
});

Deno.test("archive retries failed metadata separately, including during a multi-page burst", async () => {
  const { mongoUri } = await readTestSession();
  const client = new MongoClient(mongoUri, { ignoreUndefined: true });
  const db = client.db("archive_retry_" + crypto.randomUUID());
  const archive = new Fixture();
  const opts = { db, source: "bastion" as const, client: archive, maxPages: 1 };
  const messages = db.collection<MessageDoc>("messages");
  const chats = db.collection<ChatDoc>("chats");
  const state = db.collection<
    {
      _id: string;
      lastDelta?: string;
      retryFoldersAt?: string;
      retryChangesAt?: string;
    }
  >("state");
  const read = archive.get.bind(archive);
  archive.get = (path, query) => {
    if (
      ["/api/changes", "/api/folders"].includes(path) ||
      path.endsWith("/versions")
    ) {
      throw Object.assign(new Error("Temporarily unavailable"), {
        status: 503,
      });
    }
    return read(path, query);
  };
  try {
    await syncTelegram(opts);
    const warning = await state.findOne({});
    expect(warning?.retryChangesAt).toBeDefined();
    expect(warning?.retryFoldersAt).toBeDefined();
    expect((await messages.findOne({ messageId: 254 }))?.versionsRetryAt)
      .toBeDefined();
    await syncTelegram(opts);
    expect((await chats.findOne({}))?.verified).toBe(true);
    archive.get = read;
    await state.updateOne({}, {
      $set: { retryFoldersAt: "2000", retryChangesAt: "2000" },
    });
    await messages.updateOne({ messageId: 254 }, {
      $unset: { versionsRetryAt: "" },
    });
    await syncTelegram(opts);
    expect((await messages.findOne({ messageId: 254 }))?.needsVersions)
      .toBeUndefined();
    expect((await chats.findOne({}))?.folders).toEqual([3]);
    for (let id = 256; id <= 295; id++) {
      archive.rows.unshift({ ...archive.rows[0], id });
    }
    await state.updateOne({}, { $unset: { lastDelta: "" } });
    await syncTelegram(opts);
    expect((await chats.findOne({}))?.pendingHead).toBe(true);
    expect(await messages.countDocuments()).toBe(255 + 32);
    // Another message arrives before catch-up finished. It must not be
    // acknowledged by a cursor for a window that cannot include it.
    archive.rows.unshift({ ...archive.rows[0], id: 296 });
    await state.updateOne({}, { $unset: { lastDelta: "" } });
    await syncTelegram(opts);
    expect((await chats.findOne({}))?.pendingHead).toBe(true);
    await syncTelegram(opts);
    expect(await messages.countDocuments()).toBe(296);
    expect((await chats.findOne({}))?.pendingHead).toBe(false);
  } finally {
    await db.dropDatabase();
    await client.close();
  }
});

Deno.test("slow archive pages reduce only that chat's next request and keep the last committed cursor", async () => {
  const { mongoUri } = await readTestSession();
  const client = new MongoClient(mongoUri, { ignoreUndefined: true });
  const db = client.db("archive_slow_" + crypto.randomUUID());
  const archive = new Fixture();
  const opts = { db, source: "bastion" as const, client: archive, maxPages: 1 };
  const chats = db.collection<ChatDoc>("chats");
  const messages = db.collection<MessageDoc>("messages");
  try {
    await syncTelegram(opts);
    const read = archive.get.bind(archive);
    const limits: number[] = [];
    archive.get = (path, params = {}) => {
      if (path.endsWith("/messages")) {
        limits.push(params.limit);
        expect(params.before_chat_id).toBeUndefined();
        if (params.limit > 4) throw new DOMException("slow", "TimeoutError");
      }
      return read(path, params);
    };
    for (const pageLimit of [64, 16, 4]) {
      await syncTelegram(opts);
      const c = await chats.findOne({});
      expect(c?.pageLimit).toBe(pageLimit);
      expect(c?.cursor?.id).toBe(6);
      expect(await messages.countDocuments()).toBe(250);
      await chats.updateOne({}, { $unset: { retryAt: "" } });
    }
    await syncTelegram(opts);
    expect((await chats.findOne({}))?.cursor?.id).toBe(2);
    await syncTelegram(opts);
    expect(limits).toEqual([250, 64, 16, 4, 4]);
    expect((await chats.findOne({}))?.verified).toBe(true);
    expect(await messages.countDocuments()).toBe(255);
    // A merged timeline has two physical id domains and needs all three keys.
    await chats.updateOne({}, {
      $set: {
        oldRef: "old",
        oldPeer: -23,
        complete: false,
        cursor: { id: 2, date: archive.date, peer: -23 },
      },
    });
    let merged = false;
    archive.get = (path, params = {}) => {
      if (path.endsWith("/messages")) {
        merged = true;
        expect(params.before_chat_id).toBe(-23);
        expect(params.physical_only).toBe(false);
      }
      return read(path, params);
    };
    await syncTelegram(opts);
    expect(merged).toBe(true);
  } finally {
    await db.dropDatabase();
    await client.close();
  }
});

Deno.test("recent catalogue resumes beyond 150 active chats before acknowledging a delta", async () => {
  const { mongoUri } = await readTestSession();
  const client = new MongoClient(mongoUri, { ignoreUndefined: true });
  const db = client.db("archive_delta_" + crypto.randomUUID());
  const state = db.collection<
    {
      _id: string;
      lastDelta: string;
      lastCatalog: string;
      delta?: { start: string; offset: number } | null;
    }
  >("state");
  const start = new Date().toISOString();
  const previous = new Date(Date.now() - 30 * 60_000).toISOString();
  const offsets: number[] = [];
  const catalog = Array.from({ length: 850 }, (_, i) => ({
    ref: "c" + i,
    id: -1000 - i,
    account_id: 1,
    type: "group",
    last_message_date: i < 515 ? start : "2020-01-01T10:00:00",
  }));
  const archive = {
    publicUrl: "https://viewer.example/",
    async get(path: string, { offset, limit }: Record<string, any> = {}) {
      expect(path).toBe("/api/chats");
      offsets.push(offset);
      return {
        chats: catalog.slice(offset, offset + limit),
        total: catalog.length,
        has_more: offset + limit < catalog.length,
      };
    },
  };
  const opts = { db, source: "bastion" as const, client: archive, maxPages: 0 };
  try {
    await state.insertOne({
      _id: "bastion",
      lastDelta: previous,
      lastCatalog: start,
    });
    await syncTelegram(opts);
    const pending = await state.findOne({});
    expect(pending?.lastDelta).toBe(previous);
    expect(pending?.delta?.offset).toBe(426);
    await syncTelegram(opts);
    const finished = await state.findOne({});
    expect(finished?.lastDelta).toBe(pending?.delta?.start);
    expect(finished?.delta).toBeNull();
    expect(offsets).toEqual([0, 142, 284, 426]);
    expect(
      await db.collection<ChatDoc>("chats").countDocuments({ lastDate: start }),
    ).toBe(515);
  } finally {
    await db.dropDatabase();
    await client.close();
  }
});

Deno.test("burst catch-up shares a tick, a newly merged segment resets cursors, and loss of a grant is quarantined", async () => {
  const { mongoUri } = await readTestSession();
  const client = new MongoClient(mongoUri, { ignoreUndefined: true });
  const db = client.db("archive_migration_" + crypto.randomUUID());
  const state = db.collection<{ _id: string; lastDelta?: string }>("state");
  const chats = db.collection<ChatDoc>("chats");
  const archive = new Fixture();
  archive.rows = archive.rows.slice(0, 5);
  let revocations = 0;
  const opts = {
    db,
    source: "bastion" as const,
    client: archive,
    maxPages: 8,
    async onRevoke(filter: Filter<ChatDoc>) {
      revocations +=
        (await chats.updateMany(filter, { $set: { revoked: true, ai: false } }))
          .matchedCount;
    },
  };
  const force = async (maxPages = 8) => {
    await state.updateOne({}, { $unset: { lastDelta: "" } });
    await syncTelegram({ ...opts, maxPages });
  };
  try {
    await syncTelegram(opts);
    for (let id = 256; id <= 330; id++) {
      archive.rows.unshift({ ...archive.rows[0], id });
    }
    await force();
    const active = await chats.findOne({});
    expect(active?.pendingHead).toBe(false);
    expect(active?.head?.id).toBe(330);
    expect(active?.verified).toBe(true);
    expect(await db.collection("messages").countDocuments()).toBe(80);

    const read = archive.get.bind(archive);
    let segment: string | undefined = "previous";
    let denied = false, verified = 0;
    archive.get = async (path, params) => {
      if (denied && path.endsWith("/messages")) {
        throw Object.assign(new Error("no grant"), { status: 404 });
      }
      if (path.endsWith("/stats")) verified++;
      const result = await read(path, params);
      if (segment && result && "chats" in result) {
        for (const chat of result.chats ?? []) {
          Object.assign(chat, {
            migration_old_chat_ref: segment,
            migration_old_chat_id: -23,
          });
        }
      }
      return result;
    };
    await force(0);
    const merged = await chats.findOne({});
    expect(merged?.oldRef).toBe("previous");
    expect(merged?.headAt).toBeUndefined();
    expect(merged?.head).toBeUndefined();
    expect(merged?.complete).toBe(false);
    expect(merged?.verified).toBe(false);
    await chats.updateOne({}, {
      $set: {
        headAt: new Date().toISOString(),
        head: { peer: -23, id: 330, date: archive.date },
        complete: true,
        pendingHead: true,
        ai: true,
      },
    });
    await syncTelegram(opts);
    expect(verified).toBe(1);
    expect((await chats.findOne({}))?.head?.peer).toBe(-42);
    for (const ref of [undefined, "different"]) {
      segment = ref;
      await force(0);
      const blocked = await chats.findOne({});
      expect(blocked?.revoked).toBe(true);
      expect(blocked?.ai).toBe(false);
      expect(blocked?.oldRef).toBe("previous");
      expect(blocked?.oldPeer).toBe(-23);
    }
    segment = "previous";
    await force(0);
    expect((await chats.findOne({}))?.revoked).toBe(false);
    denied = true;
    await chats.updateOne({}, { $set: { pendingHead: true } });
    await syncTelegram(opts);
    expect((await chats.findOne({}))?.revoked).toBe(true);
    expect(revocations).toBeGreaterThanOrEqual(2);
    expect(await db.collection("messages").countDocuments()).toBe(80);
  } finally {
    await db.dropDatabase();
    await client.close();
  }
});
