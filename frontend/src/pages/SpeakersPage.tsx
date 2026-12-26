import {
  ArchiveReview,
  useArchiveReview,
} from "@/modules/speakers/ArchiveReview";
import { VoicePerson } from "@/modules/speakers/VoicePerson";
import { VoiceCoverage } from "@/modules/speakers/VoiceCoverage";
import { useEffect, useState } from "react";
import { phrasePattern } from "@myceliasdk/voice-search.ts";
import { Link, useSearchParams } from "react-router-dom";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  AudioLines,
  Headphones,
  Mic,
  Search,
  UserRoundPlus,
  Users,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SampleQuality } from "@/components/voice/SampleQuality";
import { useSelectedVoiceProfile } from "@/hooks/useSelectedVoiceProfile";
import { useJobsListener } from "@/hooks/useJobsListener";
import { normalizeObjectId } from "@/lib/diarization";
import { callResource } from "@/lib/api";
import {
  type ActivityPage,
  type Clip,
  type DiscoveryPage,
  filterActivity,
  mergeParticipantPages,
  type SavedVoiceSample,
  voiceSearch,
} from "@/lib/participants";
import {
  loadVoiceIdentityStatus,
  voiceIdentityKeys,
  type VoiceProfile,
} from "@/lib/voiceIdentity";
import { withVoiceProfile } from "@/lib/voiceProfileNavigation";
import {
  DiscoveryGroup,
  Listen,
  SampleSuggestions,
  SpeakerTimelineLink,
} from "@/modules/speakers/ParticipantClips";
import { WaveformPlayer } from "@/components/audio/WaveformPlayer";

function useSamples() {
  return useQuery({
    queryKey: ["voice_samples"],
    queryFn: () =>
      callResource("fs", {
        action: "find",
        bucket: "voice_samples",
        query: {},
      }) as Promise<SavedVoiceSample[]>,
  });
}

function Discover({ profiles }: { profiles: VoiceProfile[] }) {
  const [history, setHistory] = useState<string[]>([]);
  const cursor = history.at(-1);
  const [limit, setLimit] = useState(5);
  const samples = useSamples();
  const query = useQuery({
    queryKey: ["discover-voices", cursor],
    queryFn: () =>
      callResource("speaker-segments", {
        action: "discover-voices",
        before: cursor,
      }) as Promise<DiscoveryPage>,
    staleTime: 60_000,
  });
  const groups = query.data?.groups ?? [];
  return (
    <div className="space-y-4">
      <h2 className="text-xl font-semibold">Discover voices</h2>
      <p className="text-sm text-muted-foreground">
        Grouped by voice similarity. Confirm one clip at a time.
      </p>
      {query.isLoading && <p>Finding voices…</p>}
      {query.isError && (
        <Button
          variant="outline"
          onClick={() => void query.refetch()}
        >
          Search failed · Retry
        </Button>
      )}
      {query.data && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={!cursor}
              onClick={() => {
                setHistory(history.slice(0, -1));
                setLimit(5);
              }}
            >
              Newer batch
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!query.data.next}
              onClick={() => {
                setHistory([...history, query.data!.next!]);
                setLimit(5);
              }}
            >
              Older batch
            </Button>
            <span className="text-xs text-muted-foreground">
              {groups.length} groups in batch {history.length + 1}
            </span>
          </div>
          {samples.isError && (
            <Button onClick={() => void samples.refetch()}>
              Sample list unavailable · Retry
            </Button>
          )}
          {samples.data && (
            <SampleSuggestions
              key={cursor ?? "newest"}
              clips={groups.flat()}
              saved={samples.data}
            />
          )}
          <div>
            {groups.slice(0, limit).map((group) => (
              <DiscoveryGroup
                key={group[0].id}
                group={group}
                profiles={profiles}
              />
            ))}
          </div>
          {groups.length > limit && (
            <Button
              variant="outline"
              onClick={() => setLimit(limit + 5)}
            >
              More groups
            </Button>
          )}
        </>
      )}
    </div>
  );
}

function Excerpt(
  { clip, query, compact = false }: {
    clip: Clip;
    query: string;
    compact?: boolean;
  },
) {
  if (!clip.text) return null;
  const term = query.trim();
  const match = term ? phrasePattern(term).exec(clip.text) : null;
  const position = match?.index ?? -1;
  const length = match?.[0].length ?? 0;
  const start = compact ? Math.max(0, position - 54) : 0;
  return (
    <p
      className={compact
        ? "line-clamp-2 break-words text-sm text-muted-foreground"
        : "break-words text-sm"}
    >
      <span className="font-medium">
        {clip.context ? "Context" : "Timed words"} ·{" "}
      </span>
      {start > 0 && "…"}
      {position < 0 ? clip.text : (
        <>
          {clip.text.slice(start, position)}
          <mark className="rounded bg-amber-200 text-amber-950">
            {clip.text.slice(position, position + length)}
          </mark>
          {clip.text.slice(position + length)}
        </>
      )}
    </p>
  );
}

function Participant({ profile }: { profile: VoiceProfile }) {
  const id = normalizeObjectId(profile._id)!;
  const [params, setParams] = useSearchParams();
  const query = params.get("q") ?? "";
  const day = params.get("day") ?? "";
  const confirmed = params.get("confirmed") === "1";
  const timedOnly = params.get("timed") === "1";
  const filtering = !!(query.trim() || day || confirmed || timedOnly);
  const [paused, setPaused] = useState(false);
  const [phrase, setPhrase] = useState(query);
  useEffect(() => {
    const timer = setTimeout(() => setPhrase(query), 350);
    return () => clearTimeout(timer);
  }, [query]);
  function filter(change: Record<string, string>) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(change)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setPaused(false);
    setParams(next, { replace: true });
    setLimit(15);
  }
  const [limit, setLimit] = useState(15);
  const samples = useSamples();
  const saved =
    samples.data?.filter((sample) => sample.metadata?.profile_id === id) ?? [];
  const status = useQuery({
    queryKey: voiceIdentityKeys.status(id),
    queryFn: () => loadVoiceIdentityStatus(id),
    refetchInterval: (q) =>
      ["queued", "running", "counting"].includes(
          q.state.data?.latestCampaign?.status ?? "",
        )
        ? 10000
        : false,
  });
  const directory = useInfiniteQuery({
    queryKey: ["participant-activity", id, profile.revision],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      callResource("speaker-segments", {
        action: "participant-activity",
        profileId: id,
        before: pageParam ?? undefined,
      }) as Promise<ActivityPage>,
    getNextPageParam: (page) => page.next,
    staleTime: 30_000,
    retry: false,
  });
  // Small profiles already have every clip. Search larger profiles on the
  // server and keep walking sparse pages until there is a screen of matches.
  const remote = filtering && directory.hasNextPage &&
    params.get("tab") !== "samples";
  const search = voiceSearch(phrase, day, confirmed, timedOnly);
  const ready = remote && phrase === query;
  const results = useInfiniteQuery({
    queryKey: ["participant-activity", id, profile.revision, search],
    enabled: ready,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      callResource("speaker-segments", {
        action: "participant-activity",
        profileId: id,
        before: pageParam ?? undefined,
        search,
      }, { signal }) as Promise<ActivityPage>,
    getNextPageParam: (page) => page.next,
    retry: false,
    staleTime: 30000,
    gcTime: 60000,
  });
  const activity = ready ? results : directory;
  const all = mergeParticipantPages(activity.data?.pages ?? []);
  const { clips, conversations: matches } = filterActivity(
    all,
    query,
    day,
    confirmed,
    timedOnly,
  );
  const scanning = ready && results.hasNextPage && !paused &&
    !results.isError &&
    clips.length < limit;
  const { fetchNextPage, isFetching } = results;
  useEffect(() => {
    if (scanning && !isFetching) void fetchNextPage();
  }, [scanning, isFetching, fetchNextPage, results.data?.pages.length]);
  const complete = !activity.hasNextPage && !activity.isError;
  const contextual = clips.filter((c) => c.context).length;
  const byId = new Map(clips.map((clip) => [clip.id, clip]));
  const tab = params.get("tab") ??
    (!matches.length && clips.length ? "intervals" : "conversations");
  const pending = profile.enrollmentStatus === "pending_rebuild" ||
    !!(samples.data && profile.sample_count != null &&
      saved.length !== profile.sample_count);
  const suffix = activity.hasNextPage ? "+" : "";
  const tabs = [
    ["conversations", `Conversations · ${matches.length}${suffix}`],
    ["intervals", `Clips · ${clips.length}${suffix}`],
    [
      "samples",
      `Samples · ${samples.data ? saved.length : profile.sample_count ?? 0}`,
    ],
  ];
  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="break-words text-2xl font-semibold">
            {profile.name}{" "}
            {profile.is_primary && (
              <span className="text-sm text-muted-foreground">· Me</span>
            )}
          </h2>
          {status.data && (
            <div className="text-sm text-muted-foreground">
              {status.data.labels.sky} positive labels ·{" "}
              {status.data.labels.recordings} sources · v{profile.revision ?? 1}
            </div>
          )}
          <VoicePerson profile={profile} />
          {status.isError && (
            <button
              type="button"
              onClick={() => void status.refetch()}
            >
              Status unavailable · Retry
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <SpeakerTimelineLink profileId={id} clip={clips[0]} />
          <Link
            className="underline"
            to={withVoiceProfile("/settings/voice-identity", id)}
          >
            Review & index
          </Link>
          <Button asChild size="sm" variant="outline">
            <Link to={withVoiceProfile("/settings/voice-profiles", id)}>
              Manage
            </Link>
          </Button>
        </div>
      </header>
      {status.data && (
        <VoiceCoverage
          id={id}
          status={status.data}
          pending={pending}
          needsSamples={profile.enrollmentStatus === "needs_samples"}
        />
      )}
      {tab !== "samples" && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-0 flex-1 basis-56">
              <Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" />
              <Input
                type="search"
                aria-label="Search speech"
                maxLength={512}
                placeholder={timedOnly
                  ? "Timed words"
                  : "Words or conversation title"}
                className="pl-9"
                value={query}
                onChange={(e) => filter({ q: e.target.value, tab: "" })}
              />
            </div>
            <Input
              className="w-auto max-w-full"
              type="date"
              aria-label="Recording date"
              value={day}
              onChange={(e) => filter({ day: e.target.value, tab: "" })}
            />
            <Button
              size="sm"
              aria-pressed={confirmed}
              variant={confirmed ? "default" : "outline"}
              onClick={() =>
                filter({ confirmed: confirmed ? "" : "1", tab: "" })}
            >
              Confirmed only
            </Button>
            <Button
              size="sm"
              variant={timedOnly ? "default" : "outline"}
              aria-pressed={timedOnly}
              onClick={() => filter({ timed: timedOnly ? "" : "1", tab: "" })}
            >
              Timed words only
            </Button>
            {filtering && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  filter({ q: "", day: "", confirmed: "", timed: "", tab: "" })}
              >
                Clear
              </Button>
            )}
          </div>
          {query.trim() && (
            <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
              Also search
              <Link
                className="text-primary hover:underline"
                to={"/search?" +
                  new URLSearchParams({ tab: "local", q: query })}
              >
                Notes, recordings & photos
              </Link>
              <Link
                className="text-primary hover:underline"
                to={"/search?" +
                  new URLSearchParams({
                    tab: "telegram",
                    q: query,
                    remote: "0",
                  })}
              >
                Telegram
              </Link>
            </div>
          )}
          {filtering && (
            <div
              role="status"
              className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
            >
              <span>
                {profile.name} · {complete && activity.data
                  ? "All clips searched"
                  : activity.isError
                  ? "Incomplete search"
                  : paused
                  ? "Search paused"
                  : scanning || activity.isFetching || !ready
                  ? "Searching…"
                  : "More clips available"}
              </span>
              {remote && results.hasNextPage && (scanning || paused) && (
                <button
                  type="button"
                  className="underline"
                  onClick={() => setPaused(!paused)}
                >
                  {paused ? "Continue search" : "Pause after this page"}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      <div className="flex flex-wrap gap-2 border-b pb-3">
        {tabs.map(([key, label]) => (
          <Button
            key={key}
            size="sm"
            variant={tab === key ? "secondary" : "ghost"}
            aria-pressed={tab === key}
            onClick={() => {
              const next = new URLSearchParams(params);
              next.set("tab", key);
              setParams(next);
              setLimit(15);
            }}
          >
            {label}
          </Button>
        ))}
      </div>
      {tab !== "samples" && timedOnly && complete && activity.data &&
        !clips.length && (
        <p className="text-sm text-muted-foreground">
          No matching words with reliable timing.{" "}
          <button
            type="button"
            className="text-primary underline"
            onClick={() => filter({ timed: "", tab: "" })}
          >
            Include context and titles
          </button>
        </p>
      )}
      {tab !== "samples" && contextual > 0 && (
        <p className="text-xs text-muted-foreground">
          {contextual} context · {clips.filter((c) =>
            c.text && !c.context
          ).length}{" "}
          timed. Context can include other voices. Confirmation applies to the
          voice, not the words.
        </p>
      )}
      {activity.isLoading && <p>Finding speech…</p>}
      {activity.isError && (
        <Button
          variant="outline"
          onClick={() => void activity.refetch()}
        >
          Speaker search failed · Retry
        </Button>
      )}
      {tab === "conversations" && (
        <div className="divide-y">
          {activity.data && complete && !matches.length &&
            (!timedOnly || clips.length > 0) && (
            <p className="text-sm text-muted-foreground">
              {filtering
                ? "No matching conversations."
                : "No linked conversations in these clips."}
            </p>
          )}
          {matches.slice(0, limit).map((match) => {
            const clip = byId.get(match.turnIds[0])!;
            return (
              <div
                key={match.id}
                className="flex flex-wrap items-center gap-3 py-3"
              >
                <Link
                  className="min-w-0 flex-1 basis-48 hover:underline"
                  to={`/objects/${match.id}`}
                >
                  <div className="break-words font-medium">{match.name}</div>
                  <Excerpt clip={clip} query={query} compact />
                  <div className="text-xs text-muted-foreground">
                    {new Date(clip.start).toLocaleString()} ·{" "}
                    {match.turnIds.length} clips · {match.timeOnly
                      ? "Time overlap"
                      : clip.confirmed
                      ? "Voice confirmed"
                      : "Automatic"}
                  </div>
                </Link>
                <SpeakerTimelineLink profileId={id} clip={clip} />
              </div>
            );
          })}
        </div>
      )}
      {tab === "intervals" && (
        <div className="divide-y">
          {activity.data && complete && !timedOnly && !clips.length && (
            <p>No matching clips.</p>
          )}
          {clips.slice(0, limit).map((clip) => (
            <div key={clip.id} className="space-y-2 py-3">
              <div className="flex justify-between gap-2 text-xs text-muted-foreground">
                <span>{clip.confirmed ? "Voice confirmed" : "Automatic"}</span>
                <div className="flex items-center gap-3">
                  <Link
                    className="text-primary hover:underline"
                    to={"/map?" + new URLSearchParams({
                      start: String(+new Date(clip.start) - 300000),
                      end: String(+new Date(clip.end) + 300000),
                      at: String(+new Date(clip.start)),
                    })}
                  >
                    Map
                  </Link>
                  <SpeakerTimelineLink profileId={id} clip={clip} />
                </div>
              </div>
              <Excerpt clip={clip} query={query} />
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1 basis-52">
                  <Listen clip={clip} profileId={id} />
                </div>
                <Link
                  to={"/audio/source_files/" + clip.originalId}
                  className="text-xs text-primary hover:underline"
                >
                  Source recording
                </Link>
              </div>
            </div>
          ))}
        </div>
      )}
      {tab === "samples" && (
        <div className="space-y-4">
          {samples.isError && (
            <Button onClick={() => void samples.refetch()}>
              Sample list unavailable · Retry
            </Button>
          )}
          {samples.data && (
            <SampleSuggestions
              clips={all.clips.filter((clip) => clip.confirmed)}
              saved={samples.data}
              profile={{ id, name: profile.name, revision: profile.revision }}
            />
          )}
          <div className="flex flex-wrap justify-between gap-2">
            <h3 className="font-semibold">
              Saved samples · v{profile.revision ?? 1}
            </h3>
            <span className="text-sm">
              {saved.length !== profile.sample_count && samples.data
                ? "Changes pending"
                : profile.enrollmentStatus?.replaceAll("_", " ")}
            </span>
          </div>
          {saved.slice(0, limit).map((sample) => {
            const sampleId = normalizeObjectId(sample._id)!;
            const prototype = profile.embeddingPrototypes?.find((p) =>
              normalizeObjectId(p.sampleId) === sampleId
            );
            return (
              <div key={sampleId} className="space-y-2 rounded-lg border p-3">
                <SampleQuality
                  id={sampleId}
                  saved={prototype?.voiceQuality ??
                    sample.metadata?.voiceQuality}
                />
                {typeof prototype?.similarityToCentroid === "number" && (
                  <p className="text-xs">
                    {prototype.isOutlier
                      ? "Review voice match"
                      : "Profile similarity"} ·{" "}
                    {prototype.similarityToCentroid.toFixed(2)}
                  </p>
                )}
                <WaveformPlayer
                  showSignal
                  audioUrl={`/api/files/${sampleId}?bucket=voice_samples`}
                  duration={sample.metadata?.duration}
                />
              </div>
            );
          })}
        </div>
      )}
      {limit <
          (tab === "samples" ? saved : tab === "intervals" ? clips : matches)
            .length && (
        <Button
          variant="outline"
          onClick={() => setLimit(limit + 15)}
        >
          Show more
        </Button>
      )}
      {tab !== "samples" && activity.hasNextPage && !scanning && !paused && (
        <Button
          variant="outline"
          disabled={activity.isFetching}
          onClick={() => {
            if (ready) setLimit(Math.max(limit, clips.length) + 15);
            else void activity.fetchNextPage();
          }}
        >
          {filtering ? "Search more clips" : "Load more clips"}
        </Button>
      )}
    </div>
  );
}

export default function SpeakersPage() {
  const selection = useSelectedVoiceProfile();
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState("");
  const tab = params.get("tab");
  const discover = tab === "discover";
  const reviewing = tab === "candidates" || tab === "my-samples";
  const review = useArchiveReview();
  const client = useQueryClient();
  useJobsListener({
    types: ["enrollment", "profileReenrollment", "speakerIdentity"],
    onJobFinished: () => {
      for (
        const key of [
          "speaker-profiles",
          "speaker-identity-status",
          "identity-model-set-head",
          "voice_samples",
          "participant-activity",
          "discover-voices",
          "conversation-speaker-turns",
          "speaker-timeline-summary",
        ]
      ) {
        void client.invalidateQueries({ queryKey: [key] });
      }
    },
  });
  const profiles = selection.profiles.filter((p) =>
    !p.archivedAt && p.lifecycleStatus !== "archived" && p.status !== "archived"
  );
  const filtered = profiles.filter((profile) =>
    (profile.name + (profile.is_primary ? " Me Я" : "")).toLocaleLowerCase()
      .includes(search.trim().toLocaleLowerCase())
  );
  return (
    <main className="mx-auto max-w-6xl space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="flex items-center gap-2 text-2xl font-semibold">
          <Users /> Speakers
        </h1>
        <Button asChild size="sm">
          <Link to="/settings/voice-profiles?create=1">
            <UserRoundPlus className="mr-2 size-4" />New speaker
          </Link>
        </Button>
      </div>
      <div className="grid min-w-0 gap-5 md:grid-cols-[16rem_minmax(0,1fr)]">
        <aside className="min-w-0 space-y-3">
          <div className="relative">
            <Search className="absolute left-3 top-3 size-4 text-muted-foreground" />
            <Input
              aria-label="Search speakers"
              placeholder="Search speakers"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-9"
            />
          </div>
          {(review.data || reviewing) && (
            <div className="space-y-2">
              {([
                [
                  "candidates",
                  "Candidate voices",
                  Headphones,
                  review.data?.groups.length,
                ],
                ["my-samples", "My samples", Mic, review.data?.samples.length],
              ] as const).map(([key, title, Icon, count]) => (
                <Button
                  key={key}
                  variant={tab === key ? "default" : "outline"}
                  aria-pressed={tab === key}
                  className="w-full justify-start"
                  onClick={() =>
                    setParams({
                      tab: key,
                      ...(key === "my-samples" && review.data
                        ? { profileId: review.data.profileId }
                        : {}),
                    })}
                >
                  <Icon className="mr-2 size-4" />
                  {title}
                  <span className="ml-auto tabular-nums">{count}</span>
                </Button>
              ))}
            </div>
          )}
          <Button
            variant={discover ? "default" : "outline"}
            className="w-full justify-start"
            onClick={() => {
              const next = new URLSearchParams(params);
              next.set("tab", "discover");
              setParams(next);
            }}
          >
            <AudioLines className="mr-2 size-4" />Discover voices
          </Button>
          <div className="flex gap-1 overflow-x-auto md:block md:max-h-[65vh] md:space-y-1 md:overflow-y-auto">
            {selection.isLoading && <p>Loading speakers…</p>}
            {selection.isError && (
              <Button onClick={() => void selection.refetch()}>
                Retry loading speakers
              </Button>
            )}
            {selection.data && !filtered.length && (
              <p className="text-sm">No speakers found</p>
            )}
            {filtered.map((profile) => {
              const id = normalizeObjectId(profile._id)!;
              const active = !discover && !reviewing &&
                selection.selectedProfileId === id;
              return (
                <button
                  type="button"
                  key={id}
                  aria-pressed={active}
                  onClick={() => {
                    const next = new URLSearchParams(params);
                    next.set("profileId", id);
                    next.delete("tab");
                    setParams(next);
                  }}
                  className="flex w-auto shrink-0 items-center gap-2 rounded-md px-3 py-2 text-left text-sm hover:bg-muted aria-pressed:bg-accent aria-pressed:font-semibold md:w-full"
                >
                  <span
                    className="size-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: profile.color ?? "#64748b" }}
                  />
                  <span className="truncate">
                    {profile.name}
                    {profile.is_primary ? " · Me" : ""}
                  </span>
                </button>
              );
            })}
          </div>
        </aside>
        <section className="min-w-0 rounded-xl border bg-card p-4 md:p-6">
          {reviewing
            ? (
              <ArchiveReview
                profiles={profiles}
                personal={tab === "my-samples"}
              />
            )
            : discover
            ? <Discover profiles={profiles} />
            : selection.selectedProfile
            ? (
              <Participant
                key={selection.selectedProfileId}
                profile={selection.selectedProfile}
              />
            )
            : <p>Choose a speaker or discover voices.</p>}
        </section>
      </div>
    </main>
  );
}
