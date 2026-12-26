import { useState } from "react";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ArrowUpRight } from "lucide-react";
import type { TelegramAPI, TelegramSource } from "@myceliasdk/telegramArchive.ts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  connectedTelegramSources,
  selectedTelegramArchive,
  telegramSourceLabel,
  useTelegramChats,
  useTelegramKey,
  useTelegramStatus,
} from "@/hooks/useTelegramArchive";
import { telegram } from "@/lib/telegramArchive";
import { TelegramSyncStatus } from "@/modules/jobs/TelegramSyncStatus";

function ChatAccess({ source }: { source: TelegramSource }) {
  const client = useQueryClient();
  const key = useTelegramKey();
  const busy = useIsMutating({ mutationKey: key }) > 0;
  const [filter, setFilter] = useState("");
  const [enabledOnly, setEnabledOnly] = useState(false);
  const chats = useTelegramChats({
    source,
    query: filter.trim() || undefined,
    ai: enabledOnly || undefined,
    limit: 20,
  });
  const access = useMutation({
    mutationKey: key,
    mutationFn: (args: TelegramAPI["setAI"][0]) => telegram("setAI", args),
    onSuccess: async () => {
      client.removeQueries({ queryKey: ["memory-search", key[1]] });
      await Promise.all(
        ["status", "chats", "chat"].map((action) => client.invalidateQueries({ queryKey: [...key, action] })),
      );
    },
  });
  const items = chats.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <>
      <div className="my-3 flex flex-wrap items-center gap-3">
        <Input
          aria-label="Filter chats"
          placeholder="Find a chat…"
          type="search"
          autoComplete="off"
          className="flex-1 basis-40"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={enabledOnly}
            onChange={(event) => setEnabledOnly(event.target.checked)}
          />
          Enabled only
        </label>
      </div>
      {access.isError && (
        <p className="text-destructive" role="alert">Could not update AI access. Try again.</p>
      )}
      {chats.isError && (
        <p role="alert" className="text-destructive">
          Cannot load chats.{" "}
          <button type="button" className="underline" onClick={() => void chats.refetch()}>Retry</button>
        </p>
      )}
      {chats.isPending && <p role="status">Loading chats…</p>}
      {chats.isSuccess && !items.length && (
        <p className="text-muted-foreground">
          {enabledOnly ? "No enabled chats found." : "No matching chats."}
        </p>
      )}
      <ul className="max-h-[28rem] divide-y overflow-y-auto">
        {items.map((chat) => (
          <li key={chat.id} className="flex items-center justify-between gap-4 py-2.5 pr-2">
            <Link to={`/messaging/${chat.id}?source=${source}`} className="min-w-0 hover:underline">
              <span className="block truncate font-medium">{chat.name}</span>
              <span className="text-xs text-muted-foreground">
                {chat.type}
                {chat.username && " · @" + chat.username}
              </span>
            </Link>
            <Switch
              aria-label={`Allow AI access to ${chat.name}`}
              className="data-[state=unchecked]:bg-muted-foreground/30"
              checked={chat.ai}
              disabled={busy}
              onCheckedChange={(enabled) =>
                access.mutate({ chatId: chat.id, enabled })}
            />
          </li>
        ))}
      </ul>
      {chats.hasNextPage && (
        <Button
          size="sm"
          variant="outline"
          disabled={chats.isFetching}
          onClick={() => void chats.fetchNextPage()}
        >
          Load more chats
        </Button>
      )}
    </>
  );
}

export default function TelegramArchiveSettingsPage() {
  const status = useTelegramStatus();
  const sources = status.data?.sources;
  const connected = connectedTelegramSources(sources);
  const [selected, setSelected] = useState<TelegramSource>();
  const archive = selectedTelegramArchive(sources, selected) ?? selectedTelegramArchive(sources);
  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xl font-semibold">Telegram Archive</h2>
        {archive && (
          <Button variant="outline" size="sm" asChild>
            <Link to="/search?tab=telegram">
              Search Telegram <ArrowUpRight />
            </Link>
          </Button>
        )}
      </header>
      <p className="text-sm text-muted-foreground">
        Choose which read-only archives to import on this server. Disabling an archive keeps imported data and
        turns off AI access for its chats. Status refreshes every 15 seconds.
      </p>
      <TelegramSyncStatus />
      {sources && !sources.some((s) => s.configured) && (
        <p className="break-words text-sm text-muted-foreground">
          To configure an archive, add its reader to the file specified by{" "}
          <code>TELEGRAM_ARCHIVE_CONFIG</code> on this Mycelia server.
        </p>
      )}
      {archive && (
        <section className="rounded-lg border bg-card p-4 text-sm">
          <div className="flex flex-wrap items-center gap-3">
            <h3 className="font-semibold">AI access</h3>
            <select
              aria-label="Archive for AI access"
              className="h-9 max-w-full rounded-md border bg-card px-2"
              value={archive.source}
              onChange={(event) => setSelected(event.target.value as TelegramSource)}
            >
              {connected.map((item) => (
                <option key={item.source} value={item.source}>{telegramSourceLabel(item)}</option>
              ))}
            </select>
          </div>
          <p className="mt-1 text-muted-foreground">
            AI access is off by default. Text and transcripts from enabled chats may reach your model
            provider.
          </p>
          <ChatAccess key={archive.source} source={archive.source} />
        </section>
      )}
    </div>
  );
}
