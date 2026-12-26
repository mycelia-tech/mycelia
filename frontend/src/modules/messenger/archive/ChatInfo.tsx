import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Sparkles } from "lucide-react";
import type { TelegramAuthor, TelegramChat, TelegramFilter } from "@myceliasdk/telegramArchive.ts";
import { useTelegramKey } from "@/hooks/useTelegramArchive";
import { telegram } from "@/lib/telegramArchive";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { ChatAvatar } from "./Attachment";
import { PagedList } from "./Catalog";
import { webLink } from "./MessageText";

export const kinds = [
  ["media", "Media"],
  ["document", "Files"],
  ["voice", "Voice"],
  ["audio", "Audio"],
  ["video_note", "Video notes"],
  ["links", "Links"],
  ["pinned", "Pins"],
  ["edited", "Edits"],
  ["deleted", "Deleted"],
] as const;

function AIControl({ chat }: { chat: TelegramChat }) {
  const key = useTelegramKey();
  const client = useQueryClient();
  const mutation = useMutation({
    mutationFn: (enabled: boolean) => telegram("setAI", { chatId: chat.id, enabled }),
    onSuccess: async (result) => {
      const queryKey = [...key, "chat", chat.id];
      await client.cancelQueries({ queryKey });
      client.setQueryData<TelegramChat>(queryKey, (old) => old && { ...old, ai: result.ai });
      await Promise.all(
        ["status", "chats"].map((part) => client.invalidateQueries({ queryKey: [...key, part] })),
      );
    },
  });
  return (
    <section className="space-y-1 rounded-lg border p-2.5">
      <div className="flex items-center gap-1.5">
        <Sparkles className="size-4" />
        <label htmlFor="telegram-ai" className="mr-auto font-medium">Include in AI</label>
        <Switch
          id="telegram-ai"
          checked={chat.ai === true}
          className="data-[state=unchecked]:bg-muted-foreground/50"
          disabled={mutation.isPending}
          onCheckedChange={(enabled) => mutation.mutate(enabled)}
        />
      </div>
      <p className="text-xs text-muted-foreground">
        Text and transcripts from this chat may reach your model provider.
      </p>
      {mutation.error && <p role="alert" className="text-xs text-destructive">{mutation.error.message}</p>}
    </section>
  );
}

export function ChatInfo({ chat, filter, apply }: {
  chat: TelegramChat;
  filter: TelegramFilter;
  apply: (value: TelegramFilter) => void;
}) {
  const archive = webLink(chat.url);
  const key = useTelegramKey();
  const { data: stats } = useQuery({
    queryKey: [...key, "stats", chat.id],
    queryFn: ({ signal }) => telegram("stats", { chatId: chat.id }, signal),
    staleTime: 60_000,
    retry: false,
  });
  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto text-sm">
      <div className="space-y-3 border-b p-3">
        <div className="flex items-center gap-2">
          <ChatAvatar name={chat.name} path={chat.avatar} />
          <div className="min-w-0">
            <h3 className="truncate font-semibold">{chat.name}</h3>
            <p className="truncate text-xs text-muted-foreground">
              {chat.username && "@" + chat.username + " · "}
              {chat.type}
              {chat.archived && " · Archived"}
            </p>
          </div>
        </div>
        {stats && (
          <p className="text-xs tabular-nums text-muted-foreground">
            {stats.local.toLocaleString()} messages saved
            {stats.archived != null && " · " + stats.archived.toLocaleString() + " in archive"}
            {stats.verified && " · Verified"}
            {stats.mismatch && <span className="text-destructive">· History mismatch</span>}
          </p>
        )}
        {chat.description && (
          <details>
            <summary className="cursor-pointer">About</summary>
            <p className="mt-1 whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">
              {chat.description}
            </p>
          </details>
        )}
        {archive && (
          <a
            className="inline-flex items-center gap-1 text-primary hover:underline"
            href={archive}
            target="_blank"
            rel="noreferrer"
          >
            Open in archive <ExternalLink className="size-3.5" />
          </a>
        )}
        <AIControl chat={chat} />
        <div className="flex flex-wrap gap-1.5">
          {kinds.map(([kind, label]) => (
            <button
              type="button"
              key={kind}
              aria-pressed={filter.kind === kind}
              onClick={() => apply(filter.kind === kind ? {} : { kind })}
              className={cn(
                "rounded-md border px-2.5 py-1.5 text-xs hover:bg-accent",
                filter.kind === kind && "border-primary bg-accent font-semibold",
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <h3 className="px-3 pt-3 font-medium">
        Participants {chat.participants != null && "· " + chat.participants.toLocaleString()}
      </h3>
      <p className="px-3 text-xs text-muted-foreground">Authors in the archive</p>
      <div className="flex min-h-44 flex-1 flex-col">
        <PagedList<TelegramAuthor>
          label="Participants"
          empty="No saved participants"
          requestKey={["authors", chat.id]}
          request={(cursor, signal) =>
            telegram("authors", { source: chat.source, chatId: chat.id, cursor }, signal)}
          getId={(a) => a.id}
          render={(a) => (
            <div className="flex size-full items-center gap-1 px-3">
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 rounded-lg py-2 text-left hover:bg-accent"
                aria-pressed={a.id === filter.author}
                onClick={() => apply(filter.author === a.id ? {} : { author: a.id })}
              >
                <ChatAvatar name={a.name} path={a.avatar} />
                <span className="min-w-0">
                  <span className="block truncate font-medium">{a.name}</span>
                  <span className="block truncate text-xs text-muted-foreground select-text">ID {a.id}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {[
                      a.username && "@" + a.username,
                      a.count != null && a.count.toLocaleString() + " messages",
                    ].filter(Boolean).join(" · ")}
                  </span>
                </span>
              </button>
              {a.personId && (
                <Link
                  to={"/objects/" + a.personId + "?source=" + chat.source}
                  className="text-xs text-primary hover:underline"
                >
                  Profile
                </Link>
              )}
            </div>
          )}
        />
      </div>
    </div>
  );
}
