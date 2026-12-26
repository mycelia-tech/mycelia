import { createHash } from "node:crypto";
import type {
  TelegramChat,
  TelegramMedia,
  TelegramMessage,
  TelegramSource,
  TelegramVersion,
} from "@myceliasdk/telegramArchive.ts";

type Row = Record<string, any>;
export interface PageCursor {
  date: string;
  peer: number;
  id: number;
}
export interface ChatDoc extends TelegramChat {
  _id: string;
  ref: string;
  peer: number;
  accountId: number;
  oldRef?: string;
  oldPeer?: number;
  remotePath?: string;
  revoked?: boolean;
  verified?: boolean;
  mismatch?: boolean;
  cursor?: PageCursor | null;
  head?: PageCursor;
  pageAt?: string;
  pageLimit?: number;
  fastPages?: number;
  headAt?: string;
  refreshAt?: string;
  retryAt?: string;
  pendingHead?: boolean;
  stamp?: string;
}
export interface MediaDoc extends TelegramMedia {
  remotePath?: string;
}
export interface MessageDoc extends TelegramMessage {
  _id: string;
  ref: string;
  source: TelegramSource;
  peer: number;
  messageId: number;
  replyMessageId?: number;
  searchText: string;
  media?: MediaDoc[];
  needsVersions?: boolean;
  versionsRetryAt?: string;
}
export interface VersionDoc extends TelegramVersion {
  media?: MediaDoc[];
}

// Physical chat id is part of the key. A group upgrade resets the sequence
// and the same numeric message can exist on both sides of the boundary.
function digest(...parts: (string | number)[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(
    0,
    24,
  );
}
function integer(value: unknown) {
  if (typeof value === "string" && /^-?\d+$/.test(value)) value = Number(value);
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error("Invalid archive identifier");
  }
  return value;
}
function label(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}
function flag(value: unknown) {
  return value === true || value === 1;
}
function name(row: Row) {
  return label(row.sender_name) || label(row.title) ||
    [label(row.first_name), label(row.last_name)].filter(Boolean).join(" ") ||
    label(row.username);
}
export function archiveRef(value: unknown) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new Error("Invalid archive reference");
  }
  return value;
}
// The viewer serializes naive UTC. Keep the original fractional seconds on
// page cursors, even though the dates shown by the UI are ISO milliseconds.
export function archiveDate(value: string) {
  if (!label(value)) throw new Error("Missing archive date");
  const date = new Date(
    /(?:z|[+-]\d\d:?\d\d)$/i.test(value) ? value : value + "Z",
  );
  if (!Number.isFinite(+date)) throw new Error("Invalid archive date");
  return date.toISOString();
}
function link(publicUrl: string, ref: string, message?: number) {
  const url = new URL(publicUrl);
  url.search = "";
  url.hash = "";
  url.searchParams.set("chat", ref);
  if (message != null) url.searchParams.set("msg", String(message));
  return url.toString();
}

export function normalizeChat(
  row: Row,
  source: TelegramSource,
  publicUrl: string,
): ChatDoc {
  const ref = archiveRef(row.ref);
  const peer = integer(row.id);
  const accountId = integer(row.account_id);
  const id = "tg-" + digest(source, accountId, peer);
  const avatar = label(row.avatar_url);
  const hasAvatar = avatar?.split("?")[0] === "/media/avatar/" + ref &&
    /^\/media\/avatar\/[A-Za-z0-9_-]+(?:\?v=[A-Za-z0-9_-]+)?$/.test(avatar);
  return {
    _id: id,
    id,
    source,
    ref,
    peer,
    accountId,
    revoked: false,
    ...(row.migration_old_chat_ref && row.migration_old_chat_id != null
      ? {
        oldRef: archiveRef(row.migration_old_chat_ref),
        oldPeer: integer(row.migration_old_chat_id),
      }
      : {}),
    name: name(row) || "Telegram",
    type: row.type === "channel"
      ? "channel"
      : row.type === "private"
      ? "private"
      : "group",
    username: label(row.username),
    archived: flag(row.is_archived),
    folders: [],
    ai: false,
    forum: flag(row.is_forum),
    participants: Number.isSafeInteger(row.participants_count)
      ? row.participants_count
      : undefined,
    description: label(row.description),
    lastDate: row.last_message_date
      ? archiveDate(row.last_message_date)
      : undefined,
    avatar: hasAvatar ? "/avatar/" + id : undefined,
    remotePath: hasAvatar ? avatar : undefined,
    url: link(publicUrl, ref),
    stamp: digest(
      row.last_message_date || "",
      row.last_synced_message_id ?? "",
      row.preview?.message_id ?? "",
    ),
  };
}

const kinds = new Set([
  "photo",
  "video",
  "video_note",
  "voice",
  "audio",
  "document",
  "sticker",
  "animation",
]);
function mediaItem(
  row: Row,
  ref: string,
  messageId: number,
  path: string,
): MediaDoc {
  const kind: TelegramMedia["kind"] = kinds.has(row.type) ? row.type : "other";
  // Accept only the viewer-issued relative path for this physical message.
  // file_path, storage IDs, provider errors and raw payloads stay upstream.
  const restricted = flag(row.no_download);
  const url = label(row.url);
  const available = !restricted && row.downloaded !== false &&
    row.downloaded !== 0 &&
    url?.startsWith("/media/" + ref + "/" + messageId + "_") &&
    /^\/media\/[\w-]+\/-?\d+_[\w-]+(?:\?v=\d+)?$/.test(url);
  const transcript = restricted ? undefined : [
    row.transcript,
    row.transcription,
    ...(Array.isArray(row.transcripts) ? row.transcripts : []),
  ].map((entry) =>
    typeof entry === "string" ? label(entry) : !entry?.status ||
        ["done", "completed", "ready", "success"].includes(entry.status)
      ? label(entry?.text)
      : undefined
  ).find(Boolean);
  return {
    kind,
    ...(available ? { path, remotePath: url } : {}),
    name: label(row.file_name)?.split(/[\\/]/).pop(),
    mime: label(row.mime_type),
    size: Number.isSafeInteger(row.file_size) ? row.file_size : undefined,
    duration: Number.isFinite(row.duration) ? row.duration : undefined,
    transcript,
  };
}

function formatEntities(value: unknown, text: string) {
  if (!Array.isArray(value)) return;
  return value.filter((e) =>
    label(e?.type) && Number.isSafeInteger(e.offset) &&
    Number.isSafeInteger(e.length) && e.offset >= 0 && e.length > 0 &&
    e.offset + e.length <= text.length
  ).map((e) => ({
    type: e.type,
    offset: e.offset,
    length: e.length,
    ...(/^https?:\/\//i.test(label(e.url) ?? "") ? { url: e.url } : {}),
  }));
}

export function normalizeMessage(
  row: Row,
  chat: ChatDoc,
  publicUrl: string,
): MessageDoc {
  const peer = integer(row.chat_id ?? chat.peer);
  const physicalRef = peer === chat.peer
    ? chat.ref
    : peer === chat.oldPeer
    ? chat.oldRef
    : undefined;
  if (
    !physicalRef ||
    (row.physical_chat_ref && physicalRef !== row.physical_chat_ref)
  ) {
    throw new Error("Archive message belongs to a different chat");
  }
  const ref = archiveRef(physicalRef);
  const key = (n: number) =>
    "tm-" + digest(chat.source, chat.accountId, peer, n);
  const messageId = integer(row.id);
  const id = key(messageId);
  const deleted = flag(row.is_deleted);
  const text = label(row.text);
  const raw = row.raw_data ?? {};
  const mediaRows: Row[] =
    Array.isArray(row.media_items) && row.media_items.length
      ? row.media_items
      : Array.isArray(row.media)
      ? row.media
      : row.media
      ? [row.media]
      : [];
  const media = mediaRows.map((item, i) =>
    mediaItem(item, ref, messageId, "/media/" + id + "/" + i)
  );
  const versions = Number.isSafeInteger(row.version_count)
    ? row.version_count
    : 0;
  const edited = !flag(row.edit_hide) && row.edit_date
    ? archiveDate(row.edit_date)
    : undefined;
  const senderId = row.sender_id == null ? "" : String(integer(row.sender_id));
  const senderName = name(row) || (row.is_outgoing ? "You" : chat.name);
  const album = row.grouped_id ?? raw.grouped_id;
  return {
    _id: id,
    id,
    chatId: chat.id,
    source: chat.source,
    ref,
    peer,
    messageId,
    date: archiveDate(row.date),
    sender: { id: senderId, name: senderName, username: label(row.username) },
    outgoing: flag(row.is_outgoing),
    text,
    entities: formatEntities(row.entities ?? raw.entities, text ?? ""),
    forwarded: label(row.forward_from_name) || label(raw.forward_from_name) ||
      (row.forward_from_id == null
        ? undefined
        : String(integer(row.forward_from_id))),
    replyTo: row.reply_to_msg_id == null
      ? undefined
      : key(integer(row.reply_to_msg_id)),
    replyMessageId: row.reply_to_msg_id == null
      ? undefined
      : integer(row.reply_to_msg_id),
    replyCount: Number.isSafeInteger(row.reply_count)
      ? row.reply_count
      : undefined,
    threadCount: Number.isSafeInteger(row.reply_thread_count)
      ? row.reply_thread_count
      : undefined,
    topicId: row.reply_to_top_id == null
      ? (chat.forum && peer === chat.peer ? 1 : undefined)
      : integer(row.reply_to_top_id),
    album: typeof album === "string" || Number.isSafeInteger(album)
      ? String(album)
      : undefined,
    reactions: Array.isArray(row.reactions)
      ? row.reactions.filter((r: Row) =>
        label(r?.emoji) && Number.isSafeInteger(r.count) && r.count > 0
      )
        .map((r: Row) => ({ emoji: r.emoji, count: r.count }))
      : undefined,
    edited,
    deleted,
    versions,
    pinned: flag(row.is_pinned),
    media: media.length ? media : undefined,
    searchText: deleted
      ? ""
      : [text, ...media.map((m) => m.transcript)].filter(Boolean).join("\n"),
    url: link(publicUrl, ref, messageId),
  };
}

export function normalizeVersions(
  rows: Row[],
  message: MessageDoc,
): VersionDoc[] {
  return rows.map((row, i) => {
    if (
      (row.chat_id != null && integer(row.chat_id) !== message.peer) ||
      (row.message_id != null && integer(row.message_id) !== message.messageId)
    ) {
      throw new Error("Archive version belongs to a different message");
    }
    return {
      text: label(row.text),
      date: row.date || row.captured_at
        ? archiveDate(row.date || row.captured_at)
        : undefined,
      media: Array.isArray(row.media)
        ? row.media.map((item: Row, j: number) =>
          mediaItem(
            item,
            message.ref,
            message.messageId,
            "/media/" + message.id + "/v" + i + "-" + j,
          )
        )
        : undefined,
    };
  });
}
