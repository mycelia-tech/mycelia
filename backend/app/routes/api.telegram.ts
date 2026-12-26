import type { Express, Request, Response } from "express";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { z } from "zod";
import { authenticateOr401, verifyToken } from "@/lib/auth/core.server.ts";
import { defaultResourceManager } from "@/lib/auth/resources.ts";
import { permissionDenied } from "@/lib/auth/utils.ts";
import { getRootDB } from "@/lib/mongo/core.server.ts";
import { asyncHandler } from "@/middleware/asyncHandler.ts";
import { archiveDB, tables } from "@/lib/telegram/db.ts";
import { ArchiveError, clientFor } from "@/lib/telegram/client.ts";
import { probe, syncStatus } from "@/lib/telegram/run.ts";
import {
  changeProvider,
  providers,
  selected,
} from "@/lib/telegram/providers.ts";
import { publicChat } from "@/lib/telegram/present.ts";
import {
  authors,
  chatFor,
  history,
  listChats,
  versions,
} from "@/lib/telegram/read.ts";
import { setAI } from "@/lib/telegram/projection.ts";
import { related } from "@/lib/telegram/related.ts";
import { enqueueJob } from "@/lib/jobs/queue.ts";

const chatId = z.string().regex(/^tg-[0-9a-f]{24}$/);
const messageId = z.string().regex(/^tm-[0-9a-f]{24}$/);
const source = z.enum(["mac", "bastion"]);
const cursor = z.string().max(256).optional();
const time = z.string().datetime({ offset: true }).transform((x) =>
  new Date(x).toISOString()
);
const personId = z.string().regex(/^[0-9a-f]{24}$/);
const filters = {
  source: source.optional(),
  chatId: chatId.optional(),
  limit: z.number().int().min(1).max(100).optional(),
  cursor,
  query: z.string().trim().max(500).optional(),
  author: z.string().regex(/^-?\d{1,20}$/).optional(),
  type: z.enum(["private", "group", "channel"]).optional(),
  ai: z.boolean().optional(),
  archived: z.boolean().optional(),
  outgoing: z.boolean().optional(),
  folder: z.number().int().optional(),
  start: time.optional(),
  end: time.optional(),
  remote: z.boolean().optional(),
  topicId: z.number().int().optional(),
  replyTo: messageId.optional(),
  kind: z.enum([
    "photo",
    "video",
    "video_note",
    "voice",
    "audio",
    "document",
    "sticker",
    "animation",
    "other",
    "media",
    "links",
    "edited",
    "pinned",
    "deleted",
  ]).optional(),
};
export const requestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("status"),
    includeMessageCount: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("provider"),
    source,
    enabled: z.boolean().optional(),
    mode: z.enum(["full", "on-demand"]).optional(),
    makeDefault: z.boolean().optional(),
  }).refine((v) =>
    v.enabled !== undefined || v.mode !== undefined || v.makeDefault === true
  ),
  z.object({
    action: z.literal("control"),
    source,
    command: z.enum(["pause", "resume", "sync", "test"]),
  }),
  z.object({ action: z.literal("chats"), ...filters }),
  z.object({ action: z.literal("chat"), chatId }),
  z.object({ action: z.literal("stats"), chatId }),
  z.object({ action: z.literal("search"), ...filters }),
  z.object({
    action: z.literal("messages"),
    ...filters,
    chatId,
    messageId: messageId.optional(),
    direction: z.enum(["older", "newer"]).optional(),
  }),
  z.object({ action: z.literal("authors"), ...filters, chatId }),
  z.object({ action: z.literal("versions"), chatId, messageId }),
  z.object({ action: z.literal("topics"), chatId }),
  z.object({ action: z.literal("setAI"), chatId, enabled: z.boolean() }),
  z.object({
    action: z.literal("timeline"),
    source: source.optional(),
    start: time,
    end: time,
    buckets: z.number().int().min(1).max(500).optional(),
  }),
  z.object({ action: z.literal("bounds"), source: source.optional() }),
  z.object({
    action: z.literal("person"),
    source: source.optional(),
    personId,
    cursor,
  }),
  z.object({
    action: z.literal("link"),
    personId,
    authorId: z.string().regex(/^[1-9]\d{0,15}$/).nullable(),
  }),
]);
async function owner(req: Request, res: Response, action = "read") {
  const auth = await authenticateOr401(req, res);
  if (
    auth.principal !== (Deno.env.get("TELEGRAM_ARCHIVE_OWNER") || "admin") ||
    !auth.credentialBindings?.length
  ) permissionDenied();
  await defaultResourceManager.ensureAllowed(auth, {
    path: "telegram/archive",
    actions: [action],
  });
}
export async function telegramAction(a: z.infer<typeof requestSchema>) {
  const db = await archiveDB();
  const root = await getRootDB();
  const { state } = tables(db);
  if (a.action === "status" || a.action === "provider") {
    if (a.action === "provider" && await changeProvider(root, db, a)) {
      await enqueueJob({ type: "telegram_archive_sync", source: a.source }, {
        trigger: { type: "manual" },
      });
    }
    const includeMessageCount = a.action === "status"
      ? a.includeMessageCount
      : true;
    return {
      sources: await Promise.all(
        (await providers(db)).map((p) =>
          syncStatus(db, p, includeMessageCount)
        ),
      ),
    };
  }
  const choices = await providers(db);
  if (a.action === "control") {
    const s = a.source;
    const p = selected(choices, s);
    if (a.command === "test") await probe(db, s);
    else if (a.command === "pause") {
      await state.updateOne({ _id: s }, { $set: { paused: true } }, {
        upsert: true,
      });
    } else {
      if (a.command === "resume") {
        await state.updateOne({ _id: s }, {
          $set: { paused: false },
          $unset: { retry: "" },
        }, { upsert: true });
      }
      if (a.command === "sync") {
        await state.updateOne({ _id: s }, {
          $unset: {
            lastDelta: "",
            ...(p.mode === "on-demand" ? { lastCatalog: "" } : {}),
          },
        });
      }
      await enqueueJob({ type: "telegram_archive_sync", source: s }, {
        trigger: { type: "manual" },
      });
    }
    return syncStatus(db, p);
  }
  if (a.action === "chats") {
    return listChats(db, { ...a, source: selected(choices, a.source).source });
  }
  if (a.action === "search") {
    const chat = a.chatId ? await chatFor(db, a.chatId) : undefined;
    const p = selected(choices, chat?.source ?? a.source);
    if (a.source && p.source !== a.source) {
      throw new ArchiveError(400, "Archive mismatch");
    }
    return history(
      root,
      db,
      { ...a, source: p.source },
      chat,
      true,
    );
  }
  if (
    a.action === "link" || a.action === "person" || a.action === "timeline" ||
    a.action === "bounds"
  ) {
    return related(root, db, {
      ...a,
      source:
        selected(choices, a.action === "link" ? undefined : a.source).source,
    });
  }
  const c = await chatFor(db, a.chatId);
  selected(choices, c.source);
  if ("source" in a && a.source && a.source !== c.source) {
    throw new ArchiveError(400, "Archive mismatch");
  }
  switch (a.action) {
    case "chat":
      return publicChat(c);
    case "stats": {
      const [local, stats] = await Promise.all([
        tables(db).messages.countDocuments({ chatId: c.id }),
        clientFor(c.source).tool("get_chat_stats", { chat_id: c.ref })
          .catch(() => null),
      ]);
      const archived = Number.isSafeInteger(stats?.messages)
        ? stats.messages
        : undefined;
      return {
        local,
        archived,
        verified: !!c.verified && (archived == null || local === archived),
        mismatch: !!c.mismatch ||
          (!!c.complete && archived != null && local !== archived),
      };
    }
    case "authors":
      return authors(root, db, c, a);
    case "messages":
      return history(root, db, a, c);
    case "versions":
      return versions(root, db, c, a.messageId);
    case "topics": {
      const topics = db.collection<{ _id: string; items: unknown[] }>("topics");
      try {
        const rows = await clientFor(c.source).tool("get_topics", {
          chat_id: c.ref,
        });
        const items = (rows.topics ?? []).map((r: any) => ({
          id: r.id,
          title: r.title,
          count: r.message_count,
        }));
        await topics.updateOne({ _id: c.id }, { $set: { items } }, {
          upsert: true,
        });
        return { items };
      } catch (e) {
        const cached = await topics.findOne({ _id: c.id });
        if (cached) return { items: cached.items };
        throw e;
      }
    }
    case "setAI":
      await setAI(root, db, c, a.enabled);
      return { ai: a.enabled };
  }
}

// Browser media elements cannot supply an Authorization header for range
// requests. Use a short-lived opaque capability scoped to one attachment.
// Validate the originating login again on every request, including seeks.
const tickets = new Map<
  string,
  { path: string; login: string; expires: number; cookie: string }
>();
function cookie(req: Request) {
  const session = req.headers.cookie?.match(
    /(?:^|;\s*)(?:__Host-mycelia-session|mycelia-dev-session)=([^;]+)/,
  )?.[1] ?? "";
  return createHash("sha256").update(session).digest("hex");
}
function issue(req: Request) {
  const path = req.body?.path;
  if (
    typeof path !== "string" ||
    !/^\/(?:avatar\/tg-[a-f0-9]{24}|media\/tm-[a-f0-9]{24}\/(?:v\d{1,3}-)?\d{1,3})$/
      .test(path)
  ) throw new ArchiveError(400, "Invalid attachment");
  const ticket = randomBytes(24).toString("base64url");
  for (const [key, t] of tickets) {
    if (t.expires > Date.now() && tickets.size < 4096) break;
    tickets.delete(key);
  }
  tickets.set(ticket, {
    path,
    login: req.headers.authorization!.split(/\s+/)[1],
    expires: Date.now() + 600000,
    cookie: cookie(req),
  });
  return { ticket };
}
async function stream(req: Request, res: Response) {
  const entry = tickets.get(String(req.params.ticket));
  if (
    !entry || entry.expires <= Date.now() || cookie(req) !== entry.cookie ||
    !await verifyToken(entry.login)
  ) return res.sendStatus(401);
  const db = await archiveDB();
  const [, kind, id, idx] = entry.path.split("/");
  const msg = kind === "media"
    ? await tables(db).messages.findOne({ _id: id })
    : null;
  if (kind === "media" && !msg) return res.sendStatus(404);
  const chat = await chatFor(db, msg?.chatId ?? id);
  selected(await providers(db), chat.source);
  let path = chat.remotePath;
  if (msg) {
    if (idx.startsWith("v")) {
      const [v, i] = idx.slice(1).split("-").map(Number);
      path = (await tables(db).versions.findOne({ _id: id }))?.versions[v]
        ?.media?.[i]?.remotePath;
    } else path = msg.media?.[Number(idx)]?.remotePath;
  }
  if (!path) return res.sendStatus(404);
  const range = req.headers.range;
  if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) {
    return res.sendStatus(416);
  }
  const remote = await clientFor(chat.source).media(path, range);
  res.status(remote.status);
  for (
    const k of [
      "content-range",
      "accept-ranges",
      "content-length",
      "content-type",
    ]
  ) {
    const v = remote.headers.get(k);
    if (
      v && (k !== "content-length" || !remote.headers.get("content-encoding"))
    ) res.setHeader(k, v);
  }
  const mime = remote.headers.get("content-type") ?? "";
  if (
    !/^(image\/(png|webp|avif|gif|jpeg)|audio\/[\w.+-]+|video\/[\w.+-]+)(;|$)/i
      .test(mime)
  ) res.setHeader("Content-Disposition", "attachment");
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method === "HEAD") {
    await remote.body?.cancel();
    return res.end();
  }
  const reader = remote.body?.getReader();
  if (reader) {
    const abort = new AbortController();
    res.on("close", () => {
      abort.abort();
      void reader.cancel().catch(() => {});
    });
    while (!res.destroyed) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) await once(res, "drain", { signal: abort.signal });
    }
  }
  res.end();
}

export function registerTelegram(app: Express) {
  const safe = (fn: (req: Request, res: Response) => Promise<unknown>) =>
    asyncHandler(async (req, res) => {
      res.setHeader("Cache-Control", "private, no-store");
      try {
        await fn(req, res);
      } catch (err) {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        if (err instanceof globalThis.Response) throw err;
        const status = err instanceof ArchiveError && err.status >= 400
          ? err.status
          : 503;
        res.status(status).json({
          error: err instanceof ArchiveError
            ? err.message
            : "Telegram Archive request failed",
        });
      }
    });
  app.post(
    "/api/telegram",
    safe(async (req, res) => {
      const parsed = requestSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid Telegram request" });
      }
      await owner(
        req,
        res,
        ["control", "link", "setAI", "provider"].includes(parsed.data.action)
          ? "manage"
          : "read",
      );
      res.json(await telegramAction(parsed.data));
    }),
  );
  app.post(
    "/api/telegram/access",
    safe(async (req, res) => {
      await owner(req, res);
      res.json(issue(req));
    }),
  );
  app.get("/api/telegram/file/:ticket", safe(stream));
}
