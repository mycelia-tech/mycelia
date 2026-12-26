import type { TelegramMessage } from "@myceliasdk/telegramArchive.ts";
import { Link } from "react-router-dom";
import { formatTime } from "@/lib/formatTime";

function excerpt(text: string, query: string) {
  const offset = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (offset < 0) return text.slice(0, 300);
  const start = Math.max(0, offset - 70);
  const end = offset + query.length;
  return (
    <>
      {start > 0 && "…"}
      {text.slice(start, offset)}
      <mark>{text.slice(offset, end)}</mark>
      {text.slice(end, end + 170)}
    </>
  );
}

export function TelegramMatches({ items, query = "" }: {
  items: TelegramMessage[];
  query?: string;
}) {
  return (
    <ul className="divide-y text-sm">
      {items.map((m) => (
        <li key={m.chatId + ":" + m.id}>
          <Link
            className="block space-y-1 rounded-md px-2 py-3 hover:bg-muted focus-visible:ring-2"
            to={`/messaging/${m.chatId}?messageId=${encodeURIComponent(m.id)}`}
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <span className="truncate text-sm font-medium text-foreground">{m.chatName}</span>
              <span className="truncate">{m.outgoing ? "You" : m.sender.name}</span>
              {m.deleted && <span>Deleted</span>}
              {m.edited && <span>Edited</span>}
              <time className="ml-auto" dateTime={m.date}>{formatTime(m.date)}</time>
            </div>
            {!m.deleted && m.text && (
              <p dir="auto" className="line-clamp-3 break-words">{excerpt(m.text, query)}</p>
            )}
            {!m.deleted &&
              m.media?.map((media, index) => (
                <p key={index} dir="auto" className="line-clamp-3 break-words text-muted-foreground">
                  {media.kind.replace("_", " ")}
                  {media.name && " · " + media.name}
                  {media.transcript && <>· Transcript · {excerpt(media.transcript, query)}</>}
                </p>
              ))}
          </Link>
        </li>
      ))}
    </ul>
  );
}
