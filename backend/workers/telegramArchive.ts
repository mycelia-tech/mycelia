import { z } from "zod";
import type { JobCapability } from "@/lib/jobs/job-registry.ts";
import { archiveConfig } from "@/lib/telegram/client.ts";

const name = "telegram_archive_sync";
const request = z.object({
  type: z.literal(name),
  source: z.enum(["mac", "bastion"]).optional(),
});
const capability: JobCapability = {
  name,
  maxConcurrency: 1,
  inputSchema: z.toJSONSchema(request, { io: "input" }),
  outputSchema: z.toJSONSchema(
    z.object({
      success: z.boolean(),
      processed: z.number(),
      hasMore: z.boolean(),
    }),
  ),
  policies: [{ resource: "telegram/worker", action: "sync", effect: "allow" }],
  triggers: { sources: [], interval: 60, debounceMs: 500 },
  async hasPendingWork() {
    const cfg = archiveConfig();
    if (!cfg.mac && !cfg.bastion) return 0;
    const { archiveDB } = await import("@/lib/telegram/db.ts");
    const { nextProvider } = await import("@/lib/telegram/providers.ts");
    return await nextProvider(await archiveDB(), cfg) ? 1 : 0;
  },
  getTriggerJobData: () => ({ type: name }),
  async use(job) {
    const { source } = request.parse(job.data);
    const response = await fetch(
      new URL("/api/telegram/worker", Deno.env.get("MYCELIA_URL")),
      {
        method: "POST",
        redirect: "error",
        headers: {
          Authorization: "Bearer " + Deno.env.get("MYCELIA_JWT"),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ source }),
        signal: AbortSignal.timeout(270000),
      },
    );
    if (!response.ok || !response.body) {
      throw new Error("Telegram sync HTTP " + response.status);
    }
    let pending = "";
    for await (
      const chunk of response.body.pipeThrough(new TextDecoderStream())
    ) {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        const data = JSON.parse(line);
        if (data.error) throw new Error(data.error);
        if (data.progress) await job.updateProgress(data.progress);
        // An explicit manual job runs a single batch. Future automatic jobs
        // choose the least recently served reader, including after a switch.
        if (data.result) {
          return source ? { ...data.result, hasMore: false } : data.result;
        }
      }
    }
    throw new Error("Telegram sync interrupted");
  },
};
export default capability;
