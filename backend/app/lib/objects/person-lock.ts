import { redlock } from "@/lib/redis.ts";

// Link validation and person removal must be serialized across app processes.
export function withPersonLocks<T>(
  ids: string[],
  operation: (check: () => void) => Promise<T>,
) {
  const keys = [
    ...new Set(ids.map((id) => "mycelia:lock:person:" + id.toLowerCase())),
  ].sort();
  return redlock.using(keys, 60_000, async (signal) => {
    const check = () => {
      if (signal.aborted) {
        throw new Error("Person changed. Refresh and try again.");
      }
    };
    check();
    return await operation(check);
  });
}
