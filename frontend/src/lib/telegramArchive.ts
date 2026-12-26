import { api } from "./api";
import type { TelegramAPI } from "@myceliasdk/telegramArchive.ts";

export async function telegram<K extends keyof TelegramAPI>(
  action: K,
  args: TelegramAPI[K][0] = {},
  signal?: AbortSignal,
): Promise<TelegramAPI[K][1]> {
  const response = await api.fetch("/api/telegram", {
    method: "POST",
    body: JSON.stringify({ ...args, action }),
    signal,
  });
  return await response.json();
}

export async function telegramMedia(path: string): Promise<string> {
  if (!/^\/(avatar|media)\/[a-zA-Z0-9._/-]+$/.test(path)) {
    throw new Error("Invalid attachment");
  }
  const response = await api.fetch("/api/telegram/access", {
    method: "POST",
    body: JSON.stringify({ path }),
  });
  const { ticket } = await response.json();
  return api.baseURL + "/api/telegram/file/" + ticket;
}
