import { getRootDB } from "@/lib/mongo/core.server.ts";
import type { Db } from "mongodb";
import type { ChatDoc, MessageDoc, VersionDoc } from "./normalize.ts";
import type { TelegramStatus } from "@myceliasdk/telegramArchive.ts";

export interface ArchiveState extends Partial<TelegramStatus> {
  _id: string;
  lastCatalog?: string;
  attemptAt?: string;
  catalogRequested?: boolean;
  needsFolders?: boolean;
  scan?: { offset: number };
  delta?: { offset: number } | null;
  folderIndex?: number;
  retry?: string;
  runningUntil?: string;
  lease?: string;
  revoked?: boolean;
}
export const tables = (db: Db) => ({
  chats: db.collection<
    ChatDoc & {
      revoked?: boolean;
      aiAfter?: string; // Older workers used an ID-only checkpoint.
      aiPage?: { date: string; id: string };
      aiPending?: boolean;
      providerDisabled?: boolean;
    }
  >("chats"),
  messages: db.collection<MessageDoc>("messages"),
  versions: db.collection<{ _id: string; versions: VersionDoc[] }>("versions"),
  state: db.collection<ArchiveState>("state"),
  links: db.collection<{ _id: string; personId: string }>("authors"),
});
// Generic Mongo tools are scoped to the application database. Never expose this
// second database, its viewer paths or historical content through a resource.
export async function archiveDB() {
  const root = await getRootDB();
  return root.client.db(root.databaseName + "_telegram", {
    ignoreUndefined: true,
  });
}
export async function ensureArchiveIndexes(db: Db) {
  const { chats, messages, links } = tables(db);
  await chats.createIndexes([
    { key: { source: 1, ref: 1 }, unique: true },
    { key: { source: 1, complete: 1, pageAt: 1, lastDate: -1 } },
    { key: { source: 1, lastDate: -1, _id: -1 } },
    { key: { source: 1, ai: 1 } },
  ]);
  await messages.createIndexes([
    { key: { source: 1, ref: 1, messageId: 1 }, unique: true },
    {
      key: { source: 1, needsVersions: 1 },
      partialFilterExpression: { needsVersions: true },
    },
    {
      key: { searchText: "text" },
      default_language: "none",
      name: "current_text_and_transcripts",
    },
  ]);
  // Keep existing installations online. A sync must never rebuild the full
  // history or recreate a retired index after an online migration.
  const installed = new Set((await messages.listIndexes().toArray()).map(
    (index) => index.name,
  ));
  const timeIndexes = [
    {
      name: "tg_chat_time_zstd",
      prefix: { chatId: 1 },
      legacy: "chatId_1_date_-1__id_-1",
    },
    {
      name: "tg_source_time_zstd",
      prefix: { source: 1 },
      legacy: "source_1_date_-1__id_-1",
    },
    {
      name: "tg_sender_time_zstd",
      prefix: { source: 1, "sender.id": 1 },
      legacy: "source_1_sender.id_1_date_-1__id_-1",
    },
  ] as const;
  // Both cursor fields reverse together. This permits building the replacement
  // beside the old index while serving both directions of pagination.
  const missing = timeIndexes.filter(({ legacy, name }) =>
    !installed.has(legacy) && !installed.has(name)
  );
  if (missing.length) {
    await messages.createIndexes(missing.map(({ prefix, name }) => ({
      name,
      key: { ...prefix, date: 1, _id: 1 },
      storageEngine: { wiredTiger: { configString: "block_compressor=zstd" } },
    })));
  }
  await links.createIndex({ personId: 1 }, { unique: true });
}
export async function checkSpace(db: Db) {
  const stats = await db.stats();
  if (
    stats.fsTotalSize && stats.fsTotalSize - stats.fsUsedSize < 12 * 1024 ** 3
  ) {
    throw new Error("Telegram sync paused: less than 12 GiB free");
  }
}
