import "@/tests/fixtures.server.ts";
import { expect } from "@std/expect";
import { MongoClient, ObjectId } from "mongodb";
import { readTestSession } from "@/tests/test-session.ts";
import { ensureArchiveIndexes, tables } from "./db.ts";
import { normalizeChat, normalizeMessage } from "./normalize.ts";
import { personIds, related } from "./related.ts";

Deno.test("Telegram profiles and timeline isolate archive sources, restrictions and numeric identities", async () => {
  const { mongoUri } = await readTestSession();
  const client = new MongoClient(mongoUri, { ignoreUndefined: true });
  const root = client.db("root_fixture_" + crypto.randomUUID());
  const db = client.db("telegram_fixture_" + crypto.randomUUID());
  try {
    await ensureArchiveIndexes(db);
    const { chats, messages } = tables(db);
    const people = root.collection("objects");
    const a = new ObjectId(), b = new ObjectId();
    const personId = a.toHexString();
    const other = b.toHexString();
    await people.insertMany([
      {
        _id: a,
        isPerson: true,
        name: "A",
        messenger: { telegram: { id: "27" } },
      },
      {
        _id: b,
        isPerson: true,
        name: "A",
        messenger: { telegram: { id: 28 } },
      },
      { isPerson: false, name: "A", messenger: { telegram: { id: 27 } } },
    ]);
    const viewer = "https://archive.example/";
    const group = normalizeChat(
      { account_id: 1, id: -21, type: "group", title: "Study", ref: "group" },
      "bastion",
      viewer,
    );
    const direct = normalizeChat(
      { account_id: 1, id: 27, type: "private", title: "A", ref: "direct" },
      "bastion",
      viewer,
    );
    const hidden = normalizeChat(
      { account_id: 1, id: -33, type: "group", ref: "hidden" },
      "bastion",
      viewer,
    );
    const mac = normalizeChat(
      { account_id: 1, id: 27, type: "private", ref: "direct" },
      "mac",
      viewer,
    );
    await chats.insertMany([group, direct, { ...hidden, revoked: true }, mac]);
    const day = "2026-01-01T00:00:00.000Z";
    const later = "2026-01-01T14:00:00.000Z";
    const next = "2026-01-02T00:00:00.000Z";
    const row = { id: 1, sender_id: 27, text: "hello", date: day };
    const outgoing = normalizeMessage(
      { ...row, date: later, sender_id: 7, is_outgoing: 1 },
      direct,
      viewer,
    );
    await messages.insertMany([
      ...Array.from(
        { length: 31 },
        (_, i) => normalizeMessage({ ...row, id: i + 1 }, group, viewer),
      ),
      outgoing,
      normalizeMessage(
        { ...row, id: 32, sender_id: 28, text: "unrelated", date: later },
        group,
        viewer,
      ),
      normalizeMessage(
        { ...row, id: 33, date: next, text: "deleted", is_deleted: 1 },
        group,
        viewer,
      ),
      normalizeMessage({ ...row, date: next, text: "revoked" }, hidden, viewer),
      normalizeMessage({ ...row, date: next, text: "mac" }, mac, viewer),
    ]);
    const run = (action: string, args: Record<string, unknown> = {}) =>
      related(root, db, { action, ...args }) as Promise<any>;
    const first = await run("person", { personId });
    expect(first.authorId).toBe("27");
    expect(first.first).toBe(day);
    expect(first.last).toBe(later);
    expect(first.chats.map((c: any) => c.name)).toEqual(["A", "Study"]);
    expect(first.items[0].id).toBe(outgoing.id);
    expect(first.items[0].chatName).toBe("A");
    expect(first.items[0].ref).toBeUndefined();
    const second = await run("person", { personId, cursor: first.next });
    const items = [...first.items, ...second.items];
    expect(items.length).toBe(32);
    expect(new Set(items.map((m) => m.id)).size).toBe(32);
    expect(items.every((m) => m.text === "hello")).toBe(true);
    expect((await run("person", { personId, source: "mac" })).items[0].text)
      .toBe("mac");

    expect(await run("bounds")).toEqual({
      start: day,
      end: "2026-01-01T14:00:00.001Z",
    });
    expect((await run("timeline", { start: day, end: next, buckets: 2 })).items)
      .toEqual([
        { date: day, count: 31 },
        { date: "2026-01-01T12:00:00.000Z", count: 2 },
      ]);
    const exact = await run("timeline", {
      start: later,
      end: next,
      buckets: 20,
    });
    expect(exact.items.map((item: any) => item.messageId)).toContain(
      outgoing.id,
    );
    expect(exact.items.length).toBe(2);
    expect((await run("timeline", { start: next, end: "2026-02-01" })).items)
      .toEqual([]);

    const ids = () => personIds(root, db, ["27", "28", "-27", "0", "A"]);
    expect((await ids()).get("27")).toBe(personId);
    expect((await ids()).get("28")).toBe(other);
    await people.insertOne({
      isPerson: true,
      messenger: { telegram: { id: 27 } },
    });
    expect((await ids()).has("27")).toBe(false);
    expect((await run("person", { personId })).items).toEqual([]);
    await expect(run("link", { personId, authorId: "-27" })).rejects.toThrow(
      "Invalid Telegram user ID",
    );
    await run("link", { personId: other, authorId: "27" });
    expect((await run("person", { personId: other })).manual).toBe(true);
    expect((await ids()).get("27")).toBe(other);
    expect((await ids()).has("28")).toBe(false);
    await expect(run("link", { personId, authorId: "27" })).rejects.toThrow(
      "manual link",
    );
    await run("link", { personId: other, authorId: null });
    expect((await ids()).get("28")).toBe(other);
    expect(await people.countDocuments()).toBe(4);
    await tables(db).links.insertOne({ _id: "28", personId: String(new ObjectId()) });
    await run("link", { personId: other, authorId: "28" });
    expect((await tables(db).links.findOne({ _id: "28" }))?.personId).toBe(other);
  } finally {
    await Promise.all([root.dropDatabase(), db.dropDatabase()]);
    await client.close();
  }
});
