import { BASE_URL, expect, test } from "./fixtures";

test("join only selected conversations, review, save, and export from a phone", async ({ page }) => {
  const start = Date.parse("2026-01-05T10:00:00Z");
  const items = ["Welcome", "Private break", "Next steps"].map((name, i) => ({
    _id: { $oid: String(i + 1).repeat(24) },
    name,
    isConversation: true,
    summaries: [{ text: "Notes for " + name }],
    timeRanges: [{
      start: { $date: new Date(start + i * 60000).toISOString() },
      end: { $date: new Date(start + i * 60000 + 30000).toISOString() },
    }],
  }));
  const expected = [{ start, end: start + 30000 }, {
    start: start + 120000,
    end: start + 150000,
  }];
  let saved = false;
  let revision = "original";
  await page.route(BASE_URL + "/api/resource/mongo", async (route) => {
    const body = route.request().postDataJSON();
    if (body.collection !== "objects") return route.fallback();
    await route.fulfill({
      json: body.action === "count" ? items.length : items,
    });
  });
  await page.route(BASE_URL + "/api/resource/objects", async (route) => {
    const body = route.request().postDataJSON();
    expect(body.action).toBe("create");
    expect(body.meetingSourceIds).toEqual([items[0]._id.$oid, items[2]._id.$oid]);
    expect(body.object.isConversation).toBe(true);
    expect(body.object.timeRanges).toHaveLength(2);
    expect(body.object.summaries[0].text).toBe("Shared recap");
    saved = true;
    await route.fulfill({ json: { insertedId: "5".repeat(24) } });
  });
  await page.route(BASE_URL + "/api/audio/meeting", async (route) => {
    const body = route.request().postDataJSON();
    expect(body.ranges).toEqual(expected);
    if (body.action === "preview") {
      await route.fulfill({
        json: {
          sources: [{ name: "Team call", id: "4".repeat(24) }],
          gaps: [],
          conflict: false,
          omitted: 0,
          speakers: { count: 2, uncertain: 0, unassigned: 0 },
          transcript: `[00:00:00] Speaker 1${body.includeConfirmedNames ? " · Alice" : ""} — Hello\n[00:00:30] Speaker 2 — Goodbye\n`,
          revision,
        },
      });
    } else {
      expect(body.action).toBe("zip");
      expect(body.compact).toBe(true);
      expect(body.includeConfirmedNames).toBe(false);
      expect(body.revision).toBe("test");
      expect(body.recap).toBe("Shared recap");
      await route.fulfill({ contentType: "application/zip", body: "test" });
    }
  });
  await page.goto("/conversations");
  await page.getByRole("checkbox", { name: /Select Welcome/ }).check();
  await page.getByRole("checkbox", { name: /Select Next steps/ }).check();
  await page.getByRole("link", { name: "Export selected (2)" }).click();
  await expect(page.getByText("00:01:00 · 2 clips joined in time order"))
    .toBeVisible();
  const names = page.getByLabel("Include manually confirmed names");
  await expect(names).not.toBeChecked();
  await expect(page.locator("pre")).toContainText("Speaker 1 — Hello");
  await names.check();
  await expect(page.locator("pre")).toContainText("Speaker 1 · Alice");
  await names.uncheck();
  await expect(page.locator("pre")).toContainText("Speaker 1 — Hello");
  const recap = page.getByLabel("Recap", { exact: true });
  await expect(recap).toHaveValue(
    "Welcome\nNotes for Welcome\n\nNext steps\nNotes for Next steps",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("button", { name: "Download ZIP" }))
    .toBeVisible();
  expect(
    await page.evaluate(() =>
      document.documentElement.scrollWidth <= window.innerWidth
    ),
  ).toBe(true);
  await recap.fill("Shared recap");
  revision = "test";
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByText(/The preview changed/)).toBeVisible();
  await expect(page.getByRole("button", {name:"Download ZIP"})).toBeDisabled();
  await page.getByRole("button", {name:"Keep reviewed recap"}).click();
  await page.getByText("Save as one conversation").click();
  await page.getByLabel("Conversation title").fill("Combined meeting");
  await page.getByRole("button", { name: "Save conversation" }).click();
  await expect(page.getByText("Open saved conversation")).toBeVisible();
  expect(saved).toBe(true);
  await page.getByRole("checkbox", { name: /Smaller M4A/ }).check();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download ZIP" }).click();
  expect((await download).suggestedFilename()).toMatch(/^meeting_.*\.zip$/);
});

test("direct WAV remains available when meeting preview is unavailable", async ({ page }) => {
  await page.route(BASE_URL + "/api/resource/mongo", (route) =>
    route.request().postDataJSON().collection === "objects" ? route.fulfill({json: []}) : route.fallback());
  const start = Date.parse("2026-01-05T10:00:00Z");
  await page.route(BASE_URL + "/api/audio/meeting", (route) =>
    route.fulfill({status: 503, json: {error: "Unavailable"}}));
  await page.route(BASE_URL + "/api/audio/wav?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(Date.parse(query.get("start")!)).toBe(start);
    expect(Date.parse(query.get("end")!)).toBe(start + 60000);
    return route.fulfill({contentType: "audio/wav", body: "test"});
  });
  await page.goto(`/audio/export?start=${start}&end=${start + 60000}`);
  const download = page.waitForEvent("download");
  await page.getByRole("button", {name:"Download WAV"}).click();
  expect((await download).suggestedFilename()).toMatch(/\.wav$/);
});

test("a full range save omits the checked conversation filter", async ({ page }) => {
  const start = Date.parse("2026-01-05T10:00:00Z");
  const end = start + 60000;
  await page.route(BASE_URL + "/api/resource/mongo", (route) =>
    route.request().postDataJSON().collection === "objects"
      ? route.fulfill({ json: [] })
      : route.fallback());
  await page.route(BASE_URL + "/api/audio/meeting", (route) =>
    route.fulfill({
      json: {
        sources: [], gaps: [], conflict: false, omitted: 0,
        transcript: "Welcome", revision: "full",
      },
    }));
  await page.route(BASE_URL + "/api/resource/objects", async (route) => {
    const body = route.request().postDataJSON();
    expect(body.action).toBe("create");
    expect(body).not.toHaveProperty("meetingSourceIds");
    expect(body.object.summaries[0].exportRanges).toEqual([{ start, end }]);
    await route.fulfill({ json: { insertedId: "5".repeat(24) } });
  });
  await page.goto(`/audio/export?start=${start}&end=${end}`);
  await page.getByLabel("Recap", { exact: true }).fill("Full recap");
  await page.getByText("Save as one conversation").click();
  await page.getByLabel("Conversation title").fill("Full meeting");
  await page.getByRole("button", { name: "Save conversation" }).click();
  await expect(page.getByText("Open saved conversation")).toBeVisible();
});
