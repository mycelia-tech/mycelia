import { Fragment, type ReactNode, useState } from "react";
import type { TelegramMessage } from "@myceliasdk/telegramArchive.ts";

type Entity = NonNullable<TelegramMessage["entities"]>[number];

export function webLink(value?: string) {
  if (!value || !/^https?:\/\//i.test(value)) return undefined;
  try {
    return new URL(value).href;
  } catch {
    return undefined;
  }
}

function Spoiler({ children }: { children: ReactNode }) {
  const [shown, setShown] = useState(false);
  return shown ? children : (
    <button
      type="button"
      className="rounded bg-muted-foreground px-1.5 text-xs text-background"
      onClick={() => setShown(true)}
    >
      Show spoiler
    </button>
  );
}

function decorate(entity: Entity, body: ReactNode, text: string): ReactNode {
  const type = entity.type.toLowerCase().replace(/^messageentity|_/g, "");
  switch (type) {
    case "bold":
      return <strong>{body}</strong>;
    case "italic":
      return <em>{body}</em>;
    case "strike":
    case "strikethrough":
      return <s>{body}</s>;
    case "underline":
      return <u>{body}</u>;
    case "spoiler":
      return <Spoiler>{body}</Spoiler>;
    case "code":
      return <code className="rounded bg-foreground/10 px-1">{body}</code>;
    case "pre":
      return (
        <code className="block max-w-full overflow-x-auto rounded bg-foreground/10 p-2 whitespace-pre">
          {body}
        </code>
      );
    case "blockquote":
      return <span className="block border-l-2 border-primary pl-2">{body}</span>;
    case "mention":
    case "hashtag":
      return <span className="text-primary">{body}</span>;
    case "url":
    case "link":
    case "textlink":
    case "texturl": {
      const href = webLink(entity.url ?? text.slice(entity.offset, entity.offset + entity.length));
      return href
        ? (
          <a href={href} title={href} target="_blank" rel="noreferrer" className="text-primary underline">
            {body}
          </a>
        )
        : body;
    }
    default:
      return body;
  }
}

// Telegram entity offsets and JS string indexes use the same UTF-16 code units.
export function MessageText({ text, entities }: Pick<TelegramMessage, "text" | "entities">) {
  if (!text) return null;
  const spans = entities?.length
    ? entities.filter((e) => e.offset >= 0 && e.length > 0 && e.offset + e.length <= text.length)
    : [...text.matchAll(/https?:\/\/[^\s<>"']+/gi)].map((m) => ({
      offset: m.index!,
      length: m[0].length,
      type: "url",
    }));
  const breaks = [...new Set([0, text.length, ...spans.flatMap((e) => [e.offset, e.offset + e.length])])]
    .sort((a, b) => a - b);
  return (
    <div dir="auto" className="whitespace-pre-wrap">
      {breaks.slice(1).map((end, index) => {
        const start = breaks[index];
        let body: ReactNode = text.slice(start, end);
        for (const entity of spans) {
          if (entity.offset <= start && end <= entity.offset + entity.length) {
            body = decorate(entity, body, text);
          }
        }
        return <Fragment key={start}>{body}</Fragment>;
      })}
    </div>
  );
}
