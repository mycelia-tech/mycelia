import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { AuthenticatedMediaImage } from "@/components/media/AuthenticatedMediaImage";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { callResource } from "@/lib/api";
import { normalizeObjectId } from "@/lib/diarization";

type Hit = { title: string; url: string; body?: string; thumbnail?: string };
type Photo = {
  assetId: unknown;
  fileName: string;
  shortCaption?: string;
  snippet?: string;
  label?: string;
  thumbnailUrl?: string;
};
type RecordHit = {
  _id: unknown;
  name?: string;
  details?: string;
  isPerson?: boolean;
  start?: Date;
  end?: Date;
  text?: string;
  segments?: { text: string }[];
  summaries?: { text: string }[];
};
const sections = {
  objects: "People & notes",
  transcriptions: "Recordings",
  media: "Photos & documents",
};
type Section = keyof typeof sections;

function excerpt(value: string, q: string) {
  const start = Math.max(
    0,
    value.toLocaleLowerCase().indexOf(q.toLocaleLowerCase()) - 48,
  );
  return (start ? "…" : "") + value.slice(start, start + 180);
}

async function localHits(
  section: Section,
  q: string,
  signal: AbortSignal,
  legacy = false,
): Promise<Hit[]> {
  if (section === "media") {
    const data = await callResource("media", {
      action: "search-local",
      query: q,
      limit: 8,
    }, { signal }) as { results: Photo[] };
    return data.results.map((row) => ({
      title: row.fileName,
      body: row.shortCaption ?? row.snippet ?? row.label,
      url: "/media?assetId=" + normalizeObjectId(row.assetId),
      thumbnail: row.thumbnailUrl,
    }));
  }
  const objects = section === "objects";
  const score = { $meta: "textScore" };
  // Mongo permits one text index. Search legacy flat text separately so
  // existing segment indexes stay online during installation.
  const rows = await (legacy
    ? callResource("mongo", {
      action: "find",
      collection: "transcriptions",
      query: {
        text: {
          $type: "string",
          $regex: q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
          $options: "i",
        },
        segments: { $in: [null, []] },
        "segments.0": { $exists: false },
        deleted: { $ne: true },
      },
      options: {
        projection: { start: 1, end: 1, text: 1 },
        hint: "flat_transcripts_by_date",
        sort: { start: -1, _id: -1 },
        limit: 8,
        maxTimeMS: 6000,
      },
    }, { signal })
    : callResource("mongo", {
      action: "find",
      collection: section,
      query: { $text: { $search: q }, deleted: { $ne: true } },
      options: {
        // Computing textScore forces Mongo to read every matching transcript
        // before the limit. Stream indexed matches for large recordings.
        ...(objects ? { sort: { score } } : {}),
        limit: 8,
        maxTimeMS: 6000,
        projection: objects
          ? { score, name: 1, isPerson: 1, details: 1, "summaries.text": 1 }
          : { start: 1, end: 1, text: 1, "segments.text": 1 },
      },
    }, { signal })) as RecordHit[];
  return rows.map((row) =>
    objects
      ? {
        title: (row.isPerson ? "Person · " : "") + (row.name || "Untitled"),
        url: "/objects/" + normalizeObjectId(row._id),
        body: excerpt(
          [row.details, ...(row.summaries ?? []).map((s) => s.text)].filter(
            Boolean,
          ).join(" "),
          q,
        ),
      }
      : {
        title: new Date(row.start!).toLocaleString(),
        url: "/timeline?" +
          new URLSearchParams({
            start: String(+new Date(row.start!)),
            end: String(+new Date(row.end!)),
          }),
        body: excerpt(
          row.text?.trim() || (row.segments ?? []).map((s) => s.text).join(" "),
          q,
        ),
      }
  );
}

function Results({ section, q }: { section: Section; q: string }) {
  const hits = useQuery({
    queryKey: ["local-archive-search", section, q],
    queryFn: ({ signal }) => localHits(section, q, signal),
    retry: false,
    gcTime: 0,
  });
  const legacy = useQuery({
    queryKey: ["local-archive-search", section, q, "flat"],
    enabled: section === "transcriptions" && hits.isSuccess &&
      hits.data.length < 8,
    queryFn: ({ signal }) => localHits(section, q, signal, true),
    retry: false,
    gcTime: 0,
  });
  const rows = [...(hits.data ?? []), ...(legacy.data ?? [])].slice(0, 8);
  return (
    <section className="min-w-0 self-start rounded-xl border bg-card p-4">
      <h2 className="mb-2 font-semibold">{sections[section]}</h2>
      {hits.isLoading || legacy.isLoading ? <p>Searching…</p> : null}
      {hits.isError && (
        <Button
          variant="outline"
          onClick={() => void hits.refetch()}
        >
          Search unavailable · Retry
        </Button>
      )}
      {legacy.isError && (
        <Button
          variant="outline"
          onClick={() => void legacy.refetch()}
        >
          Older transcripts unavailable · Retry
        </Button>
      )}
      {!rows.length && hits.isSuccess && !legacy.isLoading && !legacy.isError &&
        <p className="text-sm text-muted-foreground">No text matches</p>}
      {rows.length > 0 && (
        <div className="divide-y">
          {rows.map((hit, i) => (
            <Link
              key={hit.url + i}
              to={hit.url}
              className="flex gap-3 py-3 text-sm hover:text-primary"
            >
              {hit.thumbnail && (
                <AuthenticatedMediaImage
                  path={hit.thumbnail}
                  alt=""
                  className="size-14 shrink-0 rounded object-cover"
                />
              )}
              <div className="min-w-0 break-words">
                <div className="font-medium">{hit.title}</div>
                {hit.body && (
                  <p className="mt-1 line-clamp-3 text-xs text-muted-foreground">
                    {hit.body}
                  </p>
                )}
              </div>
            </Link>
          ))}
        </div>
      )}
    </section>
  );
}

export function LocalArchiveSearch() {
  const [params, setParams] = useSearchParams();
  const q = params.get("q")?.trim() ?? "";
  return (
    <div className="space-y-4">
      <form
        key={q}
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const query = String(new FormData(e.currentTarget).get("q") ?? "")
            .trim();
          if (query) setParams({ tab: "local", q: query });
        }}
      >
        <Input
          type="search"
          name="q"
          aria-label="Local text search"
          required
          maxLength={512}
          defaultValue={q}
          placeholder="Search saved text and photo descriptions"
        />
        <Button>Search</Button>
      </form>
      <p className="text-sm text-muted-foreground">
        Local text matches across the archive, independent of speaker. Up to 8
        per section.
      </p>
      {q && (
        <div className="grid gap-3 md:grid-cols-3">
          {(Object.keys(sections) as Section[]).map((section) => (
            <Results key={section} section={section} q={q} />
          ))}
        </div>
      )}
    </div>
  );
}
