import { useState } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { TelegramMatches } from "@/components/TelegramMatches";
import {
  connectedTelegramSources,
  selectedTelegramArchive,
  telegramSourceLabel,
  useTelegramKey,
  useTelegramStatus,
} from "@/hooks/useTelegramArchive";
import { telegram } from "@/lib/telegramArchive";
import { formatTime } from "@/lib/formatTime";

export function PersonTelegram({ personId }: { personId: string }) {
  const key = useTelegramKey();
  const client = useQueryClient();
  const status = useTelegramStatus();
  const sources = connectedTelegramSources(status.data?.sources);
  const [params, setParams] = useSearchParams();
  const requested = params.get("source");
  const source = selectedTelegramArchive(
    sources,
    requested === "mac" || requested === "bastion" ? requested : null,
  )?.source;
  const [editing, setEditing] = useState(false);
  const person = useInfiniteQuery({
    queryKey: [...key, "person", personId, source],
    enabled: !!source,
    queryFn: ({ signal, pageParam }) => telegram("person", { personId, source, cursor: pageParam }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next,
    gcTime: 0,
    retry: false,
  });
  const link = useMutation({
    mutationFn: (authorId: string | null) => telegram("link", { personId, authorId }),
    onSuccess: async () => {
      await Promise.all(
        ["person", "messages", "authors"].map((name) =>
          client.invalidateQueries({ queryKey: [...key, name] })
        ),
      );
      setEditing(false);
    },
  });
  if (!sources.length) return null;
  const data = person.data?.pages[0];
  const items = person.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <section className="min-w-0 space-y-2 rounded-lg border bg-card p-3 text-sm">
      <header className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">Telegram</h2>
        {data?.authorId && (
          <span className="text-xs text-muted-foreground">
            ID {data.authorId} · {data.manual ? "Manual" : "Automatic"}
          </span>
        )}
        {sources.length > 1 || !source
          ? (
            <select
              aria-label="Telegram archive"
              className="rounded-md border bg-card px-2 py-1"
              value={source ?? ""}
              disabled={link.isPending}
              onChange={(event) => {
                const next = new URLSearchParams(params);
                next.set("source", event.target.value);
                setEditing(false);
                link.reset();
                setParams(next, { replace: true });
              }}
            >
              {!source && <option value="" disabled>Archive unavailable</option>}
              {sources.map((item) => (
                <option key={item.source} value={item.source}>{telegramSourceLabel(item)}</option>
              ))}
            </select>
          )
          : <span className="text-xs text-muted-foreground">{telegramSourceLabel(sources[0])}</span>}
        {data && !editing && (
          <Button
            size="sm"
            variant="outline"
            className="ml-auto"
            onClick={() => setEditing(true)}
          >
            {data.authorId ? "Manage link" : "Link Telegram user"}
          </Button>
        )}
      </header>
      {editing && source && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const id = String(new FormData(e.currentTarget).get("authorId"));
            link.mutate(id);
          }}
        >
          {data?.manual
            ? (
              <>
                <p className="self-center text-muted-foreground">
                  Removing this link restores automatic matching.
                </p>
                <Button
                  type="button"
                  disabled={link.isPending}
                  variant="outline"
                  onClick={() => link.mutate(null)}
                >
                  Remove manual link
                </Button>
              </>
            )
            : (
              <>
                <label className="grid gap-1 text-xs">
                  Telegram user ID
                  <Input
                    name="authorId"
                    required
                    inputMode="numeric"
                    autoComplete="off"
                    pattern="[1-9][0-9]*"
                    defaultValue={data?.authorId}
                    placeholder="Numeric ID from Participants"
                  />
                </label>
                <Button type="submit" disabled={link.isPending}>Save link</Button>
              </>
            )}
          <Button
            type="button"
            disabled={link.isPending}
            variant="ghost"
            onClick={() => {
              link.reset();
              setEditing(false);
            }}
          >
            Cancel
          </Button>
          {link.isError && (
            <p role="alert" className="basis-full text-destructive">
              Could not update this link. Check the user ID and try again.
            </p>
          )}
        </form>
      )}
      {person.isFetching && <p role="status">Loading Telegram history…</p>}
      {person.isError && (
        <p role="alert" className="text-destructive">
          Cannot load Telegram history.{" "}
          <button
            type="button"
            className="underline"
            onClick={() => void (person.isFetchNextPageError ? person.fetchNextPage() : person.refetch())}
          >
            Retry
          </button>
        </p>
      )}
      {data?.authorId && (
        <>
          {data.first && (
            <p className="text-xs text-muted-foreground">
              {formatTime(data.first)}
              {data.last && data.last !== data.first && " – " + formatTime(data.last)}
            </p>
          )}
          <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
            {data.chats.map((chat) => (
              <Link
                key={chat.id}
                className="max-w-full truncate rounded bg-muted px-2 py-1 text-xs hover:underline"
                to={`/messaging/${chat.id}?source=${source}`}
              >
                {chat.type === "private" ? "Direct" : chat.type === "channel" ? "Channel" : "Group"} ·{" "}
                {chat.name}
                {chat.lastDate && " · " + formatTime(chat.lastDate)}
              </Link>
            ))}
          </div>
          <div className="max-h-72 overflow-y-auto">
            <TelegramMatches items={items} />
          </div>
          {!items.length && !person.isError && !person.isPending && <p>No messages in this archive yet.</p>}
          {person.hasNextPage && (
            <Button
              variant="outline"
              size="sm"
              disabled={person.isFetching}
              onClick={() => void person.fetchNextPage()}
            >
              Older messages
            </Button>
          )}
        </>
      )}
    </section>
  );
}
