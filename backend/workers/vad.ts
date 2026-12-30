import { z } from "zod";
import { NetworkJobCapability } from "./python.ts";
import { zDateOrString } from "@myceliasdk/zod-json-schema.ts";
import { getTriggerTiming } from "@/lib/jobs/trigger-config.ts";
import { hasIndexedPendingWork, pendingWorkChangeFilter } from "@/lib/jobs/pending-work.ts";

/** Schema for VAD job data */
export const schema = z.object({
  type: z.literal("vad"),
  start: zDateOrString().optional(),
  end: zDateOrString().optional(),
  originalId: z.string().optional(),
  limit: z.number().default(100),
  batchSize: z.number().default(100),
});

const PYTHON_WORKER_URL = Deno.env.get("PYTHON_WORKER_URL") ||
  "http://localhost:8000";

export default new NetworkJobCapability({
  name: "vad",
  schema,
  url: `${PYTHON_WORKER_URL}/jobs/vad`,
  policies: [
    { resource: "db/audio_chunks", action: "*", effect: "allow" },
  ],
  maxConcurrency: 1,
  hasPendingWork: async ({ mongo }) =>
    await hasIndexedPendingWork(mongo, {
        collection: "audio_chunks",
        query: { vad: null },
        hint: "audio_chunks_vad_pending_work",
      })
      ? 1
      : 0,
  triggers: {
    retryWhenBusy: true,
    sources: [
      {
        channel: "mycelia:mongo:audio_chunks",
        name: "auto_new_chunks",
        filter: pendingWorkChangeFilter(),
      },
    ],
    ...getTriggerTiming("vad"),
  },
});
