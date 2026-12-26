import { QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { TelegramChat, TelegramMessage, TelegramStatus } from "@myceliasdk/telegramArchive.ts";
import { queryClient } from "@/lib/queryClient";
import MessengerPage from "@/pages/MessengerPage";
import { MessageText } from "./MessageText";
import { diffVersions } from "./VersionDiff";

const { request, ticket } = vi.hoisted(() => ({ request: vi.fn(), ticket: vi.fn() }));
vi.mock("@/lib/telegramArchive", () => ({ telegram: request, telegramMedia: ticket }));
vi.mock("@/modules/messenger/platforms/mycelia.tsx", () => ({ myceliaPlatform: { id: "mycelia" } }));

const id = "tg-" + "1".repeat(24);
const mid = "tm-" + "2".repeat(24);
const status: TelegramStatus = {
  source: "bastion",
  configured: true,
  mode: "full",
  paused: false,
  phase: "Ready",
  chats: 1500,
  completeChats: 100,
  messages: 5000,
  aiChats: 0,
  verifiedChats: 1,
  mismatches: 0,
  mcp: true,
  folders: [{ id: 2, title: "Friends" }],
};
const chat: TelegramChat = {
  id,
  source: "bastion",
  name: "Harbor group",
  type: "group",
  archived: false,
  folders: [2],
  ai: false,
  forum: true,
  participants: 2,
  url: "https://example.org/",
};
const message: TelegramMessage = {
  id: mid,
  chatId: id,
  sender: { id: "1", name: "Mia" },
  date: "2026-01-01T00:00:00Z",
  outgoing: false,
  text: "Hello world",
  url: "https://example.org/",
  topicId: 1,
  pinned: true,
  media: [{ kind: "voice", path: "/media/voice", transcript: "A recording" }],
  replyTo: "parent",
  replyText: "Hi",
  replyCount: 2,
  threadCount: 4,
  reactions: [{ emoji: "⭐", count: 3 }],
};

function mount(path = "/messaging") {
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/messaging/:chatId?" element={<MessengerPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  queryClient.clear();
  request.mockReset();
  ticket.mockReset().mockResolvedValue("/api/telegram/file/fictional-ticket");
  request.mockImplementation((action, args) => {
    switch (action) {
      case "status":
        return { sources: [status, { ...status, source: "mac", mode: "on-demand" }] };
      case "chats":
        if (args.source === "mac") return { items: [{ ...chat, name: "Mac sailing" }] };
        if (args.type) return { items: [{ ...chat, name: "Filtered group" }] };
        return {
          items: Array.from(
            { length: 1500 },
            (_, index) => ({ ...chat, name: "Chat " + index, id: id + index }),
          ),
        };
      case "chat":
        return chat;
      case "stats":
        return { local: 5, archived: 27, verified: false, mismatch: false };
      case "authors":
        return { items: [message.sender] };
      case "topics":
        return { items: [{ id: 1, title: "General" }] };
      case "setAI":
        return { ai: args.enabled };
      case "search":
        return { items: [{ ...message, text: "Remote match" }] };
      case "messages": {
        if (args.cursor) return { items: [{ ...message, id: args.cursor, text: args.cursor }] };
        if (args.messageId === "parent") {
          return { items: [{ ...message, id: "parent", text: "Parent text", replyTo: undefined }] };
        }
        if (args.kind) return { items: [{ ...message, text: "Filtered " + args.kind }] };
        return {
          items: [
            message,
            { ...message, chatId: "other", id: "other", text: "Wrong chat" },
            {
              ...message,
              id: "deleted",
              deleted: true,
              text: "Do not render",
              media: [{ kind: "photo", path: "/media/secret" }],
            },
          ],
          next: "Older item",
          newer: "Newer item",
        };
      }
      case "versions":
        return { message: { ...message, text: "Released version" }, versions: [{ text: "Old version" }] };
      default:
        throw new Error("Unexpected " + action);
    }
  });
});

describe("Telegram Archive in Messenger", () => {
  it("picks the host default before fetching any catalog, independent of sync mode", async () => {
    request.mockResolvedValueOnce({
      sources: [
        { ...status, mode: "on-demand" },
        { ...status, source: "mac", isDefault: true },
      ],
    });
    mount();
    await screen.findByText("Mac sailing");
    expect(screen.getByLabelText("Archive source")).toHaveValue("mac");
    expect(request.mock.calls.filter(([action]) => action === "chats").map(([, args]) => args.source))
      .toEqual(["mac"]);
    fireEvent.click(screen.getByRole("button", { name: "Messages" }));
    expect(screen.getByLabelText("Via MCP")).not.toBeChecked();
  });

  it("honors a connected source in a link and excludes disabled archives", async () => {
    request.mockResolvedValueOnce({
      sources: [
        { ...status, enabled: false, isDefault: true },
        { ...status, source: "mac", local: true },
      ],
    });
    mount("/messaging?source=mac");
    await screen.findByText("Mac sailing");
    expect(screen.queryByRole("option", { name: "Bastion" })).toBeNull();
    expect(request.mock.calls.some(([, args]) => args.source === "bastion")).toBe(false);
  });

  it("does not reinterpret an explicit disabled link as a request for the local archive", async () => {
    request.mockResolvedValueOnce({
      sources: [
        { ...status, enabled: false },
        { ...status, source: "mac", local: true },
      ],
    });
    mount("/messaging/" + id + "?source=bastion");
    expect(await screen.findByText("This archive is unavailable on this server.")).toBeVisible();
    expect(request.mock.calls.map(([action]) => action)).toEqual(["status"]);
  });

  it("resolves the source by chat ID before fetching a catalog and allows manual AI on Mac", async () => {
    request.mockResolvedValueOnce({ sources: [status, { ...status, source: "mac", mode: "full" }] })
      .mockResolvedValueOnce({ ...chat, source: "mac" });
    mount("/messaging/" + id + "?messageId=" + mid);
    await screen.findByText("Hello world");
    expect(screen.getByLabelText("Archive source")).toHaveValue("mac");
    expect(request.mock.calls.some(([, args]) => args.source === "bastion")).toBe(false);
    fireEvent.click(screen.getByLabelText("Chat information"));
    const toggle = await screen.findByRole("switch");
    expect(toggle).not.toBeChecked();
    expect(request.mock.calls.some(([action]) => action === "setAI")).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
  });

  it("windows long catalogs and resets filters between sources", async () => {
    mount();
    await screen.findByText("Chat 0");
    expect(request).toHaveBeenCalledWith("status", { includeMessageCount: false }, expect.anything());
    expect(screen.getAllByText(/^Chat \d+/).length).toBeLessThan(30);
    const list = screen.getByRole("region", { name: "Chats" });
    fireEvent.scroll(list, { target: { scrollTop: 72 * 1470 } });
    expect(screen.getByText("Chat 1470")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Groups" }));
    expect(await screen.findByText("Filtered group")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Archive source"), { target: { value: "mac" } });
    expect(await screen.findByText("Mac sailing")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText("Filtered group")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Messages" }));
    fireEvent.change(screen.getByLabelText("Search all messages"), { target: { value: "match" } });
    expect(await screen.findByText("Remote match")).toBeInTheDocument();
    expect(request).toHaveBeenCalledWith(
      "search",
      expect.objectContaining({ source: "mac", query: "match", remote: true }),
      expect.anything(),
    );
  });

  it("opens off-page chats, keeps equal-date rows and loads context both ways", async () => {
    mount("/messaging/" + id + "?messageId=" + mid);
    const target = await screen.findByText("Hello world");
    expect(target.closest("article")).toHaveAttribute("aria-current", "location");
    expect(screen.getByText("Harbor group")).toBeInTheDocument();
    expect(within(target.closest("article")!).getByText("Replies (2/4)")).toBeInTheDocument();
    expect(screen.getByText("⭐ 3")).toBeInTheDocument();
    expect(screen.queryByText("Wrong chat")).toBeNull();
    expect(screen.getByText("Transcript")).toBeInTheDocument();
    expect(ticket).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Voice message"));
    await waitFor(() =>
      expect(screen.getByLabelText("Voice message")).toHaveAttribute(
        "src",
        "/api/telegram/file/fictional-ticket",
      )
    );
    fireEvent.click(screen.getByText("Older messages"));
    await screen.findByText("Older item");
    fireEvent.click(screen.getByText("Newer messages"));
    await screen.findByText("Newer item");
    expect(screen.getAllByText("Hello world")).toHaveLength(1);
    for (const direction of ["older", "newer"]) {
      expect(request).toHaveBeenCalledWith(
        "messages",
        expect.objectContaining({ direction, messageId: undefined }),
        expect.anything(),
      );
    }
    fireEvent.click(screen.getAllByText("Hi")[0]);
    expect(await screen.findByText("Parent text")).toBeInTheDocument();
  });

  it("keeps deleted text and media hidden until the user requests history", async () => {
    mount("/messaging/" + id);
    const reveal = await screen.findByRole("button", { name: "Reveal deleted message" });
    expect(screen.queryByText("Do not render")).toBeNull();
    expect(ticket).not.toHaveBeenCalled();
    expect(request.mock.calls.some(([action]) => action === "versions")).toBe(false);
    fireEvent.click(reveal);
    const history = within(await screen.findByRole("dialog"));
    expect(await history.findByText("Released version")).toBeVisible();
    expect(history.getByText("Old").tagName).toBe("DEL");
    expect(history.getByText("Released").tagName).toBe("INS");
    expect(request).toHaveBeenCalledWith("versions", { chatId: id, messageId: "deleted" }, expect.anything());
  });

  it("only opts into AI on request and supports the media filter", async () => {
    mount("/messaging/" + id);
    fireEvent.click(await screen.findByLabelText("Chat information"));
    const toggle = await screen.findByRole("switch");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(request.mock.calls.some(([action]) => action === "setAI")).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(request).toHaveBeenCalledWith("setAI", { chatId: id, enabled: true });
    fireEvent.click(screen.getByRole("button", { name: "Media" }));
    expect(await screen.findByText("Filtered media")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Context" }));
    expect((await screen.findByText("Hello world")).closest("article")).toHaveAttribute(
      "aria-current",
      "location",
    );
    expect(screen.queryByLabelText("Clear message filter")).toBeNull();
  });

  it("can request MCP matches inside one chat and open the matched message", async () => {
    mount("/messaging/" + id);
    fireEvent.click(await screen.findByRole("button", { name: "Search this chat" }));
    fireEvent.click(screen.getByLabelText("Via MCP"));
    fireEvent.change(screen.getByLabelText("Find messages"), { target: { value: "world" } });
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    await screen.findByText("Remote match");
    expect(request).toHaveBeenCalledWith(
      "search",
      expect.objectContaining({
        source: "bastion",
        query: "world",
        chatId: id,
        remote: true,
      }),
      expect.anything(),
    );
    fireEvent.click(screen.getByText("Context"));
    expect((await screen.findByText("Hello world")).closest("article")).toHaveFocus();
  });

  it("uses UTF-16 offsets, restricts links and preserves sparse edits", () => {
    render(
      <MessageText
        text="🙂 Hi unsafe"
        entities={[
          { type: "MessageEntityBold", offset: 3, length: 2 },
          { type: "text_link", offset: 6, length: 6, url: "javascript:alert(1)" },
        ]}
      />,
    );
    expect(screen.getByText("Hi").tagName).toBe("STRONG");
    expect(screen.queryByRole("link")).toBeNull();
    const diff = diffVersions("раз два три четыре", "один два три пять");
    expect(diff).toContainEqual({ kind: "keep", text: " два три " });
  });
});
