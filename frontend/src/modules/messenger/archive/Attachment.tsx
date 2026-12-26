import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download, Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { telegramMedia } from "@/lib/telegramArchive";
import { useTelegramKey } from "@/hooks/useTelegramArchive";
import { cn } from "@/lib/utils";
import type { TelegramMedia } from "@myceliasdk/telegramArchive.ts";

function useTicket(path?: string) {
  const key = useTelegramKey();
  return useQuery({
    queryKey: [...key, "media", path],
    queryFn: () => telegramMedia(path!),
    enabled: Boolean(path),
    staleTime: 30_000,
    gcTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function ChatAvatar({ name, path }: { name: string; path?: string }) {
  const { data } = useTicket(path);
  const [failed, setFailed] = useState<string>();
  const initials = name.trim().split(/\s+/).slice(0, 2).map((part) => [...part][0]).join("");
  return (
    <span
      aria-hidden="true"
      className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-full bg-sky-500/15 text-sm font-medium uppercase text-sky-800 dark:text-sky-200"
    >
      {data && failed !== data
        ? <img src={data} alt="" className="size-full object-cover" onError={() => setFailed(data)} />
        : initials || "?"}
    </span>
  );
}

const labels: Record<TelegramMedia["kind"], string> = {
  photo: "Photo",
  sticker: "Sticker",
  video: "Video",
  video_note: "Video message",
  voice: "Voice message",
  audio: "Audio",
  animation: "Animation",
  document: "Document",
  other: "Attachment",
};

function MediaContent({ media }: { media: TelegramMedia }) {
  const { kind, name, duration, path, mime } = media;
  const label = name || labels[kind];
  const image = kind === "photo" || kind === "sticker" && !mime?.startsWith("video/");
  const audio = kind === "voice" || kind === "audio";
  const video = kind === "video" || kind === "video_note" || kind === "animation" ||
    (kind === "sticker" && mime?.startsWith("video/"));
  // Fetch expensive playback and document tickets only on request.
  const [requested, setRequested] = useState(image);
  const [failed, setFailed] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const ticket = useTicket(requested ? path : undefined);
  const url = ticket.data;
  const fail = () => setFailed(true);
  if (!path) return <p className="text-sm text-muted-foreground">{label} · Not saved in this archive</p>;
  if (!image && !audio && !video) {
    const download = async () => {
      setDownloading(true);
      setFailed(false);
      try {
        const link = document.createElement("a");
        link.href = await telegramMedia(path);
        link.download = label;
        link.click();
      } catch {
        setFailed(true);
      } finally {
        setDownloading(false);
      }
    };
    return (
      <>
        <Button variant="outline" size="sm" className="max-w-full" onClick={download} disabled={downloading}>
          <Download />
          <span className="truncate">{downloading ? "Preparing…" : label}</span>
          {media.size != null && (
            <span className="text-xs">{Math.ceil(media.size / 1024).toLocaleString()} KB</span>
          )}
        </Button>
        {failed && <p role="alert">Download unavailable. Try again.</p>}
      </>
    );
  }
  if (failed || ticket.error) {
    return (
      <div className="text-sm">
        {label} unavailable
        <Button
          size="sm"
          variant="link"
          onClick={() => {
            setFailed(false);
            void ticket.refetch();
          }}
        >
          Retry
        </Button>
        {url && <a download={label} className="underline" href={url}>Download</a>}
      </div>
    );
  }
  if (!requested) {
    return (
      <Button variant="outline" size="sm" className="max-w-full" onClick={() => setRequested(true)}>
        <Play />
        <span className="truncate">{label}</span>
        {duration
          ? <span>{Math.floor(duration / 60)}:{String(Math.floor(duration % 60)).padStart(2, "0")}</span>
          : null}
      </Button>
    );
  }
  if (!url) return <span role="status" className="text-sm">Loading {label}…</span>;
  if (image) {
    return (
      <Dialog>
        <DialogTrigger className="block max-w-full cursor-zoom-in" aria-label={"Enlarge " + label}>
          <img
            alt={label}
            loading="lazy"
            src={url}
            onError={fail}
            className={cn("max-h-72 max-w-full rounded-lg object-contain", kind === "sticker" && "size-32")}
          />
        </DialogTrigger>
        <DialogContent className="sm:max-w-[90vw]">
          <DialogTitle className="truncate pr-6">{label}</DialogTitle>
          <img alt={label} src={url} className="mx-auto max-h-[75dvh] object-contain" />
        </DialogContent>
      </Dialog>
    );
  }
  if (audio) {
    return <audio controls autoPlay aria-label={label} src={url} className="max-w-full" onError={fail} />;
  }
  return (
    <video
      controls
      autoPlay
      playsInline
      aria-label={label}
      src={url}
      onError={fail}
      className={cn(
        "max-h-80 max-w-full rounded-lg",
        kind === "video_note" && "aspect-square w-52 rounded-full object-cover",
      )}
    />
  );
}

export function Attachments({ media }: { media?: TelegramMedia[] }) {
  if (!media?.length) return null;
  return (
    <div
      className={cn(
        "grid min-w-0 gap-1.5",
        media.length > 1 && media.every((item) => item.kind === "photo") && "grid-cols-2",
      )}
    >
      {media.map((item, index) => (
        <div key={(item.path ?? "") + index} className="min-w-0">
          <MediaContent media={item} />
          {item.transcript && (
            <details className="mt-1 text-sm">
              <summary className="cursor-pointer font-medium text-primary">Transcript</summary>
              <p dir="auto" className="whitespace-pre-wrap">{item.transcript}</p>
            </details>
          )}
        </div>
      ))}
    </div>
  );
}
