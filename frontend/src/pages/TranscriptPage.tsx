import { turnNumbers } from "@/lib/conversationSpeakers";
import { clipTranscriptSegment, listSpeakerTurns, turnMarginMs } from "@myceliasdk/word-alignment.ts";
import { speakerLines, type Word } from "@/lib/asrTurns";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { callResource } from "@/lib/api";
import { useSettingsStore } from "@/stores/settingsStore";
import { formatTime, formatTimeRangeDuration } from "@/lib/formatTime";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DateRangePicker } from "@/components/DateRangePicker";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useAudioPlayer } from "@/modules/audio/player";
import { embeddingToColor } from "@/lib/pcaColor";
import { ObjectId } from "bson";
import {
  diarizationOverlapsTranscript,
  normalizeObjectId,
} from "@/lib/diarization";
import { SpeakerBadge } from "@/modules/speakers";
import {
  buildSpeakerProfileDirectory,
  resolveSpeakerIdentityDisplay,
  type SpeakerIdentityCandidateDisplay,
} from "@/lib/speakerIdentityDisplay";
import { useSelectedVoiceProfile } from "@/hooks/useSelectedVoiceProfile";
import { VoiceProfileContextBar } from "@/components/voice/VoiceProfileContextBar";
import { withVoiceProfile } from "@/lib/voiceProfileNavigation";

interface TranscriptSegment {
  words?: Word[];
  start: number; // seconds from transcript start
  end: number; // seconds from transcript start
  text: string;
}

interface TranscriptionDoc {
  _id: unknown;
  start: Date;
  end: Date;
  original: ObjectId;
  original_id?: ObjectId;
  text?: string;
  segments: TranscriptSegment[];
}

interface RenderSegment {
  segment?: TranscriptSegment;
  turnId?: unknown;
  overlap?: boolean;
  inferred?: boolean;
  original_id: ObjectId;
  time: Date;
  endTime: Date;
  text: string;
  transcriptStart: Date;
  parent: TranscriptionDoc;
}

interface DiarizationDoc {
  _id: unknown;
  start: Date;
  end: Date;
  original?: ObjectId;
  original_id?: ObjectId;
  speaker?: string;
  runId?: string;
  embedding?: number[];
  matched_speaker?: {
    profile_id: unknown;
    name?: string;
    similarity?: number;
  };
  speakerIdentity?: {
    validity?: string;
    state?: "matched" | "rejected" | "uncertain" | "ambiguous";
    identityState?:
      | "identified"
      | "ambiguous"
      | "unknown"
      | "uncertain"
      | "unclassified";
    resolution?:
      | "identified"
      | "ambiguous"
      | "unknown"
      | "uncertain"
      | "unclassified";
    selectedProfileState?:
      | "identified"
      | "ambiguous"
      | "unknown"
      | "uncertain"
      | "unclassified";
    modelSetId?: string;
    profileId?: unknown;
    evaluatedProfileId?: unknown;
    primaryScore?: number;
    source?: "automatic" | "manual_projection";
    topCandidate?: SpeakerIdentityCandidateDisplay;
    candidates?: SpeakerIdentityCandidateDisplay[];
  };
}

interface ConversationDoc {
  _id: unknown;
  name?: string;
  timeRanges?: Array<{
    start: Date | string;
    end?: Date | string;
  }>;
}

interface ResolvedConversation {
  id: string;
  name?: string;
  start: Date;
  end: Date;
}

function parseDateParam(value: string | null): Date | null {
  if (!value) return null;
  // Support ISO strings and millis since epoch
  const asNumber = Number(value);
  if (!Number.isNaN(asNumber) && value.trim() !== "") {
    const d = new Date(asNumber);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

const TranscriptPage = () => {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { timeFormat } = useSettingsStore();
  const { resetDate, setIsPlaying } = useAudioPlayer();

  const startParam = searchParams.get("start");
  const endParam = searchParams.get("end");

  const startDate = useMemo(() => {
    const parsed = parseDateParam(startParam);
    if (parsed) return parsed;
    // Default to 24 hours ago if no start parameter
    return new Date(Date.now() - 24 * 60 * 60 * 1000);
  }, [startParam]);

  const endDate = useMemo(() => {
    const parsed = parseDateParam(endParam);
    if (parsed) return parsed;
    // Default to now if no end parameter
    return new Date();
  }, [endParam]);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [segments, setSegments] = useState<RenderSegment[]>([]);
  const [diarizations, setDiarizations] = useState<DiarizationDoc[]>([]);
  const [loadingTop, setLoadingTop] = useState(false);
  const [loadingBottom, setLoadingBottom] = useState(false);
  const [displayStart, setDisplayStart] = useState<Date | null>(null);
  const [displayEnd, setDisplayEnd] = useState<Date | null>(null);
  const suppressRefetch = useRef(false);

  const initialQ = searchParams.get("q") || "";
  const [q, setQ] = useState<string>(initialQ);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchSegments, setSearchSegments] = useState<RenderSegment[]>([]);
  const [lastSearchedQ, setLastSearchedQ] = useState<string>(initialQ);
  const [identityFilter, setIdentityFilter] = useState<
    "all" | "matched" | "rejected" | "uncertain" | "ambiguous"
  >("all");
  const [profileFilter, setProfileFilter] = useState("all");
  const [minConfidence, setMinConfidence] = useState(0);
  const voiceSelection = useSelectedVoiceProfile();
  const selectedProfileId = voiceSelection.selectedProfileId;
  const speakerProfiles = voiceSelection.profiles;
  const speakerProfileDirectory = useMemo(
    () => buildSpeakerProfileDirectory(speakerProfiles),
    [speakerProfiles],
  );
  const resolveDiarizationIdentity = (item: DiarizationDoc) => {
    if (item.speakerIdentity?.validity === "stale" && item.speakerIdentity.source !== "manual_projection") {
      return {
        ...resolveSpeakerIdentityDisplay({ profiles: speakerProfileDirectory }),
        resolution: "uncertain" as const,
        label: "Needs reclassification",
      };
    }
    return resolveSpeakerIdentityDisplay({
      identity: item.speakerIdentity,
      legacyMatchedSpeaker: item.matched_speaker,
      profiles: speakerProfileDirectory,
      selectedProfileId,
    });
  };
  const visibleProfiles = useMemo(() =>
    Array.from(new Map(
      diarizations.flatMap((item) => {
        const display = resolveSpeakerIdentityDisplay({
          identity: item.speakerIdentity,
          legacyMatchedSpeaker: item.matched_speaker,
          profiles: speakerProfileDirectory,
          selectedProfileId,
        });
        return [
          display.profile,
          display.evaluatedProfile,
          ...display.candidates,
        ]
          .flatMap((profile) =>
            profile ? [[profile.id, profile.name] as const] : []
          );
      }),
    ).entries()), [diarizations, selectedProfileId, speakerProfileDirectory]);
  const selectedProfileName = voiceSelection.selectedProfile?.name ?? null;
  const [openingConversationKey, setOpeningConversationKey] = useState<
    string | null
  >(null);

  const [formStartDate, setFormStartDate] = useState<Date | undefined>(
    undefined,
  );
  const [formEndDate, setFormEndDate] = useState<Date | undefined>(undefined);

  function updateRange(newStart: Date, newEnd: Date) {
    const currentSearch = new URLSearchParams(window.location.search);
    currentSearch.set("start", newStart.getTime().toString());
    currentSearch.set("end", newEnd.getTime().toString());
    const newSearch = currentSearch.toString();
    window.history.pushState(null, "", `?${newSearch}`);
  }

  function escapeRegex(source: string) {
    return source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function renderHighlightedText(text: string, query: string) {
    const words = query
      .split(/\s+/)
      .map((w) => w.trim())
      .filter(Boolean);
    if (words.length === 0) return text;
    const pattern = `(${words.map(escapeRegex).join("|")})`;
    const splitRe = new RegExp(pattern, "gi");
    const checkRe = new RegExp(pattern, "i");
    const parts = text.split(splitRe);
    return (
      <>
        {parts.map((part, idx) =>
          checkRe.test(part)
            ? (
              <mark key={idx} className="bg-yellow-200">
                {part}
              </mark>
            )
            : <span key={idx}>{part}</span>
        )}
      </>
    );
  }

  async function fetchDiarizationsRange(
    rangeStart: Date,
    rangeEnd: Date,
  ): Promise<DiarizationDoc[]> {
    return await listSpeakerTurns<DiarizationDoc>(+rangeStart, +rangeEnd, async (start, end, limit) => {
      const result = await callResource("speaker-segments", {
        action: "list", start, end, limit, view: "timeline",
        ...(selectedProfileId ? { selectedProfileId } : {}),
      }) as { segments: DiarizationDoc[] };
      return result.segments;
    });
  }

  async function fetchSegmentsRange(
    rangeStart: Date,
    rangeEnd: Date,
    exact = false,
  ): Promise<RenderSegment[]> {
    const docs: TranscriptionDoc[] = await callResource("mongo", {
      action: "find",
      collection: "transcriptions",
      query: {
        start: { $lt: rangeEnd },
        end: { $gt: rangeStart },
      },
      options: { sort: { start: 1 }, limit: 2000 },
    });

    const rendered: RenderSegment[] = [];
    for (const doc of docs) {
      // A summary can also cite an older, text-only transcript. Show it only
      // when the entire record falls inside the requested range.
      const parts = doc.segments?.length ? doc.segments
        : doc.text && doc.start >= rangeStart && doc.end <= rangeEnd
        ? [{ text: doc.text, start: 0, end: (+doc.end - +doc.start) / 1000 }]
        : [];
      for (const part of parts) {
        // Explicit time links (including summary citations) must show only
        // the selected words. Paging windows are just fetch boundaries.
        const excerpt = exact && clipTranscriptSegment(
          part,
          { start: +doc.start, end: +doc.end },
          { start: +rangeStart, end: +rangeEnd },
        );
        if (exact && !excerpt) continue;
        const s = excerpt ? {
          text: excerpt.text,
          words: excerpt.words,
          start: (excerpt.start - +doc.start) / 1000,
          end: (excerpt.end - +doc.start) / 1000,
        } : part;
        const absStart = new Date(doc.start.getTime() + s.start * 1000);
        const absEnd = new Date(doc.start.getTime() + s.end * 1000);
        if (absEnd > rangeStart && absStart < rangeEnd) {
          rendered.push({
            time: absStart,
            endTime: absEnd,
            segment: s,
            text: (s.text || "").replace(/\n/g, " "),
            transcriptStart: doc.start,
            original_id: doc.original_id ?? doc.original,
            parent: doc,
          });
        }
      }
    }
    rendered.sort((a, b) => a.time.getTime() - b.time.getTime());
    return rendered;
  }

  async function applyRange(rangeStart: Date, rangeEnd: Date) {
    const startNorm = rangeStart.getTime() > rangeEnd.getTime()
      ? rangeEnd
      : rangeStart;
    const endNorm = rangeStart.getTime() > rangeEnd.getTime()
      ? rangeStart
      : rangeEnd;
    setLoading(true);
    setError(null);
    setSearchError(null);
    try {
      const [rendered, diarizationsData] = await Promise.all([
        fetchSegmentsRange(startNorm, endNorm),
        fetchDiarizationsRange(startNorm, endNorm),
      ]);
      setSegments(rendered);
      setDiarizations(diarizationsData);
      setDisplayStart(startNorm);
      setDisplayEnd(endNorm);
      setFormStartDate(startNorm);
      setFormEndDate(endNorm);
      updateRange(startNorm, endNorm);
      const query = q.trim();
      if (query) {
        setSearching(true);
        const results = await fetchSearch(startNorm, endNorm, query);
        setSearchSegments(results);
        setLastSearchedQ(query);
        const currentSearch = new URLSearchParams(window.location.search);
        currentSearch.set("q", query);
        const newSearch = currentSearch.toString();
        window.history.pushState(null, "", `?${newSearch}`);
      } else {
        setSearchSegments([]);
        setLastSearchedQ("");
        const currentSearch = new URLSearchParams(window.location.search);
        currentSearch.delete("q");
        const newSearch = currentSearch.toString();
        window.history.pushState(null, "", `?${newSearch}`);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to fetch transcripts",
      );
    } finally {
      setLoading(false);
      setSearching(false);
    }
  }

  async function handleApplyRange() {
    if (!formStartDate || !formEndDate) return;
    await applyRange(formStartDate, formEndDate);
  }

  function applyQuickRange(
    preset: "today" | "yesterday" | "week" | "month",
  ) {
    const now = new Date();
    const start = new Date(now);
    let end = new Date(now);

    if (preset === "today") {
      start.setHours(0, 0, 0, 0);
    } else if (preset === "yesterday") {
      start.setDate(start.getDate() - 1);
      start.setHours(0, 0, 0, 0);
      end = new Date(start);
      end.setDate(end.getDate() + 1);
    } else if (preset === "week") {
      start.setDate(start.getDate() - 7);
    } else {
      start.setDate(start.getDate() - 30);
    }

    setFormStartDate(start);
    setFormEndDate(end);
    void applyRange(start, end);
  }

  async function fetchSearch(
    rangeStart: Date,
    rangeEnd: Date,
    query: string,
  ): Promise<RenderSegment[]> {
    if (!query.trim()) return [];
    const pipeline = [
      {
        $match: {
          start: { $lt: rangeEnd },
          end: { $gt: rangeStart },
          $text: { $search: query },
        },
      },
      { $sort: { score: { $meta: "textScore" } } },
      {
        $project: {
          start: 1,
          end: 1,
          original: 1,
          original_id: 1,
          segments: 1,
          score: { $meta: "textScore" },
        },
      },
      { $limit: 200 },
    ];

    let docs: TranscriptionDoc[] = await callResource("mongo", {
      action: "aggregate",
      collection: "transcriptions",
      pipeline,
    });

    // MongoDB text indexes may omit pure numbers and some short/stemmed words.
    // Fall back to a literal case-insensitive match so saved phrase links such
    // as `q=300` still work as users expect.
    if (docs.length === 0) {
      docs = await callResource("mongo", {
        action: "find",
        collection: "transcriptions",
        query: {
          start: { $lt: rangeEnd },
          end: { $gt: rangeStart },
          text: {
            $regex: escapeRegex(query.trim()),
            $options: "i",
          },
        },
        options: { sort: { start: 1 }, limit: 200 },
      }) as TranscriptionDoc[];
    }

    const loweredWords = query
      .split(/\s+/)
      .map((w) => w.trim().toLowerCase())
      .filter(Boolean);

    const rendered: RenderSegment[] = [];
    for (const doc of docs) {
      for (const s of doc.segments || []) {
        const absStart = new Date(doc.start.getTime() + s.start * 1000);
        const absEnd = new Date(doc.start.getTime() + s.end * 1000);
        if (absEnd > rangeStart && absStart < rangeEnd) {
          const t = (s.text || "").replace(/\n/g, " ");
          const lt = t.toLowerCase();
          if (loweredWords.some((w) => lt.includes(w))) {
            rendered.push({
              time: absStart,
              endTime: absEnd,
              text: t,
              segment: s,
              transcriptStart: doc.start,
              parent: doc,
              original_id: doc.original_id ?? doc.original,
            });
          }
        }
      }
    }
    rendered.sort((a, b) => a.time.getTime() - b.time.getTime());
    return rendered;
  }

  // Single-button flow handles both range and search; no separate handlers needed

  async function handleLoadEarlier() {
    if (!displayStart || !displayEnd || loadingTop) return;
    setLoadingTop(true);
    try {
      let windowMs = 60 * 60 * 1000; // 1 hour
      let collected: RenderSegment[] = [];
      for (let i = 0; i < 5 && collected.length < 100; i++) {
        const rangeStart = new Date(displayStart.getTime() - windowMs);
        const [segs, diarizationsData] = await Promise.all([
          fetchSegmentsRange(rangeStart, displayStart),
          fetchDiarizationsRange(rangeStart, displayStart),
        ]);
        collected = segs;
        if (collected.length < 100) windowMs *= 2; // expand window
        setDiarizations((prev) => Array.from(new Map([...diarizationsData, ...prev].map(d => [normalizeObjectId(d._id), d])).values()));
      }
      if (collected.length === 0) return;
      const take = collected.slice(-100);
      setSegments((prev) => [...take, ...prev]);
      const newStart = take[0]?.time ?? displayStart;
      setDisplayStart(newStart);
      updateRange(newStart, displayEnd);
    } finally {
      setLoadingTop(false);
    }
  }

  async function handleLoadLater() {
    if (!displayStart || !displayEnd || loadingBottom) return;
    setLoadingBottom(true);
    try {
      let windowMs = 60 * 60 * 1000; // 1 hour
      let collected: RenderSegment[] = [];
      for (let i = 0; i < 5 && collected.length < 100; i++) {
        const rangeEnd = new Date(displayEnd.getTime() + windowMs);
        const [segs, diarizationsData] = await Promise.all([
          fetchSegmentsRange(displayEnd, rangeEnd),
          fetchDiarizationsRange(displayEnd, rangeEnd),
        ]);
        collected = segs;
        if (collected.length < 100) windowMs *= 2; // expand window
        setDiarizations((prev) => Array.from(new Map([...prev, ...diarizationsData].map(d => [normalizeObjectId(d._id), d])).values()));
      }
      if (collected.length === 0) return;
      const take = collected.slice(0, 100);
      setSegments((prev) => [...prev, ...take]);
      const newEnd = take[take.length - 1]?.time ?? displayEnd;
      setDisplayEnd(newEnd);
      updateRange(displayStart, newEnd);
    } finally {
      setLoadingBottom(false);
    }
  }

  function handleGoToLatest15Min() {
    const now = new Date();
    const fifteenMinutesAgo = new Date(now.getTime() - 15 * 60 * 1000);
    setFormStartDate(fifteenMinutesAgo);
    setFormEndDate(now);
    void applyRange(fifteenMinutesAgo, now);
  }

  function handlePlayFromSegment(segmentTime: Date) {
    resetDate(segmentTime);
    setIsPlaying(true);
  }

  async function resolveConversation(
    seg: RenderSegment,
  ): Promise<ResolvedConversation | null> {
    const conversations = await callResource("mongo", {
      action: "find",
      collection: "objects",
      query: {
        isConversation: true,
        timeRanges: {
          $elemMatch: {
            start: { $lte: seg.time },
            end: { $gte: seg.endTime },
          },
        },
      },
      options: { limit: 50 },
    }) as ConversationDoc[];

    const containingRanges = conversations.flatMap((conversation) =>
      (conversation.timeRanges ?? []).flatMap((range) => {
        if (!range.end) return [];
        const start = new Date(range.start);
        const end = new Date(range.end);
        if (
          Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) ||
          start > seg.time || end < seg.endTime
        ) {
          return [];
        }
        const id = normalizeObjectId(conversation._id) ??
          String(conversation._id);
        return [{ id, name: conversation.name, start, end }];
      })
    ).sort((a, b) =>
      (a.end.getTime() - a.start.getTime()) -
      (b.end.getTime() - b.start.getTime())
    );

    return containingRanges[0] ?? null;
  }

  async function handleOpenConversationObject(seg: RenderSegment) {
    const key = `summary-${seg.time.getTime()}-${seg.endTime.getTime()}`;
    setOpeningConversationKey(key);
    setSearchError(null);

    try {
      const conversation = await resolveConversation(seg);
      if (!conversation) {
        throw new Error("No Conversation object exists for this phrase yet");
      }
      navigate(`/objects/${conversation.id}`);
    } catch (err) {
      setSearchError(
        err instanceof Error ? err.message : "Failed to open conversation",
      );
    } finally {
      setOpeningConversationKey(null);
    }
  }

  async function handleOpenFullConversation(seg: RenderSegment) {
    const key = `full-${seg.time.getTime()}-${seg.endTime.getTime()}`;
    setOpeningConversationKey(key);
    setSearchError(null);

    try {
      const conversation = await resolveConversation(seg);
      let range = conversation
        ? { start: conversation.start, end: conversation.end }
        : undefined;

      // Older recordings may not have an extracted Conversation object yet.
      // In that case, use all transcription chunks from the same source audio.
      if (!range && seg.original_id) {
        const [firstDocs, lastDocs] = await Promise.all([
          callResource("mongo", {
            action: "find",
            collection: "transcriptions",
            query: { original: seg.original_id },
            options: { sort: { start: 1 }, limit: 1 },
          }) as Promise<TranscriptionDoc[]>,
          callResource("mongo", {
            action: "find",
            collection: "transcriptions",
            query: { original: seg.original_id },
            options: { sort: { end: -1 }, limit: 1 },
          }) as Promise<TranscriptionDoc[]>,
        ]);

        if (firstDocs[0] && lastDocs[0]) {
          range = {
            start: new Date(firstDocs[0].start),
            end: new Date(lastDocs[0].end),
          };
        }
      }

      if (!range) {
        throw new Error("Could not find the full conversation for this phrase");
      }

      setQ("");
      setLastSearchedQ("");
      setSearchSegments([]);
      setSegments([]);
      navigate(
        withVoiceProfile(
          `?start=${range.start.getTime()}&end=${range.end.getTime()}`,
          selectedProfileId,
        ),
      );
    } catch (err) {
      setSearchError(
        err instanceof Error ? err.message : "Failed to open conversation",
      );
    } finally {
      setOpeningConversationKey(null);
    }
  }

  useEffect(() => {
    let active = true;
    const initialFetch = async () => {
      if (!startDate || !endDate) return;
      if (suppressRefetch.current) return; // URL update from in-page actions
      setLoading(true);
      setError(null);
      try {
        let s = startDate;
        let e = endDate;
        if (s.getTime() > e.getTime()) {
          const tmp = s;
          s = e;
          e = tmp;
          updateRange(s, e);
        }
        const query = initialQ.trim();
        const [rendered, diarizationsData, searchedSegments] = await Promise
          .all([
            fetchSegmentsRange(s, e, Boolean(startParam && endParam && !query)),
            fetchDiarizationsRange(s, e),
            query ? fetchSearch(s, e, query) : Promise.resolve([]),
          ]);
        if (!active) return;
        setSegments(rendered);
        setDiarizations(diarizationsData);
        setSearchSegments(searchedSegments);
        setLastSearchedQ(query);
        setQ(query);
        setDisplayStart(s);
        setDisplayEnd(e);
        setFormStartDate(s);
        setFormEndDate(e);
      } catch (err) {
        if (!active) return;
        setError(
          err instanceof Error ? err.message : "Failed to fetch transcripts",
        );
      } finally {
        if (active) setLoading(false);
      }
    };

    // Initialize form fields with default values if no URL parameters
    if (!startParam && !endParam) {
      setFormStartDate(startDate);
      setFormEndDate(endDate);
    }

    initialFetch();
    return () => { active = false; };
  }, [
    startDate,
    endDate,
    startParam,
    endParam,
    initialQ,
    selectedProfileId,
  ]);

  const numbers = useMemo(() => turnNumbers(diarizations), [diarizations]);
  const displaySegments = useMemo(() => (lastSearchedQ ? searchSegments : segments).flatMap((seg): RenderSegment[] => {
    if (!seg.segment?.words?.length) return [seg];
    const window = {
      ...seg,
      time: new Date(+seg.time - turnMarginMs),
      endTime: new Date(+seg.endTime + turnMarginMs),
    };
    const nearby = diarizations.filter(d => diarizationOverlapsTranscript(d, window));
    const lines = speakerLines(
      normalizeObjectId(seg.original_id) ?? "", +seg.transcriptStart,
      seg.segment, nearby,
    );
    if (!lines.length) return [seg];
    return lines.map(line => ({
      ...seg, text: line.text, turnId: line.turnId, overlap: line.overlap, inferred: line.inferred,
      time: new Date(+seg.transcriptStart + line.start * 1000),
      endTime: new Date(+seg.transcriptStart + line.end * 1000),
    }));
  }), [segments, searchSegments, lastSearchedQ, diarizations]);

  if (loading) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight">Transcript</h1>
        <div className="border rounded-lg p-8 text-center">
          <p className="text-muted-foreground">Loading transcripts...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight">Transcript</h1>
        <div className="border rounded-lg p-8 text-center">
          <p className="text-red-500">Error: {error}</p>
        </div>
      </div>
    );
  }

  const matchesTurn = (d: DiarizationDoc, seg: RenderSegment) =>
    seg.inferred
      ? seg.turnId != null && seg.turnId === d._id &&
        normalizeObjectId(d.original_id ?? d.original) === normalizeObjectId(seg.original_id)
      : diarizationOverlapsTranscript(d, seg) && (seg.turnId === undefined || seg.turnId === d._id);
  const visibleSegments = displaySegments.filter((segment) => {
    if (
      identityFilter === "all" && profileFilter === "all" &&
      minConfidence === 0
    ) return true;
    return diarizations.some((diarization) => {
      if (!matchesTurn(diarization, segment)) {
        return false;
      }
      const display = resolveDiarizationIdentity(diarization);
      const matchesIdentity = identityFilter === "all" ||
        (identityFilter === "matched" &&
          display.selectedResolution === "identified") ||
        (identityFilter === "rejected" &&
          display.selectedResolution === "rejected") ||
        (identityFilter === "uncertain" &&
          display.selectedResolution === "uncertain") ||
        (identityFilter === "ambiguous" &&
          display.selectedResolution === "ambiguous");
      if (!matchesIdentity) return false;
      const relatedProfileIds = new Set([
        display.profile?.id,
        display.evaluatedProfile?.id,
        ...display.candidates.map((candidate) => candidate.id),
      ].filter((id): id is string => Boolean(id)));
      if (
        profileFilter !== "all" &&
        !relatedProfileIds.has(profileFilter)
      ) {
        return false;
      }
      const score = display.score ?? 0;
      return score >= minConfidence;
    });
  });

  return (
    <div className="min-w-0 space-y-4">
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Transcript</h1>
      </div>
      <VoiceProfileContextBar selection={voiceSelection} />

      <form
        className="space-y-4 rounded-lg border bg-card p-4"
        onSubmit={(e) => {
          e.preventDefault();
          handleApplyRange();
        }}
      >
        {formStartDate && formEndDate && (
          <DateRangePicker
            label="Transcript range"
            value={{ start: formStartDate, end: formEndDate }}
            onChange={(value) => {
              setFormStartDate(value.start);
              if (value.end) setFormEndDate(value.end);
            }}
            showAudioTimeline
          />
        )}
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-1 text-sm text-muted-foreground">
            Quick range
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => applyQuickRange("today")}
            disabled={loading || searching}
          >
            Today
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => applyQuickRange("yesterday")}
            disabled={loading || searching}
          >
            Yesterday
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => applyQuickRange("week")}
            disabled={loading || searching}
          >
            Last 7 days
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => applyQuickRange("month")}
            disabled={loading || searching}
          >
            Last 30 days
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={handleGoToLatest15Min}
            disabled={loading || searching}
          >
            Latest 15 min
          </Button>
        </div>
        <details className="rounded-md border bg-muted/20">
          <summary className="cursor-pointer rounded-md px-3 py-2 text-sm font-medium">
            Speaker filters{identityFilter !== "all" || profileFilter !== "all" || minConfidence > 0 ? " (active)" : ""}
          </summary>
          <div className="grid min-w-0 gap-2 border-t p-3 sm:grid-cols-2 lg:grid-cols-3">
            <select
              value={identityFilter}
              onChange={(event) =>
                setIdentityFilter(event.target.value as typeof identityFilter)}
              className="h-10 min-w-0 w-full rounded-md border bg-background px-3 text-sm"
              aria-label="Speaker identity filter"
            >
              <option value="all">All voices</option>
              <option value="matched">
                Contains {selectedProfileName ?? "identified voice"}
              </option>
              <option value="rejected">
                Not {selectedProfileName ?? "selected voice"}
              </option>
              <option value="uncertain">Uncertain</option>
              <option value="ambiguous">Ambiguous candidates</option>
            </select>
            <select
              value={profileFilter}
              onChange={(event) => setProfileFilter(event.target.value)}
              className="h-10 min-w-0 w-full rounded-md border bg-background px-3 text-sm"
              aria-label="Speaker profile filter"
            >
              <option value="all">All profiles</option>
              {visibleProfiles.map(([id, name]) => (
                <option key={id} value={id}>{name}</option>
              ))}
            </select>
            <label className="flex min-h-10 min-w-0 flex-wrap items-center gap-x-3 rounded-md border px-3 py-1.5 text-sm">
              Confidence ≥ {Math.round(minConfidence * 100)}%
              <input
                type="range"
                className="min-w-16 flex-1 accent-primary"
                min="0"
                max="1"
                step="0.05"
                value={minConfidence}
                onChange={(event) => setMinConfidence(Number(event.target.value))}
              />
            </label>
          </div>
        </details>
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search transcript…"
            aria-label="Search transcript"
            className="min-w-0"
          />
          <Button
            type="submit"
            disabled={loading || !formStartDate || !formEndDate || searching}
          >
            {searching ? "Applying…" : "Apply"}
          </Button>
        </div>
      </form>

      {lastSearchedQ && searchError
        ? (
          <div className="border rounded-lg p-8 text-center">
            <p className="text-red-500">Error: {searchError}</p>
          </div>
        )
        : null}

      {!lastSearchedQ && (
        <div className="flex items-center justify-start">
          <Button
            type="button"
            variant="secondary"
            onClick={handleLoadEarlier}
            disabled={loading || loadingTop}
          >
            Load 100 earlier
          </Button>
        </div>
      )}

      <div className="rounded-lg border bg-card">
        {visibleSegments.length === 0
          ? (
            <div className="px-4 py-6 text-center">
              <p className="text-muted-foreground">
                {(lastSearchedQ ? searchSegments : segments).length > 0
                  ? "No segments match the selected speaker filters."
                  : lastSearchedQ
                  ? "No transcript segments match your search in this interval."
                  : "No transcript segments in this interval."}
              </p>
            </div>
          )
          : (
            <div className="divide-y">
              {visibleSegments.map(
                (seg, idx, arr) => {
                  const prev = idx > 0 ? arr[idx - 1] : null;
                  const showGap = prev &&
                    seg.time.getTime() - prev.endTime.getTime() > 3 * 1000;
                  const gapBadge = showGap
                    ? (
                      <div className="absolute left-1/2 -top-0">
                        <Badge
                          variant="secondary"
                          className="text-xs"
                          style={{ transform: "translate(-50%, -14px)" }}
                        >
                          {formatTimeRangeDuration(prev!.endTime, seg.time)}
                        </Badge>
                      </div>
                    )
                    : null;

                  const diarizationsInSegment = diarizations.filter(d => matchesTurn(d, seg));
                  const resolvedDiarizations = diarizationsInSegment.map(
                    (diarization) => ({
                      diarization,
                      display: resolveDiarizationIdentity(diarization),
                    }),
                  );
                  const identifiedSpeakers = Array.from(
                    new Map(
                      resolvedDiarizations
                        .filter(({ display }) =>
                          display.resolution === "identified" &&
                          display.profile
                        )
                        .map((resolved) => [
                          resolved.display.profile!.id,
                          resolved,
                        ]),
                    ).values(),
                  );

                  return (
                    <div key={idx} className="relative px-3 py-3 sm:px-4">
                      {gapBadge}
                      <div className="flex gap-3">
                        <div className="flex flex-col gap-1 items-center pt-1">
                          {resolvedDiarizations.map(({
                            diarization,
                            display,
                          }, diarIdx) => {
                            const color = display.profile?.color ||
                              display.evaluatedProfile?.color ||
                              embeddingToColor(diarization.embedding) ||
                              "#eab308";
                            return (
                              <Tooltip key={`${diarization._id}-${diarIdx}`}>
                                <TooltipTrigger asChild>
                                  <div
                                    className="w-2 h-2 rounded-full cursor-help flex-shrink-0"
                                    style={{ backgroundColor: color }}
                                  />
                                </TooltipTrigger>
                                <TooltipContent>
                                  <div className="space-y-2">
                                    <div className="font-semibold">
                                      Diarization
                                    </div>
                                    <div>
                                      Voice: {display.label}
                                      {display.profile?.archived
                                        ? " (archived)"
                                        : ""}
                                    </div>
                                    {display.score !== null && (
                                      <div>
                                        Match: {Math.round(
                                          display.score * 100,
                                        )}%
                                      </div>
                                    )}
                                    <div className="text-xs">
                                      <div>
                                        Start: {formatTime(
                                          diarization.start,
                                          timeFormat,
                                        )}
                                      </div>
                                      <div>
                                        End: {formatTime(
                                          diarization.end,
                                          timeFormat,
                                        )}
                                      </div>
                                    </div>
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        const diarizationId =
                                          diarization._id instanceof ObjectId
                                            ? diarization._id.toString()
                                            : String(diarization._id);
                                        navigate(
                                          withVoiceProfile(
                                            `/diarizations/${diarizationId}`,
                                            selectedProfileId,
                                          ),
                                        );
                                      }}
                                      className="w-full mt-2"
                                    >
                                      Go to diarization
                                    </Button>
                                  </div>
                                </TooltipContent>
                              </Tooltip>
                            );
                          })}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="mb-1 flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => handlePlayFromSegment(seg.time)}
                              className="inline-flex size-8 items-center justify-center rounded-md border bg-card text-primary hover:bg-accent"
                              title="Play from here"
                            >
                              <svg
                                className="size-3.5"
                                fill="currentColor"
                                viewBox="0 0 16 16"
                              >
                                <path d="M3 2v12l10-6L3 2z" />
                              </svg>
                            </button>
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
                              <span>{formatTime(seg.time, timeFormat)}</span>
                              <span>
                                {formatTimeRangeDuration(seg.time, seg.endTime)}
                              </span>
                              {lastSearchedQ && (
                                <>
                                  <button
                                    type="button"
                                    className="ml-2 text-primary hover:underline"
                                    onClick={() => {
                                      const center = seg.time.getTime();
                                      const offset = 5 * 60 * 1000;
                                      setQ("");
                                      setLastSearchedQ("");
                                      setSearchSegments([]);
                                      setSegments([]);
                                      navigate(
                                        withVoiceProfile(
                                          `?start=${center - offset}&end=${
                                            center + offset
                                          }`,
                                          selectedProfileId,
                                        ),
                                      );
                                    }}
                                  >
                                    Context
                                  </button>
                                  <button
                                    type="button"
                                    className="ml-2 text-primary hover:underline disabled:cursor-wait disabled:opacity-50"
                                    disabled={openingConversationKey ===
                                      `full-${seg.time.getTime()}-${seg.endTime.getTime()}`}
                                    onClick={() =>
                                      handleOpenFullConversation(seg)}
                                  >
                                    {openingConversationKey ===
                                        `full-${seg.time.getTime()}-${seg.endTime.getTime()}`
                                      ? "Opening…"
                                      : "Full conversation"}
                                  </button>
                                  <button
                                    type="button"
                                    className="ml-2 font-medium text-primary hover:underline disabled:cursor-wait disabled:opacity-50"
                                    disabled={openingConversationKey ===
                                      `summary-${seg.time.getTime()}-${seg.endTime.getTime()}`}
                                    onClick={() =>
                                      handleOpenConversationObject(seg)}
                                  >
                                    {openingConversationKey ===
                                        `summary-${seg.time.getTime()}-${seg.endTime.getTime()}`
                                      ? "Opening…"
                                      : "Conversation & summary"}
                                  </button>
                                </>
                              )}
                            </div>
                            {Array.from(new Set(diarizationsInSegment.map(d => numbers.get(d)))).map(n =>
                              n && <Badge key={n} variant="secondary">Speaker {n}</Badge>
                            )}
                            {identifiedSpeakers.map(({
                              diarization,
                              display,
                            }) => (
                              <SpeakerBadge
                                key={display.profile!.id}
                                name={`${display.profile!.name}${
                                  display.profile!.archived ? " (archived)" : ""
                                } · ${diarization.speakerIdentity?.source === "manual_projection"
                                  ? "confirmed" : diarization.speakerIdentity?.validity === "provisional"
                                  ? "pilot" : diarization.speakerIdentity?.state || diarization.speakerIdentity?.resolution || diarization.speakerIdentity?.identityState
                                  ? "auto" : "legacy suggestion"}`}
                                similarity={display.score ?? undefined}
                                color={display.profile!.color ||
                                  embeddingToColor(diarization.embedding) ||
                                  "#6b7280"}
                              />
                            ))}
                            {Array.from(
                              new Map(
                                resolvedDiarizations
                                  .filter(({ display }) =>
                                    display.resolution !== "identified" &&
                                    display.resolution !== "unclassified"
                                  )
                                  .map(({ display }) => [
                                    `${display.resolution}:${display.label}`,
                                    display,
                                  ]),
                              ).values(),
                            ).map((display) => (
                              <Badge
                                key={`${display.resolution}:${display.label}`}
                                variant="outline"
                                className={display.resolution === "rejected"
                                  ? "border-slate-400 text-slate-600"
                                  : display.resolution === "ambiguous"
                                  ? "border-violet-500 text-violet-700"
                                  : "border-amber-500 text-amber-700"}
                              >
                                {display.label}
                              </Badge>
                            ))}
                          </div>
                          <div className="max-w-prose whitespace-pre-wrap break-words text-base leading-relaxed">
                            {seg.inferred && <Badge variant="outline">Estimated alignment</Badge>}
                            {seg.overlap && <Badge variant="outline">Multiple turns</Badge>}
                            {lastSearchedQ
                              ? renderHighlightedText(seg.text, lastSearchedQ)
                              : seg.text}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                },
              )}
            </div>
          )}
      </div>

      {!lastSearchedQ && (
        <div className="flex items-center justify-end">
          <Button
            type="button"
            variant="secondary"
            onClick={handleLoadLater}
            disabled={loading || loadingBottom}
          >
            Load 100 later
          </Button>
        </div>
      )}
    </div>
  );
};

export default TranscriptPage;
