import { queryOptions, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { TelegramFilter, TelegramStatus } from "@myceliasdk/telegramArchive.ts";
import { telegram } from "@/lib/telegramArchive";
import { useSettingsStore } from "@/stores/settingsStore";

// A switch of server or account must also switch cached results.
export function useTelegramKey() {
  const endpoint = useSettingsStore((s) => s.apiEndpoint);
  const revision = useSettingsStore((s) => s.sessionRevision);
  return ["telegram", endpoint, revision] as const;
}

export function connectedTelegramSources(sources?: TelegramStatus[]) {
  return sources?.filter((item) => item.configured && item.enabled !== false) ?? [];
}

/** An explicit archive link must never silently search a different provider. */
export function selectedTelegramArchive(
  sources: TelegramStatus[] | undefined,
  requested?: string | null,
): TelegramStatus | undefined {
  const connected = connectedTelegramSources(sources);
  if (requested) return connected.find((item) => item.source === requested);
  return connected.find((item) => item.isDefault) ??
    connected.find((item) => item.local) ?? connected[0];
}

export function telegramSourceLabel(archive: TelegramStatus) {
  const name = archive.source === "mac" ? "Mac" : "Bastion";
  return archive.mode === "on-demand" ? name + " · On demand" : name;
}

// Keep the same prefix for invalidation, but never gate navigation on a
// dashboard request that is still counting the entire message index.
export function telegramStatusQuery(key: ReturnType<typeof useTelegramKey>, includeMessageCount = false) {
  return queryOptions({
    queryKey: includeMessageCount ? [...key, "status"] : [...key, "status", "catalog"],
    queryFn: ({ signal }) => telegram("status", { includeMessageCount }, signal),
    retry: false,
  });
}

export function useTelegramStatus(dashboard = false, enabled = true) {
  const key = useTelegramKey();
  return useQuery({
    ...telegramStatusQuery(key, dashboard),
    enabled,
    refetchInterval: dashboard ? 15_000 : false,
    staleTime: 10_000,
  });
}

export function useTelegramChats(filter: TelegramFilter, enabled = true) {
  const key = useTelegramKey();
  const [query, setQuery] = useState(filter.query);
  useEffect(() => {
    const timeout = setTimeout(() => setQuery(filter.query), 250);
    return () => clearTimeout(timeout);
  }, [filter.query]);
  const args = { ...filter, query };
  return useInfiniteQuery({
    queryKey: [...key, "chats", args],
    enabled: enabled && query === filter.query,
    queryFn: ({ signal, pageParam }) => telegram("chats", { ...args, cursor: pageParam }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next,
    gcTime: 0,
    retry: false,
  });
}
