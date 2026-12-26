import { Fragment, useLayoutEffect, useRef } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import type {
  TelegramAPI,
  TelegramFilter,
  TelegramMessage,
  TelegramSource,
} from "@myceliasdk/telegramArchive.ts";
import { Button } from "@/components/ui/button";
import { RequestError } from "@/components/RequestError";
import { telegram } from "@/lib/telegramArchive";
import { useTelegramKey } from "@/hooks/useTelegramArchive";
import { ArchiveMessage, type OpenContext } from "./ArchiveMessage";

type Cursor = { direction: "older" | "newer"; cursor: string };
type Page = TelegramAPI["messages"][1];

export function groupAlbums(items: TelegramMessage[]) {
  const groups: TelegramMessage[][] = [];
  for (const item of items) {
    const prev = groups.at(-1);
    if (item.album && prev?.[0].album === item.album) prev.push(item);
    else groups.push([item]);
  }
  return groups;
}

export function Thread({ chatId, source, autoRefresh, messageId, filter, open, apply, topics }: {
  chatId: string;
  source: TelegramSource;
  autoRefresh: boolean;
  messageId?: string;
  filter: TelegramFilter;
  open: OpenContext;
  apply: (value: TelegramFilter) => void;
  topics: Map<number, string>;
}) {
  const key = useTelegramKey();
  const container = useRef<HTMLDivElement>(null);
  const positioned = useRef(false);
  const savedTop = useRef<number | undefined>(undefined);
  const filtered = Object.values(filter).some((value) => value !== undefined);
  const pages = useInfiniteQuery({
    queryKey: [...key, "messages", chatId, messageId, filter],
    queryFn: ({ signal, pageParam }): Promise<Page> => {
      const args = { ...filter, source, chatId, cursor: pageParam?.cursor };
      if (filter.query) return telegram("search", args, signal);
      return telegram("messages", {
        ...args,
        direction: pageParam?.direction,
        messageId: pageParam ? undefined : messageId,
      }, signal);
    },
    retry: false,
    gcTime: 0,
    refetchInterval: (query) =>
      autoRefresh && !filtered && !messageId && query.state.data?.pages.length === 1 ? 60_000 : false,
    refetchOnWindowFocus: false,
    initialPageParam: undefined as Cursor | undefined,
    getNextPageParam: (last): Cursor | undefined =>
      last.next ? { direction: "older", cursor: last.next } : undefined,
    getPreviousPageParam: (first): Cursor | undefined =>
      first.newer ? { direction: "newer", cursor: first.newer } : undefined,
  });
  const rows = new Map<string, TelegramMessage>();
  for (const page of pages.data?.pages ?? []) {
    for (const item of page.items) {
      if (item.chatId === chatId) rows.set(item.id, item);
    }
  }
  const groups = groupAlbums([...rows.values()].reverse());
  const missing = messageId && pages.data && !rows.has(messageId);
  useLayoutEffect(() => {
    const el = container.current;
    if (!el || !pages.data) return;
    if (!positioned.current) {
      const target = el.querySelector<HTMLElement>('[aria-current="location"]');
      if (target) {
        target.scrollIntoView({ block: "center" });
        target.focus({ preventScroll: true });
      } else if (!messageId) el.scrollTop = el.scrollHeight;
      positioned.current = true;
    } else if (savedTop.current != null && !pages.isFetchingNextPage) {
      el.scrollTop = el.scrollHeight - savedTop.current;
      savedTop.current = undefined;
    }
  }, [pages.data, pages.isFetchingNextPage, messageId]);
  const older = () => {
    const el = container.current;
    if (!el || pages.isFetching) return;
    savedTop.current = el.scrollHeight - el.scrollTop;
    void pages.fetchNextPage();
  };
  const newer = () => {
    if (!pages.isFetching) void pages.fetchPreviousPage();
  };
  const retry = pages.isFetchNextPageError
    ? older
    : pages.isFetchPreviousPageError
    ? newer
    : () => void pages.refetch();
  return (
    <div
      ref={container}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-muted/25 px-3 py-2 sm:px-4"
      aria-label="Message history"
      role="region"
      onScroll={(event) => {
        const el = event.currentTarget;
        if (
          !positioned.current || pages.isFetching || pages.error || missing ||
          el.scrollHeight <= el.clientHeight
        ) return;
        if (el.scrollTop < 32 && pages.hasNextPage) older();
        else if (el.scrollHeight - el.clientHeight - el.scrollTop < 32 && pages.hasPreviousPage) newer();
      }}
    >
      {pages.isPending && <p role="status" className="p-4 text-center text-sm">Loading messages…</p>}
      {pages.error && (
        <RequestError title="Messages unavailable" message={pages.error.message} onRetry={retry} />
      )}
      {missing && (
        <p role="alert" className="p-4 text-center">
          Linked message unavailable.{" "}
          <Button variant="link" onClick={() => open()}>Open latest messages</Button>
        </p>
      )}
      {pages.data?.pages.some((p) => p.partial) && (
        <p className="text-center text-xs text-muted-foreground">Only part of this history is available.</p>
      )}
      {!missing && pages.isSuccess && !rows.size && (
        <p className="p-4 text-center text-sm text-muted-foreground">
          {filtered ? "No matches in this chat" : "No saved messages"}
        </p>
      )}
      {!missing && pages.hasNextPage && (
        <Button className="w-full" variant="ghost" size="sm" disabled={pages.isFetching} onClick={older}>
          {pages.isFetchingNextPage ? "Loading…" : "Older messages"}
        </Button>
      )}
      {!missing && groups.map((group, index) => {
        const first = group[0];
        const date = new Date(first.date);
        const previous = index && new Date(groups[index - 1][0].date);
        const album = group.length > 1;
        return (
          <Fragment key={first.id}>
            {(!previous || previous.toDateString() !== date.toDateString()) && (
              <h3 className="my-3 text-center text-xs font-medium text-muted-foreground">
                {date.toLocaleDateString([], { dateStyle: "long" })}
              </h3>
            )}
            <div
              role={album ? "group" : undefined}
              aria-label={album ? "Album" : undefined}
              className={album
                ? "grid grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-1 rounded-xl border p-1 [&>article]:max-w-full [&>article]:my-0"
                : undefined}
            >
              {group.map((item) => (
                <ArchiveMessage
                  source={source}
                  key={item.id}
                  item={item}
                  focused={item.id === messageId}
                  filtered={filtered}
                  open={open}
                  replies={(replyTo) => apply({ replyTo })}
                  topic={item.topicId ? topics.get(item.topicId) : undefined}
                  selectTopic={(topicId) => apply({ topicId })}
                />
              ))}
            </div>
          </Fragment>
        );
      })}
      {!missing && pages.hasPreviousPage && (
        <Button className="w-full" variant="ghost" size="sm" disabled={pages.isFetching} onClick={newer}>
          {pages.isFetchingPreviousPage ? "Loading…" : "Newer messages"}
        </Button>
      )}
    </div>
  );
}
