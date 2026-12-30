import { useMutation, useQueryClient } from "@tanstack/react-query";
import { format, isValid } from "date-fns";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { useDiarizationLive } from "@/hooks/useDiarizationLive";
import { api } from "@/lib/api";

const modes = {
  eco: { label: "Eco", help: "Process one recording at a time." },
  auto: {
    label: "Auto",
    help: "Keep a local slot free for other jobs when possible.",
  },
  turbo: {
    label: "Turbo",
    help: "Use all available slots for independent recordings.",
  },
};

const reasons = {
  paused: "Paused",
  no_provider: "No diarization server is ready",
  provider_busy: "Waiting for a free server slot",
  waiting_route: "Waiting for a compatible server slot",
  recordings_busy: "All eligible recordings are in progress",
  waiting_retry: "Waiting to retry",
  no_work: "No recordings ready",
  local_capacity: "Waiting for a local process slot",
  mode_limit: "At the current mode limit",
  running: "Processing",
  checking: "Checking for available recordings",
  unavailable: "Scheduler status unavailable",
};

export interface DiarizationSchedulerStatus {
  mode: keyof typeof modes;
  running: number | null;
  limit: number;
  reason: keyof typeof reasons;
  nextRetryAt: Date | null;
}

function schedulerReason(status: DiarizationSchedulerStatus) {
  if (status.reason === "paused" && status.running) {
    return "Pausing after active jobs finish";
  }
  if (status.reason === "waiting_retry" && status.nextRetryAt) {
    const retry = new Date(status.nextRetryAt);
    if (isValid(retry)) return `Next retry ${format(retry, "MMM d, HH:mm:ss")}`;
  }
  return reasons[status.reason] ?? reasons.unavailable;
}

function activeRecordings({ running, limit }: DiarizationSchedulerStatus) {
  if (running == null) return "Active recordings unavailable";
  return `${running} active recording${
    running === 1 ? "" : "s"
  } · limit ${limit}`;
}

export function DiarizationJobStatus() {
  const live = useDiarizationLive();
  const status = live.data?.scheduler;
  return (
    <div className="mt-1 space-y-0.5 text-xs text-muted-foreground">
      <Link to="/audio/pipeline" className="text-primary hover:underline">
        Diarization mode{status && !live.isError
          ? " · " + modes[status.mode]?.label
          : ""}
      </Link>
      <div
        role="status"
        aria-label="Diarization scheduler"
        className="tabular-nums"
      >
        {live.isPending
          ? "Checking recordings…"
          : live.isError || !status
          ? reasons.unavailable
          : (
            <>
              {activeRecordings(status)}
              <br />
              {schedulerReason(status)}
            </>
          )}
      </div>
    </div>
  );
}

export function DiarizationScheduler({
  status,
  checkedAt,
  stale,
}: {
  status: DiarizationSchedulerStatus;
  checkedAt: Date;
  stale: boolean;
}) {
  const queryClient = useQueryClient();
  const saveMode = useMutation({
    mutationFn: (mode: DiarizationSchedulerStatus["mode"]) =>
      api.callResource("config", {
        action: "patch",
        updates: { diarizationMode: mode },
      }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["audio-pipeline-live"] }),
        queryClient.invalidateQueries({
          queryKey: ["inference-routing-config"],
        }),
      ]);
    },
  });
  return (
    <section
      aria-label="Diarization scheduler"
      className="flex flex-col gap-3 rounded-xl border bg-card px-4 py-3 md:flex-row md:items-center md:justify-between"
    >
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h2 className="font-semibold">Diarization</h2>
          <span className="text-sm tabular-nums" role="status">
            {stale ? "Status is stale" : activeRecordings(status)}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {!stale && <span>{schedulerReason(status)}</span>}
          {isValid(checkedAt) && (
            <span>Checked {format(checkedAt, "HH:mm:ss")}</span>
          )}
          <Link
            to="/jobs?type=diarization"
            className="text-primary hover:underline"
          >
            Manage jobs
          </Link>
        </div>
      </div>
      <div className="space-y-1 md:text-right">
        <div
          role="group"
          aria-label="Diarization mode"
          aria-busy={saveMode.isPending}
          className="inline-flex gap-1 rounded-lg bg-muted p-1"
        >
          {(["eco", "auto", "turbo"] as const).map((mode) => (
            <Button
              key={mode}
              type="button"
              size="sm"
              variant={status.mode === mode ? "default" : "ghost"}
              aria-pressed={status.mode === mode}
              title={modes[mode].help}
              disabled={stale || saveMode.isPending}
              onClick={() => {
                if (mode !== status.mode) saveMode.mutate(mode);
              }}
            >
              {modes[mode].label}
            </Button>
          ))}
        </div>
        {saveMode.isError
          ? (
            <p role="alert" className="text-xs text-destructive">
              Could not save the mode. {saveMode.error.message}
            </p>
          )
          : (
            <p className="text-xs text-muted-foreground">
              {saveMode.isPending ? "Saving…" : modes[status.mode]?.help}
            </p>
          )}
      </div>
    </section>
  );
}
