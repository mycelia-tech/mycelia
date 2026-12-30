import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { EJSON } from "bson";
import type { Object as SavedObject } from "@/types/objects";
import { applySummaryStars, summaryStarEdits } from "@/lib/summaryHistory";
import {
  isVersionConflict,
  objectKeys,
  useUpdateObject,
} from "./useObjectQueries";

type Edit = { base?: string; value: any };
type Draft = Record<string, Edit>;
type SaveError = {
  field: string;
  message: string;
  conflict?: { base?: string };
};

function fieldSnapshot(object: SavedObject, field: string) {
  const value = field.split(".").reduce(
    (parent: any, key) => parent?.[key],
    object,
  );
  return value === undefined ? undefined : EJSON.stringify(value);
}

function withoutField(draft: Draft, field: string) {
  const next = { ...draft };
  delete next[field];
  return next;
}

// The route keys this hook by object ID. A single writer drains a snapshot
// while edits made during the request remain pending for the next save.
export function useObjectEdits(
  id: string | undefined,
  object: SavedObject | undefined,
  autoSave: boolean,
) {
  const cache = useQueryClient();
  const { mutateAsync } = useUpdateObject();
  const [draft, setDraft] = useState<Draft>({});
  const [saveError, setSaveError] = useState<SaveError>();
  const [isSaving, setIsSaving] = useState(false);
  const writing = useRef(false);
  const hasPendingChanges = Object.keys(draft).length > 0;

  const save = useCallback(async (override?: SaveError) => {
    if (!id || writing.current) return;
    const key = objectKeys.detail(id);
    writing.current = true;
    setIsSaving(true);
    setSaveError(undefined);
    try {
      for (const [field, edit] of Object.entries(draft)) {
        const base = override?.field === field && override.conflict
          ? override.conflict.base
          : edit.base;
        for (let attempt = 0; attempt < 2; attempt++) {
          const latest = cache.getQueryData<SavedObject>(key);
          if (!latest || latest.deleted || latest._id?.toString() !== id) {
            setSaveError({
              field,
              message: "This object is no longer available.",
            });
            return;
          }

          const stars = field === "summaries";
          const value = stars
            ? applySummaryStars(latest.summaries, edit.value)
            : edit.value;
          if (stars && !value) {
            setSaveError({
              field,
              message: "The selected summary is no longer available.",
            });
            return;
          }
          if (!stars) {
            const current = fieldSnapshot(latest, field);
            if (current !== base) {
              setSaveError({
                field,
                conflict: { base: current },
                message:
                  `Someone else changed ${field}. Your edit is still here.`,
              });
              return;
            }
          }

          try {
            const result = await mutateAsync({
              id,
              version: latest.version ?? 0,
              field,
              value,
            });
            setDraft((pending) => {
              const next = pending[field];
              if (next === edit) return withoutField(pending, field);
              // A newer edit to the same field was based on our own write.
              // For stars only the suffix still needs to be applied.
              const newer = stars
                ? { value: next.value.slice(edit.value.length) }
                : { value: next.value, base: fieldSnapshot(result, field) };
              return { ...pending, [field]: newer };
            });
            break;
          } catch (error) {
            const fresh = cache.getQueryData<SavedObject>(key);
            if (
              attempt === 0 && isVersionConflict(error) &&
              (fresh?.version ?? 0) > (latest.version ?? 0)
            ) continue;
            setSaveError({
              field,
              message: `Could not save ${field}. Your edit is still here.`,
            });
            return;
          }
        }
      }
    } finally {
      writing.current = false;
      setIsSaving(false);
    }
  }, [cache, draft, id, mutateAsync]);

  useEffect(() => {
    if (!autoSave || !hasPendingChanges || isSaving || saveError) return;
    const timer = setTimeout(() => void save(), 500);
    return () => clearTimeout(timer);
  }, [autoSave, hasPendingChanges, isSaving, save, saveError]);

  useEffect(() => {
    if (!hasPendingChanges) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    globalThis.addEventListener("beforeunload", warn);
    return () => globalThis.removeEventListener("beforeunload", warn);
  }, [hasPendingChanges]);

  const pendingChanges = Object.fromEntries(
    Object.entries(draft).map(([field, edit]) => [field, edit.value]),
  );
  const displayedSummaries = draft.summaries
    ? applySummaryStars(object?.summaries, draft.summaries.value) ??
      object?.summaries
    : object?.summaries;

  return {
    pendingChanges,
    displayedSummaries,
    hasPendingChanges,
    saveError,
    isSaving,
    handleManualSave: () => save(),
    keepEdit: () => save(saveError),
    discardEdit: () => {
      if (!saveError) return;
      setDraft((pending) => withoutField(pending, saveError.field));
      setSaveError(undefined);
    },
    handleFieldUpdate: (field: string, value: unknown, original = object) => {
      if (
        !original || !id || field === "summaries" ||
        field.startsWith("summaries.")
      ) return;
      setDraft((pending) => ({
        ...pending,
        [field]: {
          base: pending[field]
            ? pending[field].base
            : fieldSnapshot(original, field),
          value,
        },
      }));
    },
    handleStarSummary: (index: number) => {
      if (!displayedSummaries?.[index]) return;
      const edits = summaryStarEdits(displayedSummaries, index);
      setDraft((pending) => ({
        ...pending,
        summaries: { value: [...(pending.summaries?.value ?? []), ...edits] },
      }));
    },
  };
}
