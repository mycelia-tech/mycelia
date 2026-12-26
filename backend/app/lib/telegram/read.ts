import { personIds } from "./related.ts";
import type { Db } from "mongodb";
import { z } from "zod";
import type {
  TelegramFilter,
  TelegramMessage,
  TelegramSource,
} from "@myceliasdk/telegramArchive.ts";
import { tables } from "./db.ts";
import { ArchiveError, clientFor } from "./client.ts";
import {
  archiveDate,
  type ChatDoc,
  type MessageDoc,
  normalizeMessage,
} from "./normalize.ts";
import { publicChat, publicMessage, publicVersion } from "./present.ts";
import { persist, syncVersions } from "./sync.ts";

type Filter = TelegramFilter & {
  messageId?: string;
  direction?: "older" | "newer";
};
const position = z.tuple([z.string().max(40), z.string().max(80)]);
function decode(cursor: string) {
  try {
    return position.parse(JSON.parse(atob(cursor)));
  } catch {
    throw new ArchiveError(400, "Invalid page cursor");
  }
}
const encode = (date: string | undefined, id: string) =>
  btoa(JSON.stringify([date ?? "", id]));
const pointer = (m: MessageDoc) => encode(m.date, m.id);
export function dateCursor(cursor: string, newer = false) {
  const [date, id] = decode(cursor);
  const op = newer ? "$gt" : "$lt";
  return { $or: [{ date: { [op]: date } }, { date, _id: { [op]: id } }] };
}

export async function chatFor(db: Db, id: string) {
  const row = await tables(db).chats.findOne({
    _id: id,
    revoked: { $ne: true },
  });
  if (!row) throw new ArchiveError(404, "Chat unavailable");
  return row;
}
function chatFilter(a: Filter) {
  const f: Record<string, unknown> = {
    source: a.source ?? "bastion",
    revoked: { $ne: true },
  };
  if (a.type) f.type = a.type;
  if (a.archived != null) f.archived = a.archived;
  if (a.folder != null) f.folders = a.folder;
  if (a.ai != null) f.ai = a.ai;
  return f;
}
export async function listChats(db: Db, a: Filter) {
  const f = chatFilter(a);
  const conditions: any[] = [f];
  if (a.query) {
    const re = {
      $regex: a.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      $options: "i",
    };
    conditions.push({ $or: [{ name: re }, { username: re }] });
  }
  if (a.cursor) {
    const [lastDate, id] = decode(a.cursor);
    conditions.push(
      lastDate
        ? {
          $or: [
            { lastDate: { $lt: lastDate } },
            { lastDate, _id: { $lt: id } },
            { lastDate: null },
          ],
        }
        : { lastDate: null, _id: { $lt: id } },
    );
  }
  const limit = a.limit ?? 60;
  const { chats, messages } = tables(db);
  // Limit before joining, then use the chat/date index for one latest row.
  const rows = await chats.aggregate<ChatDoc & { latest: MessageDoc[] }>([
    { $match: { $and: conditions } },
    { $sort: { lastDate: -1, _id: -1 } },
    { $limit: limit + 1 },
    {
      $lookup: {
        from: messages.collectionName,
        localField: "_id",
        foreignField: "chatId",
        pipeline: [
          { $sort: { date: -1, _id: -1 } },
          { $limit: 1 },
          { $project: { deleted: 1, text: 1, "media.kind": 1 } },
        ],
        as: "latest",
      },
    },
  ]).toArray();
  const items = rows.slice(0, limit).map((row) => {
    const c = publicChat(row);
    const last = row.latest[0];
    if (last) {
      c.preview = last.deleted
        ? "Deleted message"
        : last.text?.slice(0, 160) || last.media?.[0]?.kind;
    }
    return c;
  });
  const last = items.at(-1);
  return {
    items,
    next: last && rows.length > limit
      ? encode(last.lastDate, last.id)
      : undefined,
  };
}
export async function authors(root: Db, db: Db, c: ChatDoc, a: Filter) {
  const limit = a.limit ?? 50;
  const rows = await tables(db).messages.aggregate([
    {
      $match: {
        chatId: c.id,
        "sender.id": { $gt: a.cursor ?? "" },
        deleted: { $ne: true },
      },
    },
    {
      $group: {
        _id: "$sender.id",
        sender: { $first: "$sender" },
        count: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
    { $limit: limit + 1 },
  ], { maxTimeMS: 10000 }).toArray();
  const links = await personIds(root, db, rows.map((r) => r._id));
  return {
    items: rows.slice(0, limit).map((r) => ({
      ...r.sender,
      count: r.count,
      personId: links.get(r._id),
    })),
    next: rows.length > limit ? rows[limit - 1]._id : undefined,
  };
}
async function enrich(root: Db, db: Db, rows: MessageDoc[]) {
  const { chats, messages } = tables(db);
  const [visible, parents, links] = await Promise.all([
    chats.find({
      _id: { $in: [...new Set(rows.map((m) => m.chatId))] },
      revoked: { $ne: true },
    }, { projection: { name: 1 } }).toArray(),
    messages.find({
      _id: { $in: rows.map((m) => m.replyTo).filter((s): s is string => !!s) },
      deleted: { $ne: true },
    }, { projection: { chatId: 1, text: 1, sender: 1 } }).toArray(),
    personIds(root, db, rows.map((r) => r.sender.id)),
  ]);
  const names = new Map(visible.map((c) => [c._id, c.name]));
  const replies = new Map(parents.map((m) => [m._id, m]));
  const items: TelegramMessage[] = [];
  for (const row of rows) {
    if (!names.has(row.chatId)) continue;
    const m = publicMessage(row);
    m.chatName = names.get(m.chatId);
    m.sender = { ...m.sender, personId: links.get(m.sender.id) };
    const p = m.replyTo && replies.get(m.replyTo);
    if (p && p.chatId === m.chatId) {
      m.replyText = p.text?.slice(0, 180);
      m.replyAuthor = p.sender.name;
    }
    items.push(m);
  }
  return items;
}
function options(root: Db, db: Db, source: TelegramSource) {
  return {
    root,
    db,
    source,
    client: clientFor(source),
  };
}

interface Reference {
  _id: string;
  chatId: string;
  ref: string;
  messageId: number;
}
const references = (db: Db) => db.collection<Reference>("references");

// Cross-chat MCP search may return only a snippet. Keep the address for exact
// navigation, never replace the local canonical document with a snippet.
async function remoteSearch(root: Db, db: Db, a: Filter, c?: ChatDoc) {
  const source = c?.source ?? a.source ?? "bastion";
  const client = clientFor(source);
  const offset = Number(a.cursor ?? 0), limit = a.limit ?? 40;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 5000) {
    throw new ArchiveError(400, "Invalid search offset");
  }
  const result = c
    ? await client.tool("search_messages", {
      chat_id: c.ref,
      query: a.query,
      limit: Math.min(200, limit + offset + 1),
      topic_id: a.topicId,
    })
    : await client.tool("search_all_chats", { query: a.query, offset, limit });
  const hits = c
    ? (result.messages ?? []).slice(offset, offset + limit)
    : result.results ?? [];
  const refs = hits.map((h: any) => h.chat?.ref).filter(Boolean);
  const visible = c ? [c] : await tables(db).chats.find({
    ...chatFilter(a),
    $or: [{ ref: { $in: refs } }, { oldRef: { $in: refs } }],
  }).toArray();
  const mapped = new Map(
    visible.flatMap((chat) =>
      [chat.ref, ...(chat.oldRef ? [chat.oldRef] : [])].map((ref) =>
        [ref, chat] as const
      )
    ),
  );
  const rows: MessageDoc[] = [];
  const addresses: Reference[] = [];
  for (const h of hits) {
    const ref = h.chat?.ref ?? h.physical_chat_ref ?? c?.ref;
    const chat = mapped.get(ref);
    if (!chat || !h.date || h.is_deleted) continue;
    const m = normalizeMessage(
      { ...h, chat_id: ref === chat.oldRef ? chat.oldPeer : chat.peer },
      chat,
      client.publicUrl,
    );
    if (
      (a.start && m.date < a.start) || (a.end && m.date >= a.end) ||
      (a.author && m.sender.id !== a.author) ||
      (a.outgoing != null &&
        (h.is_outgoing == null || m.outgoing !== a.outgoing)) ||
      (a.kind &&
        !(a.kind === "media"
          ? m.media?.length
          : m.media?.some((i) => i.kind === a.kind)))
    ) continue;
    rows.push(m);
    addresses.push({ _id: m.id, ref, chatId: chat.id, messageId: m.messageId });
  }
  if (addresses.length) {
    await references(db).bulkWrite(
      addresses.map((doc) => ({
        replaceOne: {
          filter: { _id: doc._id },
          replacement: doc,
          upsert: true,
        },
      })),
    );
  }
  const more = c ? result.messages?.length > offset + limit : result.has_more;
  return {
    items: await enrich(root, db, rows),
    next: more && offset + limit <= (c ? 199 : 5000)
      ? String(offset + limit)
      : undefined,
    partial: result.indexed === false || rows.length < hits.length ||
      !!(more && offset + limit > (c ? 199 : 5000)),
  };
}

async function hydrate(
  root: Db,
  db: Db,
  c: ChatDoc,
  focus?: Reference,
  boundary?: MessageDoc,
  newer = false,
  timeoutMs?: number,
) {
  const o = options(root, db, c.source);
  const client = o.client;
  let rows;
  if (focus) {
    const result = await client.tool("get_message_context", {
      chat_id: focus.ref,
      message_id: focus.messageId,
      before: 30,
      after: 30,
    }, timeoutMs);
    rows = result.messages;
  } else if (boundary && (newer || c.oldRef)) {
    const dir = newer ? "after" : "before";
    rows = await client.get("/api/chats/" + c.ref + "/messages", {
      limit: 60,
      [dir + "_date"]: boundary.date,
      [dir + "_id"]: boundary.messageId,
      [dir + "_chat_id"]: boundary.peer,
    });
  } else {
    const result = await client.tool("get_messages", {
      chat_id: c.ref,
      limit: 60,
      ...(boundary
        ? { before_date: boundary.date, before_id: boundary.messageId }
        : {}),
    });
    rows = result.messages;
  }
  if (!Array.isArray(rows)) {
    throw new ArchiveError(502, "Incomplete Telegram page");
  }
  await persist(o, c, rows);
  return rows.length;
}
async function anchor(
  root: Db,
  db: Db,
  c: ChatDoc,
  messageId: string,
  context = false,
) {
  const { messages } = tables(db);
  const filter = { _id: messageId, chatId: c.id };
  const found = await messages.findOne(filter);
  if (found) {
    // A change event or an on-demand read can put an isolated message ahead
    // of the history cursor. Fill its surrounding window on a deep link.
    if (
      context && !c.complete && (!c.headAt || !c.cursor ||
        found.date <= archiveDate(c.cursor.date))
    ) {
      try {
        await hydrate(root, db, c, found, undefined, false, 5000);
        return await messages.findOne(filter);
      } catch {
        // A temporary outage must not block reading a saved message.
        return found;
      }
    }
    return found;
  }
  let focus = await references(db).findOne(filter);
  if (!focus) {
    const child = await messages.findOne({ chatId: c.id, replyTo: messageId });
    if (child?.replyMessageId) {
      focus = {
        _id: messageId,
        chatId: c.id,
        ref: child.ref,
        messageId: child.replyMessageId,
      };
    }
  }
  if (focus) await hydrate(root, db, c, focus);
  return await messages.findOne(filter);
}
export async function history(
  root: Db,
  db: Db,
  a: Filter,
  c?: ChatDoc,
  search = false,
) {
  if (search && a.remote && a.query) return await remoteSearch(root, db, a, c);
  const { messages, chats } = tables(db);
  const source = c?.source ?? a.source ?? "bastion";
  const f: Record<string, any> = { source };
  if (c) f.chatId = c.id;
  if (search) f.deleted = { $ne: true };
  if (a.query) f.$text = { $search: a.query, $language: "none" };
  if (a.author) f["sender.id"] = a.author;
  if (a.outgoing != null) f.outgoing = a.outgoing;
  if (a.replyTo) f.replyTo = a.replyTo;
  if (a.topicId != null) f.topicId = a.topicId;
  if (a.start || a.end) {
    f.date = {
      ...(a.start ? { $gte: a.start } : {}),
      ...(a.end ? { $lt: a.end } : {}),
    };
  }
  if (a.folder != null) {
    if (c && !c.folders.includes(a.folder)) return { items: [] };
    if (!c) f.chatId = { $in: await chats.distinct("_id", chatFilter(a)) };
  }
  if (a.kind) {
    if (a.kind === "media") f["media.0"] = { $exists: true };
    else if (a.kind === "links") f.text = /https?:\/\/|t\.me\//i;
    else if (a.kind === "pinned") f.pinned = true;
    else if (a.kind === "edited") f.versions = { $gt: 0 };
    else if (a.kind === "deleted" && !search) f.deleted = true;
    else f["media.kind"] = a.kind;
  }
  if (a.kind && a.kind !== "deleted") f.deleted = { $ne: true };
  const limit = a.limit ?? 50;
  const slice = (cursor: string | undefined, newer: boolean, n: number) =>
    messages.find({ ...f, ...(cursor ? dateCursor(cursor, newer) : {}) }, {
      maxTimeMS: 15000,
    })
      .sort({ date: newer ? 1 : -1, _id: newer ? 1 : -1 }).limit(n + 1)
      .toArray();
  if (c && a.messageId) {
    const target = await anchor(root, db, c, a.messageId, true);
    if (!target) return { items: [] };
    const n = Math.floor(limit / 2);
    const [after, before] = await Promise.all([
      slice(pointer(target), true, n),
      slice(pointer(target), false, n),
    ]);
    const rows = [
      ...after.slice(0, n).reverse(),
      target,
      ...before.slice(0, n),
    ];
    return {
      items: await enrich(root, db, rows),
      partial: !c.complete,
      next: before.length > n || !c.complete
        ? pointer(rows.at(-1)!)
        : undefined,
      newer: after.length > n || !c.complete ? pointer(rows[0]) : undefined,
    };
  }
  const newer = a.direction === "newer";
  let rows = await slice(a.cursor, newer, limit);
  let partial = !c?.complete;
  if (
    c && !search && !c.complete && !a.kind && !a.author && !a.query &&
    !a.replyTo && !a.topicId &&
    (rows.length < limit + 1 || (!a.cursor && !c.headAt))
  ) {
    const boundary = a.cursor
      ? await messages.findOne({ _id: decode(a.cursor)[1], chatId: c.id })
      : undefined;
    try {
      if (!a.cursor || boundary) {
        await hydrate(root, db, c, undefined, boundary ?? undefined, newer);
        rows = await slice(a.cursor, newer, limit);
      }
    } catch (err) {
      if (!rows.length && !a.cursor) throw err;
      partial = true;
    }
  }
  const page = rows.slice(0, limit);
  const next = rows.length > limit ? pointer(page.at(-1)!) : undefined;
  if (!c) {
    partial = !!await chats.findOne({
      source,
      complete: false,
      revoked: { $ne: true },
    });
  }
  return {
    items: await enrich(root, db, newer ? page.reverse() : page),
    ...(newer ? { newer: next } : { next }),
    partial,
  };
}
export async function versions(root: Db, db: Db, c: ChatDoc, id: string) {
  const m = await anchor(root, db, c, id);
  if (!m) throw new ArchiveError(404, "Message unavailable");
  const saved = await tables(db).versions.findOne({ _id: id });
  let values = saved?.versions ?? [];
  if (m.versions && (!saved || m.needsVersions)) {
    try {
      values = await syncVersions(options(root, db, c.source), m);
    } catch (err) {
      if (!saved) throw err;
    }
  }
  return {
    message: publicMessage(m, true),
    versions: values.map(publicVersion),
  };
}
