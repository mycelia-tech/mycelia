import { withPersonLocks } from "../objects/person-lock.ts";
import { ObjectId } from "bson";
import type { Db, Filter } from "mongodb";
import type {
  TelegramAPI,
  TelegramSource,
} from "@myceliasdk/telegramArchive.ts";
import { ArchiveError } from "./client.ts";
import { tables } from "./db.ts";
import type { MessageDoc } from "./normalize.ts";
import { publicChat, publicMessage } from "./present.ts";

const personFilter = { isPerson: true, deleted: { $ne: true } };
const validUser = (id: string) =>
  /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));

// Resolve an entire page in bounded queries. No names, phone numbers or
// usernames can establish identity. An explicit link takes precedence in both
// directions, even when the person already had a different legacy Telegram ID.
export async function personIds(root: Db, db: Db, authorIds: string[]) {
  const ids = [...new Set(authorIds.filter(validUser))];
  const result = new Map<string, string>();
  if (!ids.length) return result;
  const { links } = tables(db);
  const people = root.collection("objects");
  const [manual, matches] = await Promise.all([
    links.find({ _id: { $in: ids } }).toArray(),
    people.find({
      ...personFilter,
      "messenger.telegram.id": { $in: ids.flatMap((id) => [id, Number(id)]) },
    }, { projection: { "messenger.telegram.id": 1 } }).toArray(),
  ]);
  const assigned = new Set(manual.map((link) => link._id));
  if (manual.length) {
    const live = await people.find({
      ...personFilter,
      _id: { $in: manual.map((link) => new ObjectId(link.personId)) },
    }, { projection: { _id: 1 } }).toArray();
    const available = new Set(live.map((person) => person._id.toHexString()));
    for (const link of manual) {
      if (available.has(link.personId)) result.set(link._id, link.personId);
    }
  }
  const auto = new Map<string, string | null>();
  for (const person of matches) {
    const id = String(person.messenger?.telegram?.id);
    if (!assigned.has(id) && validUser(id)) {
      auto.set(id, auto.has(id) ? null : person._id.toHexString());
    }
  }
  if (auto.size) {
    const overrides = await links.distinct("personId", {
      personId: { $in: matches.map((person) => person._id.toHexString()) },
    });
    for (const [id, person] of auto) {
      if (person && !overrides.includes(person)) result.set(id, person);
    }
  }
  return result;
}

async function visible(
  db: Db,
  source: TelegramSource,
): Promise<Filter<MessageDoc>> {
  const revoked = await tables(db).chats.distinct("_id", {
    source,
    revoked: true,
  });
  return {
    source,
    deleted: { $ne: true },
    ...(revoked.length ? { chatId: { $nin: revoked } } : {}),
  };
}

async function timeline(
  db: Db,
  source: TelegramSource,
  a: TelegramAPI["timeline"][0],
): Promise<TelegramAPI["timeline"][1]> {
  const { messages, chats } = tables(db);
  const start = Date.parse(a.start), end = Date.parse(a.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new ArchiveError(400, "Invalid time range");
  }
  const buckets = Math.min(Math.max(a.buckets ?? 60, 1), 500);
  const filter = {
    ...await visible(db, source),
    date: {
      $gte: new Date(start).toISOString(),
      $lt: new Date(end).toISOString(),
    },
  };
  // Sparse ranges can link directly to actual messages. Bound this query
  // independently of how much history is visible at the current zoom level.
  const sample = await messages.find(filter, {
    projection: { date: 1, chatId: 1, text: 1 },
  })
    .sort({ date: 1, _id: 1 }).limit(buckets + 1).toArray();
  if (sample.length <= buckets) {
    const names = await chats.find({
      source,
      revoked: { $ne: true },
      _id: { $in: sample.map((m) => m.chatId) },
    }, { projection: { name: 1 } }).toArray();
    const byId = new Map(names.map((chat) => [chat._id, chat.name]));
    return {
      items: sample.filter((m) => byId.has(m.chatId)).map((m) => ({
        date: m.date,
        count: 1,
        chatId: m.chatId,
        chatName: byId.get(m.chatId),
        messageId: m._id,
        text: m.text?.slice(0, 90),
      })),
    };
  }
  const step = (end - start) / buckets;
  const bins = await messages.aggregate<{ _id: number; count: number }>([
    { $match: filter },
    {
      $group: {
        _id: {
          $floor: {
            $divide: [
              { $subtract: [{ $toLong: { $toDate: "$date" } }, start] },
              step,
            ],
          },
        },
        count: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
  ], { maxTimeMS: 30_000 }).toArray();
  return {
    items: bins.map((b) => ({
      date: new Date(start + Math.ceil(b._id * step)).toISOString(),
      count: b.count,
    })),
  };
}

async function profile(
  db: Db,
  source: TelegramSource,
  personId: string,
  authorId: string,
  cursor?: string,
) {
  const { messages, chats } = tables(db);
  const direct = await chats.distinct("_id", {
    source,
    type: "private",
    revoked: { $ne: true },
    peer: Number(authorId),
  });
  const byAuthor = { "sender.id": authorId };
  const filter = {
    ...await visible(db, source),
    ...(direct.length
      ? { $or: [byAuthor, { chatId: { $in: direct } }] }
      : byAuthor),
  };
  const previous = cursor
    ? await messages.findOne({ ...filter, _id: cursor }, {
      projection: { date: 1 },
    })
    : null;
  if (cursor && !previous) {
    throw new ArchiveError(400, "Invalid person history cursor");
  }
  const pageFilter = previous
    ? {
      $and: [filter, {
        $or: [
          { date: { $lt: previous.date } },
          { date: previous.date, _id: { $lt: previous._id } },
        ],
      }],
    }
    : filter;
  const pageSize = 30;
  const rows = await messages.find(pageFilter).sort({ date: -1, _id: -1 })
    .limit(pageSize + 1).toArray();
  // First and last refer to this person's conversation, not to other
  // participants' subsequent activity in a shared group.
  const dates = cursor
    ? []
    : await messages.aggregate<{ _id: string; first: string; last: string }>([
      { $match: filter },
      {
        $group: {
          _id: "$chatId",
          first: { $min: "$date" },
          last: { $max: "$date" },
        },
      },
    ], { maxTimeMS: 15_000 }).toArray();
  const ids = cursor
    ? rows.map((row) => row.chatId)
    : [...direct, ...dates.map((row) => row._id)];
  const allowed = await chats.find({
    source,
    revoked: { $ne: true },
    _id: { $in: ids },
  }).toArray();
  const names = new Map(allowed.map((c) => [c.id, c.name]));
  const ranges = new Map(
    dates.filter((d) => names.has(d._id)).map((d) => [d._id, d]),
  );
  const conversations = allowed.map((c) => ({
    ...publicChat(c),
    lastDate: ranges.get(c.id)?.last,
  }))
    .sort((a, b) => (b.lastDate ?? "").localeCompare(a.lastDate ?? ""));
  return {
    authorId,
    first: [...ranges.values()].map((r) => r.first).sort()[0],
    last: conversations[0]?.lastDate,
    chats: conversations,
    items: rows.slice(0, pageSize).filter((row) => names.has(row.chatId)).map((
      row,
    ) => ({
      ...publicMessage(row),
      chatName: names.get(row.chatId),
      sender: row.sender.id === authorId
        ? { ...row.sender, personId }
        : row.sender,
    })),
    next: rows.length > pageSize ? rows[pageSize - 1]._id : undefined,
  };
}

export async function related(root: Db, db: Db, a: any) {
  if (a.action === "link") {
    const id = new ObjectId(a.personId).toHexString();
    return await withPersonLocks([id], (check) => readOrLink(root, db, a, check));
  }
  return await readOrLink(root, db, a);
}

async function readOrLink(root: Db, db: Db, a: any, check?: () => void) {
  const source: TelegramSource = a.source ?? "bastion";
  const { messages, links } = tables(db);
  if (a.action === "bounds") {
    const filter = await visible(db, source);
    const edge = (d: 1 | -1) =>
      messages.findOne(filter, {
        projection: { date: 1 },
        sort: { date: d, _id: d },
      });
    const [first, last] = await Promise.all([edge(1), edge(-1)]);
    return first && last
      ? {
        start: first.date,
        end: new Date(Date.parse(last.date) + 1).toISOString(),
      }
      : {};
  }
  if (a.action === "timeline") return await timeline(db, source, a);
  if (a.action !== "person" && a.action !== "link") {
    throw new ArchiveError(400, "Unknown action");
  }
  const _id = new ObjectId(a.personId);
  const personId = _id.toHexString();
  const person = await root.collection("objects").findOne({
    ...personFilter,
    _id,
  }, { projection: { "messenger.telegram.id": 1 } });
  if (!person) throw new ArchiveError(404, "Person not found");
  if (a.action === "link") {
    if (a.authorId === null) {
      check?.();
      await links.deleteOne({ personId });
    } else {
      if (!validUser(a.authorId)) {
        throw new ArchiveError(400, "Invalid Telegram user ID");
      }
      try {
        // A profile may be linked before the first sync has created indexes.
        await links.createIndex({ personId: 1 }, { unique: true });
        // Repair links left by older versions only if their person is gone.
        // Compare the old target on write, so another relink always wins.
        const existing = await links.findOne({ _id: a.authorId });
        if (existing && existing.personId !== personId) {
          const prior = await root.collection("objects").findOne({
            _id: new ObjectId(existing.personId),
          }, { projection: { _id: 1 } });
          if (!prior) {
            check?.();
            const moved = await links.updateOne(
              { _id: existing._id, personId: existing.personId },
              { $set: { personId } },
            );
            if (moved.matchedCount) return { ok: true };
          }
        }
        check?.();
        // Separate unique indexes on author and person prevent a concurrent
        // request from moving an existing link to another profile.
        await links.updateOne({ _id: a.authorId, personId }, {
          $setOnInsert: { personId },
        }, { upsert: true });
      } catch (error) {
        if ((error as { code?: number }).code === 11000) {
          throw new ArchiveError(409, "Remove the existing manual link first");
        }
        throw error;
      }
    }
    return { ok: true };
  }
  const manual = await links.findOne({ personId });
  const authorId = manual?._id ?? String(person.messenger?.telegram?.id ?? "");
  if (
    !validUser(authorId) ||
    !manual &&
      (await personIds(root, db, [authorId])).get(authorId) !== personId
  ) {
    return { chats: [], items: [] };
  }
  return {
    manual: !!manual,
    ...await profile(db, source, personId, authorId, a.cursor),
  };
}
