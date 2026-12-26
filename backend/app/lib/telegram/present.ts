import type { ChatDoc, MediaDoc, MessageDoc, VersionDoc } from "./normalize.ts";
import type {
  TelegramChat,
  TelegramMessage,
  TelegramVersion,
} from "@myceliasdk/telegramArchive.ts";

// Explicit public fields only. Never reuse the persisted object as a response.
export function publicChat(c: ChatDoc): TelegramChat {
  return {
    id: c.id,
    source: c.source,
    name: c.name,
    type: c.type,
    username: c.username,
    avatar: c.avatar,
    archived: c.archived,
    folders: c.folders,
    lastDate: c.lastDate,
    count: c.count,
    ai: c.ai,
    forum: c.forum,
    url: c.url,
    participants: c.participants,
    description: c.description,
    complete: c.complete,
  };
}
function attachment(
  { kind, path, name, mime, size, duration, transcript }: MediaDoc,
) {
  return { kind, path, name, mime, size, duration, transcript };
}
export function publicVersion(v: VersionDoc): TelegramVersion {
  return { date: v.date, text: v.text, media: v.media?.map(attachment) };
}
export function publicMessage(m: MessageDoc, reveal = false): TelegramMessage {
  const base = {
    id: m.id,
    chatId: m.chatId,
    date: m.date,
    sender: m.sender,
    outgoing: m.outgoing,
    deleted: m.deleted,
    url: m.url,
  };
  if (m.deleted && !reveal) return base;
  return {
    ...base,
    text: m.text,
    entities: m.entities,
    forwarded: m.forwarded,
    replyTo: m.replyTo,
    replyCount: m.replyCount,
    threadCount: m.threadCount,
    topicId: m.topicId,
    album: m.album,
    reactions: m.reactions,
    edited: m.edited,
    versions: m.versions,
    pinned: m.pinned,
    media: m.media?.map(attachment),
  };
}
