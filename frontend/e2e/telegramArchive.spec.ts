import { BASE_URL, expect, test } from "./fixtures";

// The archive, AI and history endpoints are synthetic. All other network
// traffic still goes through the fail-closed browser fixture.
test(
  "Telegram Archive opens a message, protects deleted content and fits a phone",
  async ({ page }, testInfo) => {
    const id = "tg-" + "0".repeat(24);
    const messageId = "tm-" + "1".repeat(24);
    const chat = {
      id,
      source: "bastion",
      name: "Harbor picnic",
      type: "group",
      participants: 4,
      ai: false,
      folders: [],
      count: 27,
      archived: false,
      url: "https://example.org/",
      preview: "See you there!",
    };
    const first = {
      id: messageId,
      chatId: id,
      sender: { name: "Mia", id: "42" },
      date: "2026-01-05T10:00:00Z",
      text: "Shall we meet on the pier at noon?",
      outgoing: false,
      url: "https://example.org/",
      reactions: [{ emoji: "👍", count: 2 }],
      replyCount: 1,
      threadCount: 2,
    };
    let historyRequests = 0;
    await page.route(BASE_URL + "/api/telegram", async (route) => {
      const { action } = route.request().postDataJSON();
      const respond = (json: unknown) => route.fulfill({ json });
      switch (action) {
        case "status":
          return respond({
            sources: [{
              source: "bastion",
              configured: true,
              phase: "Ready",
              folders: [],
              mode: "full",
              mcp: true,
            }],
          });
        case "chats":
          return respond({
            items: [chat, { ...chat, id: id + "1", type: "private", name: "Lee", preview: "Thanks!" }],
          });
        case "chat":
          return respond(chat);
        case "stats":
          return respond({ local: 3, archived: 27, verified: false, mismatch: false });
        case "messages":
          return respond({
            items: [
              {
                ...first,
                id: "later",
                text: "See you there!",
                outgoing: true,
                reactions: [],
                replyTo: messageId,
                replyText: first.text,
                replyCount: 0,
                threadCount: 0,
              },
              first,
              {
                ...first,
                id: "removed",
                deleted: true,
                text: undefined,
                reactions: [],
                replyCount: 0,
                threadCount: 0,
              },
            ],
          });
        case "authors":
          return respond({ items: [first.sender] });
        case "versions":
          historyRequests++;
          return respond({
            message: { ...first, text: "Bring a picnic blanket." },
            versions: [{ text: "Bring a blanket." }],
          });
        default:
          return route.fallback();
      }
    });
    await page.goto("/messaging/" + id + "?messageId=" + messageId);
    const selected = page.locator('article[aria-current="location"]');
    await expect(selected).toBeInViewport();
    await expect(selected).toContainText(first.text);
    await expect(page.getByRole("switch", { name: "Include in AI" })).not.toBeChecked();
    await expect(page.getByText("3 messages saved · 27 in archive")).toBeVisible();
    await expect(page.getByText("Bring a picnic blanket.")).toHaveCount(0);
    expect(historyRequests).toBe(0);
    await page.screenshot({ path: testInfo.outputPath("telegram-desktop.png") });
    await page.getByRole("button", { name: "Reveal deleted message" }).click();
    await expect(page.getByRole("dialog")).toContainText("Bring a picnic blanket.");
    await expect(page.getByRole("dialog").locator("ins")).toHaveText("picnic");
    expect(historyRequests).toBe(1);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
    await page.setViewportSize({ width: 360, height: 800 });
    await expect(page.getByRole("button", { name: "Back to chats" })).toBeVisible();
    await expect(selected).toBeInViewport();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    await page.screenshot({ path: testInfo.outputPath("telegram-mobile.png") });
    await page.getByRole("button", { name: "Chat information" }).click();
    await expect(page.getByRole("dialog").getByText("Participants", { exact: false }).first()).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
    await page.getByRole("button", { name: "Back to chats" }).click();
    await expect(page).toHaveURL(/\/messaging\?source=bastion$/);
    await expect(page.getByRole("button", { name: /Harbor picnic/ })).toBeVisible();
  },
);
