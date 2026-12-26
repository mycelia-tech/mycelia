import { TurnSimilarity } from "@/components/voice/SelectionQuality";
import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQueries, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { WaveformPlayer } from "@/components/audio/WaveformPlayer";
import { AddTimelineVoiceSampleDialog } from "@/components/voice/AddTimelineVoiceSampleDialog";
import { QualityGuide, QualityScores } from "@/components/voice/SampleQuality";
import { callResource } from "@/lib/api";
import { normalizeObjectId } from "@/lib/diarization";
import { voiceIdentityKeys, type VoiceProfile } from "@/lib/voiceIdentity";
import {
  type Clip,
  clipUrl,
  qualityPreview,
  sampleCandidate,
  type SavedVoiceSample,
  suggestedSample,
  timelineUrl,
} from "@/lib/participants";
import { useTrackVisibilityStore } from "@/stores/trackVisibilityStore";

export function SpeakerTimelineLink(
  { profileId, clip }: { profileId: string; clip?: Clip },
) {
  return (
    <Link
      className="text-sm font-medium text-primary hover:underline"
      to={timelineUrl(profileId, clip)}
      onClick={() =>
        useTrackVisibilityStore.getState().setTrackVisible(
          "diarizations",
          true,
        )}
    >
      Timeline
    </Link>
  );
}

export function Listen(
  { clip, profileId }: { clip: Clip; profileId?: string },
) {
  const [open, setOpen] = useState(false);
  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer text-sm">
        Listen · {new Date(clip.start).toLocaleString()} ·{" "}
        {((+new Date(clip.end) - +new Date(clip.start)) / 1000).toFixed(1)} s
      </summary>
      {open && (
        <div className="mt-2 space-y-2">
          <WaveformPlayer showSignal audioUrl={clipUrl(clip)} />
          <Link
            className="text-xs underline"
            to={`/diarizations/${clip.id}` +
              (profileId ? "?profileId=" + profileId : "")}
          >
            Open speaker interval
          </Link>
        </div>
      )}
    </details>
  );
}

export function Identify(
  { clip, profiles, beforeConfirm }: {
    clip: Clip;
    profiles: VoiceProfile[];
    beforeConfirm?: () => Promise<void>;
  },
) {
  const client = useQueryClient();
  const [target, setTarget] = useState("");
  const [name, setName] = useState("");
  const assign = useMutation({
    mutationFn: async () => {
      await beforeConfirm?.();
      let profileId = target;
      if (target === "new") {
        const created = await callResource("speaker-segments", {
          action: "create-profile-from-segments",
          name: name.trim(),
          segmentIds: [clip.id],
        }) as VoiceProfile;
        profileId = normalizeObjectId(created._id)!;
        setTarget(profileId);
        await client.invalidateQueries({
          queryKey: voiceIdentityKeys.profiles,
        });
      }
      await callResource("speaker-segments", {
        action: "annotate",
        segmentId: clip.id,
        originalId: clip.originalId,
        start: new Date(clip.start),
        end: new Date(clip.end),
        profileId,
      });
    },
    onSuccess: () => {
      toast.success("Speaker confirmed for this interval");
      for (
        const key of [
          "archive-review",
          "discover-voices",
          "participant-activity",
          "conversation-speaker-turns",
          "speaker-timeline-summary",
          "speaker-identity-status",
          "speaker_profiles",
        ]
      ) {
        void client.invalidateQueries({ queryKey: [key] });
      }
    },
    onError: (error) => toast.error(error.message),
  });
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        aria-label="Identify this interval"
        disabled={assign.isPending}
        value={target}
        onChange={(e) => setTarget(e.target.value)}
        className="min-w-0 max-w-full rounded-md border bg-background p-2 text-sm"
      >
        <option value="">Choose speaker</option>
        <option value="new">+ New speaker</option>
        {profiles.map((profile) => (
          <option
            key={normalizeObjectId(profile._id)}
            value={normalizeObjectId(profile._id)!}
          >
            {profile.name}
          </option>
        ))}
      </select>
      {target === "new" && (
        <Input
          className="max-w-52"
          aria-label="New speaker name"
          placeholder="Speaker name"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      )}
      <Button
        size="sm"
        disabled={!target || (target === "new" && !name.trim()) ||
          assign.isPending || assign.isSuccess}
        onClick={() => assign.mutate()}
      >
        {target === "new" ? "Create & confirm clip" : "Confirm clip"}
      </Button>
    </div>
  );
}

export function DiscoveryGroup(
  { group, profiles }: { group: Clip[]; profiles: VoiceProfile[] },
) {
  const [index, setIndex] = useState(0);
  const current = Math.min(index, group.length - 1);
  const clip = group[current];
  const similar = profiles.find((profile) =>
    normalizeObjectId(profile._id) === clip.similarProfileId
  );
  return (
    <div className="grid gap-3 border-b py-4 last:border-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="text-sm">
          {group.length > 1 ? `${group.length} similar clips` : "Single clip"}
        </strong>
        {group.length > 1 && (
          <div className="flex items-center gap-2 text-xs">
            <Button
              variant="outline"
              size="sm"
              disabled={!current}
              onClick={() => setIndex(current - 1)}
            >
              Previous
            </Button>
            {current + 1} / {group.length}
            <Button
              variant="outline"
              size="sm"
              disabled={current + 1 === group.length}
              onClick={() => setIndex(current + 1)}
            >
              Next
            </Button>
          </div>
        )}
      </div>
      {similar && (
        <Link
          className="text-xs underline"
          to={`/speakers?profileId=${clip.similarProfileId}&tab=samples`}
        >
          Sounds similar to {similar.name} · Compare samples
        </Link>
      )}
      <Listen key={clip.id} clip={clip} />
      <Identify key={"assign" + clip.id} clip={clip} profiles={profiles} />
    </div>
  );
}

export function SampleSuggestions(
  { clips, saved, profile }: {
    clips: Clip[];
    saved: SavedVoiceSample[];
    profile?: { id: string; name: string; revision?: number };
  },
) {
  const profileId = profile?.id;
  const [count, setCount] = useState(5);
  const [selected, setSelected] = useState<Clip>();
  const candidates = clips.filter((clip) => sampleCandidate(clip, saved));
  const checked = candidates.slice(0, count);
  const results = useQueries({
    queries: checked.map((clip) => qualityPreview("segment", clip.id)),
  });
  const suggestions = checked.flatMap((clip, i) => {
    const quality = results[i].data?.quality;
    return quality && suggestedSample(quality) ? [{ clip, quality }] : [];
  }).sort((a, b) => b.quality.overall - a.quality.overall);
  const errors = results.filter((item) => item.isError);
  const pending = results.filter((item) => item.isFetching).length;
  const excluded = checked.flatMap((clip, index) => {
    const preview = results[index].data;
    return preview && !suggestedSample(preview.quality)
      ? [{ clip, preview }]
      : [];
  });
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">
          Suggested samples · {suggestions.length}
        </h3>
        <span className="text-xs text-muted-foreground">
          {results.filter((item) => item.isSuccess).length} /{" "}
          {candidates.length} checked
        </span>
      </div>
      <QualityGuide />
      {pending > 0 && <p className="text-sm">Measuring {pending} clips…</p>}
      {errors.length > 0 && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => errors.forEach((item) => void item.refetch())}
        >
          Retry {errors.length} failed checks
        </Button>
      )}
      {!pending && !suggestions.length && (
        <p className="text-sm text-muted-foreground">
          No qualifying samples in the checked clips.
        </p>
      )}
      {excluded.length > 0 && (
        <details className="text-sm text-muted-foreground">
          <summary className="cursor-pointer">
            Below criteria · {excluded.length}
          </summary>
          {excluded.map(({ clip, preview }) => {
            return (
              <div key={clip.id} className="grid gap-1 border-b py-2">
                <Link
                  className="underline"
                  to={`/diarizations/${clip.id}` +
                    (profileId ? "?profileId=" + profileId : "")}
                >
                  {new Date(clip.start).toLocaleString()}
                </Link>
                {preview.quality
                  ? <QualityScores quality={preview.quality} />
                  : preview.excluded === "overlap"
                  ? "Overlapping speech"
                  : "Outside duration range"}
              </div>
            );
          })}
        </details>
      )}
      {suggestions.map(({ clip, quality }) => (
        <div key={clip.id} className="grid gap-2 rounded-lg border p-3">
          <QualityScores quality={quality} />
          {profile && <TurnSimilarity segmentId={clip.id} profile={profile} />}
          <Listen clip={clip} profileId={profileId} />
          <div>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                setSelected(clip)}
            >
              Add sample…
            </Button>
          </div>
        </div>
      ))}
      {count < candidates.length && (
        <Button
          disabled={pending > 0}
          variant="outline"
          size="sm"
          onClick={() => setCount(count + 5)}
        >
          Check next {Math.min(5, candidates.length - count)}
        </Button>
      )}
      {selected && (
        <AddTimelineVoiceSampleDialog
          open
          onOpenChange={(open) => {
            if (!open) setSelected(undefined);
          }}
          startDate={new Date(selected.start)}
          endDate={new Date(selected.end)}
          originalId={selected.originalId}
          segmentId={selected.id}
          initialProfileId={profileId}
          requireExplicitProfile={!profileId}
          source="review_selection"
        />
      )}
    </section>
  );
}
