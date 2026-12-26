export const TIMELINE_SPEAKER_SEGMENT_PROJECTION = {
  _id: 1,
  start: 1,
  end: 1,
  original_id: 1,
  original: 1,
  runId: 1,
  embeddingSpaceId: 1,
  speaker: 1,
  speakerIdentity: 1,
  matched_speaker: 1,
} as const;

export function buildDiarizationCoveragePipeline(
  start: Date,
  end: Date,
  bucketMs: number,
): Record<string, unknown>[] {
  return [
    {
      $match: {
        "vad.has_speech": true,
        start: { $gte: start, $lt: end },
      },
    },
    {
      $project: {
        _id: 0,
        bucket: {
          $multiply: [{
            $floor: {
              $divide: [{ $toLong: "$start" }, bucketMs],
            },
          }, bucketMs],
        },
        state: {
          $switch: {
            branches: [
              {
                case: {
                  $eq: [
                    "$diarizationFailure.status",
                    "needs_attention",
                  ],
                },
                then: "needs_attention",
              },
              {
                case: {
                  $ne: [{ $ifNull: ["$processing_by", null] }, null],
                },
                then: "processing",
              },
              {
                case: {
                  $ne: [{ $ifNull: ["$diarized_at", null] }, null],
                },
                then: "diarized",
              },
            ],
            default: "pending",
          },
        },
      },
    },
    {
      $group: {
        _id: { bucket: "$bucket", state: "$state" },
        count: { $sum: 1 },
      },
    },
    { $sort: { "_id.bucket": 1 } },
  ];
}

/** Resolve relevant annotations onto current active segment boundaries.
 * Starting from annotations keeps the original/time comparison proportional
 * to manual labels, not the millions of diarization segments rendered by
 * Timeline. The latest annotation wins for every projected active segment.
 */
export function buildTimelineAnnotationOverlapProjectionPipeline(input: {
  start: Date;
  end: Date;
  targetProfileId: unknown;
}): Record<string, unknown>[] {
  return [
    {
      $match: {
        start: { $lt: input.end },
        end: { $gt: input.start },
        $or: [
          { profileId: { $ne: null } },
          { excludedProfileIds: input.targetProfileId },
        ],
      },
    },
    {
      $lookup: {
        from: "diarizations",
        let: {
          originalId: "$originalId",
          annotationStart: "$start",
          annotationEnd: "$end",
        },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ["$lifecycleStatus", "active"] },
                  { $eq: ["$original_id", "$$originalId"] },
                  { $lt: ["$start", "$$annotationEnd"] },
                  { $gt: ["$end", "$$annotationStart"] },
                ],
              },
            },
          },
          { $project: { _id: 1 } },
        ],
        as: "_projectedSegments",
      },
    },
    { $unwind: "$_projectedSegments" },
    { $sort: { updatedAt: -1, createdAt: -1 } },
    {
      $group: {
        _id: "$_projectedSegments._id",
        profileId: { $first: "$profileId" },
        excludedProfileIds: { $first: "$excludedProfileIds" },
      },
    },
  ];
}

export function buildSpeakerTimelinePipeline(input: {
  start: Date;
  end: Date;
  detail: "intervals" | "buckets";
  bucketMs?: number;
  targetProfileId: unknown;
  modelSetId?: string | null;
  targetProfileIncluded?: boolean;
  states?: Array<
    | "identified"
    | "ambiguous"
    | "unknown"
    | "matched"
    | "rejected"
    | "uncertain"
    | "unclassified"
  >;
  validities?: Array<"verified" | "provisional" | "manual">;
  inclusion?: "selected_only" | "includes_candidate";
  sources?: Array<"manual" | "automatic">;
  annotationOverlapSelectedSegmentIds?: unknown[];
  annotationOverlapOtherSegmentIds?: unknown[];
  rangeBranch?: "starts_in_range" | "overlaps_start";
}): Record<string, unknown>[] {
  if (input.detail === "buckets" && !input.bucketMs) {
    throw new Error("Far Timeline summary requires bucketMs");
  }
  const target = String(input.targetProfileId);
  const automaticEnabled = Boolean(
    input.modelSetId && input.targetProfileIncluded,
  );
  const overlapSelectedSegmentIds = input.annotationOverlapSelectedSegmentIds ??
    [];
  const overlapOtherSegmentIds = input.annotationOverlapOtherSegmentIds ?? [];
  const rangeMatch = input.rangeBranch === "overlaps_start"
    ? {
      lifecycleStatus: "active",
      start: { $lt: input.start },
      end: { $gt: input.start },
    }
    : {
      lifecycleStatus: "active",
      start: { $gte: input.start, $lt: input.end },
    };
  const targetIdList = (field: string) => ({
    $map: {
      input: { $ifNull: [field, []] },
      as: "candidate",
      in: { $toString: "$$candidate.profileId" },
    },
  });
  const excludedIdList = {
    $map: {
      input: { $ifNull: ["$_manual.excludedProfileIds", []] },
      as: "profileId",
      in: { $toString: "$$profileId" },
    },
  };
  const pipeline: Record<string, unknown>[] = [
    {
      $match: rangeMatch,
    },
    { $project: TIMELINE_SPEAKER_SEGMENT_PROJECTION },
    ...(automaticEnabled
      ? [{
        $lookup: {
          from: "speaker_identity_projections",
          let: { segmentId: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ["$segmentId", "$$segmentId"] },
                    { $eq: ["$modelSetId", input.modelSetId] },
                  ],
                },
              },
            },
            { $limit: 1 },
            {
              $project: {
                resolution: 1,
                profileId: 1,
                candidates: 1,
                complete: 1,
                source: 1,
                topTwoMargin: 1,
              },
            },
          ],
          as: "_identityProjections",
        },
      }]
      : []),
    {
      $set: {
        _manual: {
          $switch: {
            branches: [
              {
                case: { $in: ["$_id", overlapSelectedSegmentIds] },
                then: {
                  profileId: input.targetProfileId,
                  excludedProfileIds: [],
                },
              },
              {
                case: { $in: ["$_id", overlapOtherSegmentIds] },
                then: {
                  profileId: null,
                  excludedProfileIds: [input.targetProfileId],
                },
              },
            ],
            default: null,
          },
        },
        _projection: automaticEnabled
          ? { $first: "$_identityProjections" }
          : null,
      },
    },
    {
      $set: {
        _manualProfileId: {
          $cond: [
            { $ne: [{ $ifNull: ["$_manual.profileId", null] }, null] },
            { $toString: "$_manual.profileId" },
            null,
          ],
        },
        _manualExcludedSelected: { $in: [target, excludedIdList] },
        _matchedCandidates: {
          $filter: {
            input: { $ifNull: ["$_projection.candidates", []] },
            as: "candidate",
            cond: { $eq: ["$$candidate.state", "matched"] },
          },
        },
        _uncertainCandidates: {
          $filter: {
            input: { $ifNull: ["$_projection.candidates", []] },
            as: "candidate",
            cond: { $eq: ["$$candidate.state", "uncertain"] },
          },
        },
        _selectedCandidate: {
          $first: {
            $filter: {
              input: { $ifNull: ["$_projection.candidates", []] },
              as: "candidate",
              cond: {
                $eq: [{ $toString: "$$candidate.profileId" }, target],
              },
            },
          },
        },
      },
    },
    {
      $set: {
        _manualSelected: { $eq: ["$_manualProfileId", target] },
        _manualOther: {
          $and: [
            { $ne: ["$_manualProfileId", null] },
            { $ne: ["$_manualProfileId", target] },
          ],
        },
        _automaticAvailable: {
          $and: [automaticEnabled, { $ne: ["$_projection", null] }],
        },
        _automaticResolution: {
          $switch: {
            branches: [
              {
                case: { $ne: ["$_projection.complete", true] },
                then: "unclassified",
              },
              {
                case: { $eq: [{ $size: "$_matchedCandidates" }, 1] },
                then: "identified",
              },
              {
                case: { $gt: [{ $size: "$_matchedCandidates" }, 1] },
                then: "ambiguous",
              },
              {
                case: { $gt: [{ $size: "$_uncertainCandidates" }, 0] },
                then: "uncertain",
              },
            ],
            default: "unknown",
          },
        },
        _automaticProfileId: {
          $cond: [
            { $eq: [{ $size: "$_matchedCandidates" }, 1] },
            {
              $toString: {
                $arrayElemAt: ["$_matchedCandidates.profileId", 0],
              },
            },
            null,
          ],
        },
      },
    },
    {
      $project: {
        _id: 1,
        start: 1,
        end: 1,
        originalId: { $ifNull: ["$original_id", "$original"] },
        state: {
          $switch: {
            branches: [
              {
                case: "$_manualSelected",
                then: "identified",
              },
              {
                case: {
                  $or: ["$_manualOther", "$_manualExcludedSelected"],
                },
                then: "unknown",
              },
              {
                case: {
                  $and: [
                    "$_automaticAvailable",
                    { $eq: ["$_automaticResolution", "identified"] },
                    { $eq: ["$_automaticProfileId", target] },
                  ],
                },
                then: "identified",
              },
              {
                case: {
                  $and: [
                    "$_automaticAvailable",
                    { $eq: ["$_automaticResolution", "ambiguous"] },
                    {
                      $in: [target, targetIdList("$_matchedCandidates")],
                    },
                  ],
                },
                then: "ambiguous",
              },
              {
                case: {
                  $and: [
                    "$_automaticAvailable",
                    { $eq: ["$_automaticResolution", "uncertain"] },
                    {
                      $in: [target, targetIdList("$_uncertainCandidates")],
                    },
                  ],
                },
                then: "uncertain",
              },
              {
                case: "$_automaticAvailable",
                then: {
                  $cond: [
                    { $eq: ["$_automaticResolution", "unclassified"] },
                    "unclassified",
                    "unknown",
                  ],
                },
              },
            ],
            default: "unclassified",
          },
        },
        validity: {
          $switch: {
            branches: [
              {
                case: {
                  $or: [
                    "$_manualSelected",
                    "$_manualOther",
                    "$_manualExcludedSelected",
                  ],
                },
                then: "manual",
              },
              { case: "$_automaticAvailable", then: "verified" },
            ],
            default: null,
          },
        },
        source: {
          $switch: {
            branches: [
              {
                case: {
                  $or: [
                    "$_manualSelected",
                    "$_manualOther",
                    "$_manualExcludedSelected",
                  ],
                },
                then: "manual",
              },
              { case: "$_automaticAvailable", then: "automatic" },
            ],
            default: null,
          },
        },
        profileId: {
          $cond: [
            "$_manualSelected",
            target,
            {
              $cond: [
                {
                  $and: [
                    "$_automaticAvailable",
                    { $eq: ["$_automaticResolution", "identified"] },
                    { $eq: ["$_automaticProfileId", target] },
                  ],
                },
                target,
                null,
              ],
            },
          ],
        },
        score: {
          $cond: [
            "$_automaticAvailable",
            { $ifNull: ["$_selectedCandidate.score", null] },
            null,
          ],
        },
        candidates: {
          $cond: [
            "$_automaticAvailable",
            { $ifNull: ["$_projection.candidates", []] },
            [],
          ],
        },
        includesSelectedCandidate: {
          $or: [
            "$_manualSelected",
            {
              $and: [
                "$_automaticAvailable",
                {
                  $in: [
                    target,
                    targetIdList("$_projection.candidates"),
                  ],
                },
              ],
            },
          ],
        },
        modelSetId: {
          $cond: ["$_automaticAvailable", input.modelSetId ?? null, null],
        },
      },
    },
  ];
  const filtered: Record<string, unknown> = {};
  if (input.states?.length) {
    filtered.state = {
      $in: [
        ...new Set(
          input.states.map((state) =>
            state === "matched"
              ? "identified"
              : state === "rejected"
              ? "unknown"
              : state
          ),
        ),
      ],
    };
  }
  if (input.validities?.length) filtered.validity = { $in: input.validities };
  if (input.sources?.length) filtered.source = { $in: input.sources };
  if (input.inclusion === "selected_only") filtered.state = "identified";
  if (input.inclusion === "includes_candidate") {
    filtered.includesSelectedCandidate = true;
  }
  if (Object.keys(filtered).length > 0) pipeline.push({ $match: filtered });

  if (input.detail === "intervals") {
    pipeline.push({ $sort: { start: 1, _id: 1 } }, { $limit: 10_001 });
    return pipeline;
  }
  pipeline.push(
    {
      $set: {
        bucket: {
          $multiply: [{
            $floor: {
              $divide: [{ $toLong: "$start" }, input.bucketMs],
            },
          }, input.bucketMs],
        },
        durationMs: {
          $max: [0, { $subtract: ["$end", "$start"] }],
        },
      },
    },
    {
      $group: {
        _id: "$bucket",
        segments: { $sum: 1 },
        identified: {
          $sum: { $cond: [{ $eq: ["$state", "identified"] }, 1, 0] },
        },
        ambiguous: {
          $sum: { $cond: [{ $eq: ["$state", "ambiguous"] }, 1, 0] },
        },
        unknown: {
          $sum: { $cond: [{ $eq: ["$state", "unknown"] }, 1, 0] },
        },
        uncertain: {
          $sum: { $cond: [{ $eq: ["$state", "uncertain"] }, 1, 0] },
        },
        identifiedMs: {
          $sum: {
            $cond: [{ $eq: ["$state", "identified"] }, "$durationMs", 0],
          },
        },
        ambiguousMs: {
          $sum: {
            $cond: [{ $eq: ["$state", "ambiguous"] }, "$durationMs", 0],
          },
        },
        uncertainMs: {
          $sum: {
            $cond: [{ $eq: ["$state", "uncertain"] }, "$durationMs", 0],
          },
        },
        unclassifiedMs: {
          $sum: {
            $cond: [{ $eq: ["$state", "unclassified"] }, "$durationMs", 0],
          },
        },
        unclassified: {
          $sum: { $cond: [{ $eq: ["$state", "unclassified"] }, 1, 0] },
        },
        verified: {
          $sum: { $cond: [{ $eq: ["$validity", "verified"] }, 1, 0] },
        },
        provisional: {
          $sum: { $cond: [{ $eq: ["$validity", "provisional"] }, 1, 0] },
        },
        manual: { $sum: { $cond: [{ $eq: ["$validity", "manual"] }, 1, 0] } },
      },
    },
    { $sort: { _id: 1 } },
  );
  return pipeline;
}

export function mergeSpeakerTimelineRows(
  detail: "intervals" | "buckets",
  rowGroups: any[][],
): any[] {
  if (detail === "intervals") {
    return rowGroups.flat().sort((left, right) => {
      const startDelta = new Date(left.start).getTime() -
        new Date(right.start).getTime();
      return startDelta || String(left._id).localeCompare(String(right._id));
    });
  }

  const byBucket = new Map<string, any>();
  for (const row of rowGroups.flat()) {
    const key = String(row._id);
    const current = byBucket.get(key) ?? { _id: row._id };
    for (const [field, value] of Object.entries(row)) {
      if (field === "_id" || typeof value !== "number") continue;
      current[field] = Number(current[field] ?? 0) + value;
    }
    byBucket.set(key, current);
  }
  return [...byBucket.values()].sort((left, right) =>
    Number(left._id) - Number(right._id)
  );
}

export function buildManualOnlyIdentitySummary(
  totalSegments: number,
  selectedSegmentIds: unknown[],
  otherSegmentIds: unknown[],
) {
  const identified = new Set(selectedSegmentIds.map(String)).size;
  const unknown = new Set(otherSegmentIds.map(String)).size;
  return {
    identified,
    unknown,
    uncertain: 0,
    unclassified: Math.max(0, totalSegments - identified - unknown),
    verified: 0,
    manual: identified + unknown,
  };
}

export function buildIdentityClassificationSummaryPipeline(input: {
  asOf: Date;
  targetProfileId: unknown;
  modelSetId?: string | null;
  targetProfileIncluded?: boolean;
  annotationOverlapSelectedSegmentIds?: unknown[];
  annotationOverlapOtherSegmentIds?: unknown[];
}): Record<string, unknown>[] {
  const pipeline = buildSpeakerTimelinePipeline({
    start: new Date(0),
    end: input.asOf,
    detail: "intervals",
    targetProfileId: input.targetProfileId,
    modelSetId: input.modelSetId,
    targetProfileIncluded: input.targetProfileIncluded,
    annotationOverlapSelectedSegmentIds:
      input.annotationOverlapSelectedSegmentIds,
    annotationOverlapOtherSegmentIds: input.annotationOverlapOtherSegmentIds,
  });
  // The shared projection stages already enforce active-segment membership,
  // selected-profile semantics, and manual precedence. Replace the UI page
  // sort/limit with an exact corpus-wide aggregate.
  pipeline.splice(-2, 2);
  pipeline.push({
    $group: {
      _id: null,
      identified: {
        $sum: { $cond: [{ $eq: ["$state", "identified"] }, 1, 0] },
      },
      unknown: {
        $sum: { $cond: [{ $eq: ["$state", "unknown"] }, 1, 0] },
      },
      uncertain: {
        $sum: {
          $cond: [{ $in: ["$state", ["uncertain", "ambiguous"]] }, 1, 0],
        },
      },
      unclassified: {
        $sum: { $cond: [{ $eq: ["$state", "unclassified"] }, 1, 0] },
      },
      verified: {
        $sum: { $cond: [{ $eq: ["$validity", "verified"] }, 1, 0] },
      },
      manual: {
        $sum: { $cond: [{ $eq: ["$validity", "manual"] }, 1, 0] },
      },
    },
  });
  return pipeline;
}
