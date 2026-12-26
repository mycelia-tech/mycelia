import { listSpeakerTurns, speakerNumbers } from "@myceliasdk/word-alignment.ts";
import { callResource } from "@/lib/api";
import { normalizeObjectId } from "@/lib/diarization";
import type { DiarizationCoverageState } from "@/lib/diarizationCoverage";
import {
  resolveSpeakerIdentityDisplay,
  type LegacyMatchedSpeakerDisplayInput,
  type SpeakerIdentityDisplayInput,
  type SpeakerProfileDisplay,
} from "@/lib/speakerIdentityDisplay";

export interface ConversationTurn {
  _id: unknown;
  original_id?: unknown;
  original?: unknown;
  start: string | Date;
  end: string | Date;
  speaker?: string;
  runId?: string;
  speakerIdentity?: SpeakerIdentityDisplayInput & { validity?: string; excludedProfileIds?: unknown[] };
  matched_speaker?: LegacyMatchedSpeakerDisplayInput & { method?: string };
}

export function conversationTurnLabel(turn: ConversationTurn, profiles: Map<string, SpeakerProfileDisplay>, primaryId: string | null, number?: number) {
  const identity = turnIdentityLabel(turn, profiles, primaryId);
  if (number == null) return identity ?? "Speaker · unassigned";
  return identity ? `Speaker ${number} · ${identity}` : `Speaker ${number}`;
}

function turnIdentityLabel(turn: ConversationTurn, profiles: Map<string, SpeakerProfileDisplay>, primaryId: string | null) {
  if (turn.speakerIdentity?.validity === "stale") return "Needs reclassification";
  const current = turn.speakerIdentity;
  if (!(current?.state || current?.identityState || current?.resolution || current?.modelSetId) && turn.matched_speaker?.profile_id) {
    const id = normalizeObjectId(turn.matched_speaker.profile_id);
    const name = profiles.get(id ?? "")?.name ?? turn.matched_speaker.name ?? "Speaker";
    return `${name} · ${turn.matched_speaker.method === "manual" ? "legacy manual label" : "legacy suggestion"}`;
  }
  const identity = resolveSpeakerIdentityDisplay({
    identity: turn.speakerIdentity, legacyMatchedSpeaker: turn.matched_speaker, profiles,
  });
  if (identity.resolution === "identified" && identity.profile) {
    const manual = turn.speakerIdentity?.validity === "manual" || turn.speakerIdentity?.source === "manual_projection";
    const basis = manual ? "confirmed" : turn.speakerIdentity?.validity === "provisional" ? "pilot" : "auto";
    return `${identity.profile.name}${identity.profile.id === primaryId ? " (me)" : ""} · ${basis}`;
  }
  if (identity.resolution === "ambiguous" || identity.resolution === "uncertain") {
    const candidates = identity.candidates.map((candidate) => candidate.name);
    return candidates.length ? `Needs review · ${candidates.join(" / ")}` : "Needs review";
  }
  if (identity.resolution === "rejected" && current?.source === "manual_projection") {
    const excluded = (current.excludedProfileIds ?? []).map(normalizeObjectId);
    if (primaryId && excluded.includes(primaryId)) return "Other voice · confirmed not me";
  }
  if (identity.resolution === "rejected") return "Unidentified voice";
  return null;
}

export function overlappingSpeakerTurns(turns: ConversationTurn[], source: string | null, start: Date, end: Date) {
  if (!source || !(start < end)) return [];
  return turns.filter((turn) =>
    normalizeObjectId(turn.original_id ?? turn.original) === source &&
    +new Date(turn.start) < +end && +new Date(turn.end) > +start
  );
}

type Coverage = {
  buckets: { counts: Partial<Record<DiarizationCoverageState, number>> }[];
  buildingRuns: unknown[];
};

export function conversationProcessingStatus(coverage: Coverage) {
  const states = [
    ["diarized", "processed"], ["processing", "processing"],
    ["pending", "pending"], ["needs_attention", "need attention"],
  ] as const;
  const counts = states.map(([state, label]) => ({
    count: coverage.buckets.reduce((total, bucket) => total + (bucket.counts[state] ?? 0), 0),
    label,
  }));
  const parts = counts.filter(({ count }) => count > 0).map(({ count, label }) => `${count} ${label}`);
  if (coverage.buildingRuns.length) parts.push("rebuilding");
  return parts.length ? `Audio chunks · ${parts.join(" · ")}` : "";
}

export async function loadConversationCoverage(start: Date, end: Date) {
  return await callResource("speaker-segments", {
    action: "coverage", start, end, bucketMs: 86_400_000,
  }) as Coverage;
}

export function turnNumbers<T extends ConversationTurn>(turns: T[]) {
  return speakerNumbers(turns, turn => ({
    source: normalizeObjectId(turn.original_id ?? turn.original),
    runId: turn.runId,
    speaker: turn.speaker,
  }));
}

export async function loadConversationTurns(start: Date, end: Date, selectedProfileId?: string | null) {
  return await listSpeakerTurns<ConversationTurn>(+start, +end, async (start, end, limit) => {
    const response = await callResource("speaker-segments", {
      action: "list", start, end, view: "timeline", limit,
      ...(selectedProfileId ? { selectedProfileId } : {}),
    }) as { segments: ConversationTurn[] };
    return response.segments;
  });
}
