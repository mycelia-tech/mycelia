// These values identify a single recording or timeline selection. A shared
// default could attach one person's notes to a different conversation.
const summaryJobFields = new Set([
  "recordingNotes",
  "objectId",
  "start",
  "end",
]);

export function isJobOnlyField(worker: string, key: string): boolean {
  const field = key.split(".", 1)[0];
  if (worker === "speakerIdentitySourceIndex") {
    // Only a specific rebuild can choose its starting point.
    return field === "force" || field === "cursor";
  }
  return worker === "summarization" && summaryJobFields.has(field);
}

/** Read legacy settings without exposing per-job values to other jobs. */
export function sharedWorkerDefaults<T>(
  worker: string,
  defaults: Record<string, T>,
): Record<string, T> {
  if (worker !== "summarization" && worker !== "speakerIdentitySourceIndex") {
    return defaults;
  }
  return Object.fromEntries(
    Object.entries(defaults).filter(([key]) => !isJobOnlyField(worker, key)),
  );
}
