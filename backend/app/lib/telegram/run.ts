import type { Db } from "mongodb";
import { ArchiveError, clientFor } from "./client.ts";
import { nextProvider, type Provider, providers } from "./providers.ts";
import { checkSpace, ensureArchiveIndexes, tables } from "./db.ts";
import { syncTelegram } from "./sync.ts";
import { refreshProjection, revokeChats } from "./projection.ts";
import type {
  TelegramSource,
  TelegramStatus,
} from "@myceliasdk/telegramArchive.ts";

const iso = (offset = 0) => new Date(Date.now() + offset).toISOString();
export async function syncStatus(
  db: Db,
  provider: Provider,
  includeMessageCount = true,
): Promise<TelegramStatus> {
  const { source } = provider;
  const { state, chats, messages } = tables(db);
  const s = await state.findOne({ _id: source });
  const [summary] = await chats.aggregate([{
    $match: { source, revoked: { $ne: true } },
  }, {
    $group: {
      _id: null,
      chats: { $sum: 1 },
      countedChats: { $sum: { $cond: [{ $isNumber: "$count" }, 1, 0] } },
      savedMessages: { $sum: "$count" },
      completeChats: { $sum: { $cond: ["$complete", 1, 0] } },
      verifiedChats: { $sum: { $cond: ["$verified", 1, 0] } },
      mismatches: { $sum: { $cond: ["$mismatch", 1, 0] } },
      aiChats: { $sum: { $cond: ["$ai", 1, 0] } },
    },
  }]).toArray();
  // Full-history totals are displayed as approximate. Reuse the last
  // per-chat verification once every visible chat has a count. On-demand
  // archives may contain partial histories and need a direct count.
  let count: number | undefined;
  if (includeMessageCount) {
    if (
      provider.mode === "full" && summary &&
      summary.countedChats === summary.chats
    ) {
      count = summary.savedMessages;
    } else {
      count = await messages.countDocuments({ source }, {
        hint: { source: 1, ref: 1, messageId: 1 },
        maxTimeMS: 2500,
      }).catch(() => undefined);
    }
  }
  return {
    ...provider,
    paused: s?.paused ?? false,
    phase: !provider.enabled
      ? "disconnected"
      : s?.paused
      ? "paused"
      : s?.phase ?? "idle",
    chats: summary?.chats ?? 0,
    totalChats: s?.totalChats,
    completeChats: summary?.completeChats ?? 0,
    messages: count,
    lastSuccess: s?.lastSuccess,
    lastError: s?.lastError,
    lastCheck: s?.lastCheck,
    folders: provider.enabled ? s?.folders ?? [] : [],
    aiChats: summary?.aiChats ?? 0,
    verifiedChats: summary?.verifiedChats ?? 0,
    mismatches: summary?.mismatches ?? 0,
    mcp: provider.enabled && (s?.mcp ?? false),
  };
}

export async function probe(db: Db, source: TelegramSource) {
  const { state } = tables(db);
  const client = clientFor(source);
  const [viewer, mcp] = await Promise.allSettled([
    client.get("/api/chats", { limit: 1, fold_shared: false }),
    client.tool("list_chats", { limit: 1 }),
  ]);
  const ok = viewer.status === "fulfilled" &&
    Array.isArray(viewer.value?.chats);
  const connected = mcp.status === "fulfilled" &&
    Array.isArray(mcp.value?.chats);
  await state.updateOne({ _id: source }, {
    $set: {
      lastCheck: iso(),
      mcp: connected,
      ...(ok ? { totalChats: viewer.value.total } : {}),
      ...(!ok || !connected
        ? { lastError: !ok ? "Viewer unavailable" : "MCP unavailable" }
        : {}),
    },
    ...(ok && connected ? { $unset: { lastError: "" } } : {}),
  }, { upsert: true });
  return ok;
}

class Paused extends Error {}
export async function runSync(
  root: Db,
  db: Db,
  requested: TelegramSource | undefined,
  report: (v: Record<string, unknown>) => void,
) {
  const { state, chats } = tables(db);
  const done = { success: true, processed: 0, hasMore: false };
  const provider = requested
    ? (await providers(db)).find((p) => p.enabled && p.source === requested)
    : await nextProvider(db);
  if (!provider) return done;
  const { source, mode } = provider;
  await ensureArchiveIndexes(db);
  await state.updateOne({ _id: source }, { $setOnInsert: { paused: false } }, {
    upsert: true,
  });
  const lease = crypto.randomUUID();
  const row = await state.findOneAndUpdate({
    _id: source,
    paused: { $ne: true },
    $or: [{ runningUntil: { $exists: false } }, {
      runningUntil: { $lt: iso() },
    }],
  }, {
    $set: {
      lease,
      runningUntil: iso(240000),
      phase: "syncing",
      attemptAt: iso(),
    },
  });
  if (!row) return done;
  try {
    await checkSpace(db);
    const stillEnabled = async () => {
      const latest = (await providers(db)).find((p) => p.source === source);
      if (!latest?.enabled || latest.mode !== mode) throw new Paused();
    };
    await stillEnabled();
    if (!row.lastCheck || row.lastCheck < iso(-900000)) await probe(db, source);
    const client = clientFor(source);
    let processed = 0;
    await syncTelegram({
      root,
      db,
      source,
      mode,
      client,
      maxPages: 24,
      onRevoke: (filter) => revokeChats(root, db, filter),
      onMessages: async (_c, docs) => {
        processed += docs.length;
      },
      onProgress: async (data) => {
        await stillEnabled();
        const ok = await state.updateOne({
          _id: source,
          lease,
          paused: { $ne: true },
        }, { $set: { runningUntil: iso(240000) } });
        if (!ok.matchedCount) throw new Paused();
        report({ source, processed, stage: data.phase ?? "syncing" });
      },
    });

    const latest = await state.findOne({ _id: source });
    const continueCatalog = !!latest?.scan || !!latest?.needsFolders ||
      (latest?.folderIndex ?? 0) < (latest?.folders?.length ?? 0);
    await state.updateOne({ _id: source, lease }, {
      $set: { catalogRequested: continueCatalog },
      $unset: { lastError: "", retry: "" },
    });
    const delta = await state.findOne({
      _id: source,
      "delta.offset": { $gt: 0 },
    });
    const backfill = mode === "full" && processed > 0 &&
      !!await chats.findOne({
        source,
        revoked: { $ne: true },
        $and: [
          {
            $or: [{ pendingHead: true }, {
              complete: false,
              mismatch: { $ne: true },
            }],
          },
          {
            $or: [{ retryAt: { $exists: false } }, {
              retryAt: { $lte: iso() },
            }],
          },
        ],
      });
    return await finishSyncBatch(root, db, source, processed, backfill || !!delta);
  } catch (err) {
    if (err instanceof Paused) return done;
    const disk = err instanceof Error &&
      err.message.startsWith("Telegram sync paused:");
    const message = disk
      ? err.message
      : err instanceof ArchiveError
      ? err.message
      : err instanceof DOMException && err.name === "TimeoutError"
      ? "Viewer timed out"
      : "Archive sync failed";
    await state.updateOne({ _id: source, lease }, {
      $set: {
        phase: "retry",
        lastError: message,
        retry: iso(60000),
        ...(disk ? { paused: true } : {}),
      },
    });
    throw new Error(message);
  } finally {
    await state.updateOne({ _id: source, lease }, {
      $unset: { lease: "", runningUntil: "" },
    });
  }
}

// Backfill can be the only progress on a fully synchronized archive. Keep
// its count separate until the history continuation decision has been made.
export async function finishSyncBatch(
  root: Db,
  db: Db,
  source: TelegramSource,
  processed: number,
  moreHistory: boolean,
) {
  const projected = await refreshProjection(root, db, source);
  const pendingAI = await tables(db).chats.findOne({
    source, ai: true, aiPending: true, revoked: { $ne: true },
    providerDisabled: { $ne: true },
  }, { projection: { _id: 1 } });
  return {
    success: true,
    processed: processed + projected,
    hasMore: moreHistory || !!pendingAI,
  };
}
