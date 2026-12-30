// These values identify a single recording or timeline selection. A shared
// default could attach one person's notes to a different conversation.
const summaryJobFields = new Set([
  "recordingNotes",
  "objectId",
  "start",
  "end",
]);

export function isJobOnlyField(worker: string, key: string): boolean {
  return worker === "summarization" &&
    summaryJobFields.has(key.split(".", 1)[0]);
}

/** Read legacy settings without exposing per-recording values to other jobs. */
export function sharedWorkerDefaults<T>(
  worker: string,
  defaults: Record<string, T>,
): Record<string, T> {
  if (worker !== "summarization") return defaults;
  return Object.fromEntries(
    Object.entries(defaults).filter(([key]) => !isJobOnlyField(worker, key)),
  );
}
