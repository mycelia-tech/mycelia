import { useQuery } from "@tanstack/react-query";
import { callResource } from "@/lib/api";
import {
  type QualityPreview,
  qualityPreview,
  type VoiceQuality,
} from "@/lib/participants";
import { QualityGuide, QualityScores } from "./SampleQuality";

type Profile = { id: string; name: string; revision?: number };
export type ReviewScores = {
  quality: VoiceQuality;
  similarity?: number;
  revision: number;
  profileId: string;
};

export function TurnSimilarity(
  { segmentId, profile }: { segmentId: string; profile: Profile },
) {
  const result = useQuery({
    queryKey: ["turn-similarity", segmentId, profile.id, profile.revision],
    queryFn: () =>
      callResource("speaker-segments", {
        action: "turn-similarity",
        segmentId,
        profileId: profile.id,
      }) as Promise<{ similarity: number | null; revision?: number }>,
    retry: false,
    staleTime: 30_000,
  });
  const score = result.data;
  return (
    <span className="text-xs tabular-nums text-muted-foreground">
      {result.isPending
        ? "Comparing…"
        : score?.similarity == null
        ? "Similarity unavailable"
        : "Similarity " + score.similarity.toFixed(3)}
      {" · "}
      {profile.name}
      {score?.similarity != null && score.revision != null &&
        " v" + score.revision}
    </span>
  );
}

export function SelectionQuality(
  { segmentId, originalId, start, end, profile, review }: {
    segmentId?: string;
    originalId: string;
    start: Date;
    end: Date;
    profile?: Profile | null;
    review?: ReviewScores;
  },
) {
  const snapshot = review && review.profileId === profile?.id
    ? review
    : undefined;
  const duration = +end - +start;
  const inRange = duration >= 9010 && duration <= 45000;
  const preview = useQuery({
    ...(segmentId ? qualityPreview("segment", segmentId) : {
      queryKey: ["selection-quality", originalId, +start, +end],
      queryFn: () =>
        callResource("speaker-segments", {
          action: "selection-quality",
          originalId,
          start,
          end,
        }) as Promise<QualityPreview>,
      staleTime: 30 * 60_000,
      retry: false,
    }),
    enabled: !snapshot && inRange,
  });
  const quality = snapshot?.quality ?? preview.data?.quality;
  const exact = segmentId ?? preview.data?.segmentId;
  const excluded = !inRange ? "duration" : preview.data?.excluded;
  return (
    <div className="space-y-2 text-xs" aria-live="polite">
      {excluded
        ? (
          <p className="text-amber-700 dark:text-amber-400">
            {excluded === "duration"
              ? "For quality scoring, select 9.01–45 seconds."
              : excluded === "multiple"
              ? "Multiple turns in this selection. Choose one turn."
              : "Overlapping speaker intervals. Choose a clean turn."}
          </p>
        )
        : quality
        ? <QualityScores quality={quality} />
        : preview.isFetching
        ? <p>Measuring quality…</p>
        : (
          <button
            type="button"
            className="underline"
            onClick={() => void preview.refetch()}
          >
            Quality unavailable · Retry
          </button>
        )}
      {profile && (
        <div>
          {snapshot
            ? snapshot.similarity != null && (
              <span className="text-muted-foreground tabular-nums">
                Similarity {snapshot.similarity.toFixed(3)} · {profile.name}
                {" "}
                v{snapshot.revision} at review
              </span>
            )
            : exact
            ? <TurnSimilarity segmentId={exact} profile={profile} />
            : quality && (
              <span className="text-muted-foreground">
                Similarity requires an exact speaker interval.
              </span>
            )}
        </div>
      )}
      <QualityGuide />
    </div>
  );
}
