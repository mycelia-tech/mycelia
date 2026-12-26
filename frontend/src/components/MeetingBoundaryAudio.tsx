import { useEffect, useState } from "react";
import type { MeetingRange } from "@myceliasdk/meeting.ts";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";

export function MeetingBoundaryAudio({ ranges, source }: {
  ranges: MeetingRange[];
  source: string;
}) {
  const [edge, setEdge] = useState<"start" | "end">();
  const [url, setUrl] = useState("");
  const [failed, setFailed] = useState(false);
  const range = edge === "end" ? ranges.at(-1)! : ranges[0];
  const start = edge === "end"
    ? Math.max(range.start, range.end - 15000)
    : range.start;
  const end = edge === "end"
    ? range.end
    : Math.min(range.end, range.start + 15000);
  useEffect(() => {
    if (!edge) return;
    const controller = new AbortController();
    const query = new URLSearchParams({
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
    });
    if (source) query.set("original_id", source);
    let blobUrl: string | undefined;
    setUrl("");
    setFailed(false);
    void api.fetch(`/api/audio/wav?${query}`, { signal: controller.signal })
      .then((r) => r.blob()).then((blob) => {
        if (controller.signal.aborted) return;
        blobUrl = URL.createObjectURL(blob);
        setUrl(blobUrl);
      }).catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => {
      controller.abort();
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [edge, start, end, source]);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {(["start", "end"] as const).map((side) => (
          <Button
            key={side}
            variant="outline"
            size="sm"
            aria-pressed={edge === side}
            onClick={() => setEdge(edge === side ? undefined : side)}
          >
            Preview {side}
          </Button>
        ))}
      </div>
      {edge && (failed
        ? <p className="text-sm" role="alert">Preview unavailable.</p>
        : url
        ? (
          <audio
            className="w-full"
            aria-label={`Preview ${edge} of meeting`}
            controls
            src={url}
          />
        )
        : <p className="text-sm" role="status">Loading audio…</p>)}
    </div>
  );
}
