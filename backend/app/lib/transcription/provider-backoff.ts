import { redis } from "@/lib/redis.ts";

// A model list can stay healthy while the inference endpoint rejects
// credentials, is misconfigured or is overloaded. Do not pause a whole
// profile for a bad individual audio file.
function shouldPause(status: number) {
  return [401, 403, 404, 429].includes(status) || (status >= 500 && status < 600);
}

export function isSttProviderFailure(reason: string) {
  const match = /(?:Failed to transcribe|File ASR preflight failed): HTTP (\d{3})\b/
    .exec(reason);
  return !!match && shouldPause(Number(match[1]));
}

// Keep the prior five-minute polling interval for this profile only.
const pauseMs = 300_000;
const key = (id: string) => "mycelia:stt:backoff:" + id;

type Store = {
  status: string;
  set(key: string, value: string, unit: "PX", ttl: number): Promise<unknown>;
  mget(...keys: string[]): Promise<(string | null)[]>;
};

export class TranscriptionBackoff {
  private until = new Map<string, number>();

  constructor(private store: Store, private now = () => Date.now()) {}

  observe(id: string, status: number) {
    if (!shouldPause(status)) return;
    this.until.set(id, this.now() + pauseMs);
    // Mark the local route before the worker releases its claim. Replicate
    // the marker without delaying the HTTP response or its transport deadline.
    if (this.store.status === "ready") {
      this.store.set(key(id), "1", "PX", pauseMs).catch(() => {
        console.warn(
          "[STT] Could not share provider backoff with other workers",
        );
      });
    }
  }

  async forEnqueue<T extends { id: string }>(providers: T[]): Promise<T[]> {
    const now = this.now();
    for (const [id, until] of this.until) {
      if (until <= now) this.until.delete(id);
    }
    const candidates = providers.filter((p) => !this.until.has(p.id));
    const paused = candidates.length && this.store.status === "ready"
      ? await this.store.mget(...candidates.map((p) => key(p.id)))
      : [];
    const available = candidates.filter((p, i) =>
      !paused[i] && !this.until.has(p.id)
    );
    if (!available.length) {
      // TriggerManager schedules a health retry, including in event-only mode.
      throw new Error("No healthy STT provider profiles are available");
    }
    return available;
  }
}

export const transcriptionBackoff = new TranscriptionBackoff(redis);
