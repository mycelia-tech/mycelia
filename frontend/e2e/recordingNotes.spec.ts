import { BASE_URL, expect, test } from "./fixtures";
import { readFile } from "node:fs/promises";

test("regenerate a recording with notes and open a transcript citation", async ({ page }) => {
  const id = "6".repeat(24);
  const start = Date.parse("2026-01-05T10:00:00Z");
  const date = (ms = 0) => ({ $date: new Date(start + ms).toISOString() });
  const prompt = {
    _id: { $oid: "7".repeat(24) },
    name: "Recording Notes · Auto",
    text: "Auto instructions",
  };
  const old = {
    text: "Первый вариант",
    date: date(),
    model: "small",
    starred: true,
  };
  const next = {
    text: `Релиз назначен на пятницу. [00:35](/transcript?start=${
      start + 35000
    }&end=${
      start + 40000
    })\n\n## Задачи\n- [ ] Проверить возврат и прислать скрин — Лена, до четверга. [00:45](/transcript?start=${
      start + 45000
    }&end=${
      start + 49000
    })\n\n## Новый сервер\n- Переезд пока только идея. Стоимость неизвестна. [00:58](/transcript?start=${
      start + 58000
    }&end=${start + 61000})`,
    date: date(90000),
    jobId: "new",
    model: "small",
    promptName: prompt.name,
    recordingNotes: "Проверить даты",
  };
  let generated = false;
  let saved = false;
  let conflicted = false;
  await page.route(BASE_URL + "/api/resource/*", async (route) => {
    const body = route.request().postDataJSON();
    const resource = route.request().url().split("/").at(-1);
    const send = (json: unknown) => route.fulfill({ json });
    if (resource === "objects" && body.action === "update") {
      expect(body.version).toBe(conflicted ? 4 : 3);
      expect(body.field).toBe("summaries");
      expect(body.value.map((s: { text: string }) => s.text)).toEqual([old.text, next.text]);
      expect(body.value.map((s: { starred: boolean }) => s.starred)).toEqual([false, false]);
      // An unrelated edit lands between clicking Save and the server write.
      if (!conflicted) {
        conflicted = true;
        return route.fulfill({ status: 409, json: { error: "Object was modified" } });
      }
      saved = true;
    }
    if (resource === "objects" && ["get", "update"].includes(body.action)) {
      return send({
        _id: { $oid: id },
        name: "Оплата и релиз",
        isConversation: true,
        version: saved ? 5 : conflicted ? 4 : generated ? 3 : 2,
        details: conflicted ? "Правка из второй вкладки" : undefined,
        timeRanges: [{ start: date(), end: date(90000) }],
        summaries: generated ? [{ ...old, starred: !saved }, next] : [old],
        createdAt: date(),
        updatedAt: date(),
      });
    }
    if (body.collection === "configs") {
      return send({
        prompts: { summarization_system: prompt._id },
        features: {},
        createdAt: date(),
        updatedAt: date(),
      });
    }
    if (body.collection === "prompts") return send([prompt]);
    if (body.collection === "transcriptions") {
      return send([{
        _id: { $oid: "2".repeat(24) },
        original: { $oid: "3".repeat(24) },
        start: date(),
        end: date(90000),
        segments: [{ start: 2, end: 4, text: "В четверг?" }, {
          start: 35,
          end: 40,
          text: "Договорились о релизе в пятницу.",
        }, {
          start: 45,
          end: 49,
          text: "Лена проверит возврат и пришлёт скрин до четверга.",
        }, {
          start: 58,
          end: 61,
          text: "Переезд на новый сервер пока только идея, цену не знаем.",
        }],
      }]);
    }
    if (
      body.collection === "speaker_profiles" || body.collection === "objects"
    ) return send([]);
    if (
      resource === "objects" &&
      ["getRelationships", "list"].includes(body.action)
    ) return send([]);
    if (resource === "location" && body.action === "status") {
      return send({ enabled: false });
    }
    if (resource === "speaker-segments") {
      return send(
        body.action === "list"
          ? { segments: [] }
          : { buckets: [], buildingRuns: [] },
      );
    }
    if (resource === "llm" && body.action === "list") return send([]);
    if (body.action === "get_worker_defaults") {
      return send({ defaults: { model: "small" } });
    }
    if (body.action === "enqueue") {
      expect(body.data).toMatchObject({
        objectId: id,
        allowExisting: true,
        prompt: prompt.text,
        recordingNotes: next.recordingNotes,
      });
      generated = true;
      return send({ jobId: "new" });
    }
    if (resource === "jobs" && body.action === "get") {
      return send({ state: "completed" });
    }
    return route.fallback();
  });
  await page.goto("/objects/" + id);
  await expect(page.getByRole("button", { name: "Generate Summary", exact: true })).toHaveCount(0);
  await page.getByRole("switch", { name: "Autosave" }).click();
  await page.getByRole("button", { name: "Unstar summary" }).click();
  await page.getByRole("button", { name: "Regenerate" }).click();
  await expect(page.getByRole("combobox", { name: "Prompt Template" }))
    .toHaveText(prompt.name);
  await page.getByLabel("Notes for this recording").fill(next.recordingNotes);
  await page.getByRole("button", { name: "Generate summary" }).click();
  const citation = page.getByRole("link", { name: "00:35" });
  await expect(citation).toBeVisible();
  await expect(page.getByText("Переезд пока только идея.", { exact: false }))
    .toBeVisible();
  await page.screenshot({
    path: test.info().outputPath("recording-notes.png"),
  });
  await expect(citation).toHaveAttribute(
    "href",
    `/transcript?start=${start + 35000}&end=${start + 40000}`,
  );
  const file = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download .md" }).click();
  const download = await file;
  expect(download.suggestedFilename()).toBe("Оплата и релиз.md");
  const markdown = await readFile(await download.path(), "utf8");
  expect(markdown).toEqual("# Оплата и релиз\n\n" +
    next.text.replaceAll("](/transcript?", `](${BASE_URL}/transcript?`) + "\n");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByRole("button", { name: "Copy Markdown" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(markdown);
  const href = await citation.getAttribute("href");
  // Three actions across two versions before saving, with regeneration in between.
  await page.getByRole("button", { name: "Star summary", exact: true }).click();
  await page.getByRole("button", { name: "Unstar summary", exact: true }).click();
  await page.getByRole("button", { name: "Previous summary" }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => saved).toBe(true);
  await expect(page.getByText("Правка из второй вкладки", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await expect(page.getByText(old.text, { exact: true }).first()).toBeVisible();
  await page.goto(href as string);
  await expect(
    page.getByText("Договорились о релизе в пятницу.", { exact: false }),
  ).toBeVisible();
  await expect(page.getByText("В четверг?", { exact: true })).toHaveCount(0);
});
