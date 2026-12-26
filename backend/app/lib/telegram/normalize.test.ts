import { expect } from "@std/expect";
import {
  archiveDate,
  normalizeChat,
  normalizeMessage,
  normalizeVersions,
} from "./normalize.ts";

const base = "https://archive.example/";
const group = {
  account_id: 1,
  id: -10055,
  type: "supergroup",
  title: "Group",
  ref: "now",
  migration_old_chat_id: -55,
  migration_old_chat_ref: "old",
  is_forum: 1,
};
const chat = normalizeChat(group, "bastion", base);
const row = {
  id: 42,
  date: "2024-12-03T14:00:00.003000",
  sender_id: 7,
  text: "hello 🪴",
};

Deno.test("archive keys distinguish copies, accounts and pre-migration message IDs", () => {
  const current = normalizeMessage(row, chat, base);
  const old = normalizeMessage(
    { ...row, chat_id: -55, physical_chat_ref: "old" },
    chat,
    base,
  );
  expect(old.id).not.toBe(current.id);
  expect(old.chatId).toBe(current.chatId);
  expect(old.url).toBe(base + "?chat=old&msg=42");
  expect(old.date).toBe("2024-12-03T14:00:00.003Z");
  expect(archiveDate("2024-12-03T18:00:00.003+04:00")).toBe(old.date);
  expect(
    normalizeMessage(
      { ...row, id: 44, chat_id: -55, reply_to_msg_id: 42 },
      chat,
      base,
    ).replyTo,
  ).toBe(old.id);
  for (
    const other of [
      normalizeChat(group, "mac", base),
      normalizeChat({ ...group, account_id: 2 }, "bastion", base),
    ]
  ) {
    expect(other.id).not.toBe(chat.id);
    expect(normalizeMessage(row, other, base).id).not.toBe(current.id);
  }
  expect(() =>
    normalizeMessage({ ...row, physical_chat_ref: "elsewhere" }, chat, base)
  ).toThrow();
  expect(() => normalizeChat({ ...group, ref: "../internal" }, "mac", base))
    .toThrow();
});

Deno.test("normalize media, transcripts and replies without raw storage or quoted content", () => {
  const media = {
    type: "voice",
    file_name: "/data/test.opus",
    file_path: "/private/hidden",
    url: "/media/now/42_voice?v=2",
    downloaded: true,
    transcription: { status: "done", text: "words" },
  };
  const m = normalizeMessage(
    {
      ...row,
      media,
      reply_to_text: "hidden",
      reply_to_msg_id: 5,
      raw_data: {
        grouped_id: "9223372036854775801",
        phone: "hidden",
        entities: [
          { type: "bold", offset: 6, length: 2 },
          { type: "text_url", offset: 0, length: 5, url: "javascript:hidden" },
        ],
      },
      reactions: [{ emoji: "🪴", count: 3, user_ids: [7] }],
    },
    chat,
    base,
  );
  expect(m.searchText).toBe("hello 🪴\nwords");
  expect(m.album).toBe("9223372036854775801");
  expect(m.media?.[0].name).toBe("test.opus");
  expect(m.media?.[0].path).toBe("/media/" + m.id + "/0");
  expect(m.entities?.length).toBe(2);
  expect(m.reactions).toEqual([{ emoji: "🪴", count: 3 }]);
  expect(m.replyMessageId).toBe(5);
  expect(JSON.stringify(m)).not.toContain("hidden");
  const denied = normalizeMessage(
    { ...row, media: { ...media, no_download: true } },
    chat,
    base,
  );
  expect(denied.media?.[0]?.path).toBeUndefined();
  expect(denied.media?.[0]?.transcript).toBeUndefined();
  const removed = normalizeMessage(
    { ...row, media, is_deleted: 1 },
    chat,
    base,
  );
  expect(removed.searchText).toBe("");
  expect(removed.deleted).toBe(true);
  expect(removed.text).toBe(row.text);
  for (
    const url of [
      "https://bad.example/",
      "/media/now/43_voice",
      "/media/old/42_voice",
      "/media/now/42_../x",
    ]
  ) {
    const item = normalizeMessage(
      { ...row, media: { ...media, url } },
      chat,
      base,
    ).media?.[0];
    expect(item?.path).toBeUndefined();
    expect(item?.remotePath).toBeUndefined();
  }
  const version = normalizeVersions([{
    text: "earlier",
    media: [{ ...media, url: "/media/now/42_v1" }],
  }], m);
  expect(version[0].media?.[0].path).toBe("/media/" + m.id + "/v0-0");
  expect(() => normalizeVersions([{ message_id: 43 }], m)).toThrow();
});
