import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Clock, ExternalLink, Forward, History, Pin, Reply } from "lucide-react";
import type { TelegramMessage, TelegramSource } from "@myceliasdk/telegramArchive.ts";
import { RequestError } from "@/components/RequestError";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { formatTime } from "@/lib/formatTime";
import { telegram } from "@/lib/telegramArchive";
import { cn } from "@/lib/utils";
import { useTelegramKey } from "@/hooks/useTelegramArchive";
import { Attachments } from "./Attachment";
import { MessageText, webLink } from "./MessageText";
import { VersionDiff } from "./VersionDiff";

function HistoryDialog({ item }: { item: TelegramMessage }) {
  const [open, setOpen] = useState(false);
  const key = useTelegramKey();
  const { data, error, refetch } = useQuery({
    queryKey: [...key, "versions", item.chatId, item.id],
    queryFn: ({ signal }) => telegram("versions", { chatId: item.chatId, messageId: item.id }, signal),
    enabled: open,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const versions = [...(data?.versions ?? [])].sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        aria-label={item.deleted ? "Reveal deleted message" : undefined}
        className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
      >
        <History className="size-3.5" />
        {item.deleted
          ? (
            <span>
              Reveal deleted<span className="max-sm:sr-only">&nbsp;message</span>
            </span>
          )
          : "Edited" +
            (item.versions ? " · " + item.versions + (item.versions === 1 ? " version" : " versions") : "")}
      </DialogTrigger>
      <DialogContent className="sm:max-w-xl" aria-describedby={undefined}>
        <DialogTitle>{item.deleted ? "Deleted message" : "Edit history"}</DialogTitle>
        {error && (
          <RequestError
            title="History unavailable"
            message={error.message}
            onRetry={() => void refetch()}
          />
        )}
        {!data && !error && <p role="status">Loading history…</p>}
        {data && (
          <div className="min-w-0 space-y-3 [overflow-wrap:anywhere]">
            <div className="space-y-2 rounded-lg bg-muted p-3">
              <p className="text-xs font-medium text-muted-foreground">
                {item.deleted ? "Last saved version" : "Current version"}
              </p>
              <MessageText {...data.message} />
              <Attachments media={data.message.media} />
              {!data.message.media?.length && !data.message.text && <p>No saved content</p>}
            </div>
            {!versions.length && (
              <p className="text-sm text-muted-foreground">No earlier versions available.</p>
            )}
            {(data.message.versions ?? 0) > versions.length && (
              <p className="text-sm text-muted-foreground">
                {versions.length} of {data.message.versions} earlier versions available.
              </p>
            )}
            {versions.map((version, i) => {
              const after = versions[i + 1] ?? data.message;
              return (
                <section key={i} className="space-y-1 border-t pt-3">
                  <h3 className="text-xs font-medium">
                    {version.date ? formatTime(version.date) : "Version " + (i + 1)}
                  </h3>
                  <VersionDiff before={version.text ?? ""} after={after.text ?? ""} />
                  <Attachments media={version.media} />
                </section>
              );
            })}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export type OpenContext = (id?: string) => void;
export function ArchiveMessage({
  item,
  source,
  focused,
  filtered,
  open,
  replies,
  topic,
  selectTopic,
}: {
  item: TelegramMessage;
  source: TelegramSource;
  focused: boolean;
  filtered: boolean;
  open: OpenContext;
  replies: (id: string) => void;
  topic?: string;
  selectTopic: (id: number) => void;
}) {
  const { sender, date, outgoing, deleted } = item;
  const name = outgoing ? "You" : sender.name;
  const time = new Date(date);
  const archive = webLink(item.url);
  const href = "/timeline?track=telegram&source=" + source + "&start=" + (+time - 600_000) + "&end=" +
    (+time + 600_000);
  return (
    <article
      data-message-id={item.id}
      tabIndex={-1}
      aria-current={focused ? "location" : undefined}
      className={cn(
        "my-1.5 w-fit min-w-0 max-w-[92%] space-y-1.5 rounded-2xl border px-3 py-2 text-sm shadow-sm outline-offset-2 [overflow-wrap:anywhere] sm:max-w-[84%]",
        outgoing
          ? "ml-auto rounded-br-sm border-sky-500/20 bg-sky-100 dark:bg-sky-950"
          : "mr-auto rounded-bl-sm bg-card",
        focused && "ring-2 ring-primary ring-offset-2",
      )}
    >
      <header className="flex flex-wrap items-center gap-x-2 text-xs">
        {sender.personId
          ? (
            <Link
              className="font-semibold text-primary hover:underline"
              to={"/objects/" + sender.personId + "?source=" + source}
            >
              {name}
            </Link>
          )
          : <span className="font-semibold text-primary">{name}</span>}
        {topic && item.topicId && (
          <button
            type="button"
            className="text-muted-foreground hover:underline"
            onClick={() => selectTopic(item.topicId!)}
          >
            #{topic}
          </button>
        )}
        {item.pinned && <Pin className="size-3 text-muted-foreground" aria-label="Pinned" />}
      </header>
      {!deleted && (
        <>
          {item.forwarded && (
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <Forward className="size-3 shrink-0" />Forwarded from {item.forwarded}
            </div>
          )}
          {item.replyTo && (
            <button
              type="button"
              className="block w-full max-w-full rounded border-l-2 border-primary bg-foreground/5 p-2 text-left text-xs hover:bg-foreground/10"
              onClick={() => open(item.replyTo)}
            >
              <span className="flex items-center gap-1 font-medium">
                <Reply className="size-3" />
                {item.replyAuthor || "Original message"}
              </span>
              {item.replyText && <span dir="auto" className="line-clamp-2">{item.replyText}</span>}
            </button>
          )}
          <Attachments media={item.media} />
          <MessageText text={item.text} entities={item.entities} />
          {!item.media?.length && !item.text && (
            <p className="italic text-muted-foreground">No saved content</p>
          )}
          {Boolean(item.reactions?.length) && (
            <div className="flex flex-wrap gap-1">
              {item.reactions?.map((r, i) => (
                <span className="rounded-full border bg-background/70 px-1.5 py-0.5 text-xs" key={i}>
                  {r.emoji} {r.count}
                </span>
              ))}
            </div>
          )}
        </>
      )}
      <footer className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        {(deleted || item.edited || item.versions) ? <HistoryDialog item={item} /> : null}
        {Boolean(item.replyCount || item.threadCount) && (
          <button
            type="button"
            className="font-medium text-primary hover:underline"
            onClick={() => replies(item.id)}
            title="Direct replies / all replies"
          >
            Replies ({item.replyCount ?? "–"}/{item.threadCount ?? item.replyCount})
          </button>
        )}
        {filtered && (
          <button
            type="button"
            className="font-medium text-primary hover:underline"
            onClick={() => open(item.id)}
          >
            Context
          </button>
        )}
        <time dateTime={date} title={formatTime(date)} className="ml-auto">
          {time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
        </time>
        <Link
          to={href}
          aria-label="View on timeline"
          title="View on timeline"
          className="p-0.5 hover:text-primary"
        >
          <Clock className="size-3.5" />
        </Link>
        {archive && (
          <a
            href={archive}
            aria-label="Open message in archive"
            title="Open message in archive"
            target="_blank"
            rel="noreferrer"
            className="p-0.5 hover:text-primary"
          >
            <ExternalLink className="size-3.5" />
          </a>
        )}
      </footer>
    </article>
  );
}
