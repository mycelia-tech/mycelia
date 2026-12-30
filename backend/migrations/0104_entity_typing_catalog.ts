import type { Db } from "mongodb";

type State = { _id: string; [key: string]: unknown };

/** No document scan at startup. The bounded catalog worker resumes the upgrade. */
export async function up(db: Db) {
  await db.collection<State>("object_list_state").updateOne(
    { _id: "catalog", schemaVersion: 2 },
    [{
      $set: {
        schemaVersion: 3,
        entityTypingRepairPending: {
          $and: [{ $eq: ["$ready", true] }, {
            $eq: ["$entityTypingReady", true],
          }],
        },
        ready: false,
        entityTypingReady: false,
        lastBackfilledId: null,
        updatedAt: "$$NOW",
      },
    }],
  );
  // A saved v2 count must not be presented as exact after invalidation.
  const metric = "data.backlogs.entity_typing";
  await db.collection<State>("jobs_dashboard_snapshots").updateOne(
    {
      _id: "exact_backlog:v1",
      [metric + ".catalogSchemaVersion"]: { $ne: 3 },
      [metric + ".ready"]: { $type: "number" },
    },
    {
      $set: {
        [metric + ".ready"]: null,
        [metric + ".readyStatus"]: "unavailable",
        [metric + ".readyWarning"]:
          "Refresh exact counts after catalog validation.",
      },
      $unset: { [metric + ".readyAsOf"]: "" },
    },
  );
}

export async function down(db: Db) {
  await db.collection<State>("object_list_state").updateOne(
    { _id: "catalog", schemaVersion: 3 },
    {
      $set: {
        schemaVersion: 2,
        ready: false,
        entityTypingReady: false,
        lastBackfilledId: null,
        updatedAt: new Date(),
      },
      $unset: { entityTypingRepairPending: "" },
    },
  );
}
