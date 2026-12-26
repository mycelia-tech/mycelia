// All dates on the wire are UTC ISO strings. Archive IDs are opaque.
export type TelegramSource = "bastion" | "mac";
export interface TelegramFolder {
  id: number;
  title: string;
  count?: number;
}
export interface TelegramStatus {
  source: TelegramSource;
  configured: boolean;
  enabled?: boolean;
  local?: boolean;
  isDefault?: boolean;
  mode: "full" | "on-demand";
  paused: boolean;
  phase: string;
  chats: number;
  totalChats?: number;
  completeChats: number;
  /** Omitted for catalog requests and when the exact count is unavailable. */
  messages?: number;
  lastSuccess?: string;
  lastError?: string;
  lastCheck?: string;
  folders: TelegramFolder[];
  aiChats: number;
  verifiedChats: number;
  mismatches: number;
  mcp: boolean;
}
export interface TelegramChat {
  id: string;
  source: TelegramSource;
  name: string;
  type: "private" | "group" | "channel";
  username?: string;
  avatar?: string;
  archived: boolean;
  folders: number[];
  lastDate?: string;
  preview?: string;
  count?: number;
  ai: boolean;
  forum?: boolean;
  url: string;
  participants?: number;
  description?: string;
  complete?: boolean;
}
export interface TelegramAuthor {
  id: string;
  name: string;
  username?: string;
  avatar?: string;
  personId?: string;
  count?: number;
}
export interface TelegramMedia {
  kind:
    | "photo"
    | "video"
    | "video_note"
    | "voice"
    | "audio"
    | "document"
    | "sticker"
    | "animation"
    | "other";
  path?: string;
  name?: string;
  mime?: string;
  size?: number;
  duration?: number;
  transcript?: string;
}
export interface TelegramVersion {
  date?: string;
  text?: string;
  media?: TelegramMedia[];
}
export interface TelegramMessage {
  id: string;
  chatId: string;
  chatName?: string;
  date: string;
  sender: TelegramAuthor;
  outgoing: boolean;
  text?: string;
  entities?: { type: string; offset: number; length: number; url?: string }[];
  forwarded?: string;
  replyTo?: string;
  replyCount?: number;
  threadCount?: number;
  replyText?: string;
  replyAuthor?: string;
  topicId?: number;
  album?: string;
  reactions?: { emoji: string; count: number }[];
  edited?: string;
  deleted?: boolean;
  versions?: number;
  media?: TelegramMedia[];
  pinned?: boolean;
  url: string;
}
export interface TelegramFilter {
  source?: TelegramSource;
  chatId?: string;
  cursor?: string;
  limit?: number;
  query?: string;
  type?: TelegramChat["type"];
  archived?: boolean;
  folder?: number;
  author?: string;
  start?: string;
  end?: string;
  outgoing?: boolean;
  kind?:
    | TelegramMedia["kind"]
    | "media"
    | "links"
    | "edited"
    | "pinned"
    | "deleted";
  ai?: boolean;
  remote?: boolean;
  topicId?: number;
  replyTo?: string;
  personId?: string;
}
export interface TelegramPage<T> {
  items: T[];
  next?: string;
  partial?: boolean;
}
export interface TelegramAPI {
  status: [{ includeMessageCount?: boolean }, { sources: TelegramStatus[] }];
  provider: [
    {
      source: TelegramSource;
      enabled?: boolean;
      mode?: TelegramStatus["mode"];
      makeDefault?: boolean;
    },
    { sources: TelegramStatus[] },
  ];
  control: [
    { source: TelegramSource; command: "pause" | "resume" | "sync" | "test" },
    TelegramStatus,
  ];
  chats: [TelegramFilter, TelegramPage<TelegramChat>];
  chat: [{ chatId: string }, TelegramChat];
  stats: [
    { chatId: string },
    { local: number; archived?: number; verified: boolean; mismatch: boolean },
  ];
  messages: [
    TelegramFilter & {
      chatId: string;
      messageId?: string;
      direction?: "older" | "newer";
    },
    TelegramPage<TelegramMessage> & { newer?: string },
  ];
  search: [TelegramFilter, TelegramPage<TelegramMessage>];
  versions: [
    { chatId: string; messageId: string },
    { message: TelegramMessage; versions: TelegramVersion[] },
  ];
  authors: [TelegramFilter & { chatId: string }, TelegramPage<TelegramAuthor>];
  topics: [
    { chatId: string },
    { items: { id: number; title: string; count?: number }[] },
  ];
  setAI: [{ chatId: string; enabled: boolean }, { ai: boolean }];
  timeline: [
    { source?: TelegramSource; start: string; end: string; buckets?: number },
    {
      items: {
        date: string;
        count: number;
        chatId?: string;
        chatName?: string;
        messageId?: string;
        text?: string;
      }[];
    },
  ];
  bounds: [{ source?: TelegramSource }, { start?: string; end?: string }];
  person: [
    { personId: string; source?: TelegramSource; cursor?: string },
    {
      authorId?: string;
      manual?: boolean;
      chats: TelegramChat[];
      items: TelegramMessage[];
      next?: string;
      first?: string;
      last?: string;
    },
  ];
  link: [{ personId: string; authorId: string | null }, { ok: boolean }];
}
