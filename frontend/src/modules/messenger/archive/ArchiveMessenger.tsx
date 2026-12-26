import { useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Info, MessagesSquare, Search, X } from "lucide-react";
import type {
  TelegramChat,
  TelegramFilter,
  TelegramSource,
  TelegramStatus,
} from "@myceliasdk/telegramArchive.ts";
import { selectedTelegramArchive, telegramSourceLabel, useTelegramKey } from "@/hooks/useTelegramArchive";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { RequestError } from "@/components/RequestError";
import { telegram } from "@/lib/telegramArchive";
import { cn } from "@/lib/utils";
import { Catalog, selectStyle } from "./Catalog";
import { ChatInfo, kinds } from "./ChatInfo";
import { ChatAvatar } from "./Attachment";
import { Thread } from "./Thread";

function useWideLayout() {
  const [wide, setWide] = useState(() => matchMedia("(min-width: 1200px)").matches);
  useEffect(() => {
    const media = matchMedia("(min-width: 1200px)");
    const update = () => setWide(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return wide;
}

function Conversation({ chat, status, messageId, back, open }: {
  chat: TelegramChat;
  status: TelegramStatus;
  messageId?: string;
  back: () => void;
  open: (id?: string) => void;
}) {
  const wide = useWideLayout();
  const [details, setDetails] = useState(wide);
  useEffect(() => setDetails(wide), [wide]);
  const [search, setSearch] = useState(false);
  const [text, setText] = useState("");
  const [remote, setRemote] = useState(status.mode === "on-demand" && status.mcp);
  const [selectedFilter, setFilter] = useState<TelegramFilter>({});
  // A result selected in the side panel can target the currently open chat.
  // Its exact message always opens with the unfiltered neighboring messages.
  const filter = messageId ? {} : selectedFilter;
  const key = useTelegramKey();
  const topics = useQuery({
    queryKey: [...key, "topics", chat.id],
    queryFn: ({ signal }) => telegram("topics", { chatId: chat.id }, signal),
    enabled: !!chat.forum,
    retry: false,
  });
  const names = new Map(topics.data?.items.map((t) => [t.id, t.title]));
  const apply = (value: TelegramFilter) => {
    if (messageId) open();
    setFilter(value);
    if (!wide) setDetails(false);
  };
  const focus = (id?: string) => {
    setFilter({});
    setSearch(false);
    setText("");
    open(id);
  };
  const currentFilter = filter.kind
    ? kinds.find(([kind]) => kind === filter.kind)?.[1]
    : filter.author
    ? "By participant"
    : filter.replyTo
    ? "Direct replies"
    : filter.query
    ? (filter.remote ? "MCP · " : "") + filter.query
    : undefined;
  const panel = <ChatInfo chat={chat} filter={filter} apply={apply} />;
  return (
    <>
      <section className="flex min-w-0 flex-1 flex-col" aria-label={chat.name}>
        <header className="space-y-2 border-b px-3 py-2.5">
          <div className="flex items-center gap-2">
            <Button
              size="icon"
              variant="ghost"
              className="shrink-0 md:hidden"
              aria-label="Back to chats"
              onClick={back}
            >
              <ArrowLeft />
            </Button>
            <ChatAvatar name={chat.name} path={chat.avatar} />
            <div className="mr-auto min-w-0">
              <h2 className="truncate text-base font-semibold" title={chat.name}>{chat.name}</h2>
              <p className="truncate text-xs text-muted-foreground">
                {telegramSourceLabel(status)}
                {chat.count != null && (
                  <span className="hidden sm:inline">&nbsp;· {chat.count.toLocaleString()} messages</span>
                )}
                {status.mode === "full" && chat.complete === false && " · Partial"}
              </p>
            </div>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Search this chat"
              aria-expanded={search}
              onClick={() => setSearch(!search)}
            >
              <Search />
            </Button>
            <Button
              variant={details ? "secondary" : "ghost"}
              size="icon"
              aria-label="Chat information"
              aria-expanded={details}
              onClick={() => setDetails(!details)}
            >
              <Info />
            </Button>
          </div>
          {search && (
            <form
              className="flex flex-wrap items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (text.trim()) apply({ query: text.trim(), remote });
              }}
            >
              <Input
                type="search"
                value={text}
                placeholder="Search this chat"
                aria-label="Find messages"
                className="min-w-28 flex-1"
                onChange={(e) => setText(e.target.value)}
              />
              {status.mcp && (
                <label className="flex items-center gap-1 text-xs">
                  <input type="checkbox" checked={remote} onChange={(e) => setRemote(e.target.checked)} />Via
                  MCP
                </label>
              )}
              <Button size="sm" type="submit" disabled={!text.trim()}>Find</Button>
            </form>
          )}
          {chat.forum && (
            <select
              aria-label="Topic"
              className={selectStyle}
              value={filter.topicId ?? ""}
              onChange={(event) => apply(event.target.value ? { topicId: Number(event.target.value) } : {})}
            >
              <option value="">All topics</option>
              {topics.data?.items.map((topic) => (
                <option key={topic.id} value={topic.id}>{topic.title}</option>
              ))}
            </select>
          )}
          {topics.error && (
            <RequestError
              title="Topics unavailable"
              message={topics.error.message}
              onRetry={() => void topics.refetch()}
            />
          )}
          {currentFilter && (
            <div className="flex items-center gap-2 text-sm">
              <button
                type="button"
                className="inline-flex min-w-0 items-center gap-1 rounded-md bg-accent px-2 py-1"
                onClick={() => apply({})}
                aria-label="Clear message filter"
              >
                <span className="truncate">{currentFilter}</span>
                <X className="size-3 shrink-0" />
              </button>
              {filter.replyTo && (
                <button
                  type="button"
                  className="shrink-0 text-primary hover:underline"
                  onClick={() => focus(filter.replyTo)}
                >
                  Original
                </button>
              )}
            </div>
          )}
          {messageId && (
            <button
              type="button"
              className="text-xs text-primary hover:underline"
              onClick={() => focus()}
            >
              Jump to latest
            </button>
          )}
        </header>
        <Thread
          source={chat.source}
          autoRefresh={status.mode === "full" && !status.paused}
          key={JSON.stringify([chat.id, messageId, filter])}
          chatId={chat.id}
          filter={filter}
          messageId={messageId}
          topics={names}
          apply={apply}
          open={focus}
        />
      </section>
      {wide
        ? details && (
          <aside className="w-[18rem] shrink-0 border-l" aria-label="Chat information">{panel}</aside>
        )
        : (
          <Sheet open={details} onOpenChange={setDetails}>
            <SheetContent
              className="flex w-[min(90vw,22rem)] flex-col gap-1 p-0"
              aria-describedby={undefined}
            >
              <SheetTitle className="px-3 pt-4">Chat information</SheetTitle>
              <div className="min-h-0 flex-1">{panel}</div>
            </SheetContent>
          </Sheet>
        )}
    </>
  );
}

export function ArchiveMessenger(
  { sources, onRefresh }: { sources: TelegramStatus[]; onRefresh: () => void },
) {
  const { chatId } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const key = useTelegramKey();
  const requested = params.get("source");
  const initial = selectedTelegramArchive(sources, requested);
  const chat = useQuery({
    queryKey: [...key, "chat", chatId],
    queryFn: ({ signal }) => telegram("chat", { chatId: chatId! }, signal),
    enabled: !!chatId && !!initial,
    gcTime: 0,
    retry: false,
  });
  // A source-less deep link resolves the opaque chat first. Do not start a
  // catalog request for the server default while looking up a different chat.
  const status = chatId && chat.data ? selectedTelegramArchive(sources, chat.data.source) : initial;
  const changeSource = (value: TelegramSource) => navigate("/messaging?source=" + value);
  if (!initial || !status || (requested && requested !== status.source)) {
    return (
      <div className="flex flex-wrap items-center gap-3 rounded-xl border bg-card p-4 text-sm">
        <h1 className="basis-full text-base font-semibold">Telegram Archive</h1>
        <p className="basis-full">This archive is unavailable on this server.</p>
        {sources.map((s) => (
          <Button key={s.source} variant="outline" onClick={() => changeSource(s.source)}>
            Open {telegramSourceLabel(s)}
          </Button>
        ))}
        <Button variant="outline" onClick={onRefresh}>Retry</Button>
        <Link className="text-primary" to="/settings/telegram-archive">Archive settings</Link>
        <Link className="text-primary" to="/messaging?view=legacy">Other imports</Link>
      </div>
    );
  }
  const source = status.source;
  const open = (id: string, messageId?: string) => {
    const query = new URLSearchParams({ source });
    if (messageId) query.set("messageId", messageId);
    navigate("/messaging/" + encodeURIComponent(id) + "?" + query);
  };
  const messageId = params.get("messageId") ?? undefined;
  return (
    <div className="flex h-[var(--workspace-panel-height,calc(100dvh-7rem))] min-h-64 w-full overflow-hidden rounded-xl border bg-card shadow-sm">
      <section
        className={cn(
          "min-h-0 w-full shrink-0 flex-col border-r md:w-[clamp(16rem,26vw,22rem)]",
          chatId ? "hidden md:flex" : "flex",
        )}
        aria-label="Telegram Archive"
      >
        {chatId && !requested && !chat.data
          ? <p className="p-4" role="status">{chat.error ? "Chat unavailable" : "Loading archive…"}</p>
          : (
            <Catalog
              key={source + status.mode + status.mcp}
              selected={chatId}
              status={status}
              sources={sources}
              changeSource={changeSource}
              open={open}
            />
          )}
      </section>
      {!chatId
        ? (
          <div className="hidden flex-1 place-content-center gap-2 p-6 text-center text-sm text-muted-foreground md:grid">
            <MessagesSquare className="mx-auto size-8" />
            <p>Select a chat to view its history</p>
            <Link className="text-primary hover:underline" to={"/search?tab=telegram&source=" + source}>
              Search Telegram
            </Link>
          </div>
        )
        : chat.data
        ? (
          <Conversation
            key={chatId + status.mode + status.mcp}
            chat={chat.data}
            status={status}
            messageId={messageId}
            back={() => changeSource(source)}
            open={(id) => open(chatId, id)}
          />
        )
        : (
          <div className="min-w-0 flex-1 p-3">
            <Button
              variant="ghost"
              onClick={() => changeSource(source)}
            >
              <ArrowLeft />Back to chats
            </Button>
            {chat.error
              ? (
                <RequestError
                  title="Chat unavailable"
                  message={chat.error.message}
                  onRetry={() => void chat.refetch()}
                />
              )
              : <p role="status" className="p-3">Loading chat…</p>}
          </div>
        )}
    </div>
  );
}
