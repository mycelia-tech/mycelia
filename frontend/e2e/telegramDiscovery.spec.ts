import { BASE_URL, expect, test } from "./fixtures";

test(
  "Searches saved Telegram transcripts on a phone without granting AI access",
  async ({ page, backend }, testInfo) => {
    const id = "tg-" + "a".repeat(24);
    const messageId = "tm-" + "b".repeat(24);
    const status = {
      configured: true,
      enabled: true,
      paused: false,
      phase: "backfill",
      mcp: true,
      lastCheck: "2026-01-05T10:00:00Z",
      lastSuccess: "2026-01-05T10:01:00Z",
      chats: 16,
      totalChats: 16,
      completeChats: 12,
      messages: 14562,
      verifiedChats: 11,
      mismatches: 0,
      aiChats: 0,
      folders: [{ id: 3, title: "Travel" }],
    };
    let sources = [
      { ...status, mode: "full", source: "bastion", isDefault: true, local: false },
      {
        ...status,
        mode: "on-demand",
        source: "mac",
        phase: "idle",
        messages: 120,
        isDefault: false,
        local: true,
      },
    ];
    const chat = {
      id,
      name: "Harbor picnic",
      source: "bastion",
      type: "group",
      ai: false,
      lastDate: status.lastSuccess,
    };
    const searches: Record<string, unknown>[] = [];
    await page.route(BASE_URL + "/api/telegram", async (route) => {
      const body = route.request().postDataJSON();
      const respond = (json: unknown) => route.fulfill({ json });
      switch (body.action) {
        case "status":
          return respond({ sources });
        case "provider":
          sources = sources.map((item) => ({
            ...item,
            isDefault: body.makeDefault ? body.source === item.source : item.isDefault,
            mode: body.source === item.source ? body.mode ?? item.mode : item.mode,
            enabled: body.source === item.source ? body.enabled ?? item.enabled : item.enabled,
          }));
          return respond({ sources });
        case "chats":
          if (body.source === "mac") return respond({ items: [] });
          return respond({ items: [chat, { ...chat, id: "tg-" + "c".repeat(24), name: "Sailing club" }] });
        case "chat":
          return respond(chat);
        case "authors":
          return respond({ items: [{ id: "42", name: "Mia" }] });
        case "search":
          searches.push(body);
          return respond({
            items: [{
              id: messageId,
              chatId: id,
              chatName: chat.name,
              sender: { id: "42", name: "Mia" },
              date: status.lastSuccess,
              media: [{ kind: "voice", transcript: "Meet at the pier at noon." }],
            }],
          });
        default:
          throw new Error(`Unexpected Telegram action ${body.action}`);
      }
    });
    await page.goto("/settings/telegram-archive");
    await expect(page.getByRole("switch", { name: "Allow AI access to Harbor picnic" })).not.toBeChecked();
    await page.screenshot({ path: testInfo.outputPath("telegram-settings.png") });
    await page.setViewportSize({ width: 360, height: 800 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    const mac = page.getByRole("region", { name: "Telegram Archive · Mac" });
    await expect(mac.getByText("Local", { exact: true })).toBeVisible();
    await mac.getByLabel("Import mode for Mac").selectOption("full");
    await expect(mac.getByRole("button", { name: "Run now" })).toBeVisible();
    await mac.getByRole("button", { name: "Make default" }).click();
    await expect(page.getByLabel("Archive for AI access")).toHaveValue("mac");
    await page.getByRole("button", { name: "Make default" }).click();
    await expect(page.getByLabel("Archive for AI access")).toHaveValue("bastion");
    await mac.getByRole("switch").click();
    await expect(mac.getByText("Disabled", { exact: true })).toBeVisible();
    await expect(page.getByRole("switch", { name: "Allow AI access to Harbor picnic" })).not.toBeChecked();
    await page.getByRole("link", { name: "Search Telegram" }).click();
    await page.getByLabel("Telegram messages").fill("pier");
    await page.getByText("Filters", { exact: true }).click();
    await page.getByLabel("Folder").selectOption("3");
    await page.getByRole("button", { name: "Choose chat" }).click();
    await page.getByRole("button", { name: chat.name }).click();
    await page.getByLabel("Message type").selectOption("voice");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(page.getByRole("link", { name: /Meet at the pier/ })).toHaveAttribute(
      "href",
      `/messaging/${id}?messageId=${messageId}`,
    );
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    await page.screenshot({ path: testInfo.outputPath("telegram-search.png"), fullPage: true });
    expect(searches.at(-1)).toMatchObject({
      query: "pier",
      kind: "voice",
      source: "bastion",
      folder: 3,
      chatId: id,
    });
    expect(backend.requests.some((request) => request.resource === "rag")).toBe(false);
  },
);
