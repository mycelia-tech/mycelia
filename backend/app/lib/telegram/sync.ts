import type { Db, Filter } from "mongodb";
import type {
  TelegramFolder,
  TelegramSource,
} from "@myceliasdk/telegramArchive.ts";
import {
  archiveDate,
  archiveRef,
  type ChatDoc,
  type MessageDoc,
  normalizeChat,
  normalizeMessage,
  normalizeVersions,
  type PageCursor,
  type VersionDoc,
} from "./normalize.ts";

import { projectBatch, saveCanonical } from "./projection.ts";

export interface ArchiveReader {
  publicUrl: string;
  get(path: string, params?: Record<string, any>): Promise<any>;
}
export interface SyncOptions {
  db: Db;
  root?: Db;
  mode?: "full" | "on-demand";
  client: ArchiveReader;
  source: TelegramSource;
  maxPages?: number;
  onRevoke?: (filter: Filter<ChatDoc>) => Promise<void>;
  onMessages?: (chat: ChatDoc, docs: MessageDoc[]) => Promise<void>;
  onProgress?: (data: Record<string, unknown>) => Promise<void>;
}
interface State {
  _id: TelegramSource;
  totalChats?: number;
  lastCatalog?: string;
  lastDelta?: string;
  lastSuccess?: string;
  folders?: TelegramFolder[];
  folderIndex?: number;
  folderPage?: { offset: number; refs: string[] } | null;
  needsFolders?: boolean;
  retryFoldersAt?: string | null;
  retryChangesAt?: string | null;
  retryCatalogAt?: string | null;
  lastRefresh?: string;
  scan?: { start: string; offset: number; denied?: string[] };
  delta?: { start: string; since: string; offset: number } | null;
  changes?: { since: string; until?: string; before?: string; skip?: number };
}
interface Chat extends ChatDoc {
  headAttemptAt?: string;
  observedStamp?: string;
  pendingStamp?: string | null;
  pendingCursor?: PageCursor | null;
  newHead?: PageCursor | null;
}
interface Versions {
  _id: string;
  versions: VersionDoc[];
}

const PAGE = 250;
const PAGE_SIZES = [4, 16, 64, PAGE];
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const now = (offset = 0) => new Date(Date.now() + offset).toISOString();
const state = ({ db }: SyncOptions) => db.collection<State>("state");
const chats = ({ db }: SyncOptions) => db.collection<Chat>("chats");
const messages = ({ db }: SyncOptions) => db.collection<MessageDoc>("messages");
const versions = ({ db }: SyncOptions) => db.collection<Versions>("versions");
const chatPath = (ref: string) => "/api/chats/" + archiveRef(ref);

function requireArray(value: unknown): Record<string, any>[] {
  if (!Array.isArray(value)) throw new Error("Invalid archive page");
  return value;
}

async function progress(
  o: SyncOptions,
  change: Partial<State> & { phase?: string },
) {
  await state(o).updateOne({ _id: o.source }, { $set: change }, {
    upsert: true,
  });
  await o.onProgress?.({ ...change });
}

async function catalogPage(
  o: SyncOptions,
  offset: number,
  folder?: number,
  limit = 500,
) {
  const result = await o.client.get("/api/chats", {
    limit,
    offset,
    fold_shared: false,
    ...(folder != null ? { folder_id: folder } : {}),
  });
  const list = requireArray(result?.chats);
  if (
    !Number.isSafeInteger(result.total) || result.total < 0 ||
    (!list.length && (result.has_more || offset < result.total))
  ) {
    throw new Error("Incomplete archive catalogue");
  }
  return {
    list,
    total: Number(result.total),
    more: result.has_more ?? offset + list.length < result.total,
  };
}

async function revoke(o: SyncOptions, filter: Filter<ChatDoc>) {
  if (o.onRevoke) return await o.onRevoke(filter);
  await o.db.collection<ChatDoc>("chats").updateMany(filter, {
    $set: { revoked: true, ai: false },
  });
}

async function saveCatalog(
  o: SyncOptions,
  rows: Record<string, any>[],
  generation?: string,
) {
  const docs = rows.map((row) =>
    normalizeChat(row, o.source, o.client.publicUrl)
  );
  if (!docs.length) return [];
  // Read first so a changed head stays queued even when a worker is interrupted
  // after cataloguing and before fetching the corresponding messages.
  const old = await chats(o).find({ _id: { $in: docs.map((c) => c.id) } }, {
    projection: { observedStamp: 1, headAt: 1, oldRef: 1, oldPeer: 1 },
  }).toArray();
  const existing = new Map(old.map((c) => [c._id, c]));
  // A formerly merged segment may have lost its grant. Freeze its original
  // identity and hide the entire chat until the viewer confirms that same pair.
  const denied = new Set<string>();
  const allowed = docs.filter((doc) => {
    const previous = existing.get(doc.id);
    if (
      previous?.oldRef &&
      (previous.oldRef !== doc.oldRef || previous.oldPeer !== doc.oldPeer)
    ) {
      denied.add(doc.id);
      return false;
    }
    return true;
  });
  if (denied.size) {
    await revoke(o, { _id: { $in: [...denied] }, source: o.source });
  }
  if (!allowed.length) return [...denied];
  await chats(o).bulkWrite(
    allowed.map(({ _id, ai, folders, ...fields }) => {
      const previous = existing.get(_id);
      const addedSegment = !!(previous && !previous.oldRef && fields.oldRef);
      const changed = previous?.headAt &&
        previous.observedStamp !== fields.stamp;
      const missing = [
        "lastDate",
        "username",
        "description",
        "participants",
        "oldPeer",
        "oldRef",
        "remotePath",
        "avatar",
      ]
        .filter((key) => fields[key as keyof typeof fields] === undefined);
      if (addedSegment) {
        missing.push(
          "cursor",
          "head",
          "pendingCursor",
          "pendingStamp",
          "newHead",
          "headAt",
          "headAttemptAt",
          "pageAt",
          "observedStamp",
          "refreshAt",
          "count",
          "retryAt",
        );
      }
      const initial = { complete: false, verified: false, mismatch: false };
      return {
        updateOne: {
          filter: { _id },
          upsert: true,
          update: {
            $set: {
              ...Object.fromEntries(
                Object.entries(fields).filter(([, value]) =>
                  value !== undefined
                ),
              ),
              ...(generation ? { generation } : {}),
              ...(addedSegment
                ? { ...initial, pendingHead: false }
                : changed
                ? { pendingHead: true }
                : {}),
            },
            $unset: Object.fromEntries(missing.map((k) => [k, ""])),
            $setOnInsert: {
              ai,
              folders,
              ...(addedSegment ? {} : initial),
            },
          },
        },
      };
    }),
    { ordered: false },
  );
  return [...denied];
}

// The chat list is ordered by descending last message time. A burst or a
// resume after sleep can span many pages. Overlap the previous minute for
// late captures and save progress without acknowledging the window early.
async function recentCatalog(o: SyncOptions, s: State, until: number) {
  const previous = s.lastDelta ?? s.lastCatalog ?? s.scan?.start ?? now();
  const delta = s.delta ?? {
    start: now(),
    since: new Date(Date.parse(previous) - MINUTE).toISOString(),
    offset: 0,
  };
  for (let page = 0; page < 3; page++) {
    const { list, total, more } = await catalogPage(
      o,
      delta.offset,
      undefined,
      150,
    );
    await saveCatalog(o, list);
    const last = list.at(-1)?.last_message_date;
    if (!more || !last || archiveDate(last) < delta.since) {
      await progress(o, {
        totalChats: total,
        lastDelta: delta.start,
        delta: null,
      });
      return;
    }
    delta.offset += Math.max(1, list.length - 8);
    await progress(o, { totalChats: total, delta });
    if (Date.now() >= until) return;
  }
}

async function catalog(o: SyncOptions, s: State, until: number) {
  let scan: NonNullable<State["scan"]> = s.scan ?? { start: now(), offset: 0 };
  while (Date.now() < until) {
    const { list, total, more } = await catalogPage(o, scan.offset);
    const denied = await saveCatalog(o, list, scan.start);
    scan = {
      start: scan.start,
      offset: scan.offset + list.length,
      denied: [...new Set([...(scan.denied ?? []), ...denied])],
    };
    if (more) {
      await progress(o, { phase: "catalog", totalChats: total, scan });
      continue;
    }
    // The viewer's offset list moves as messages arrive. A short scan is
    // retried instead of silently publishing a misleading completeness claim.
    const seen = await chats(o).countDocuments({
      source: o.source,
      $or: [{ generation: scan.start }, { _id: { $in: scan.denied ?? [] } }],
    });
    if (seen === total) {
      await revoke(o, {
        source: o.source,
        generation: { $ne: scan.start },
        _id: { $nin: scan.denied ?? [] },
      });
    }
    await state(o).updateOne({ _id: o.source }, { $unset: { scan: "" } });
    await progress(o, {
      lastCatalog: now(),
      retryCatalogAt: seen === total ? null : now(5 * MINUTE),
      totalChats: total,
      needsFolders: true,
    });
    s.needsFolders = true;
    return;
  }
}

async function syncFolders(o: SyncOptions, s: State, until: number) {
  if (s.needsFolders) {
    const folders = requireArray((await o.client.get("/api/folders"))?.folders)
      .filter((row) =>
        Number.isSafeInteger(row.id) && typeof row.title === "string"
      )
      .map((row) => ({ id: row.id, title: row.title, count: row.chat_count }));
    await chats(o).updateMany({ source: o.source }, {
      $pull: { folders: { $nin: folders.map((f) => f.id) } },
    });
    await progress(o, {
      folders,
      folderIndex: 0,
      needsFolders: false,
      folderPage: null,
    });
    s.folders = folders;
    s.folderIndex = 0;
    s.folderPage = null;
  }
  const folders = s.folders ?? [];
  let index = s.folderIndex ?? 0;
  // Folder names alone are not membership. Read the viewer's own filtered
  // catalogue and only drop previous memberships after its final page.
  while (index < folders.length && Date.now() < until) {
    const folder = folders[index];
    const refs = new Set<string>(s.folderPage?.refs);
    let offset = s.folderPage?.offset ?? 0;
    for (;;) {
      const { list, more, total } = await catalogPage(o, offset, folder.id);
      for (const item of list) refs.add(archiveRef(item.ref));
      if (!more) {
        if (refs.size === total) {
          const all = Array.from(refs);
          await chats(o).updateMany({ source: o.source, ref: { $in: all } }, {
            $addToSet: { folders: folder.id },
          });
          await chats(o).updateMany({
            source: o.source,
            ref: { $nin: all },
            folders: folder.id,
          }, { $pull: { folders: folder.id } });
        }
        break;
      }
      offset += list.length;
      if (Date.now() >= until) {
        await progress(o, { folderPage: { offset, refs: [...refs] } });
        return;
      }
    }
    s.folderPage = null;
    await progress(o, { folderIndex: ++index, folderPage: null });
  }
}

function cursor(row: Record<string, any>, chat: Chat) {
  return {
    id: Number(row.id),
    peer: Number(row.chat_id ?? chat.peer),
    date: row.date as string,
  };
}

async function readPage(
  o: SyncOptions,
  chat: Chat,
  before?: PageCursor | null,
  requested = PAGE,
) {
  const limit = Math.min(requested, chat.pageLimit ?? PAGE);
  const smaller = PAGE_SIZES.filter((n) => n < limit).at(-1);
  const started = Date.now();
  let rows: Record<string, any>[];
  try {
    rows = requireArray(
      await o.client.get(chatPath(chat.ref) + "/messages", {
        limit,
        physical_only: !chat.oldRef,
        ...(before
          ? {
            before_date: before.date,
            // The extra chat-id branch prevents an indexed date seek on
            // ordinary physical chats. Only merged timelines need that key.
            ...(chat.oldRef ? { before_chat_id: before.peer } : {}),
            before_id: before.id,
          }
          : {}),
      }),
    );
  } catch (error) {
    if (
      smaller && error instanceof Error && (error.name === "TimeoutError" ||
        ("status" in error &&
          [408, 413, 502, 503, 504].includes(Number(error.status))))
    ) {
      // Keep the cursor untouched. Do not overlap an interrupted viewer
      // query with an immediate second request against the same group.
      await chats(o).updateOne({ _id: chat.id }, {
        $set: { pageLimit: smaller, fastPages: 0 },
      });
    }
    throw error;
  }
  const elapsed = Date.now() - started;
  let tuning: Pick<Chat, "pageLimit" | "fastPages"> = {};
  if (smaller && elapsed >= 20_000) {
    tuning = { pageLimit: smaller, fastPages: 0 };
  } else if (requested === PAGE && limit < PAGE) {
    const fastPages = elapsed < 4_000 && rows.length === limit
      ? (chat.fastPages ?? 0) + 1
      : 0;
    tuning = fastPages >= 8
      ? { pageLimit: PAGE_SIZES.find((n) => n > limit) ?? PAGE, fastPages: 0 }
      : { fastPages };
  }
  const next = rows.length ? cursor(rows[rows.length - 1], chat) : null;
  if (
    before && next && before.date === next.date && before.id === next.id &&
    before.peer === next.peer
  ) {
    throw new Error("Archive cursor stalled");
  }
  await persist(o, chat, rows);
  return {
    next,
    first: rows.length ? cursor(rows[0], chat) : null,
    rows,
    tuning,
    end: rows.length < limit,
  };
}

export async function persist(
  o: SyncOptions,
  chat: Chat,
  rows: Record<string, any>[],
) {
  if (!rows.length) return [];
  const docs = rows.map((row) =>
    normalizeMessage(row, chat, o.client.publicUrl)
  );
  const edited = docs.filter((m) => m.versions);
  if (edited.length) {
    const saved = await versions(o).find({
      _id: { $in: edited.map((m) => m.id) },
    }, { projection: { "versions.date": 1 } }).toArray();
    const known = new Map(saved.map((v) => [v._id, v.versions.length]));
    for (const m of edited) {
      if (known.get(m.id) !== Math.min(m.versions!, 500)) {
        m.needsVersions = true;
      }
    }
  }
  if (o.root) {
    await projectBatch(o.root, o.db, chat, docs, "save");
  } else {
    await saveCanonical(o.db, docs);
  }
  await o.onMessages?.(chat, docs);
  return docs;
}

export async function syncVersions(o: SyncOptions, m: MessageDoc) {
  const rows = requireArray(
    await o.client.get(
      chatPath(m.ref) + "/messages/" + m.messageId + "/versions",
      { limit: 500 },
    ),
  );
  const result = normalizeVersions(rows, m);
  await versions(o).replaceOne({ _id: m.id }, { versions: result }, {
    upsert: true,
  });
  const expected = Math.min(m.versions ?? 0, 500);
  await messages(o).updateOne(
    { _id: m.id, versions: m.versions },
    result.length < expected
      ? { $set: { needsVersions: true, versionsRetryAt: now(15 * MINUTE) } }
      : { $unset: { needsVersions: "", versionsRetryAt: "" } },
  );
  return result;
}

async function verify(o: SyncOptions, c: Chat) {
  const stats = await o.client.get(chatPath(c.ref) + "/stats");
  if (!Number.isSafeInteger(stats?.messages) || stats.messages < 0) {
    throw new Error("Invalid archive statistics");
  }
  const filter = { chatId: c.id };
  const bounds = (direction: 1 | -1) =>
    messages(o).findOne(filter, {
      projection: { date: 1 },
      sort: { date: direction, _id: direction },
    });
  const [count, first, last] = await Promise.all([
    messages(o).countDocuments(filter),
    bounds(1),
    bounds(-1),
  ]);
  const verified = count === stats.messages && first?.date ===
      (stats.first_message_date
        ? archiveDate(stats.first_message_date)
        : undefined) &&
    last?.date ===
      (stats.last_message_date
        ? archiveDate(stats.last_message_date)
        : undefined);
  return {
    count,
    verified,
    complete: verified,
    mismatch: !verified,
    refreshAt: now(verified ? 24 * HOUR : 15 * MINUTE),
  };
}

// History, the moving head and the periodic reconciliation have independent
// cursors. A page becomes durable before its cursor moves. A restart replays
// at most the interrupted page, never a time slice inferred from local rows.
async function page(o: SyncOptions, c: Chat, head = false) {
  const current = head && c.headAt;
  const { first, next, rows, end, tuning } = await readPage(
    o,
    c,
    current ? c.pendingCursor : c.cursor,
    current ? 32 : PAGE,
  );
  const patch: Partial<Chat> = { retryAt: now(), ...tuning };
  if (current) {
    patch.headAttemptAt = now();
    const reached = rows.some((row) =>
      Number(row.id) === c.head?.id &&
      Number(row.chat_id ?? c.peer) === c.head?.peer
    );
    const newHead = c.newHead ?? first;
    const stamp = c.pendingStamp ?? c.stamp;
    if (end || reached) {
      Object.assign(patch, {
        headAt: now(),
        head: newHead ?? c.head,
        pendingCursor: null,
        newHead: null,
        pendingHead: stamp !== c.stamp,
        observedStamp: stamp,
        pendingStamp: null,
      });
      if (
        c.complete &&
        (c.head?.id !== newHead?.id || c.head?.peer !== newHead?.peer)
      ) {
        Object.assign(patch, await verify(o, c));
        // A new message must not postpone a scheduled historical pass.
        if (patch.verified && c.refreshAt) patch.refreshAt = c.refreshAt;
      }
    } else {
      Object.assign(patch, {
        newHead,
        pendingStamp: stamp,
        pendingCursor: next,
        pendingHead: true,
      });
    }
  } else {
    Object.assign(patch, { pageAt: now(), cursor: end ? null : next });
    if (!c.headAt) {
      Object.assign(patch, {
        headAt: now(),
        head: first,
        observedStamp: c.stamp,
        pendingHead: false,
      });
    }
    if (end) Object.assign(patch, await verify(o, c));
    else if (c.complete) patch.refreshAt = now();
  }
  await chats(o).updateOne({ _id: c.id }, { $set: patch });
}

export async function syncChat(o: SyncOptions, ref: string) {
  archiveRef(ref);
  const filter = { source: o.source, ref, revoked: { $ne: true } };
  let chat = await chats(o).findOne(filter);
  if (!chat) {
    const row = await o.client.get(chatPath(ref));
    if (row?.ref !== ref) throw new Error("Archive chat reference mismatch");
    await saveCatalog(o, [row]);
    chat = await chats(o).findOne(filter);
  }
  if (!chat) throw new Error("Archive chat missing");
  try {
    await page(o, chat, true);
    if (
      chat.headAt &&
      (!chat.complete && !chat.mismatch ||
        chat.refreshAt && chat.refreshAt <= now())
    ) {
      await page(o, chat);
    }
  } catch (error) {
    if (missingGrant(error)) {
      await revoke(o, { source: o.source, _id: chat.id });
    }
    throw error;
  }
  return await chats(o).findOne(filter);
}

// The changes endpoint is a review feed. It can omit hidden chats and rows
// tied at a timestamp, so use it for prompt refreshes only. The independent
// background scan still re-reads every historical page.
async function refreshChanges(o: SyncOptions, s: State) {
  const since = s.changes?.since ?? s.lastDelta ?? now(-MINUTE);
  const until = s.changes?.until ?? now();
  const result = await o.client.get("/api/changes", {
    since,
    before: s.changes?.before ?? until,
    archive_scope: "all",
    review_state: "all",
    reactions: true,
    transcripts: true,
    limit: 16,
  });
  const seen = new Set<string>();
  const events = requireArray(result?.changes);
  const deadline = Date.now() + 4_000;
  for (let i = s.changes?.skip ?? 0; i < events.length; i++) {
    if (Date.now() >= deadline) {
      await progress(o, {
        changes: { since, until, before: s.changes?.before, skip: i },
      });
      return;
    }
    const event = events[i];
    const ref = archiveRef(event.chat?.ref);
    const id = event.message_id;
    if (!Number.isSafeInteger(id) || seen.has(ref + ":" + id)) continue;
    seen.add(ref + ":" + id);
    const chat = await chats(o).findOne({
      source: o.source,
      revoked: { $ne: true },
      $or: [{ ref }, { oldRef: ref }],
    });
    if (!chat?.headAt) continue; // Its first full pass is still pending.
    let rows: Record<string, any>[];
    try {
      rows = requireArray(
        await o.client.get(chatPath(ref) + "/messages", {
          physical_only: true,
          before_id: id + 1,
          limit: 1,
        }),
      );
    } catch (error) {
      if (!missingGrant(error)) throw error;
      await revoke(o, { _id: chat.id, source: o.source });
      continue;
    }
    if (rows[0]?.id === id) await persist(o, chat, [rows[0]]);
  }
  await progress(o, {
    changes: result.next_before && result.next_before !== s.changes?.before
      ? { since, until, before: result.next_before }
      : { since: until },
  });
}

// Optional endpoints have their own retry clocks. A missing versions row
// must not hold the rest of a large archive behind one request.
async function enrich(o: SyncOptions, s: State, due: boolean, manual: boolean) {
  async function attempt(
    key: "retryFoldersAt" | "retryChangesAt",
    task: () => Promise<void>,
  ) {
    if (s[key] && s[key] > now()) return;
    try {
      await task();
      if (s[key]) await progress(o, { [key]: null });
    } catch (error) {
      if (!retryable(error)) throw error;
      await progress(o, { [key]: now(5 * MINUTE) });
    }
  }
  if (
    !manual && (due || s.changes?.before || s.changes?.skip || s.retryChangesAt)
  ) {
    await attempt("retryChangesAt", () => refreshChanges(o, s));
  }
  if (s.needsFolders || (s.folderIndex ?? 0) < (s.folders?.length ?? 0)) {
    await attempt(
      "retryFoldersAt",
      () => syncFolders(o, s, Date.now() + (manual ? 30_000 : 4_000)),
    );
  }
  if (manual) return;
  const queue = await messages(o).find({
    source: o.source,
    needsVersions: true,
    $or: [{ versionsRetryAt: { $exists: false } }, {
      versionsRetryAt: { $lte: now() },
    }],
  }).limit(16).project<MessageDoc>({
    _id: 1,
    id: 1,
    ref: 1,
    messageId: 1,
    peer: 1,
    versions: 1,
  }).toArray();
  const until = Date.now() + 6_000;
  for (const m of queue) {
    if (Date.now() >= until) break;
    try {
      await syncVersions(o, m);
    } catch (error) {
      if (!retryable(error)) throw error;
      if (missingGrant(error)) {
        await revoke(o, {
          source: o.source,
          $or: [{ ref: m.ref }, { oldRef: m.ref }],
        });
      }
      await messages(o).updateOne({ _id: m.id }, {
        $set: { versionsRetryAt: now(15 * MINUTE) },
      });
    }
  }
}

function missingGrant(error: unknown) {
  return error instanceof Error && "status" in error && error.status === 404;
}

function retryable(error: unknown) {
  if (error instanceof Error && "status" in error) {
    return error.status !== 403 && error.status !== 401;
  }
  return error instanceof TypeError ||
    error instanceof DOMException && error.name === "TimeoutError";
}

export async function syncTelegram(o: SyncOptions) {
  const { source } = o;
  const s = await state(o).findOne({ _id: source }) ?? { _id: source };
  const start = Date.now();
  const until = start + 32_000;
  let checkedAt = start;
  const { client, onProgress } = o;
  // A single remote page can take longer than the normal tick. Renew the
  // worker lease and check pause between requests, including metadata reads.
  if (onProgress) {
    o = {
      ...o,
      client: {
        publicUrl: client.publicUrl,
        async get(path, params) {
          if (Date.now() - checkedAt >= 10_000) {
            await onProgress({});
            checkedAt = Date.now();
          }
          return await client.get(path, params);
        },
      },
    };
  }
  const limit = Math.max(0, o.maxPages ?? 12);
  const due = !s.lastDelta || Date.parse(s.lastDelta) <= start - MINUTE;
  const full = !!s.scan || !s.lastCatalog ||
    !!s.retryCatalogAt && s.retryCatalogAt <= now() ||
    Date.parse(s.lastCatalog) <= start - 6 * HOUR;
  const initial = !s.lastDelta && !s.lastCatalog && !s.scan && !s.delta;
  if (!initial && (due || s.delta)) await recentCatalog(o, s, start + 8_000);
  if (full) await catalog(o, s, Math.max(start + 15_000, Date.now() + 1_000));
  if (initial) await progress(o, { lastDelta: new Date(start).toISOString() });
  if (o.mode === "on-demand" || !limit) {
    await enrich(o, s, false, true);
    await progress(o, { phase: "catalog", lastSuccess: now() });
    return;
  }

  let left = limit;
  const failures: unknown[] = [];
  const ready = () => ({
    source,
    revoked: { $ne: true },
    $or: [{ retryAt: { $exists: false } }, { retryAt: { $lte: now() } }],
  });
  async function run(items: Chat[], head = false) {
    const deadline = head ? start + 10_000 : until;
    let first = true;
    for (const c of items) {
      if (left <= 0 || (!first && Date.now() >= deadline)) return;
      first = false;
      left--;
      try {
        await page(o, c, head);
      } catch (error) {
        if (missingGrant(error)) await revoke(o, { _id: c.id, source });
        else {await chats(o).updateOne({ _id: c.id }, {
            $set: {
              retryAt: now(5 * MINUTE),
              ...(head ? { headAttemptAt: now() } : {}),
            },
          });}
        if (!retryable(error)) throw error;
        failures.push(error);
        if (failures.length >= 3) return;
      }
    }
  }

  // A burst of recent activity must not starve the history cursor forever.
  const reserve = limit - Math.max(1, Math.floor(limit / 2));
  do {
    const hot = await chats(o).find({ ...ready(), pendingHead: true })
      .sort({ headAttemptAt: 1, headAt: 1 })
      .limit(left - reserve).toArray();
    if (!hot.length) break;
    await run(hot, true);
  } while (
    left > reserve && failures.length < 3 && Date.now() < start + 10_000
  );
  if (left > 0) {
    const history = await chats(o).find({
      ...ready(),
      complete: false,
      $and: [{
        $or: [{ mismatch: { $ne: true } }, { refreshAt: { $lte: now() } }],
      }],
    })
      .sort({ pageAt: 1, lastDate: -1 }).limit(left).toArray();
    // Reserve one old-page reread every five minutes while a very large
    // first import is still in progress. Once caught up, use all spare slots.
    if (
      !history.length || !s.lastRefresh || s.lastRefresh <= now(-5 * MINUTE)
    ) {
      const refresh = await chats(o).find({
        ...ready(),
        complete: true,
        refreshAt: { $lte: now() },
      })
        .sort({ refreshAt: 1 }).limit(history.length ? 1 : left).toArray();
      await run(refresh);
      await progress(o, { lastRefresh: now() });
    }
    if (left > 0 && failures.length < 3) await run(history);
  }
  await enrich(o, s, due, false);
  if (failures.length >= 3) throw failures[0];
  await progress(o, {
    phase: left === 0 || Date.now() >= until ? "backfill" : "idle",
    lastSuccess: now(),
  });
}
