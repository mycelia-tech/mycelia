import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { callResource } from "@/lib/api";
import { withVoiceProfile } from "@/lib/voiceProfileNavigation";
import type { VoiceIdentityStatus } from "@/lib/voiceIdentity";
import { SpeakerIdentityLaunchDialog } from "@/components/SpeakerIdentityLaunchDialog";

export function VoiceCoverage({ id, status, pending, needsSamples }: {
  id: string;
  status: VoiceIdentityStatus;
  pending: boolean;
  needsSamples: boolean;
}) {
  const head = useQuery({
    queryKey: ["identity-model-set-head", id],
    queryFn: () =>
      callResource("speaker-segments", {
        action: "identity-model-set-head",
        profileId: id,
      }) as Promise<
        { modelSet?: { profileIds?: string[]; staleProfileIds?: string[] } }
      >,
    enabled: !!status.profile?.embeddingSpaceId,
    retry: false,
  });
  const stale = head.data?.modelSet?.staleProfileIds?.includes(id);
  const active = head.data?.modelSet?.profileIds?.includes(id);
  const metrics = status.usableCalibration?.validationMetrics;
  const campaign = status.latestCampaign;
  const running = campaign &&
    ["queued", "running", "counting"].includes(campaign.status);
  const setup = pending || needsSamples;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/60 px-3 py-2 text-sm">
      <div className="min-w-0">
        <div className="font-medium">
          {running
            ? "Updating voice matches"
            : setup
            ? pending ? "Samples changed" : "Add voice samples"
            : !status.canClassify
            ? "Calibration needed"
            : head.isError
            ? "Coverage unavailable"
            : head.isLoading
            ? "Checking coverage…"
            : stale
            ? "Matches outdated · Recalculate and activate a new model"
            : active
            ? "Automatic matches enabled"
            : "Manual matches only"}
        </div>
        <div className="text-xs text-muted-foreground">
          {running
            ? (campaign.processedSegments ?? 0).toLocaleString() +
              " segments processed"
            : setup
            ? pending
              ? "Rebuild from saved samples, then check calibration."
              : "Save a clear clip to train this voice."
            : !status.canClassify
            ? status.blockers?.[0]
            : status.usableCalibration?.classificationPolicy === "pilot"
            ? "Pilot only · up to 24 hours"
            : "Preview the date range and estimated work before starting."}
        </div>
        {metrics && metrics.positives != null && metrics.truePositive != null &&
          metrics.negatives != null && metrics.falsePositive != null && (
          <Link
            className="mt-1 block text-xs text-primary hover:underline"
            to={withVoiceProfile("/settings/voice-identity#calibration", id)}
          >
            Validation · {metrics.truePositive}/{metrics.positives} found ·{" "}
            {metrics.falsePositive}/{metrics.negatives} false matches
          </Link>
        )}
      </div>
      {running
        ? (
          <Link
            to={withVoiceProfile("/settings/voice-identity/operations", id)}
          >
            View progress
          </Link>
        )
        : setup || !status.canClassify
        ? (
          <Link
            className="font-medium text-primary hover:underline"
            to={withVoiceProfile(
              setup
                ? "/settings/voice-profiles"
                : "/settings/voice-identity#calibration",
              id,
            )}
          >
            {setup ? "Manage samples" : "Calibrate"}
          </Link>
        )
        : <SpeakerIdentityLaunchDialog profileId={id} label="Recalculate…" />}
    </div>
  );
}
