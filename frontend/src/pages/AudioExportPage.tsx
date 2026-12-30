import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ObjectId } from "bson";
import { Download, Loader2, RefreshCw, Wand2 } from "lucide-react";
import { api } from "@/lib/api";
import { SmartBackButton } from "@/components/SmartBackButton";
import { DateRangePicker } from "@/components/DateRangePicker";
import { ModelSelector } from "@/components/ModelSelector";
import { MeetingBoundaryAudio } from "@/components/MeetingBoundaryAudio";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useSettingsStore } from "@/stores/settingsStore";
import { resolveDefaultTimeZone } from "@/lib/timeZones";
import {
  replaceZonedTime,
  zonedDateKey,
  zonedTimeInputValue,
} from "@/lib/datePicker";
import {
  clipConversations,
  type Conversation,
  conversationRanges,
  generateRecap,
  savedRecaps,
} from "@/lib/meetingExport";
import {
  durationMs,
  maxMeetingMs,
  type MeetingPreview,
  type MeetingRange,
} from "@myceliasdk/meeting.ts";

const endpoint = "/api/audio/meeting";
const day = 86400000;
function duration(ms: number) {
  return new Date(Math.round(ms / 1000) * 1000).toISOString().slice(11, 19);
}

function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// Keep the standalone WAV route available even when transcript preview fails.
function WavDownload({range, source, busy, setBusy}: {
  range: MeetingRange; source: string; busy: string; setBusy: (value:string) => void;
}) {
  const [error,setError] = useState("");
  async function request() {
    setError("");
    setBusy("wav");
    try {
      const query = new URLSearchParams({
        start: new Date(range.start).toISOString(),
        end: new Date(range.end).toISOString(),
      });
      if (source) query.set("original_id", source);
      download(await api.getBlob(`/api/audio/wav?${query}`), `audio_${range.start}_${range.end}.wav`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "WAV export failed");
    } finally {
      setBusy("");
    }
  }
  return <div className="space-y-1 border-t pt-3">
    <Button variant="outline" size="sm" disabled={!!busy || range.end <= range.start}
      onClick={() => void request()}>{busy === "wav" ? "Preparing…" : "Download WAV"}</Button>
    <p className="text-xs text-muted-foreground">
      Direct audio only · up to 1,000 chunks including pre-roll (10,000 seconds maximum).
      {source ? " Filtered to the chosen recording." : " Includes all overlapping recordings."}
    </p>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </div>;
}

function Preview(
  { ranges, items, selection, zone, source, setSource, busy, setBusy, refresh }: {
    ranges: MeetingRange[];
    items: Conversation[];
    selection: string[] | null;
    zone: string;
    source: string;
    setSource: (value: string) => void;
    busy: string;
    setBusy: (value: string) => void;
    refresh: () => void;
  },
) {
  const [includeConfirmedNames, setIncludeConfirmedNames] = useState(false);
  const body = { ranges, includeConfirmedNames, ...(source ? { originalId: source } : {}) };
  const preview = useQuery({
    queryKey: ["meeting-preview", body],
    queryFn: async ({ signal }) =>
      (await api.fetch(endpoint, {
        method: "POST",
        body: JSON.stringify({ ...body, action: "preview" }),
        signal,
      })).json() as Promise<MeetingPreview>,
    retry: false,
    refetchOnWindowFocus: false,
    gcTime: 0,
  });
  const data = preview.data;
  const [error, setError] = useState("");
  const [draft, setDraft] = useState<{ text: string; revision: string }>();
  const [model, setModel] = useState("medium");
  const [provider, setProvider] = useState<string>();
  const [title, setTitle] = useState("");
  const [saved, setSaved] = useState("");
  const [compact, setCompact] = useState(false);
  const start = new Date(ranges[0].start);
  const stamp = zonedDateKey(start, zone) + "_" +
    zonedTimeInputValue(start, zone, "second").replaceAll(":", "-");
  const outdated = !!draft?.text && draft.revision !== data?.revision;
  const recap = draft?.text ?? (source || data?.gaps.length ? "" : savedRecaps(items, ranges));
  const missing = durationMs(data?.gaps ?? []);
  const available = durationMs(ranges) - missing;
  async function perform(
    action: "audio" | "zip" | "generate" | "save",
  ) {
    if (!data || busy || (outdated && (action === "zip" || action === "save"))) return;
    setBusy(action);
    setError("");
    try {
      if (action === "generate") {
        // Adding names to a local download should not send profile names
        // to the recap provider or leave them in a later anonymous draft.
        const input = includeConfirmedNames ? data.anonymousTranscript : data.transcript;
        if (!input) throw new Error("Refresh to review the anonymous transcript first.");
        setDraft({ text: await generateRecap(input, model, provider), revision: data.revision });
      } else if (action === "save") {
        const result = await api.callResource("objects", {
          action: "create",
          ...(selection ? { meetingSourceIds: selection } : {}),
          object: {
            name: title.trim(),
            isConversation: true,
            timeRanges: ranges.map((r) => ({
              start: new Date(r.start),
              end: new Date(r.end),
            })),
            summaries: [{
              date: new Date(),
              text: recap.trim(),
              model: "meeting",
              modelName: "Meeting export",
              exportRanges: ranges,
            }],
          },
        });
        if (!result?.insertedId) {
          throw new Error("Could not save the conversation");
        }
        setSaved(String(result.insertedId));
      } else {
        const blob = await (await api.fetch(endpoint, {
            method: "POST",
            body: JSON.stringify({
              ...body,
              action,
              compact,
              revision: data.revision,
              recap: action === "zip" ? recap : undefined,
            }),
          })).blob();
        download(
          blob,
          `meeting_${stamp}.${action === "audio" ? "m4a" : action}`,
        );
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Export failed");
    } finally {
      setBusy("");
    }
  }
  const text = data?.transcript;
  return (
    <section className="min-w-0 space-y-4 rounded-xl border bg-card p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-semibold">Review export</h2>
        <Button
          size="sm"
          variant="ghost"
          disabled={!!busy || preview.isFetching}
          onClick={() => {
            refresh();
            void preview.refetch();
          }}
        >
          <RefreshCw className={preview.isFetching ? "animate-spin" : ""} />
          {" "}
          Refresh
        </Button>
      </div>
      <p className="text-sm tabular-nums">
        {duration(durationMs(ranges))} · {ranges.length === 1
          ? "One continuous range"
          : `${ranges.length} clips joined in time order`}
      </p>
      {preview.isPending && <p role="status">Checking recordings…</p>}
      {preview.error && (
        <p role="alert" className="text-sm text-destructive">
          {preview.error.message}
          {includeConfirmedNames && <button type="button" className="ml-2 underline"
            onClick={() => setIncludeConfirmedNames(false)}>Use anonymous labels</button>}
        </p>
      )}
      {data && (
        <>
          {(data.sources.length > 1 || source) && (
            <label className="block text-sm">
              Recording
              <select
                value={source}
                disabled={!!busy}
                onChange={(e) => setSource(e.target.value)}
                className="mt-1 w-full rounded-md border bg-background p-2"
              >
                <option value="">All recordings</option>
                {data.sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} · {s.id.slice(-6)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {data.conflict
            ? (
              <p role="alert">
                Recordings overlap. Choose one recording above.
              </p>
            )
            : !available
            ? (
              <p role="status">
                No imported audio here. Check{" "}
                <Link className="underline" to="/audio/pipeline">Pipeline</Link>
                {" "}
                or change the range.
              </p>
            )
            : (
              <>
                {data.sources.length === 1 && (
                  <p className="truncate text-sm text-muted-foreground">
                    {data.sources[0].name}
                  </p>
                )}
                {missing > 0 && (
                  <details className="text-sm text-amber-700 dark:text-amber-300">
                    <summary className="cursor-pointer">
                      {duration(missing)} missing audio · filled with silence
                    </summary>
                    {data.gaps.map((r) => (
                      <p key={r.start}>
                        {zonedTimeInputValue(new Date(r.start), zone, "second")}
                        {" "}
                        – {zonedTimeInputValue(new Date(r.end), zone, "second")}
                      </p>
                    ))}
                  </details>
                )}
                <MeetingBoundaryAudio ranges={ranges} source={source} />
                {text && data.speakers && (
                  <div className="space-y-1 text-sm">
                    {data.speakers.count ? (
                      <>
                        <p>
                          {data.speakers.count} speaker labels · {data.speakers.uncertain} uncertain · {data.speakers.unassigned} unassigned lines
                        </p>
                        <label className="flex items-center gap-2">
                          <input type="checkbox" checked={includeConfirmedNames} disabled={!!busy}
                            onChange={e => setIncludeConfirmedNames(e.target.checked)} />
                          Include manually confirmed names
                        </label>
                        <p className="text-xs text-muted-foreground">
                          Numbers depend on the selected range, recording and run. Check the text and recap for personal details before sharing.
                        </p>
                      </>
                    ) : (
                      <p>No speaker labels yet. Check <Link className="underline" to="/jobs?type=diarization">diarization</Link> and refresh.</p>
                    )}
                  </div>
                )}
                {text
                  ? (
                    <details className="rounded-lg border p-3 text-sm">
                      <summary className="cursor-pointer font-medium">
                        Transcript · {text.trim().split("\n").length} lines
                      </summary>
                      <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap font-sans leading-6">{text}</pre>
                    </details>
                  )
                  : (
                    <p className="text-sm">
                      No timed transcript in this selection. Check{" "}
                      <Link className="underline" to="/audio/pipeline">
                        transcription progress
                      </Link>{" "}
                      or download audio.
                    </p>
                  )}
                {data.omitted > 0 && (
                  <p className="text-sm text-muted-foreground">
                    Skipped {data.omitted}{" "}
                    sentence(s) at the edges without usable word timings.
                  </p>
                )}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="recap" className="text-sm font-medium">
                      Recap
                    </label>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!!busy || !text}
                      onClick={() => void perform("generate")}
                    >
                      <Wand2 />
                      {busy === "generate"
                        ? "Generating…"
                        : recap
                        ? "Regenerate"
                        : "Generate"}
                    </Button>
                  </div>
                  <Textarea
                    id="recap"
                    rows={6}
                    maxLength={200000}
                    placeholder="Add a recap or generate one from the selected transcript."
                    value={recap}
                    disabled={!!busy}
                    onChange={(e) => setDraft({text:e.target.value, revision: outdated ? draft!.revision : data.revision})}
                  />
                  {outdated && (
                    <div role="alert" className="space-y-2 text-sm">
                      <p>The preview changed. Review your recap before sharing it.</p>
                      <Button variant="outline" size="sm" disabled={!!busy || preview.isFetching}
                        onClick={() => setDraft({text: recap, revision: data.revision})}>Keep reviewed recap</Button>
                      <Button variant="ghost" size="sm" disabled={!!busy}
                        onClick={() => setDraft({text:"",revision:data.revision})}>Discard recap</Button>
                    </div>
                  )}
                  {draft === undefined && recap && (
                    <p className="text-xs text-muted-foreground">
                      From saved summaries of complete conversations.
                    </p>
                  )}
                  {text && (
                    <div className="space-y-1">
                      <ModelSelector
                        value={model}
                        onChange={setModel}
                        providerValue={provider}
                        onSelectWithProvider={(_, id) => setProvider(id)}
                        disabled={!!busy}
                      />
                      <p className="text-xs text-muted-foreground">
                        Generate replaces the draft and sends the selected text
                        to {provider
                          ? "the chosen provider"
                          : "configured providers, possibly including cloud services"}.
                        Charges may apply.
                      </p>
                    </div>
                  )}
                </div>
                <div className="space-y-2 border-t pt-4">
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={compact}
                      onChange={(event) => setCompact(event.target.checked)}
                      disabled={!!busy}
                    />
                    Smaller M4A for sharing
                    <span className="ml-auto text-xs text-muted-foreground">
                      ≈{" "}
                      {Math.ceil(durationMs(ranges) * (compact ? 3 : 6) / 1e6)}
                      {" "}
                      MB
                    </span>
                  </label>
                  <Button
                    className="w-full"
                    disabled={!!busy || preview.isFetching || outdated}
                    onClick={() => void perform("zip")}
                  >
                    {busy === "zip"
                      ? <Loader2 className="animate-spin" />
                      : <Download />}{" "}
                    {busy === "zip" ? "Preparing ZIP…" : "Download ZIP"}
                  </Button>
                  <p className="text-center text-xs text-muted-foreground">
                    M4A audio{text ? " · transcript TXT · subtitles SRT" : ""}
                    {recap.trim() ? " · recap TXT" : " · no recap"}
                  </p>
                  {text && (
                    <p className="text-center text-xs text-muted-foreground">
                      Unzip and open index.html to search and play by timestamp.
                    </p>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!!busy}
                      onClick={() => void perform("audio")}
                    >
                      {busy === "audio" ? "Preparing…" : "M4A only"}
                    </Button>
                    {text && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          download(
                            new Blob([text], {
                              type: "text/plain;charset=utf-8",
                            }),
                            `transcript_${stamp}.txt`,
                          )}
                      >
                        Transcript only
                      </Button>
                    )}
                  </div>
                </div>
                {!source && (
                  <details className="space-y-2 border-t pt-3 text-sm">
                    <summary className="cursor-pointer font-medium">
                      Save as one conversation
                    </summary>
                    <p className="text-muted-foreground">
                      Creates a new card with these ranges and recap. Originals
                      stay unchanged.
                    </p>
                    {saved
                      ? (
                        <Link className="underline" to={`/objects/${saved}`}>
                          Open saved conversation
                        </Link>
                      )
                      : (
                        <>
                          <Input
                            value={title}
                            aria-label="Conversation title"
                            placeholder="Conversation title"
                            onChange={(e) => setTitle(e.target.value)}
                          />
                          {!recap.trim() && (
                            <p>Add a recap above before saving.</p>
                          )}
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={!title.trim() || !recap.trim() || !!busy || outdated || preview.isFetching}
                            onClick={() => void perform("save")}
                          >
                            Save conversation
                          </Button>
                        </>
                      )}
                  </details>
                )}
              </>
            )}
        </>
      )}
      {error && (
        <p className="break-words text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

export default function AudioExportPage() {
  const [params] = useSearchParams();
  const zone = resolveDefaultTimeZone(
    useSettingsStore((s) => s.defaultTimeZone),
  );
  const [range, setRange] = useState<MeetingRange>(() => {
    const start = Number(params.get("start")), end = Number(params.get("end"));
    const now = Date.now();
    return params.has("start") && Number.isFinite(+new Date(start)) &&
        Number.isFinite(+new Date(end)) && end > start
      ? { start, end }
      : { start: now - 3600000, end: now };
  });
  const [selection, setSelection] = useState<string[] | null>(() =>
    params.has("ids") ? params.get("ids")!.split(",") : null
  );
  const [source, setSource] = useState(params.get("original_id") ?? "");
  const [busy, setBusy] = useState("");
  const [search, setSearch] = useState("");
  const [manual, setManual] = useState("");
  const start = new Date(range.start), end = new Date(range.end);
  function changeRange(start: Date, end: Date) {
    setRange({ start: +start, end: +end });
    if (selection) {
      // Refining the edges must never silently switch to all audio.
      setSelection(
        selected.filter((item) =>
          clipConversations([item], { start: +start, end: +end }).length
        ).map((item) => String(item._id)),
      );
    }
    setSearch("");
  }
  const catalog = useQuery({
    queryKey: ["export-conversations", range],
    queryFn: async () => {
      const list = await api.callResource("mongo", {
        action: "find",
        collection: "objects",
        query: {
          isConversation: true,
          timeRanges: {
            $elemMatch: {
              start: { $gte: new Date(+start - day), $lt: end },
              end: { $gt: start },
            },
          },
        },
        options: {
          projection: {
            name: 1,
            timeRanges: 1,
            summary: 1,
            "summaries.text": 1,
            "summaries.model": 1,
            "summaries.starred": 1,
            "summaries.exportRanges": 1,
            "summaries.sourceRefs.coverageStart": 1,
            "summaries.sourceRefs.coverageEnd": 1,
          },
          limit: 501,
          maxTimeMS: 8000,
        },
      }) as Conversation[];
      if (list.length > 500) {
        throw new Error("More than 500 conversations. Narrow the date range.");
      }
      return list.filter((i) => clipConversations([i], range).length).sort((
        a,
        b,
      ) => conversationRanges(a)[0].start - conversationRanges(b)[0].start);
    },
    retry: false,
    refetchOnWindowFocus: false,
  });
  const items = catalog.data ?? [];
  const selected = selection === null
    ? items
    : items.filter((i) => selection.includes(String(i._id)));
  const valid = selection === null || selected.length === selection.length;
  const ranges = selection === null
    ? [range]
    : valid
    ? clipConversations(selected, range)
    : [];
  const filtered = items.filter((i) =>
    i.name?.toLowerCase().includes(search.trim().toLowerCase()) ||
    !search.trim()
  );
  const originalId = manual.trim() || source;
  const now = new Date();
  return (
    <div className="mx-auto max-w-5xl space-y-4">
      <div className="flex items-center gap-3">
        <SmartBackButton defaultPath="/audio" />
        <h1 className="text-2xl font-semibold tracking-tight">
          Export meeting
        </h1>
      </div>
      <div className="grid min-w-0 items-start gap-4 lg:grid-cols-2">
        <fieldset
          disabled={!!busy}
          className="min-w-0 space-y-4 rounded-xl border bg-card p-4"
        >
          <DateRangePicker
            label="Audio range"
            value={{ start, end }}
            onChange={(v) => {
              if (v.end) changeRange(v.start, v.end);
            }}
            precision="second"
            showAudioTimeline
          />
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => changeRange(new Date(+now - 2 * 3600000), now)}
            >
              Last 2 hours
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                changeRange(
                  replaceZonedTime(now, "18:00:00", zone, "second")!,
                  replaceZonedTime(now, "20:00:00", zone, "second")!,
                )}
            >
              Today 18:00–20:00
            </Button>
            <Link
              className="self-center text-xs text-primary underline"
              to={`/timeline?start=${+start}&end=${+end}`}
            >
              Timeline
            </Link>
          </div>
          <div className="flex gap-1 rounded-lg bg-muted p-1">
            <Button
              className="flex-1"
              size="sm"
              variant={selection === null ? "secondary" : "ghost"}
              aria-pressed={selection === null}
              onClick={() => setSelection(null)}
            >
              Full range
            </Button>
            <Button
              className="flex-1"
              size="sm"
              variant={selection !== null ? "secondary" : "ghost"}
              aria-pressed={selection !== null}
              onClick={() => setSelection(selection ?? [])}
            >
              Selected only {selection?.length || ""}
            </Button>
          </div>
          {catalog.isPending && <p>Finding conversations…</p>}
          {catalog.error && (
            <p role="alert" className="text-sm text-destructive">
              {catalog.error.message}
            </p>
          )}
          {catalog.data && !items.length && (
            <p className="text-sm text-muted-foreground">
              No conversations found. You can still export the full range if
              audio is available.
            </p>
          )}
          {!!items.length && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-medium">Conversations · {items.length}</h2>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    setSelection(filtered.map((i) => String(i._id)))}
                >
                  Select visible
                </Button>
              </div>
              <Input
                aria-label="Find a conversation"
                placeholder="Filter by title"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                {selection === null
                  ? "Check a conversation to export just its audio."
                  : "Only checked clips are joined. Clips are trimmed to the chosen range."}
              </p>
              <div className="max-h-96 divide-y overflow-y-auto">
                {filtered.map((item) => {
                  const id = String(item._id);
                  const clips = clipConversations([item], range);
                  return (
                    <label
                      key={id}
                      className="flex cursor-pointer items-start gap-3 py-2 text-sm"
                    >
                      <input
                        type="checkbox"
                        className="mt-1 size-4 shrink-0 accent-primary"
                        checked={selection?.includes(id) ?? false}
                        onChange={(e) =>
                          setSelection(
                            e.target.checked
                              ? [...(selection ?? []), id]
                              : selection!.filter((x) => x !== id),
                          )}
                      />
                      <span className="break-words">
                        {item.name || "Untitled"}
                        <span className="block text-xs tabular-nums text-muted-foreground">
                          {clips.map((c) =>
                            [c.start, c.end].map((t) =>
                              zonedTimeInputValue(new Date(t), zone, "second")
                            ).join(" – ")
                          ).join(", ")}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer">
              Filter by original audio ID
            </summary>
            <Input
              className="mt-2"
              placeholder="Original audio ID"
              aria-label="Original audio ID"
              value={manual}
              onChange={(e) => {
                setSource("");
                setManual(e.target.value);
              }}
            />
          </details>
          {ranges.length === 1 && (!originalId || ObjectId.isValid(originalId)) && (
            <WavDownload key={JSON.stringify([ranges, originalId])} range={ranges[0]}
              source={originalId} busy={busy} setBusy={setBusy} />
          )}
        </fieldset>
        {originalId && !ObjectId.isValid(originalId)
          ? <p>Enter a valid original audio ID.</p>
          : !valid
          ? (
            <p>
              {catalog.isPending
                ? "Loading selection…"
                : "Some selected conversations are unavailable. Review the selection."}
            </p>
          )
          : !ranges.length
          ? <p>Select a conversation or use Full range.</p>
          : durationMs(ranges) > maxMeetingMs || ranges.length > 200
          ? <p>Select up to six hours and 200 clips for one export.</p>
          : (
            <Preview
              key={JSON.stringify([ranges, selection, originalId])}
              ranges={ranges}
              items={selected}
              selection={selection}
              busy={busy}
              setBusy={setBusy}
              refresh={() => void catalog.refetch()}
              zone={zone}
              source={originalId}
              setSource={(id) => {
                setManual("");
                setSource(id);
              }}
            />
          )}
      </div>
    </div>
  );
}
