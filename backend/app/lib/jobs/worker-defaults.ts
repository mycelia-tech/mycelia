import { isJobOnlyField } from "@myceliasdk/workers.ts";
import type { JobData } from "./types.ts";

/** Fill a job-specific copy. Legacy execution only fills absent keys. */
export function fillWorkerDefaults(
  job: JobData,
  defaults: Record<string, unknown> | undefined,
  phase: "enqueue" | "execute",
): void {
  if (!defaults) return;
  for (const [key, value] of Object.entries(defaults)) {
    if (isJobOnlyField(job.type, key)) continue;
    if (!(key in job) || (phase === "enqueue" && job[key] === undefined)) {
      job[key] = value;
    }
  }
}
