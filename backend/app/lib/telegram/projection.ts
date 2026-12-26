import type { ClientSession, Db, Filter } from "mongodb";
import { tables } from "./db.ts";
import type { ChatDoc, MessageDoc } from "./normalize.ts";

// The AI-facing collection contains only the current approved excerpt. A
// revocation removes it from search and from RAG's canonical rehydration path.
// RAG already handles deletes via the messages change stream.
export function excerpt(m: MessageDoc) {
  if (m.deleted || !m.searchText?.trim()) return null;
  return {
    _id: m.id,
    chatId: m.chatId,
    externalId: m.id,
    platform: "telegram",
    text: m.searchText,
    timestamp: new Date(m.date),
    telegramProjection: true,
  };
}
const projected = (root: Db) =>
  root.collection<{ _id: string; chatId: string; telegramProjection: boolean }>(
    "messages",
  );

// Apply upstream access changes in the same transaction as the AI cleanup.
// A later catalog may restore visibility but must never restore AI consent.
export async function revokeChats(root: Db, db: Db, filter: Filter<ChatDoc>) {
  const session = root.client.startSession();
  try {
    await session.withTransaction(async () => {
      const { chats } = tables(db);
      const ids = await chats.distinct("_id", filter, { session });
      if (!ids.length) return;
      await chats.updateMany({ _id: { $in: ids } }, {
        $set: { revoked: true, ai: false, aiPending: false },
        $unset: { aiAfter: "", aiPage: "" },
      }, { session });
      await projected(root).deleteMany({
        telegramProjection: true,
        chatId: { $in: ids },
      }, { session });
    });
  } finally {
    await session.endSession();
  }
}

export async function clearProviderAccess(
  root: Db,
  db: Db,
  source: ChatDoc["source"],
  session: ClientSession,
) {
  const { chats } = tables(db);
  const ids = await chats.distinct("_id", { source }, { session });
  await chats.updateMany({ source }, {
    $set: { providerDisabled: true, ai: false, aiPending: false },
    $unset: { aiAfter: "", aiPage: "" },
  }, { session });
  if (ids.length) {
    await projected(root).deleteMany({
      telegramProjection: true,
      chatId: { $in: ids },
    }, { session });
  }
}

export async function setAI(root: Db, db: Db, chat: ChatDoc, enabled: boolean) {
  if (chat.revoked) {
    throw new Error("Unavailable chat");
  }
  const session = root.client.startSession();
  try {
    await session.withTransaction(async () => {
      const updated = await tables(db).chats.updateOne(
        {
          _id: chat.id,
          revoked: { $ne: true },
          providerDisabled: { $ne: true },
        },
        {
          $set: { ai: enabled, aiPending: enabled },
          $unset: { aiAfter: "", aiPage: "" },
        },
        { session },
      );
      if (!updated.matchedCount) throw new Error("Chat unavailable");
      if (!enabled) {
        await projected(root).deleteMany({
          chatId: chat.id,
          telegramProjection: true,
        }, { session });
      }
    });
  } finally {
    await session.endSession();
  }
}

export async function saveCanonical(
  db: Db,
  docs: MessageDoc[],
  session?: ClientSession,
) {
  // Replacement removes stale text and attachments when an edit clears them.
  await tables(db).messages.bulkWrite(
    docs.map((doc) => ({
      replaceOne: { filter: { _id: doc.id }, replacement: doc, upsert: true },
    })),
    { ordered: false, session },
  );
}

const pageSize = 500;
type PageKey = Pick<MessageDoc, "_id" | "date">;
type ProjectionChat = ChatDoc & { aiPage?: { date: string; id: string } };

export async function projectBatch(
  root: Db,
  db: Db,
  chat: ProjectionChat,
  ...[docs, mode, more]:
    | [MessageDoc[], ("save" | "refresh")?]
    | [PageKey[], "backfill", boolean?]
) {
  if (chat.revoked || (mode !== "save" && !chat.ai)) return 0;
  const last = docs.at(-1);
  const session = root.client.startSession();
  try {
    return await session.withTransaction(async () => {
      // A save and its projected update or deletion commit together. Serialize
      // with permission changes even if the in-flight page predates consent.
      const guard = await tables(db).chats.findOneAndUpdate({
        _id: chat.id,
        providerDisabled: { $ne: true },
        ...(mode !== "save" ? { ai: true } : {}),
        ...(mode === "backfill"
          ? {
            aiPending: true,
            aiPage: chat.aiPage ?? { $exists: false },
          }
          : {}),
        revoked: { $ne: true },
      }, {
        $set: {
          aiRevision: crypto.randomUUID(),
          ...(mode === "backfill"
            ? {
              ...(last ? { aiPage: { date: last.date, id: last._id } } : {}),
              aiPending: more ?? docs.length >= pageSize,
            }
            : {}),
        },
        // The previous ID-only order is incompatible. On downgrade the
        // old worker can safely start again instead of skipping messages.
        ...(mode === "backfill" ? { $unset: { aiAfter: "" } } : {}),
      }, { session });
      if (!guard || !docs.length) return 0;
      if (mode === "save") await saveCanonical(db, docs, session);
      if (!guard.ai) return 0;
      const current = mode === "save" ? docs : await tables(db).messages.find({
        chatId: chat.id,
        _id: { $in: docs.map((m) => m._id) },
      }, { session, hint: "_id_" }).toArray();
      if (!current.length) return docs.length;
      await projected(root).bulkWrite(
        current.map((m) => {
          const row = excerpt(m);
          const filter = {
            _id: m.id,
            chatId: chat.id,
            telegramProjection: true,
          };
          return row
            ? { updateOne: { filter, update: { $set: row }, upsert: true } }
            : { deleteOne: { filter } };
        }),
        { session },
      );
      // Count committed cursor progress even for deleted or empty rows.
      return docs.length;
    });
  } finally {
    await session.endSession();
  }
}

export function projectionPage(db: Db, chat: ProjectionChat) {
  const after = chat.aiPage;
  return tables(db).messages.find({
    chatId: chat.id,
    ...(after
      ? {
        $or: [
          { date: { $gt: after.date } },
          { date: after.date, _id: { $gt: after.id } },
        ],
      }
      : {}),
  }, { maxTimeMS: 8000 })
    .sort({ date: 1, _id: 1 }).limit(pageSize + 1)
    .project<PageKey>({ date: 1, _id: 1 });
}

export async function refreshProjection(
  root: Db,
  db: Db,
  source?: ChatDoc["source"],
) {
  const chat = await tables(db).chats.findOne({
    ...(source ? { source } : {}),
    aiPending: true,
    ai: true,
    revoked: { $ne: true },
    providerDisabled: { $ne: true },
  });
  if (!chat) return 0;
  const rows = await projectionPage(db, chat).toArray();
  return await projectBatch(
    root,
    db,
    chat,
    rows.slice(0, pageSize),
    "backfill",
    rows.length > pageSize,
  );
}
