import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  connectedTelegramSources,
  selectedTelegramArchive,
  telegramSourceLabel,
  useTelegramKey,
  useTelegramStatus,
} from "@/hooks/useTelegramArchive";
import { useTimelineTimeZone } from "@/hooks/useTimelineTimeZone";
import { telegram } from "@/lib/telegramArchive";
import { useTimelineRange } from "@/stores/timelineRange";
import type { TrackConfig, TrackRenderProps } from "@/types/tracks";

export const TELEGRAM_CONFIG: TrackConfig = {
  id: "telegram",
  label: "Telegram",
  description: "Message activity from synced Telegram history",
  defaultVisible: false,
  defaultHeight: 40,
  color: "#0284c7",
};

export function TelegramTrack({ scale, transform, width, height, zoomTo }: TrackRenderProps & {
  zoomTo?: (start: Date, end: Date) => void;
}) {
  const { start, end, setRange } = useTimelineRange();
  const { resolveTimeZone } = useTimelineTimeZone();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const status = useTelegramStatus();
  const sources = connectedTelegramSources(status.data?.sources);
  const source = selectedTelegramArchive(sources, params.get("source"))?.source;
  const key = useTelegramKey();
  const from = start.toISOString();
  const to = end.toISOString();
  const buckets = Math.max(12, Math.min(120, Math.floor(width / 10)));
  const [range, setView] = useState({ start: from, end: to, buckets });
  useEffect(() => {
    const timer = setTimeout(() => setView({ start: from, end: to, buckets }), 250);
    return () => clearTimeout(timer);
  }, [from, to, buckets]);
  const activity = useQuery({
    queryKey: [...key, "timeline", source, range],
    enabled: !!source,
    queryFn: ({ signal }) => telegram("timeline", { source, ...range }, signal),
    retry: false,
    gcTime: 0,
  });
  if (status.isPending) return <p className="px-2 text-xs" role="status">Loading Telegram archives…</p>;
  if (!source) {
    return (
      <div className="flex flex-wrap gap-2 px-2 text-xs">
        <span>Telegram archive unavailable</span>
        {sources.map((item) => (
          <button
            type="button"
            key={item.source}
            className="text-primary underline"
            onClick={() => {
              const next = new URLSearchParams(params);
              next.set("source", item.source);
              setParams(next, { replace: true });
            }}
          >
            Open {telegramSourceLabel(item)}
          </button>
        ))}
        <Link to="/settings/telegram-archive" className="text-primary underline">Archive settings</Link>
      </div>
    );
  }
  const items = activity.data?.items ?? [];
  const axis = transform.rescaleX(scale);
  const step = (Date.parse(range.end) - Date.parse(range.start)) / range.buckets;
  const max = Math.max(1, ...items.map((item) => item.count));
  const total = items.reduce((sum, item) => sum + item.count, 0);
  const search = new URLSearchParams({ tab: "telegram", source, start: from, end: to });
  return (
    <div className="pb-1">
      <div className="flex flex-wrap items-center gap-2 px-2 text-xs text-muted-foreground">
        <select
          aria-label="Telegram archive"
          className="rounded border bg-card px-1 py-0.5 text-foreground"
          value={source}
          onChange={(event) => {
            const next = new URLSearchParams(params);
            next.set("track", "telegram");
            next.set("source", event.target.value);
            next.set("start", String(+start));
            next.set("end", String(+end));
            setParams(next, { replace: true });
          }}
        >
          {sources.map((item) => (
            <option key={item.source} value={item.source}>{telegramSourceLabel(item)}</option>
          ))}
        </select>
        {activity.isError
          ? (
            <button type="button" className="underline" onClick={() => void activity.refetch()}>
              Retry Telegram activity
            </button>
          )
          : activity.isPending || range.start !== from || range.end !== to
          ? <span role="status">Loading activity…</span>
          : <span>{total.toLocaleString()} messages</span>}
        <Link to={`/search?${search}`} className="text-primary hover:underline">View this period</Link>
      </div>
      {items.length > 0 && (
        <svg className="zoomable block w-full" aria-label="Telegram activity" width={width} height={height}>
          {items.map((item, index) => {
            const date = new Date(item.date);
            const x = axis(date);
            const exact = item.messageId && item.chatId;
            const right = new Date(Math.min(Date.parse(range.end), Math.ceil(+date + step)));
            const w = exact ? 6 : Math.max(2, axis(right) - x - 1);
            const h = 4 + (height - 6) * Math.sqrt(item.count / max);
            const time = date.toLocaleString(undefined, { timeZone: resolveTimeZone(date) });
            const label = exact
              ? [item.chatName, time, item.text?.slice(0, 90)].filter(Boolean).join(" · ")
              : `${time} · ${item.count.toLocaleString()} messages · Zoom in`;
            function open() {
              if (item.messageId && item.chatId) {
                navigate(`/messaging/${item.chatId}?messageId=${encodeURIComponent(item.messageId)}`);
              } else {
                (zoomTo ?? setRange)(date, right);
              }
            }
            return (
              <g
                key={index}
                role="button"
                tabIndex={0}
                aria-label={label}
                className={`focus-visible:outline-2 focus-visible:outline-ring ${
                  exact ? "cursor-pointer" : "cursor-zoom-in"
                }`}
                onClick={open}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    open();
                  }
                }}
              >
                <title>{label}</title>
                <rect x={x} y={0} width={w} height={height} fill="transparent" />
                <rect
                  x={x}
                  y={height - h}
                  width={w}
                  height={h}
                  rx={2}
                  fill={TELEGRAM_CONFIG.color}
                  className="hover:opacity-75"
                />
              </g>
            );
          })}
        </svg>
      )}
    </div>
  );
}
