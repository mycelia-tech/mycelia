import {
  useMutation,
  useQuery,
  useQueryClient,
  UseQueryResult,
} from "@tanstack/react-query";
import { callResource } from "@/lib/api";
import type { Object } from "@/types/objects";
import { ObjectId } from "bson";

export const objectKeys = {
  all: ["objects"] as const,
  lists: () => [...objectKeys.all, "list"] as const,
  list: (filters: Record<string, any>) =>
    [...objectKeys.lists(), { filters }] as const,
  details: () => [...objectKeys.all, "detail"] as const,
  detail: (id: string) => [...objectKeys.details(), id] as const,
  related: (id: string) => [...objectKeys.all, "related", id] as const,
  selection: () => [...objectKeys.all, "selection"] as const,
  history: (id: string) => [...objectKeys.all, "history", id] as const,
  referenceCounts: (id: string) => [...objectKeys.all, "referenceCounts", id] as const,
  duplicates: (id: string) => [...objectKeys.all, "duplicates", id] as const,
  duplicateGroups: () => [...objectKeys.all, "duplicateGroups"] as const,
};

// Fetch a single object by ID
export function useObject(id: string | ObjectId | undefined) {
  return useQuery({
    queryKey: objectKeys.detail(id?.toString()!),
    queryFn: async () => {
      if (!id) throw new Error("Object ID is required");
      return await callResource("objects", {
        action: "get",
        id: id.toString(),
      });
    },
    enabled: !!id,
  });
}

// Fetch objects for selection dropdowns (with limit)
export function useObjectSelection() {
  return useQuery({
    queryKey: objectKeys.selection(),
    queryFn: async () => {
      return await callResource("objects", {
        action: "list",
        filters: { isRelationship: { $ne: true } },
        options: {
          sort: { name: 1 },
          limit: 1000,
        },
      });
    },
    staleTime: 30 * 1000, // 30 sec
  });
}

// Fetch objects with search functionality for dropdowns
export function useObjectSearch(searchTerm: string = "", limit: number = 50) {
  return useQuery({
    queryKey: [...objectKeys.selection(), "search", searchTerm, limit],
    queryFn: async () => {
      return await callResource("objects", {
        action: "list",
        filters: { isRelationship: { $ne: true } },
        options: {
          searchTerm: searchTerm.trim() || undefined,
          sort: { name: 1 },
          limit,
        },
      });
    },
    staleTime: 10 * 1000, // 10 sec for search results
  });
}

export function getRelationships(
  objectId: string | ObjectId | undefined,
): UseQueryResult<{
  relationship: Object;
  other: Object;
}[], Error> {
  const queryClient = useQueryClient();
  const idString = objectId
    ? (objectId instanceof ObjectId ? objectId.toString() : objectId)
    : undefined;

  return useQuery({
    queryKey: objectKeys.related(idString!),
    queryFn: async () => {
      if (!idString) throw new Error("Object ID is required");

      const relationships = await callResource("objects", {
        action: "getRelationships",
        id: idString,
      });

      // populate useQuery cache with the "other" objects
      relationships.forEach((relationship: any) => {
        queryClient.setQueryData(
          objectKeys.detail(relationship.other._id.toString()),
          relationship.other,
        );
      });

      return relationships;
    },
    enabled: !!idString,
    staleTime: 30 * 1000, // 30 sec
  });
}

export function isVersionConflict(error: unknown) {
  return error instanceof Error && (
    ("status" in error && error.status === 409) ||
    ("code" in error && error.code === 409)
  );
}

// Mutation for updating an object
export function useUpdateObject() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      id,
      version,
      field,
      value,
    }: {
      id: string;
      version: number;
      field: string;
      value: any;
    }) => {
      return await callResource("objects", {
        action: "update",
        id,
        version,
        field,
        value,
      });
    },
    onSuccess: async (result, { id, field }) => {
      // An older in-flight detail response must not replace the new version.
      await queryClient.cancelQueries({ queryKey: objectKeys.detail(id), exact: true });
      // Update cached object with new version
      queryClient.setQueryData<Object>(objectKeys.detail(id), (cached) =>
        (cached?.version ?? 0) > (result.version ?? 0) ? cached : result
      );
      if (field === "summaries" || field.startsWith("timeRanges") || field === "name") {
        // A previously visited export must not flash or reuse a stale recap.
        queryClient.removeQueries({ queryKey: ["export-conversations"], type: "inactive" });
      }
      // Invalidate related queries
      queryClient.invalidateQueries({ queryKey: objectKeys.related(id) });
      queryClient.invalidateQueries({ queryKey: objectKeys.lists() });
    },
    onError: (error, { id }) => {
      if (isVersionConflict(error)) {
        // Let the caller rebase only after the active detail query settles.
        return queryClient.invalidateQueries({
          queryKey: objectKeys.detail(id),
          exact: true,
        });
      }
    },
  });
}

// Mutation for creating an object
export function useCreateObject() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (object: Partial<Object>) => {
      return await callResource("objects", {
        action: "create",
        object,
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: objectKeys.all });
    },
  });
}

// Mutation for deleting an object
export function useDeleteObject() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string) => {
      return await callResource("objects", {
        action: "delete",
        id,
      });
    },
    onSuccess: () => {
      // Invalidate all object queries
      queryClient.invalidateQueries({ queryKey: objectKeys.all });
    },
  });
}

// Mutation for merging duplicate objects into one
export function useMergeObjects() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      winnerId,
      loserIds,
      canonicalName,
      version,
    }: {
      winnerId: string;
      loserIds: string[];
      canonicalName?: string;
      version?: number;
    }) => {
      return await callResource("objects", {
        action: "merge",
        winnerId,
        loserIds,
        ...(canonicalName ? { canonicalName } : {}),
        ...(version !== undefined ? { version } : {}),
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["speaker-profiles"] });
      queryClient.invalidateQueries({ queryKey: ["voice-person"] });
      queryClient.invalidateQueries({ queryKey: ["voice-person-search"] });
      queryClient.invalidateQueries({ queryKey: objectKeys.all });
    },
  });
}

// Mutation for splitting one object into two
export function useSplitObject() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      sourceId,
      newObject,
      edgeIdsToMove,
      aliasesToMove,
      version,
    }: {
      sourceId: string;
      newObject: { name: string; details?: string | null };
      edgeIdsToMove: string[];
      aliasesToMove: string[];
      version?: number;
    }) => {
      return await callResource("objects", {
        action: "split",
        sourceId,
        newObject,
        edgeIdsToMove,
        aliasesToMove,
        ...(version !== undefined ? { version } : {}),
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: objectKeys.all });
    },
  });
}

// Possible duplicates of one object (case-insensitive name/alias collision)
export function useDuplicateCandidates(
  objectId: string | ObjectId | undefined,
): UseQueryResult<Object[], Error> {
  const idString = objectId?.toString();

  return useQuery({
    queryKey: objectKeys.duplicates(idString!),
    queryFn: async () => {
      if (!idString) throw new Error("Object ID is required");
      const result = await callResource("objects", {
        action: "findDuplicates",
        objectId: idString,
      });
      return result?.candidates ?? [];
    },
    enabled: !!idString,
    staleTime: 30 * 1000,
  });
}

// All duplicate groups across the collection
export function useDuplicateGroups(enabled: boolean) {
  return useQuery({
    queryKey: objectKeys.duplicateGroups(),
    queryFn: async () => {
      const result = await callResource("objects", {
        action: "findDuplicates",
      });
      return result?.groups ?? [];
    },
    enabled,
    staleTime: 30 * 1000,
  });
}

// Fetch object history
export function useObjectHistory(
  id: string | ObjectId | undefined,
  options?: { limit?: number; skip?: number },
) {
  const idString = id?.toString();
  return useQuery({
    queryKey: [...objectKeys.history(idString!), options],
    queryFn: async () => {
      if (!idString) throw new Error("Object ID is required");
      const body: any = {
        action: "getHistory",
        id: idString,
      };
      if (options?.limit != null) {
        body.limit = options.limit;
      }
      if (options?.skip != null) {
        body.skip = options.skip;
      }
      return await callResource("objects", body);
    },
    enabled: !!idString,
    staleTime: 30 * 1000, // 30 sec
  });
}

// Fetch reference counts (TO and FROM) for an object
export function useObjectReferenceCounts(
  objectId: string | ObjectId | undefined,
): UseQueryResult<{ referencesTo: number; referencesFrom: number; total: number }, Error> {
  const idString = objectId
    ? (objectId instanceof ObjectId ? objectId.toString() : objectId)
    : undefined;

  return useQuery({
    queryKey: objectKeys.referenceCounts(idString!),
    queryFn: async () => {
      if (!idString) throw new Error("Object ID is required");
      
      const objectIdObj = new ObjectId(idString);

      // Count references TO this object (where it's the target)
      const referencesTo = await callResource("mongo", {
        action: "count",
        collection: "objects",
        query: {
          isRelationship: true,
          "relationship.object": objectIdObj,
        },
      });

      // Count references FROM this object (where it's the source)
      const referencesFrom = await callResource("mongo", {
        action: "count",
        collection: "objects",
        query: {
          isRelationship: true,
          "relationship.subject": objectIdObj,
        },
      });

      const toCount = typeof referencesTo === "number" ? referencesTo : (referencesTo?.count ?? 0);
      const fromCount = typeof referencesFrom === "number" ? referencesFrom : (referencesFrom?.count ?? 0);

      return {
        referencesTo: toCount,
        referencesFrom: fromCount,
        total: toCount + fromCount,
      };
    },
    enabled: !!idString,
    staleTime: 30 * 1000, // 30 sec
  });
}
