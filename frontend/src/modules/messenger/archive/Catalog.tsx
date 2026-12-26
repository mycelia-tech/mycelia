import { type ReactNode, useEffect, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Archive, Folder, Search, Settings, SlidersHorizontal, X } from "lucide-react";
import type {
  TelegramChat,
  TelegramFilter,
  TelegramMessage,
  TelegramPage,
  TelegramSource,
  TelegramStatus,
} from "@myceliasdk/telegramArchive.ts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { RequestError } from "@/components/RequestError";
import { telegram } from "@/lib/telegramArchive";
import { useTelegramKey } from "@/hooks/useTelegramArchive";
import { formatRelativeTime, formatTime } from "@/lib/formatTime";
import { cn } from "@/lib/utils";
import { ChatAvatar } from "./Attachment";
import { VirtualList } from "./VirtualList";

export function PagedList<T>({
  label,
  requestKey,
  request,
  getId,
  render,
  empty,
}: {
  label: string;
  requestKey: unknown[];
  request: (cursor: string | undefined, signal: AbortSignal) => Promise<TelegramPage<T>>;
  getId: (item: T) => string;
  render: (item: T) => ReactNode;
  empty: string;
}) {
  const key = useTelegramKey();
  const pages = useInfiniteQuery({
    queryKey: [...key, ...requestKey],
    queryFn: ({ pageParam, signal }) => request(pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next || undefined,
    refetchInterval: (query) =>
      requestKey[0] === "chats" && query.state.data?.pages.length === 1 ? 60_000 : false,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const rows = new Map<string, T>();
  for (const page of pages.data?.pages ?? []) {
    for (const item of page.items) rows.set(getId(item), item);
  }
  const more = () => {
    if (!pages.isFetching) void pages.fetchNextPage();
  };
  return (
    <>
      {pages.isPending && <p role="status" className="p-4 text-sm">Loading {label.toLowerCase()}…</p>}
      {pages.error && (
        <RequestError
          title={label + " unavailable"}
          message={pages.error.message}
          onRetry={pages.isFetchNextPageError ? more : () => void pages.refetch()}
        />
      )}
      {pages.data?.pages.some((p) => p.partial) && (
        <p className="px-3 py-1 text-xs text-muted-foreground">Partial results</p>
      )}
      {pages.isSuccess && !rows.size && (
        <p className="p-4 text-center text-sm text-muted-foreground">{empty}</p>
      )}
      <VirtualList
        key={JSON.stringify(requestKey)}
        items={[...rows.values()]}
        label={label}
        getId={getId}
        render={render}
        loading={pages.isFetchingNextPage}
        loadMore={pages.hasNextPage && !pages.error ? more : undefined}
      />
    </>
  );
}

export const selectStyle = "min-w-0 max-w-full rounded-md border bg-card px-2 py-1.5 text-sm";
const types = [
  ["", "All"],
  ["private", "Private"],
  ["group", "Groups"],
  ["channel", "Channels"],
] as const;

function CatalogRow({ name, avatar, date, preview, selected, archived, onClick }: {
  name: string;
  avatar?: string;
  date?: string;
  preview?: string;
  selected?: boolean;
  archived?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={selected ? "page" : undefined}
      className={cn(
        "flex size-full items-center gap-2.5 border-b px-3 text-left hover:bg-muted focus-visible:-outline-offset-2",
        selected && "bg-accent text-accent-foreground",
      )}
    >
      <ChatAvatar name={name} path={avatar} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1">
          <span dir="auto" className="mr-auto truncate text-sm font-semibold">{name}</span>
          {archived && <Archive className="size-3.5 shrink-0" aria-label="Archived" />}
          {date && (
            <time dateTime={date} title={formatTime(date)} className="shrink-0 text-xs text-muted-foreground">
              {formatRelativeTime(new Date(date))}
            </time>
          )}
        </span>
        <span dir="auto" className="mt-1 block truncate text-xs text-muted-foreground">{preview}</span>
      </span>
    </button>
  );
}

export function Catalog({ status, sources, selected, changeSource, open }: {
  status: TelegramStatus;
  sources: TelegramStatus[];
  selected?: string;
  changeSource: (source: TelegramSource) => void;
  open: (chatId: string, messageId?: string) => void;
}) {
  const { source, folders } = status;
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState(false);
  const [remote, setRemote] = useState(status.mode === "on-demand" && status.mcp);
  const [type, setType] = useState<TelegramChat["type"]>();
  const [archived, setArchived] = useState("");
  const [folder, setFolder] = useState("");
  const [ai, setAI] = useState(false);
  useEffect(() => {
    const timeout = setTimeout(() => setQuery(text.trim()), 300);
    return () => clearTimeout(timeout);
  }, [text]);
  const filter: TelegramFilter = {
    source,
    query: query || undefined,
    type,
    archived: archived ? archived === "yes" : undefined,
    folder: folder ? Number(folder) : undefined,
    ai: ai || undefined,
  };
  const filtered = Boolean(archived || ai || folder);
  const searchFilter = { source, query, remote };
  return (
    <>
      <header className="space-y-2 border-b p-3 pb-2">
        <div className="flex items-center gap-1.5">
          <h1 className="mr-auto text-base font-semibold">Telegram</h1>
          <select
            className={selectStyle}
            aria-label="Archive source"
            value={source}
            onChange={(e) => changeSource(e.target.value as TelegramSource)}
          >
            {sources.map((s) => (
              <option key={s.source} value={s.source}>
                {s.source === "mac" ? "Mac" : "Bastion"}
              </option>
            ))}
          </select>
          <Button asChild variant="ghost" size="icon" className="size-8">
            <Link aria-label="Archive settings" to="/settings/telegram-archive">
              <Settings />
            </Link>
          </Button>
        </div>
        <div className="flex items-center gap-1">
          <div className="relative min-w-0 flex-1">
            <Search
              aria-hidden
              className="pointer-events-none absolute top-2.5 left-2 size-4 text-muted-foreground"
            />
            <Input
              type="search"
              value={text}
              onChange={(e) => setText(e.target.value)}
              className="pl-8"
              aria-label={search ? "Search all messages" : "Find a chat"}
              placeholder={search ? "Search all messages" : "Find a chat"}
            />
          </div>
          {!search && (
            <Popover>
              <PopoverTrigger asChild>
                <Button aria-label="Chat filters" variant={filtered ? "default" : "outline"} size="icon">
                  <SlidersHorizontal />
                </Button>
              </PopoverTrigger>
              <PopoverContent className="grid gap-3 text-sm" align="end">
                <label className="grid gap-1">
                  Folder
                  <select className={selectStyle} value={folder} onChange={(e) => setFolder(e.target.value)}>
                    <option value="">All folders</option>
                    {folders.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
                  </select>
                </label>
                <label className="grid gap-1">
                  Archive
                  <select
                    className={selectStyle}
                    value={archived}
                    onChange={(e) => setArchived(e.target.value)}
                  >
                    <option value="">All chats</option>
                    <option value="no">Active</option>
                    <option value="yes">Archived</option>
                  </select>
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={ai} onChange={(e) => setAI(e.target.checked)} />AI enabled
                </label>
              </PopoverContent>
            </Popover>
          )}
        </div>
        <div className="flex items-center gap-3 text-xs">
          <button
            type="button"
            className={cn("py-1", !search && "font-semibold text-primary underline underline-offset-4")}
            onClick={() => setSearch(false)}
            aria-pressed={!search}
          >
            Chats
          </button>
          <button
            type="button"
            className={cn("py-1", search && "font-semibold text-primary underline underline-offset-4")}
            onClick={() => setSearch(true)}
            aria-pressed={search}
          >
            Messages
          </button>
          {search && status.mcp &&
            (
              <label className="ml-auto flex items-center gap-1">
                <input type="checkbox" checked={remote} onChange={(e) => setRemote(e.target.checked)} />Via
                MCP
              </label>
            )}
        </div>
        {!search && (
          <div className="flex flex-wrap gap-1">
            {types.map(([value, title]) => (
              <button
                type="button"
                key={title}
                onClick={() => setType(value || undefined)}
                aria-pressed={(type ?? "") === value}
                className={cn(
                  "rounded-full px-2 py-1 text-xs hover:bg-accent",
                  (type ?? "") === value && "bg-accent font-semibold",
                )}
              >
                {title}
              </button>
            ))}
          </div>
        )}
        {!search && filtered && (
          <button
            type="button"
            className="flex max-w-full items-center gap-1 text-xs text-primary"
            onClick={() => {
              setFolder("");
              setArchived("");
              setAI(false);
            }}
            aria-label="Clear chat filters"
          >
            <Folder className="size-3 shrink-0" />
            <span className="truncate">
              {[
                folder && folders.find((f) => f.id === Number(folder))?.title,
                archived && (archived === "yes" ? "Archived" : "Active"),
                ai && "AI",
              ].filter(Boolean).join(" · ")}
            </span>
            <X className="size-3 shrink-0" />
          </button>
        )}
      </header>
      {search
        ? query
          ? (
            <PagedList<TelegramMessage>
              label="Search results"
              empty="No matching messages"
              requestKey={["search", searchFilter]}
              request={(cursor, signal) => telegram("search", { ...searchFilter, cursor }, signal)}
              getId={(item) => item.chatId + ":" + item.id}
              render={(item) => (
                <CatalogRow
                  name={item.chatName || item.sender.name}
                  avatar={item.sender.avatar}
                  date={item.date}
                  preview={item.deleted
                    ? "Deleted message"
                    : item.text || item.media?.[0]?.transcript || "Attachment"}
                  onClick={() => open(item.chatId, item.id)}
                />
              )}
            />
          )
          : (
            <p className="flex-1 p-4 text-sm text-muted-foreground">
              Enter a phrase to search {remote ? "the archive via MCP" : "synced messages"}.
            </p>
          )
        : (
          <PagedList<TelegramChat>
            label="Chats"
            empty="No matching chats"
            requestKey={["chats", filter]}
            request={(cursor, signal) => telegram("chats", { ...filter, cursor }, signal)}
            getId={(item) => item.id}
            render={(item) => (
              <CatalogRow
                name={item.name}
                avatar={item.avatar}
                date={item.lastDate}
                selected={item.id === selected}
                archived={item.archived}
                onClick={() => open(item.id)}
                preview={item.preview ||
                  (item.count == null ? item.type : item.count.toLocaleString() + " messages")}
              />
            )}
          />
        )}
      <footer className="flex flex-wrap items-center justify-between gap-1 border-t bg-muted/20 px-3 py-2 text-xs">
        <Link
          className="text-muted-foreground hover:underline"
          to="/settings/telegram-archive"
          title={status.lastError || (status.lastSuccess && formatTime(status.lastSuccess))}
        >
          {status.lastError
            ? "Sync issue"
            : status.paused
            ? "Paused"
            : status.mode === "on-demand"
            ? "On demand"
            : status.lastSuccess
            ? "Synced " + formatRelativeTime(new Date(status.lastSuccess))
            : status.phase}
        </Link>
        <Link className="font-medium text-primary hover:underline" to="/messaging?view=legacy">
          Other imports
        </Link>
      </footer>
    </>
  );
}
