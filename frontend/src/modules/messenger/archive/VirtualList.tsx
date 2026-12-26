import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

const ROW_HEIGHT = 72;
const OVERSCAN = 5;

/** Fixed-height rows keep long catalogues cheap, including authenticated avatars. */
export function VirtualList<T>({
  items,
  label,
  getId,
  render,
  loading,
  loadMore,
}: {
  items: T[];
  label: string;
  getId: (item: T) => string;
  render: (item: T) => ReactNode;
  loading: boolean;
  loadMore?: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(600);
  const [top, setTop] = useState(0);
  const first = Math.max(0, Math.floor(top / ROW_HEIGHT) - OVERSCAN);
  const end = Math.ceil((top + height) / ROW_HEIGHT) + OVERSCAN;

  useLayoutEffect(() => {
    const element = container.current!;
    const measure = () => setHeight(element.clientHeight || 600);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
      role="region"
      aria-label={label}
      ref={container}
      onScroll={({ currentTarget: el }) => {
        setTop(el.scrollTop);
        if (!loading && el.scrollTop + el.clientHeight >= el.scrollHeight - ROW_HEIGHT * 3) {
          loadMore?.();
        }
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        const row = (event.target as Element).closest<HTMLElement>("[data-row]");
        if (!row) return;
        const index = Number(row.dataset.row) + (event.key === "ArrowDown" ? 1 : -1);
        const target = event.currentTarget.querySelector<HTMLElement>(
          `[data-row="${index}"] :is(a,button)`,
        );
        if (target) {
          event.preventDefault();
          target.focus();
          target.scrollIntoView({ block: "nearest" });
        }
      }}
    >
      <ul className="relative" style={{ height: items.length * ROW_HEIGHT }}>
        {items.slice(first, end).map((item, offset) => (
          <li
            key={getId(item)}
            data-row={first + offset}
            aria-posinset={first + offset + 1}
            aria-setsize={loadMore ? -1 : items.length}
            className="absolute inset-x-0"
            style={{ height: ROW_HEIGHT, top: (first + offset) * ROW_HEIGHT }}
          >
            {render(item)}
          </li>
        ))}
      </ul>
      {loadMore && (
        <Button variant="ghost" className="w-full" onClick={loadMore} disabled={loading}>
          {loading ? "Loading…" : "Load more"}
        </Button>
      )}
    </div>
  );
}
