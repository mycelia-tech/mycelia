import { useQuery } from "@tanstack/react-query";
import { EJSON } from "bson";
import type { DiarizationSchedulerStatus } from "@/components/DiarizationScheduler";
import { api } from "@/lib/api";

export interface DiarizationCampaignStats {
  campaignId: string;
  status: string;
  updatedAt?: Date;
  processedChunks: number;
  totalChunks: number | null;
  pendingChunks: number | null;
  processedSequences: number;
  segmentsCreated: number;
  errorCount: number;
  chunksPerSecond: number | null;
  rateStatus: "live" | "aggregate" | "warming" | "legacy";
  rateSampleCount: number;
  sampledLanes: number;
  activeRateJobCount: number;
  activeRateReportingJobCount: number;
  activeRateLaneCount: number;
  usefulAudioRealtimeMultiple: number | null;
  rateWindowSeconds: number | null;
  successfulSequences: number;
  skippedSequences: number;
  recordingLeaseBusyOriginals?: number;
  recordingLeaseSkippedSequences?: number;
  chunkClaimSkips?: number;
  skipRatio?: number | null;
  leaseSkipRatio?: number | null;
  claimSkipRatio: number | null;
  stageTimingsMs?: Record<
    string,
    { count: number; total: number; avg: number; max: number }
  >;
  etaSeconds: number | null;
  batchNumber: number | null;
  estimatedBatches: number | null;
  totalEstimated: boolean;
}

interface DiarizationLiveStatus {
  checkedAt: Date;
  warnings: string[];
  scheduler?: DiarizationSchedulerStatus | null;
  campaign: DiarizationCampaignStats | null;
  jobs: {
    available: boolean;
    active: number | null;
    waiting: number | null;
    delayed: number | null;
    stalePersistedJobs: number;
    activeLanes: string[];
  };
  capacity: {
    available: boolean;
    status: string;
    enabledRoutes: number | null;
    enabledSlots: number | null;
    healthyRoutes: number | null;
    healthySlots: number | null;
    worker: {
      running: boolean;
      effectiveConcurrency: number;
    };
  };
}

export function useDiarizationLive() {
  return useQuery({
    queryKey: ["audio-pipeline-live"],
    queryFn: async ({ signal }): Promise<DiarizationLiveStatus> => {
      const response = await fetch(`${api.baseURL}/api/audio/pipeline/live`, {
        headers: { "Authorization": `Bearer ${await api.getJWT()}` },
        signal,
      });
      if (!response.ok) {
        throw new Error(`Live diarization status failed (${response.status})`);
      }
      const result = EJSON.deserialize(
        await response.json(),
      ) as DiarizationLiveStatus;
      return {
        ...result,
        checkedAt: new Date(result.checkedAt),
        campaign: result.campaign
          ? {
            ...result.campaign,
            updatedAt: result.campaign.updatedAt
              ? new Date(result.campaign.updatedAt)
              : undefined,
          }
          : null,
      };
    },
    refetchInterval: () =>
      document.visibilityState === "visible" ? 5_000 : false,
    staleTime: 3_000,
    retry: 1,
  });
}
