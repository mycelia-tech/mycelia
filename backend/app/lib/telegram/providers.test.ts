import { expect } from "@std/expect";
import { type Db, MongoClient } from "mongodb";
import type { TelegramSource } from "@myceliasdk/telegramArchive.ts";
import { readTestSession } from "@/tests/test-session.ts";
import { type ArchiveConfig, type ArchiveSettings } from "./client.ts";
import { ensureArchiveIndexes, tables } from "./db.ts";
import { normalizeChat, normalizeMessage } from "./normalize.ts";
import {
  projectBatch,
  projectionPage,
  refreshProjection,
  setAI,
} from "./projection.ts";
import {
  changeProvider,
  names,
  nextProvider,
  providers,
  resolveProviders,
  selected,
} from "./providers.ts";
import { shouldContinueJobChain } from "../jobs/job-chain.ts";
import { finishSyncBatch, syncStatus } from "./run.ts";

function reader(source: TelegramSource): ArchiveConfig {
  const url = "https://" + source + ".example.test/";
  return {
    viewer: url,
    publicUrl: url,
    mcp: url + "mcp",
    username: "fixture",
    password: "fixture",
    token: "fixture",
  };
}

const cfg = {
  local: "mac",
  mac: reader("mac"),
  bastion: reader("bastion"),
} satisfies ArchiveSettings;

Deno.test("Catalog status skips message scans and a failed total stays unknown", async () => {
  const provider = selected(resolveProviders(cfg));
  const folders = [{ id: 1, title: "Fixture" }];
  let calls = 0;
  const db = {
    collection: () => ({
      findOne: async () => ({ folders, mcp: true, paused: true }),
      aggregate: () => ({ toArray: async () => [{ chats: 12 }] }),
      countDocuments: async (
        _filter: unknown,
        options: { maxTimeMS: number },
      ) => {
        calls++;
        if (options.maxTimeMS !== 2500) return -1;
        if (calls === 1) throw new Error("Timed out");
        return 0;
      },
    }),
  } as unknown as Db;
  const catalog = await syncStatus(db, provider, false);
  expect(calls).toBe(0);
  expect(catalog.messages).toBeUndefined();
  expect(catalog.chats).toBe(12);
  expect(catalog.folders).toEqual(folders);
  expect(catalog.mcp).toBe(true);
  expect(catalog.paused).toBe(true);
  expect((await syncStatus(db, provider)).messages).toBeUndefined();
  expect((await syncStatus(db, provider, true)).messages).toBe(0);
  expect(calls).toBe(2);
});

Deno.test("Provider selection starts with only the local reader and respects explicit preferences", () => {
  for (const local of names) {
    const remote = local === "mac" ? "bastion" : "mac";
    const initial = resolveProviders({ ...cfg, local });
    expect(selected(initial)).toEqual({
      source: local,
      local: true,
      configured: true,
      enabled: true,
      mode: "full",
      isDefault: true,
    });
    expect(initial.find((p) => p.source === remote)).toEqual({
      source: remote,
      local: false,
      configured: true,
      enabled: false,
      mode: "on-demand",
      isDefault: false,
    });
    expect(() => selected(initial, remote)).toThrow("disconnected");
    const saved = resolveProviders({ ...cfg, local }, {
      _id: "selection",
      preferred: remote,
      settings: { [remote]: { enabled: true, mode: "on-demand" } },
    });
    expect(selected(saved).source).toBe(remote);
    expect(selected(saved).mode).toBe("on-demand");
    expect(selected(saved, local).mode).toBe("full");
    expect(saved.filter((p) => p.isDefault).length).toBe(1);
  }
});

Deno.test("Provider selection cannot revive a missing reader from saved settings", () => {
  expect(selected(resolveProviders({ bastion: cfg.bastion })).source).toBe(
    "bastion",
  );
  expect(selected(resolveProviders({ mac: cfg.mac })).source).toBe("mac");
  const missing = resolveProviders({ local: "mac", mac: cfg.mac }, {
    _id: "selection",
    preferred: "bastion",
    settings: { bastion: { enabled: true, mode: "full" } },
  });
  expect(selected(missing).source).toBe("mac");
  expect(() => selected(missing, "bastion")).toThrow("disconnected");
  expect(() => selected(resolveProviders({}))).toThrow("disconnected");
});

async function withDatabases(test: (root: Db, db: Db) => Promise<void>) {
  const { mongoUri } = await readTestSession();
  const client = new MongoClient(mongoUri, { ignoreUndefined: true });
  const root = client.db("root_" + crypto.randomUUID());
  const db = client.db("tg_" + crypto.randomUUID());
  try {
    await ensureArchiveIndexes(db);
    await test(root, db);
  } finally {
    await root.dropDatabase();
    await db.dropDatabase();
    await client.close();
  }
}

Deno.test("Provider scheduling rotates full readers and honors pauses, leases, retries and on-demand work", () =>
  withDatabases(async (root, db) => {
    const { state, chats } = tables(db);
    const next = async () => (await nextProvider(db, cfg))?.source;
    const mac = { _id: "mac" }, bastion = { _id: "bastion" };
    expect(await next()).toBe("mac");
    await expect(changeProvider(root, db, {
      source: "bastion",
      makeDefault: true,
    }, cfg)).rejects.toThrow("Connect this reader first");
    await expect(changeProvider(root, db, {
      source: "bastion",
      enabled: true,
    }, { local: "mac", mac: cfg.mac })).rejects.toThrow("not configured");
    expect(
      await changeProvider(root, db, {
        source: "bastion",
        enabled: true,
        mode: "full",
        makeDefault: true,
      }, cfg),
    ).toBe(true);
    expect(await next()).toBe("bastion");
    const first = "2026-01-01T00:00:00.000Z";
    const second = "2026-01-01T00:01:00.000Z";
    const future = "2999-01-01T00:00:00.000Z";
    await state.updateOne(bastion, { $set: { attemptAt: first } });
    expect(await next()).toBe("mac");
    await state.updateOne(mac, { $set: { attemptAt: second } }, {
      upsert: true,
    });
    expect(await next()).toBe("bastion");
    for (
      const blocked of [{ paused: true }, { runningUntil: future }, {
        retry: future,
      }]
    ) {
      await state.updateOne(bastion, { $set: blocked });
      expect(await next()).toBe("mac");
      await state.updateOne(bastion, {
        $unset: { paused: "", runningUntil: "", retry: "" },
      });
    }
    expect(
      await changeProvider(root, db, {
        source: "bastion",
        mode: "on-demand",
      }, cfg),
    ).toBe(false);
    expect(selected(await providers(db, cfg)).source).toBe("bastion");
    await state.updateOne(mac, { $set: { paused: true } });
    expect(await next()).toBeUndefined();
    await state.updateOne(bastion, { $set: { catalogRequested: true } });
    expect(await next()).toBe("bastion");
    await state.updateOne(bastion, { $set: { catalogRequested: false } });
    const c = normalizeChat(
      { id: 42, account_id: 1, ref: "peer" },
      "bastion",
      cfg.bastion.publicUrl,
    );
    await chats.insertOne(c);
    expect(await next()).toBeUndefined();
    await setAI(root, db, c, true);
    expect(await next()).toBe("bastion");
    await changeProvider(root, db, { source: "bastion", enabled: false }, cfg);
    expect(await next()).toBeUndefined();
    expect(selected(await providers(db, cfg)).source).toBe("mac");
    await changeProvider(root, db, { source: "mac", enabled: false }, cfg);
    const disconnected = await providers(db, cfg);
    expect(() => selected(disconnected)).toThrow("disconnected");
    expect(disconnected.some((p) => p.isDefault)).toBe(false);
    expect(await next()).toBeUndefined();
  }));

Deno.test("Disconnecting either archive preserves history and revokes only its AI consent, including stale jobs", () =>
  withDatabases(async (root, db) => {
    const { state, chats, messages, versions } = tables(db);
    const projection = root.collection("messages");
    const date = "2026-01-01T12:00:00.000Z";
    const cursor = { date, peer: 42, id: 7 };
    const folders = [{ id: 1, title: "Fixture" }];
    await changeProvider(root, db, { source: "bastion", enabled: true }, cfg);
    // Same Telegram identities in both archives must remain independent.
    const fixtures = names.map((source) => {
      const url = cfg[source].publicUrl;
      const chat = {
        ...normalizeChat({ id: 42, account_id: 1, ref: "peer" }, source, url),
        cursor,
      };
      const message = normalizeMessage(
        {
          id: 7,
          date,
          sender_id: 42,
          text: source + " saved text",
        },
        chat,
        url,
      );
      return { source, chat, message };
    });
    for (const { source, chat, message } of fixtures) {
      await state.updateOne({ _id: source }, {
        $set: { mcp: true, folders, lastCatalog: date },
      }, { upsert: true });
      await chats.insertOne(chat);
      await versions.insertOne({
        _id: message.id,
        versions: [{ text: "previous" }],
      });
      await projectBatch(root, db, chat, [message], "save");
      await refreshProjection(root, db, source);
      expect(await projection.countDocuments({ chatId: chat.id })).toBe(0);
      await setAI(root, db, chat, true);
      await refreshProjection(root, db, source);
      expect(await projection.countDocuments({ chatId: chat.id })).toBe(1);
    }
    for (const { source, chat, message } of fixtures) {
      const other = fixtures.find((item) => item.source !== source)!;
      const status = async () =>
        syncStatus(
          db,
          (await providers(db, cfg)).find((p) => p.source === source)!,
        );
      const before = await status();
      expect(before.aiChats).toBe(1);
      expect(before.mcp).toBe(true);
      expect(before.folders).toEqual(folders);
      const stale = (await chats.findOne({ _id: chat.id }))!;
      await changeProvider(root, db, { source, enabled: false }, cfg);
      const off = await status();
      expect(off.phase).toBe("disconnected");
      expect(off.enabled).toBe(false);
      expect(off.aiChats).toBe(0);
      expect(off.mcp).toBe(false);
      expect(off.folders).toEqual([]);
      expect(await projection.countDocuments({ chatId: chat.id })).toBe(0);
      expect(await projection.countDocuments({ chatId: other.chat.id })).toBe(
        1,
      );
      await expect(setAI(root, db, stale, true)).rejects.toThrow();
      await projectBatch(root, db, stale, [message], "backfill");
      await projectBatch(
        root,
        db,
        stale,
        [{ ...message, text: "late page" }],
        "save",
      );
      await refreshProjection(root, db, source);
      expect(await projection.countDocuments({ chatId: chat.id })).toBe(0);
      expect(await changeProvider(root, db, { source, enabled: true }, cfg))
        .toBe(true);
      const restored = await status();
      expect(restored.phase).toBe("idle");
      expect(restored.mode).toBe(before.mode);
      expect(restored.messages).toBe(1);
      expect(restored.aiChats).toBe(0);
      expect((await state.findOne({ _id: source }))?.catalogRequested).toBe(
        true,
      );
      const saved = (await chats.findOne({ _id: chat.id }))!;
      expect(saved.cursor).toEqual(cursor);
      expect(saved.ai).toBe(false);
      expect(saved.aiPending).toBe(false);
      expect((await messages.findOne({ _id: message.id }))?.text).toBe(
        message.text,
      );
      expect((await versions.findOne({ _id: message.id }))?.versions).toEqual([{
        text: "previous",
      }]);
      await projectBatch(root, db, stale, [message], "refresh");
      await refreshProjection(root, db, source);
      expect(await projection.countDocuments({ chatId: chat.id })).toBe(0);
      await setAI(root, db, saved, true);
      await refreshProjection(root, db, source);
      expect(await projection.countDocuments({ chatId: chat.id })).toBe(1);
    }
  }));

Deno.test("AI pages use both chat indexes, count deleted rows and resume on equal dates", () =>
  withDatabases(async (root, db) => {
    const { chats, messages } = tables(db);
    const source = "mac", url = cfg.mac.publicUrl;
    const chat = normalizeChat(
      { id: 55, account_id: 1, ref: "chat" },
      source,
      url,
    );
    const base = normalizeMessage(
      {
        id: 1,
        date: "2026-01-01T12:00:00.000Z",
        text: "visible",
        sender_id: 42,
      },
      chat,
      url,
    );
    await chats.insertOne(chat);
    const rows = Array.from({ length: 1100 }, (_, i) => {
      const id = String(i).padStart(6, "0");
      return {
        ...base,
        id,
        _id: id,
        messageId: i + 1,
        deleted: i < 500,
        date: i < 750 ? base.date : "2026-01-02T12:00:00.000Z",
      };
    });
    await messages.insertMany(rows);
    for (const legacy of [false, true]) {
      if (legacy) {
        await messages.createIndex({ chatId: 1, date: -1, _id: -1 });
        await messages.dropIndex("tg_chat_time_zstd");
      }
      await setAI(root, db, chat, true);
      await chats.updateOne({ _id: chat.id }, { $set: { aiAfter: "zzz" } });
      const first = await finishSyncBatch(root, db, source, 0, false);
      expect(first.processed).toBe(500);
      expect(shouldContinueJobChain(first)).toBe(true);
      expect(await root.collection("messages").countDocuments()).toBe(0);
      const saved = (await chats.findOne({ _id: chat.id }))!;
      expect(saved.aiAfter).toBeUndefined();
      expect(saved.aiPage).toEqual({ date: base.date, id: "000499" });
      const plan = await projectionPage(db, saved).explain("executionStats");
      const stats = plan.executionStats;
      expect(stats.nReturned).toBe(501);
      expect(stats.totalKeysExamined).toBeLessThan(520);
      expect(stats.totalDocsExamined).toBe(0);
      expect(JSON.stringify(stats.executionStages)).not.toContain(
        '"stage":"SORT"',
      );
      const next = await finishSyncBatch(root, db, source, 0, false);
      expect(next.processed).toBe(500);
      expect(shouldContinueJobChain(next)).toBe(true);
      // A stale page cannot move the checkpoint backwards.
      expect(
        await projectBatch(root, db, saved, rows.slice(500, 1000), "backfill"),
      ).toBe(0);
      const last = await finishSyncBatch(root, db, source, 0, false);
      expect(last.processed).toBe(100);
      expect(shouldContinueJobChain(last)).toBe(false);
      expect(await root.collection("messages").countDocuments()).toBe(600);
      await setAI(root, db, chat, false);
      expect((await chats.findOne({ _id: chat.id }))?.aiPage).toBeUndefined();
      expect(await root.collection("messages").countDocuments()).toBe(0);
    }
  }));
