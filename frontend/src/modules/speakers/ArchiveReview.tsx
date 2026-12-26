import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronLeft, ChevronRight, Headphones } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { WaveformPlayer } from "@/components/audio/WaveformPlayer";
import { QualityGuide, QualityScores } from "@/components/voice/SampleQuality";
import { AddTimelineVoiceSampleDialog } from "@/components/voice/AddTimelineVoiceSampleDialog";
import { callResource } from "@/lib/api";
import { normalizeObjectId } from "@/lib/diarization";
import {
  type Clip,
  clipUrl,
  sampleCandidate,
  type SavedVoiceSample,
  type VoiceQuality,
} from "@/lib/participants";
import type { VoiceProfile } from "@/lib/voiceIdentity";
import { Identify } from "./ParticipantClips";

type Example = Clip & {
  unavailable?: boolean;
  skipped?: boolean;
  excluded?: boolean;
  profileId?: string;
  quality?: VoiceQuality;
  similarity?: number;
};
type Review = {
  id: string;
  profileId: string;
  profileRevision: number;
  groups: Example[][];
  samples: Example[];
};
const reviewKey = ["archive-review"];
export function useArchiveReview() {
  return useQuery({
    queryKey: reviewKey,
    queryFn: () =>
      callResource("speaker-segments", { action: "archive-review" }) as Promise<
        Review | null
      >,
    staleTime: 30000,
    retry: 1,
  });
}

function status(
  clip: Example,
  profiles: VoiceProfile[],
  target?: string,
  saved?: SavedVoiceSample[],
) {
  if (clip.unavailable) return "No longer active";
  if (target && saved && !sampleCandidate(clip, saved)) {
    return "Already sampled";
  }
  if (clip.excluded) return "Excluded by review";
  if (clip.profileId && clip.profileId !== target) {
    const name = profiles.find((p) =>
      normalizeObjectId(p._id) === clip.profileId
    )?.name;
    return (clip.confirmed ? "Confirmed · " : "Identified · ") +
      (name ?? "Speaker");
  }
  if (clip.skipped) return "Skipped";
  return null;
}

export function ArchiveReview(
  { profiles, personal }: { profiles: VoiceProfile[]; personal: boolean },
) {
  const query = useArchiveReview();
  if (query.isError) {
    return (
      <Button onClick={() => void query.refetch()}>
        Queue unavailable · Retry
      </Button>
    );
  }
  if (query.isLoading) return <p>Loading review…</p>;
  if (!query.data) return <p>No archive review available.</p>;
  return (
    <ReviewList
      key={query.data.id + String(personal)}
      review={query.data}
      profiles={profiles}
      personal={personal}
    />
  );
}

function ReviewList(
  { review, profiles, personal }: {
    review: Review;
    profiles: VoiceProfile[];
    personal: boolean;
  },
) {
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [selected, setSelected] = useState<Example>();
  const [expanded, setExpanded] = useState<string>();
  const target = personal ? review.profileId : undefined;
  const me = profiles.find((p) =>
    normalizeObjectId(p._id) === target && p.is_primary
  );
  const saved = useQuery({
    queryKey: ["voice_samples"],
    queryFn: () =>
      callResource("fs", {
        action: "find",
        bucket: "voice_samples",
        query: {},
      }) as Promise<SavedVoiceSample[]>,
    enabled: personal,
  });
  const skip = useMutation({
    mutationFn: (clip: Example) =>
      callResource("speaker-segments", {
        action: "skip-archive-clip",
        reviewId: review.id,
        segmentId: clip.id,
        skipped: !clip.skipped,
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: reviewKey }),
    onError: (error) => toast.error(error.message),
  });
  const check = async (clip: Example) => {
    const fresh = await client.fetchQuery({
      queryKey: reviewKey,
      staleTime: 0,
      queryFn: () =>
        callResource("speaker-segments", {
          action: "archive-review",
        }) as Promise<Review | null>,
    });
    const item = (personal ? fresh?.samples : fresh?.groups.flat())?.find((x) =>
      x.id === clip.id
    );
    const files = personal
      ? await saved.refetch({ throwOnError: true })
      : undefined;
    if (
      !item || fresh?.id !== review.id || item.originalId !== clip.originalId ||
      +new Date(item.start) !== +new Date(clip.start) ||
      +new Date(item.end) !== +new Date(clip.end) ||
      status(item, profiles, target, files?.data)
    ) {
      throw new Error("This clip changed. Check its current status.");
    }
  };
  const state = (clip: Example) => status(clip, profiles, target, saved.data);
  const groups = review.groups;
  const count = groups.length;
  const pending = groups.map((group) => group.filter((c) => !state(c)).length);
  const requested = Number(params.get("candidate"));
  const index =
    Number.isInteger(requested) && requested > 0 && requested <= count
      ? requested - 1
      : Math.max(0, pending.findIndex(Boolean));
  const clips = personal ? review.samples : groups[index] ?? [];
  const jump = (i: number) => {
    const next = new URLSearchParams(params);
    next.set("candidate", String(i + 1));
    setParams(next, { replace: true });
    setExpanded(undefined);
  };
  const nextOpen = pending.findIndex((n, i) => n > 0 && i > index);
  const nextPending = nextOpen >= 0
    ? nextOpen
    : pending.findIndex((n, i) => n > 0 && i < index);
  const total = personal ? clips.length : groups.flat().length;
  const left = personal
    ? clips.filter((c) => !state(c)).length
    : pending.reduce((a, b) => a + b, 0);
  const current = expanded ?? clips.find((c) => !state(c))?.id;
  return (
    <div className="space-y-4">
      <header className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-xl font-semibold">
            {personal ? "My samples" : "Candidate voices"}
          </h2>
          <span className="text-xs text-muted-foreground">
            {left} of {total} clips left
          </span>
        </div>
        <p className="text-sm text-muted-foreground">
          {personal
            ? "Listen for your voice alone. Saving a sample rebuilds your profile."
            : "Similar voices can belong to different people. Confirm each clip separately."}
        </p>
        <QualityGuide />
        <progress
          aria-label="Review progress"
          className="block h-1 w-full accent-primary"
          value={total - left}
          max={total || 1}
        />
      </header>
      {personal
        ? (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-medium">
              {me?.name ?? "Profile unavailable"} · v{review.profileRevision}
              {" "}
              at review
            </span>
            {saved.isError && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => void saved.refetch()}
              >
                Check saved samples again
              </Button>
            )}
            {me && (
              <Link
                className="ml-auto underline"
                to={"/speakers?profileId=" + target + "&tab=samples"}
              >
                Saved samples
              </Link>
            )}
          </div>
        )
        : (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              aria-label="Previous candidate"
              size="icon"
              variant="outline"
              disabled={!index}
              onClick={() => jump(index - 1)}
            >
              <ChevronLeft className="size-4" />
            </Button>
            <select
              className="max-w-full rounded-md border bg-background p-2 text-sm"
              aria-label="Candidate voice"
              value={index}
              onChange={(e) => jump(Number(e.target.value))}
            >
              {groups.map((_, i) => (
                <option value={i} key={i}>
                  Candidate {i + 1} / {count}
                  {!pending[i]
                    ? " · Done"
                    : pending[i] < groups[i].length
                    ? " · In progress"
                    : ""}
                </option>
              ))}
            </select>
            <Button
              aria-label="Next candidate"
              size="icon"
              variant="outline"
              disabled={index >= count - 1}
              onClick={() => jump(index + 1)}
            >
              <ChevronRight className="size-4" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={nextPending < 0}
              onClick={() => jump(nextPending)}
            >
              Next pending
            </Button>
          </div>
        )}
      <div className="space-y-3">
        {clips.map((clip, i) => {
          const label = state(clip);
          const open = current === clip.id;
          if (clip.unavailable) {
            return <p key={clip.id}>Clip {i + 1} · No longer active</p>;
          }
          return (
            <article
              key={clip.id}
              className={"rounded-xl border p-3 " +
                (open ? "border-primary/60 bg-muted/20" : "")}
            >
              <button
                type="button"
                className="flex w-full flex-wrap items-center gap-2 text-left text-sm"
                aria-expanded={open}
                onClick={() => setExpanded(open ? "" : clip.id)}
              >
                <Headphones className="size-4 text-primary" />
                <span className="font-medium">Clip {i + 1}</span>
                <span>{new Date(clip.start).toLocaleString()}</span>
                <span className="text-muted-foreground">
                  {((+new Date(clip.end) - +new Date(clip.start)) / 1000)
                    .toFixed(1)} s
                </span>
                {label && (
                  <span className="ml-auto inline-flex items-center gap-1 rounded bg-muted px-2 py-1 text-xs">
                    {clip.confirmed && <Check className="size-3" />}
                    {label}
                  </span>
                )}
              </button>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                {clip.quality && <QualityScores quality={clip.quality} />}
                {personal && clip.similarity != null && (
                  <span className="text-xs text-muted-foreground">
                    Similarity {clip.similarity.toFixed(3)}
                  </span>
                )}
              </div>
              {open && (
                <div className="mt-3 space-y-3">
                  <WaveformPlayer showSignal audioUrl={clipUrl(clip)} />
                  <div className="flex flex-wrap items-center gap-2">
                    {!label && (personal
                      ? (
                        <Button
                          size="sm"
                          disabled={!me || !saved.data || saved.isError}
                          onClick={() => setSelected(clip)}
                        >
                          Confirm & add sample…
                        </Button>
                      )
                      : (
                        <Identify
                          clip={clip}
                          profiles={profiles}
                          beforeConfirm={() => check(clip)}
                        />
                      ))}
                    {(!label || label === "Skipped") && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={skip.isPending}
                        onClick={() => skip.mutate(clip)}
                      >
                        {clip.skipped ? "Restore" : "Skip"}
                      </Button>
                    )}
                    <Link
                      className="ml-auto text-xs underline"
                      to={"/diarizations/" + clip.id +
                        (personal ? "?profileId=" + review.profileId : "")}
                    >
                      Open interval
                    </Link>
                  </div>
                </div>
              )}
            </article>
          );
        })}
      </div>
      {selected && me && (
        <AddTimelineVoiceSampleDialog
          open
          onOpenChange={(open) => {
            if (!open) setSelected(undefined);
          }}
          segmentId={selected.id}
          reviewScores={selected.quality && {
            quality: selected.quality,
            similarity: selected.similarity,
            revision: review.profileRevision,
            profileId: review.profileId,
          }}
          fixedProfile={{
            id: review.profileId,
            name: me.name,
            isPrimary: true,
          }}
          beforeSave={() => check(selected)}
          startDate={new Date(selected.start)}
          endDate={new Date(selected.end)}
          originalId={selected.originalId}
          source="review_selection"
        />
      )}
    </div>
  );
}
