import { expect } from "@std/expect";
import { Auth } from "@/lib/auth/core.server.ts";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { getObjectsResource } from "./resource.server.ts";

function range(start: number, end: number) {
  return { start: new Date(start * 1000), end: new Date(end * 1000) };
}

const meeting = {
  name: "Planning session",
  isConversation: true,
  timeRanges: [range(0, 60), range(180, 240)],
  summaries: [{
    model: "meeting",
    text: "Combined recap",
    exportRanges: [{ start: 0, end: 60000 }, { start: 180000, end: 240000 }],
  }],
};

Deno.test(
  "meeting creation stores the dominant included emoji in version one",
  withFixtures(["Admin", "Mongo"], async (admin: Auth, { db }) => {
    const objects = getObjectsResource(admin);
    const clips = db.collection("objects");
    const add = async (text: string, start: number, end: number) => {
      const { insertedId } = await clips.insertOne({
        isConversation: true,
        icon: { text },
        timeRanges: [range(start, end)],
      });
      return String(insertedId);
    };
    const ids = [
      await add("👩🏽‍💻", 0, 25),
      await add("👩🏽‍💻", 180, 200),
      await add("📎", 25, 55),
      await add("📎", 30, 60), // overlaps the preceding clip
      await add("🚫", 60, 180), // entirely in the break
      await add("🚫", 50, 190), // spans the break
      await add("🫥", 0, 60),
      await add("plain text", 180, 240),
    ];
    // A previous export covers both ranges and would beat every source clip.
    await objects({
      action: "create",
      object: { ...meeting, icon: { text: "🎨" } },
    });
    await objects({
      action: "create",
      object: {
        ...meeting,
        summaries: [{ ...meeting.summaries[0], model: "other" }],
        icon: { text: "🎬" },
      },
    });
    // Legacy meeting cards did not store exportRanges.
    await objects({
      action: "create",
      object: {
        ...meeting,
        summaries: [{ model: "meeting", text: "Old recap" }],
        icon: { text: "🌋" },
      },
    });
    const created = await objects({ action: "create", object: meeting });
    const history = await objects({ action: "getHistory", id: created.id });
    expect(history).toHaveLength(1);
    expect(history[0].newValue.icon).toEqual({ text: "👩🏽‍💻" });
    expect(history[0].newValue.summaries).toEqual(meeting.summaries);

    await add("🎸", 180, 240); // concurrent, but unchecked in the UI
    const selected = await objects({
      action: "create",
      object: meeting,
      meetingSourceIds: ids,
    });
    const saved = await objects({ action: "get", id: selected.id });
    expect(saved.icon).toEqual({ text: "👩🏽‍💻" });
    expect(saved.version).toBe(1);
    expect(saved.meetingSourceIds).toBeUndefined();
    const updated = await objects({
      action: "update",
      id: saved._id.toString(),
      version: 1,
      field: "name",
      value: "🎸 Revised title",
    });
    expect(updated.icon).toEqual(saved.icon);
    expect(await clips.countDocuments({ version: { $exists: false } })).toBe(9);
  }),
);

Deno.test(
  "meeting icons respect caller choices, missing sources and ordinary conversations",
  withFixtures(["Admin", "Mongo"], async (admin: Auth) => {
    const objects = getObjectsResource(admin);
    const icon = async (overrides: Record<string, unknown>) => {
      const created = await objects({
        action: "create",
        object: { ...meeting, ...overrides },
      });
      return (await objects({ action: "get", id: created.id })).icon;
    };
    expect(await icon({})).toEqual({ text: "🤝" });
    expect(await icon({ name: "Launch 🚀" })).toEqual({ text: "🚀" });
    expect(await icon({ name: "Acme™ ↔ Beta" })).toEqual({ text: "🤝" });
    expect(await icon({ name: "Acme™ 🫥 🚀" })).toEqual({ text: "🚀" });
    expect(await icon({ name: "Trip 🇹🇭" })).toEqual({ text: "🇹🇭" });
    expect(await icon({ name: "Launch 🚀", icon: { text: "📌" } }))
      .toEqual({ text: "📌" });
    expect(await icon({ icon: { base64: "AAAA" } })).toEqual({
      base64: "AAAA",
    });
    expect(await icon({ summaries: [{ model: "other" }] })).toBeUndefined();
    expect(await icon({ isConversation: false })).toBeUndefined();

    await objects({
      action: "create",
      object: {
        name: "Original",
        isConversation: true,
        timeRanges: [range(0, 60)],
        icon: { text: "🌱" },
      },
    });
    const createOnly = getObjectsResource(
      new Auth({
        principal: "writer",
        policies: [{ action: "create", resource: "objects", effect: "allow" }],
      }),
    );
    const created = await createOnly({ action: "create", object: meeting });
    expect((await objects({ action: "get", id: created.id })).icon)
      .toEqual({ text: "🤝" });
  }),
);

Deno.test(
  "objects readers can select meeting emojis without bypassing Mongo restrictions",
  withFixtures(["Admin", "Mongo"], async (admin: Auth, { db }) => {
    const objects = getObjectsResource(admin);
    const { insertedIds } = await db.collection("objects").insertMany([
      {
        isConversation: true,
        timeRanges: [range(0, 60)],
        icon: { text: "🎹" },
        summaries: [{ model: "other", exportRanges: [] }],
      },
      {
        isConversation: true,
        timeRanges: [range(180, 200)],
        icon: { text: "⚙" },
      },
    ]);
    const reader = {
      resource: "objects",
      action: "*",
      effect: "allow",
    } as const;
    const mongo = { resource: "db/objects", action: "read" };
    const filtered = {
      ...mongo,
      effect: "modify",
      middleware: { code: "filter", arg: { filter: { _id: insertedIds[1] } } },
    } as const;
    for (
      const [policies, expected] of [
        [[reader], "🎹"],
        [[reader, filtered], "⚙"],
        [[reader, { ...mongo, effect: "deny" }], "🤝"],
      ] as const
    ) {
      const save = getObjectsResource(
        new Auth({
          principal: "limited",
          policies: [...policies],
        }),
      );
      for (
        const meetingSourceIds of [
          undefined,
          Object.values(insertedIds).map(String),
        ]
      ) {
        const result = await save({
          action: "create",
          object: meeting,
          meetingSourceIds,
        });
        const card = await objects({ action: "get", id: result.id });
        expect(card.icon).toEqual({ text: expected });
      }
    }
  }),
);
