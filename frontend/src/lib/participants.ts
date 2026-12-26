import { searchVoicePage } from "@myceliasdk/voice-search.ts";
import { callResource } from "@/lib/api";

export type VoiceQuality = {
  model: string;
  speech: number;
  background: number;
  overall: number;
};
export type QualityPreview = {
  quality?: VoiceQuality;
  excluded?: "duration" | "overlap" | "multiple";
  segmentId?: string;
};
export type Clip = {
  id: string;
  originalId: string;
  start: string | Date;
  end: string | Date;
  confirmed: boolean;
  text?: string;
  context?: boolean;
  similarProfileId?: string;
};
export type ConversationMatch = {
  id: string;
  name: string;
  turnIds: string[];
  timeOnly?: boolean;
};
export type ActivityPage = {
  clips: Clip[];
  conversations: ConversationMatch[];
  next: string | null;
};
export type DiscoveryPage = { groups: Clip[][]; next: string | null };
export type SavedVoiceSample = {
  _id: unknown;
  filename: string;
  metadata?: {
    profile_id?: string;
    duration?: number;
    source_start?: string;
    source_end?: string;
    source_original_id?: string;
    voiceQuality?: VoiceQuality;
  };
};

export function mergeParticipantPages(pages: ActivityPage[]) {
  const conversations = new Map<string, ConversationMatch>();
  const clips = new Map<string, Clip>();
  for (const page of pages) {
    for (const clip of page.clips) clips.set(clip.id, clip);
    for (const item of page.conversations) {
      const previous = conversations.get(item.id);
      const ids = new Set([...(previous?.turnIds ?? []), ...item.turnIds]);
      conversations.set(item.id, { ...item, turnIds: [...ids] });
    }
  }
  const ordered = Array.from(clips.values()).sort((a, b) =>
    +new Date(b.start) - +new Date(a.start)
  );
  return { clips: ordered, conversations: Array.from(conversations.values()) };
}

export function sampleCandidate(clip: Clip, saved: SavedVoiceSample[]) {
  const start = +new Date(clip.start);
  const end = +new Date(clip.end);
  return end - start >= 9010 && end - start <= 45000 &&
    !saved.some(({ metadata }) =>
      metadata?.source_original_id === clip.originalId &&
      metadata.source_start && metadata.source_end &&
      +new Date(metadata.source_start) < end &&
      +new Date(metadata.source_end) > start
    );
}

export const qualityThresholds = { overall: 3, speech: 3.3, background: 3.5 };
export const qualityMetrics = ["overall", "speech", "background"] as const;

export function validQuality(quality?: VoiceQuality): quality is VoiceQuality {
  return quality?.model === "dnsmos-p835" &&
    qualityMetrics.every((key) => Number.isFinite(quality[key]));
}

export function suggestedSample(quality?: VoiceQuality) {
  return validQuality(quality) &&
    qualityMetrics.every((key) => quality[key] >= qualityThresholds[key]);
}

export function qualityPreview(target: "sample" | "segment", id: string) {
  return {
    queryKey: ["voice-quality", target, id],
    queryFn: () =>
      callResource("speaker-segments", {
        action: "voice-quality",
        target,
        id,
      }) as Promise<QualityPreview>,
    staleTime: 30 * 60_000,
    retry: false,
  };
}

export function clipUrl(clip: Clip) {
  return "/api/audio/wav?" + new URLSearchParams({
    original_id: clip.originalId,
    start: new Date(clip.start).toISOString(),
    end: new Date(clip.end).toISOString(),
  });
}

export function timelineUrl(profileId: string, clip?: Clip) {
  const query = new URLSearchParams({ profileId, speakerIdentity: "selected" });
  if (clip) {
    query.set("start", String(+new Date(clip.start) - 15000));
    query.set("end", String(+new Date(clip.end) + 15000));
  }
  return "/timeline?" + query;
}

export function voiceSearch(
  query: string,
  day: string,
  confirmed: boolean,
  timedOnly = false,
) {
  const from = new Date(day + "T00:00:00");
  const until = new Date(from);
  until.setDate(until.getDate() + 1);
  return {
    query: query.trim().slice(0, 512),
    confirmed,
    timedOnly,
    ...(day && Number.isFinite(+from) ? { from: +from, until: +until } : {}),
  };
}

export function filterActivity(
  activity: ReturnType<typeof mergeParticipantPages>,
  query: string,
  day: string,
  confirmed: boolean,
  timedOnly = false,
) {
  return searchVoicePage(
    activity,
    voiceSearch(query, day, confirmed, timedOnly),
  );
}
