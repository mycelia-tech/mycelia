import { useQuery } from "@tanstack/react-query";
import {
  qualityMetrics,
  qualityPreview,
  qualityThresholds,
  suggestedSample,
  validQuality,
  type VoiceQuality,
} from "@/lib/participants";

const labels = {
  overall: "DNSMOS",
  speech: "Speech",
  background: "Background",
};

export function QualityGuide() {
  return (
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer font-medium">
        Selection criteria
      </summary>
      <div className="mt-2 max-w-prose space-y-1 leading-relaxed">
        <p>
          Suggested clips · 9.01–45 s, no overlap with another turn or saved
          clip. Listen for one speaker.
        </p>
        <p>
          DNSMOS P.835 · Higher is better (1–5). Overall ≥{" "}
          {qualityThresholds.overall.toFixed(1)}, speech clarity ≥{" "}
          {qualityThresholds.speech}, background cleanliness ≥{" "}
          {qualityThresholds.background}. All three must pass.
        </p>
        <p>
          The local model averages each score across 9.01 s windows. Overall is
          a separate prediction.
        </p>
        <p>
          Similarity compares the turn with a voice profile (cosine, −1 to 1).
          Higher means closer. It cannot confirm identity.
        </p>
      </div>
    </details>
  );
}

export function QualityScores({ quality }: { quality: VoiceQuality }) {
  if (!validQuality(quality)) {
    return <span className="text-xs">Quality unavailable</span>;
  }
  const passes = suggestedSample(quality);
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground">
      <span
        className={passes
          ? "font-medium text-emerald-700 dark:text-emerald-400"
          : "font-medium text-amber-700 dark:text-amber-400"}
      >
        {passes ? "Passes quality" : "Below threshold"}
      </span>
      {qualityMetrics.map((key) => {
        const min = qualityThresholds[key];
        const value = quality[key];
        const low = value < min;
        const rounded = value.toFixed(2);
        const display = low && Number(rounded) >= min
          ? "<" + min.toFixed(2)
          : rounded;
        return (
          <span
            key={key}
            title={labels[key] + " ≥ " + min.toFixed(1)}
            className={low
              ? "font-medium text-amber-700 dark:text-amber-400"
              : key === "overall"
              ? "font-medium text-foreground"
              : undefined}
          >
            {labels[key]} {display}
            {key === "overall" && " / 5"}
            {low && " ↓"}
          </span>
        );
      })}
    </span>
  );
}

export function SampleQuality(
  { id, saved }: { id: string; saved?: VoiceQuality },
) {
  const valid = validQuality(saved);
  const preview = useQuery({
    ...qualityPreview("sample", id),
    enabled: !valid,
  });
  const quality = valid ? saved : preview.data?.quality;
  if (quality) return <QualityScores quality={quality} />;
  if (preview.isFetching) {
    return <span className="text-xs">Measuring quality…</span>;
  }
  return (
    <button
      type="button"
      className="text-xs underline"
      onClick={() => void preview.refetch()}
    >
      Quality unavailable · Retry
    </button>
  );
}
