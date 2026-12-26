import { useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { ChevronDown, Search } from "lucide-react";
import type { TelegramFilter, TelegramSource, TelegramStatus } from "@myceliasdk/telegramArchive.ts";
import { TelegramMatches } from "@/components/TelegramMatches";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  connectedTelegramSources,
  selectedTelegramArchive,
  telegramSourceLabel,
  useTelegramChats,
  useTelegramKey,
  useTelegramStatus,
} from "@/hooks/useTelegramArchive";
import { telegram } from "@/lib/telegramArchive";

const kinds: Record<Exclude<NonNullable<TelegramFilter["kind"]>, "deleted">, string> = {
  media: "Any attachment",
  photo: "Photos",
  video: "Videos",
  video_note: "Video notes",
  voice: "Voice messages",
  audio: "Audio files",
  document: "Documents",
  sticker: "Stickers",
  animation: "Animations",
  other: "Other files",
  links: "Links",
  edited: "Edited",
  pinned: "Pinned",
};
const selectStyle = "block h-9 w-full rounded-md border border-input bg-card px-2 text-sm font-normal";
const localKinds = new Set(["links", "edited", "pinned"]);

function ChatPicker({ source, folder, id, onChange }: {
  source: TelegramSource;
  folder?: number;
  id?: string;
  onChange: (id?: string) => void;
}) {
  const key = useTelegramKey();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const chats = useTelegramChats({ source, folder, query: name || undefined, limit: 30 }, open);
  const selected = useQuery({
    queryKey: [...key, "chat", id],
    queryFn: ({ signal }) => telegram("chat", { chatId: id! }, signal),
    enabled: !!id,
    staleTime: 30_000,
    retry: false,
    gcTime: 0,
  });
  const choose = (value?: string) => {
    onChange(value);
    setOpen(false);
    setName("");
  };
  return (
    <div className="grid min-w-0 gap-1">
      Chat
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            className="min-w-0 justify-between px-2 font-normal"
            variant="outline"
            aria-label="Choose chat"
          >
            <span className="truncate">{id ? selected.data?.name ?? id : "All chats"}</span>
            <ChevronDown />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="max-w-[90vw] space-y-2 p-2">
          <Input
            type="search"
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-label="Find a chat"
            placeholder="Find a chat…"
          />
          <div className="max-h-60 overflow-auto text-sm">
            <button
              type="button"
              className="w-full rounded p-2 text-left hover:bg-muted"
              onClick={() => choose()}
            >
              All chats
            </button>
            {chats.data?.pages.flatMap((page) => page.items).map((chat) => (
              <button
                type="button"
                key={chat.id}
                onClick={() => choose(chat.id)}
                className="block w-full truncate rounded p-2 text-left hover:bg-muted"
              >
                {chat.name}
              </button>
            ))}
            {chats.isFetching && <p role="status">Loading chats…</p>}
            {chats.isError && (
              <button type="button" onClick={() => void chats.refetch()}>Retry loading chats</button>
            )}
            {chats.hasNextPage && (
              <Button
                type="button"
                variant="ghost"
                disabled={chats.isFetching}
                size="sm"
                onClick={() => void chats.fetchNextPage()}
              >
                More chats
              </Button>
            )}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}

function localInputDate(iso?: string) {
  if (!iso) return "";
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, -1);
}

function readFilter(params: URLSearchParams, archive: TelegramStatus): TelegramFilter {
  const value = (field: string) => params.get(field)?.trim() || undefined;
  const kind = value("kind") as TelegramFilter["kind"];
  const direction = value("direction");
  const folder = value("folder");
  const source = archive.source;
  const query = value("q");
  return {
    source,
    query,
    chatId: value("chatId"),
    author: value("author"),
    folder: folder && Number.isSafeInteger(Number(folder)) ? Number(folder) : undefined,
    outgoing: direction === "out" ? true : direction === "in" ? false : undefined,
    kind: kind && Object.hasOwn(kinds, kind) ? kind : undefined,
    start: value("start"),
    end: value("end"),
    remote: archive.mcp &&
      (value("remote") === "1" || (archive.mode === "on-demand" && value("remote") !== "0")) &&
      !!query && !localKinds.has(kind ?? ""),
  };
}

export function TelegramSearch() {
  const [params] = useSearchParams();
  const status = useTelegramStatus();
  const sources = connectedTelegramSources(status.data?.sources);
  const requested = params.get("source");
  const id = params.get("chatId");
  const chat = useQuery({
    queryKey: [...useTelegramKey(), "chat", id],
    queryFn: ({ signal }) => telegram("chat", { chatId: id! }, signal),
    enabled: !!id && !!selectedTelegramArchive(sources, requested),
    staleTime: 30_000,
    gcTime: 0,
    retry: false,
  });
  if (status.isPending || chat.isLoading) return <p role="status">Loading archives…</p>;
  const archive = selectedTelegramArchive(sources, requested || chat.data?.source);
  if (!archive || chat.error || (id && chat.data?.source && archive.source !== chat.data.source)) {
    return (
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <p>This Telegram archive or chat is unavailable.</p>
        {sources.map((item) => (
          <Link
            key={item.source}
            className="text-primary hover:underline"
            to={"/search?tab=telegram&source=" + item.source}
          >
            Open {telegramSourceLabel(item)}
          </Link>
        ))}
        <Link to="/settings/telegram-archive" className="text-primary underline">Archive settings</Link>
      </div>
    );
  }
  return (
    <ArchiveSearchForm
      key={archive.source + archive.mode + archive.mcp}
      initial={archive}
      sources={sources}
    />
  );
}

function ArchiveSearchForm({ initial, sources }: { initial: TelegramStatus; sources: TelegramStatus[] }) {
  const [params, setParams] = useSearchParams();
  const filter = readFilter(params, initial);
  const key = useTelegramKey();
  const [selected, setSource] = useState<TelegramSource>(initial.source);
  const archive = selectedTelegramArchive(sources, selected) ?? initial;
  const source = archive.source;
  const [remote, setRemote] = useState(
    archive.mcp && (params.has("remote") ? params.get("remote") === "1" : archive.mode === "on-demand"),
  );
  const [chatId, setChatId] = useState(filter.chatId);
  const [folder, setFolder] = useState(filter.folder);
  const [author, setAuthor] = useState(filter.author ?? "");
  const [validation, setValidation] = useState("");
  const authors = useQuery({
    queryKey: [...key, "authorSuggestions", chatId],
    enabled: !!chatId,
    queryFn: ({ signal }) => telegram("authors", { source, chatId: chatId! }, signal),
    gcTime: 0,
    retry: false,
  });
  const activeFilters = [
    filter.folder != null && (archive?.folders.find((f) => f.id === filter.folder)?.title ?? "Folder"),
    filter.chatId && "One chat",
    filter.author && `Author ${filter.author}`,
    (filter.start || filter.end) && "Date range",
    filter.outgoing != null && (filter.outgoing ? "Outgoing" : "Incoming"),
    filter.kind && filter.kind !== "deleted" && kinds[filter.kind],
  ].filter(Boolean);
  const validDates = [filter.start, filter.end].every((v) => !v || Number.isFinite(Date.parse(v))) &&
    !(filter.start && filter.end && Date.parse(filter.start) >= Date.parse(filter.end));
  const submitted = source === initial.source && validDates &&
    !!(activeFilters.length || filter.query || params.has("browse"));
  const results = useInfiniteQuery({
    queryKey: [...key, "search", filter],
    enabled: submitted,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ signal, pageParam }) =>
      telegram("search", { ...filter, cursor: pageParam, limit: 30 }, signal),
    getNextPageParam: (page) => page.next,
    gcTime: 0,
    retry: false,
  });
  const items = results.data?.pages.flatMap((page) => page.items) ?? [];
  const partial = results.data?.pages.some((page) => page.partial);
  return (
    <>
      <form
        className="space-y-3 rounded-xl border bg-card p-4 text-sm"
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const next = new URLSearchParams({ tab: "telegram", source });
          for (const field of ["q", "author", "kind", "direction", "folder", "start", "end"]) {
            const value = String(data.get(field) || "").trim();
            if (value) {
              next.set(
                field,
                ["start", "end"].includes(field) ? new Date(value).toISOString() : value,
              );
            }
          }
          if (chatId) next.set("chatId", chatId);
          if (next.has("start") && next.has("end") && next.get("start")! >= next.get("end")!) {
            setValidation("Choose an end time after the start.");
            return;
          }
          if (next.size === 2) next.set("browse", "1");
          if (archive.mcp && remote !== (archive.mode === "on-demand")) {
            next.set("remote", remote ? "1" : "0");
          }
          setValidation("");
          if (next.toString() === params.toString()) void results.refetch();
          else setParams(next);
        }}
      >
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid gap-1 font-medium">
            Archive
            <select
              className={selectStyle}
              value={source}
              onChange={(e) => {
                const chosen = selectedTelegramArchive(sources, e.target.value);
                if (!chosen) return;
                setSource(chosen.source);
                setRemote(chosen.mode === "on-demand" && chosen.mcp);
                setFolder(undefined);
                setChatId(undefined);
                setAuthor("");
              }}
            >
              {sources.map((item) => (
                <option key={item.source} value={item.source}>{telegramSourceLabel(item)}</option>
              ))}
            </select>
          </label>
          <label className="grid min-w-0 flex-1 basis-52 gap-1 font-medium">
            Telegram messages
            <Input
              type="search"
              name="q"
              maxLength={500}
              defaultValue={filter.query}
              autoComplete="off"
              placeholder="Text, captions or transcripts…"
            />
          </label>
          <Button type="submit" disabled={results.isFetching && filter.source === source}>
            <Search /> Search
          </Button>
        </div>
        <details>
          <summary className="w-fit cursor-pointer break-words text-sm font-medium text-primary">
            Filters
            {activeFilters.length > 0 && (
              <span className="ml-2 font-normal text-muted-foreground">{activeFilters.join(" · ")}</span>
            )}
          </summary>
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <label className="grid min-w-0 gap-1">
              Folder
              <select
                name="folder"
                className={selectStyle}
                value={folder ?? ""}
                onChange={(e) => {
                  setFolder(e.target.value ? Number(e.target.value) : undefined);
                  setChatId(undefined);
                }}
              >
                <option value="">All folders</option>
                {folder != null && !archive?.folders.some((f) => f.id === folder) &&
                  <option value={folder}>Folder {folder}</option>}
                {archive?.folders.map((f) => <option key={f.id} value={f.id}>{f.title}</option>)}
              </select>
            </label>
            <ChatPicker source={source} folder={folder} id={chatId} onChange={setChatId} />
            <label className="grid min-w-0 gap-1">
              Author
              <Input
                name="author"
                list="tg-authors"
                placeholder="Telegram ID"
                value={author}
                pattern="-?[0-9]{1,20}"
                autoComplete="off"
                onChange={(event) => setAuthor(event.target.value)}
              />
              <datalist id="tg-authors">
                {authors.data?.items.map((item) => <option key={item.id} value={item.id}>{item.name}
                </option>)}
              </datalist>
            </label>
            <label className="grid min-w-0 gap-1">
              From
              <Input
                type="datetime-local"
                step="any"
                name="start"
                defaultValue={validDates ? localInputDate(filter.start) : ""}
              />
            </label>
            <label className="grid min-w-0 gap-1">
              Before
              <Input
                type="datetime-local"
                step="any"
                name="end"
                defaultValue={validDates ? localInputDate(filter.end) : ""}
              />
            </label>
            <label className="grid min-w-0 gap-1">
              Direction
              <select name="direction" className={selectStyle} defaultValue={params.get("direction") ?? ""}>
                <option value="">Both directions</option>
                <option value="in">Incoming</option>
                <option value="out">Outgoing</option>
              </select>
            </label>
            <label className="grid min-w-0 gap-1">
              Message type
              <select name="kind" className={selectStyle} defaultValue={filter.kind ?? ""}>
                <option value="">All messages</option>
                {Object.entries(kinds).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </label>
            {archive.mcp && (
              <label className="flex items-center gap-2 self-end py-2">
                <input type="checkbox" checked={remote} onChange={(e) => setRemote(e.target.checked)} />
                Search archive text via MCP
              </label>
            )}
            <Button
              type="button"
              className="self-end justify-self-start"
              variant="ghost"
              onClick={(event) => {
                event.currentTarget.form?.reset();
                setChatId(undefined);
                setAuthor("");
                setFolder(undefined);
                setRemote(archive.mcp && archive.mode === "on-demand");
                setValidation("");
                setParams({ tab: "telegram", source });
              }}
            >
              Clear search
            </Button>
          </div>
        </details>
        {(!validDates || validation) && (
          <p className="text-destructive" role="alert">{validation || "Invalid time range."}</p>
        )}
        <p className="text-xs text-muted-foreground">
          {remote
            ? "MCP searches archive text. Filters without text, links, edits and pins use saved history."
            : "Searches saved Telegram history, including chats with AI access off."}
        </p>
      </form>
      {submitted && (
        <section aria-label="Telegram results" className="space-y-2 rounded-xl border bg-card p-4 text-sm">
          <h2 className="font-semibold">
            {filter.source === "mac" ? "Mac" : "Bastion"} · {filter.remote ? "Archive MCP" : "Saved messages"}
          </h2>
          {results.isFetching && <p role="status">Searching Telegram…</p>}
          {results.isError && (
            <p className="text-destructive" role="alert">
              Telegram search failed.{" "}
              <button
                type="button"
                className="underline"
                onClick={() =>
                  void (results.isFetchNextPageError ? results.fetchNextPage() : results.refetch())}
              >
                Retry
              </button>
            </p>
          )}
          {partial && <p role="status">Partial results. Some archive history is unavailable.</p>}
          {results.isSuccess && !items.length && !partial && !results.hasNextPage && (
            <p>No matching messages.</p>
          )}
          <TelegramMatches items={items} query={filter.query} />
          {results.hasNextPage && (
            <Button
              variant="outline"
              disabled={results.isFetching}
              onClick={() => void results.fetchNextPage()}
            >
              More results
            </Button>
          )}
        </section>
      )}
    </>
  );
}
