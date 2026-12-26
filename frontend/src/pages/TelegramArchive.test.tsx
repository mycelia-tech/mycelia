import type { ReactNode } from "react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { scaleTime, zoomIdentity } from "d3";
import type { TelegramStatus } from "@myceliasdk/telegramArchive.ts";
import { PersonTelegram } from "@/components/PersonTelegram";
import { TelegramTrack } from "@/components/timeline/tracks/TelegramTrack";
import { useTimelineRange } from "@/stores/timelineRange";
import { useSettingsStore } from "@/stores/settingsStore";
import { TelegramSyncStatus } from "@/modules/jobs/TelegramSyncStatus";
import TelegramArchiveSettingsPage from "./settings/TelegramArchiveSettingsPage";
import SearchPage from "./SearchPage";

const { archive, resource } = vi.hoisted(() => ({ archive: vi.fn(), resource: vi.fn() }));
vi.mock("@/lib/telegramArchive", () => ({ telegram: archive }));
vi.mock("@/lib/api", () => ({ callResource: resource }));
vi.mock("@/modules/histogram/useHistogramItems", () => ({
  useHistogramItems: () => ({ items: [], resolution: "day" }),
}));

const from = "2025-01-01T00:00:00.000Z";
const to = "2025-01-02T00:00:00.000Z";
const bastion: TelegramStatus = {
  source: "bastion",
  mode: "full",
  configured: true,
  paused: false,
  phase: "backfill",
  chats: 5,
  totalChats: 9,
  completeChats: 2,
  messages: 100,
  verifiedChats: 1,
  aiChats: 0,
  mismatches: 1,
  mcp: true,
  folders: [{ id: 6, title: "Study" }],
};
const mac: TelegramStatus = { ...bastion, source: "mac", mode: "on-demand" };
let sources: TelegramStatus[];
const chatId = "tg-0123456789abcdef01234567";
const macId = "tg-0123456789abcdef01234568";
const chat = { id: chatId, name: "News", type: "group", ai: false, lastDate: from };
const message = {
  id: "tg-message",
  chatId,
  chatName: chat.name,
  date: from,
  sender: { name: "Amal", id: "27" },
  outgoing: false,
  text: "Caption",
  media: [{ kind: "voice", transcript: "Meeting notes" }],
};
function Address() {
  const location = useLocation();
  return <output data-testid="address">{location.pathname}{location.search}</output>;
}
function mount(children: ReactNode, path = "/") {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        {children}
        <Address />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return client;
}

function mountDiscovery(query: string) {
  const start = new Date(from), end = new Date(to);
  useTimelineRange.getState().setRange(start, end);
  mount(
    <>
      <SearchPage />
      <PersonTelegram personId="person" />
      <TelegramTrack
        scale={scaleTime().domain([start, end]).range([0, 240])}
        transform={zoomIdentity}
        height={40}
        width={240}
        items={[]}
      />
    </>,
    `/search?tab=telegram&q=notes${query}`,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  sources = [{ ...bastion }, { ...mac }];
  const ai = new Set<string>();
  let authorId: string | null = null;
  archive.mockImplementation((action, args) => {
    if (action === "status") return { sources };
    if (action === "provider") {
      const { source, makeDefault, ...changes } = args;
      sources = sources.map((entry) => ({
        ...entry,
        ...(entry.source === source ? changes : {}),
        ...(makeDefault ? { isDefault: source === entry.source } : {}),
      }));
      return { sources };
    }
    if (action === "control") {
      sources = sources.map((entry) =>
        entry.source === args.source ? { ...entry, paused: args.command === "pause" } : entry
      );
      return sources.find((entry) => entry.source === args.source);
    }
    if (action === "setAI") {
      if (args.enabled) ai.add(args.chatId);
      else ai.delete(args.chatId);
      return { ai: args.enabled };
    }
    if (action === "chats") {
      const item = args.source === "mac" ? { ...chat, id: macId, name: "Travel" } : chat;
      return { items: [{ ...item, ai: ai.has(item.id), source: args.source }] };
    }
    if (action === "chat") return chat;
    if (action === "authors") return { items: [message.sender] };
    if (action === "link") {
      authorId = args.authorId;
      return { ok: true };
    }
    if (action === "person") {
      return {
        authorId,
        manual: !!authorId,
        first: from,
        last: to,
        chats: [chat, { ...chat, id: chatId + "a", name: "Amal", type: "private" }],
        items: authorId ? [message] : [],
      };
    }
    if (action === "search") {
      if (args.query === "unavailable") throw new Error("Unavailable");
      if (args.cursor) return { items: [{ ...message, id: "second", text: "More content" }] };
      return { items: [message], partial: true, next: "cursor" };
    }
    if (action === "timeline") {
      return {
        items: [
          { date: from, count: 45 },
          { date: "2025-01-01T19:00:00Z", count: 1, chatId, messageId: message.id, chatName: "News" },
        ],
      };
    }
    throw new Error(action);
  });
});

describe("Telegram Archive", () => {
  it("keeps archive controls available when a message count times out", async () => {
    sources = [{ ...bastion, messages: undefined }];
    mount(<TelegramSyncStatus />);
    expect(await screen.findByText(/Message count unavailable/)).toBeVisible();
    expect(archive).toHaveBeenCalledWith("status", { includeMessageCount: true }, expect.anything());
    expect(screen.getByRole("button", { name: "Run now" })).toBeEnabled();
  });

  it("shows both connections and changes AI access for a single Bastion chat", async () => {
    mount(<TelegramArchiveSettingsPage />);
    const section = await screen.findByRole("region", { name: "Telegram Archive · Mac" });
    expect(within(section).queryByText("Run now")).toBeNull();
    expect(screen.getByText("1 mismatch")).toBeInTheDocument();
    const toggle = await screen.findByRole("switch", { name: "Allow AI access to News" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(archive).toHaveBeenCalledWith("setAI", { chatId, enabled: true });
    fireEvent.click(within(section).getByText("Test connection"));
    expect(await screen.findByText("Connection test succeeded.")).toBeInTheDocument();
    fireEvent.click(within(section).getByText("Refresh catalog"));
    await waitFor(() => expect(archive).toHaveBeenCalledWith("control", { source: "mac", command: "sync" }));
  });
  it("keeps import mode independent of the default and clears saved results on disable", async () => {
    sources = [{ ...bastion, local: true }, { ...mac, enabled: false }];
    const client = mount(<TelegramArchiveSettingsPage />);
    const laptop = within(await screen.findByRole("region", { name: "Telegram Archive · Mac" }));
    const server = within(screen.getByRole("region", { name: "Telegram Archive · Bastion" }));
    expect(server.getByText("Local")).toBeVisible();
    expect(server.getByText("Default")).toBeVisible();
    expect(laptop.queryByRole("link")).toBeNull();
    expect(laptop.queryByText("Make default")).toBeNull();
    const toggle = laptop.getByRole("switch");
    const mode = laptop.getByLabelText("Import mode for Mac");
    expect(toggle).not.toBeChecked();
    fireEvent.change(mode, { target: { value: "full" } });
    await waitFor(() => expect(mode).toHaveValue("full"));
    expect(archive).toHaveBeenCalledWith("provider", { source: "mac", mode: "full" });
    expect(toggle).not.toBeChecked();
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    expect(await laptop.findByText("Run now")).toBeVisible();
    expect(archive).toHaveBeenCalledWith("provider", { source: "mac", enabled: true });
    fireEvent.click(laptop.getByText("Make default"));
    expect(await laptop.findByText("Default")).toBeVisible();
    expect(archive).toHaveBeenCalledWith("provider", { source: "mac", makeDefault: true });
    expect(server.getByLabelText("Import mode for Bastion")).toHaveValue("full");
    expect(screen.getByLabelText("Archive for AI access")).toHaveValue("mac");
    await screen.findByRole("switch", { name: "Allow AI access to Travel" });
    const { apiEndpoint, sessionRevision } = useSettingsStore.getState();
    const cached = ["telegram", apiEndpoint, sessionRevision, "search", { source: "mac" }];
    const memory = ["memory-search", apiEndpoint, "q=picnic"];
    client.setQueryData(cached, "saved message");
    client.setQueryData(memory, "saved result");
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(archive).toHaveBeenCalledWith("provider", { source: "mac", enabled: false });
    expect(client.getQueryData(cached)).toBeUndefined();
    expect(client.getQueryData(memory)).toBeUndefined();
    expect(laptop.queryByText("Run now")).toBeNull();
    expect(screen.getByLabelText("Archive for AI access")).toHaveValue("bastion");
    expect(screen.queryByText("Travel")).toBeNull();
    expect(archive.mock.calls.some(([action]) => action === "setAI")).toBe(false);
  });
  it("limits AI controls to the chosen enabled archive, including on-demand imports", async () => {
    mount(<TelegramArchiveSettingsPage />);
    const selector = await screen.findByLabelText("Archive for AI access");
    fireEvent.change(selector, { target: { value: "mac" } });
    const toggle = await screen.findByRole("switch", { name: "Allow AI access to Travel" });
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(archive).toHaveBeenCalledWith("setAI", { chatId: macId, enabled: true });
    fireEvent.change(selector, { target: { value: "bastion" } });
    expect(await screen.findByRole("switch", { name: "Allow AI access to News" })).not.toBeChecked();
  });
  it("does not offer archive data or connection actions without a configured, enabled reader", async () => {
    sources = [{ ...bastion, configured: false }, { ...mac, enabled: false }];
    mount(<TelegramArchiveSettingsPage />);
    expect(await screen.findByRole("switch", { name: "Enable Mac archive" })).toBeEnabled();
    expect(screen.queryByRole("switch", { name: "Enable Bastion archive" })).toBeNull();
    expect(screen.queryByText("TELEGRAM_ARCHIVE_CONFIG")).toBeNull();
    expect(screen.queryByText("Run now")).toBeNull();
    expect(screen.queryByText("Test connection")).toBeNull();
    expect(screen.queryByText("Search Telegram")).toBeNull();
    expect(screen.queryByText("AI access")).toBeNull();
    expect(archive.mock.calls.every(([action]) => action === "status")).toBe(true);
  });
  it("shows only Bastion when its server has no Mac reader", async () => {
    sources = [
      { ...bastion, local: true, enabled: true, isDefault: true },
      { ...mac, configured: false, enabled: false },
    ];
    mount(<TelegramArchiveSettingsPage />);
    expect(await screen.findByRole("switch", { name: "Enable Bastion archive" })).toBeChecked();
    expect(screen.queryByRole("region", { name: "Telegram Archive · Mac" })).toBeNull();
    expect(screen.queryByText("TELEGRAM_ARCHIVE_CONFIG")).toBeNull();
    const selector = screen.getByLabelText("Archive for AI access");
    expect(selector).toHaveValue("bastion");
    expect(within(selector).getAllByRole("option")).toHaveLength(1);
  });
  it("shows setup help if no reader is installed", async () => {
    sources = [{ ...bastion, configured: false }, { ...mac, configured: false }];
    mount(<TelegramArchiveSettingsPage />);
    expect(await screen.findByText("TELEGRAM_ARCHIVE_CONFIG")).toBeVisible();
    expect(screen.queryByRole("switch")).toBeNull();
  });
  it("keeps the saved provider settings on failure and hides sensitive error details", async () => {
    mount(<TelegramArchiveSettingsPage />);
    const toggle = await screen.findByRole("switch", { name: "Enable Mac archive" });
    await screen.findByText("News");
    archive.mockRejectedValueOnce(new Error("secret path"));
    fireEvent.click(toggle);
    expect(await screen.findByRole("alert")).toHaveTextContent("Archive request failed");
    expect(screen.queryByText(/secret path/)).toBeNull();
    expect(toggle).toBeChecked();
  });
  it("shows sync coverage and pause controls on Jobs without enabling Mac sync", async () => {
    mount(<TelegramSyncStatus compact />);
    expect(await screen.findByText(/2 of 9 chats complete/)).toBeInTheDocument();
    expect(screen.queryByText(/Mac/)).toBeNull();
    fireEvent.click(screen.getByText("Pause"));
    expect(await screen.findByText("Resume")).toBeVisible();
    expect(screen.getByRole("button", { name: "Run now" })).toBeDisabled();
    fireEvent.click(screen.getByText("Resume"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Run now" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() =>
      expect(archive).toHaveBeenCalledWith("control", { source: "bastion", command: "sync" })
    );
  });
  it("runs two independent full imports in Jobs and pauses only the selected one", async () => {
    sources = [bastion, { ...mac, mode: "full", local: true, isDefault: true }];
    mount(<TelegramSyncStatus compact />);
    const laptop = within(await screen.findByRole("region", { name: "Telegram Archive · Mac" }));
    const server = within(screen.getByRole("region", { name: "Telegram Archive · Bastion" }));
    expect(laptop.getByText("Local")).toBeVisible();
    fireEvent.click(laptop.getByText("Pause"));
    expect(await laptop.findByText("Resume")).toBeVisible();
    expect(archive).toHaveBeenCalledWith("control", { source: "mac", command: "pause" });
    expect(laptop.getByText("Run now")).toBeDisabled();
    expect(server.getByText("Run now")).toBeEnabled();
    fireEvent.click(laptop.getByText("Resume"));
    await waitFor(() => expect(laptop.getByText("Run now")).toBeEnabled());
    fireEvent.click(laptop.getByText("Run now"));
    await waitFor(() => expect(archive).toHaveBeenCalledWith("control", { source: "mac", command: "sync" }));
  });
  it("excludes disabled full imports from Jobs", async () => {
    sources = [{ ...bastion, enabled: false }, { ...mac, mode: "full" }];
    mount(<TelegramSyncStatus compact />);
    expect(await screen.findByText("Telegram Archive · Mac")).toBeVisible();
    expect(screen.queryByText(/Bastion/)).toBeNull();
  });
  it.each([
    ["", "mac", false],
    ["&source=bastion", "bastion", true],
  ])(
    "uses the default or explicit source for search, people and timeline with %s",
    async (query, source, remote) => {
      sources = [{ ...bastion, local: true, mode: "on-demand" }, { ...mac, isDefault: true, mode: "full" }];
      mountDiscovery(query);
      for (const action of ["search", "person", "timeline"]) {
        await waitFor(() =>
          expect(archive).toHaveBeenCalledWith(
            action,
            expect.objectContaining({ source, ...(action === "search" ? { remote } : {}) }),
            expect.any(AbortSignal),
          )
        );
        expect(
          archive.mock.calls.filter(([name]) => name === action).every(([, args]) => args.source === source),
        )
          .toBe(true);
      }
    },
  );
  it("never redirects a disabled archive link to another source in search, people or timeline", async () => {
    sources = [{ ...bastion, enabled: false }, { ...mac, isDefault: true }];
    mountDiscovery("&source=bastion");
    expect(await screen.findByText("This Telegram archive or chat is unavailable.")).toBeVisible();
    expect(screen.getByText("Telegram archive unavailable")).toBeVisible();
    expect(screen.getByLabelText("Telegram archive")).toHaveValue("");
    expect(archive.mock.calls.every(([action]) => action === "status")).toBe(true);
  });
  it("supports filtered searches, transcripts, pagination and exact links independently of RAG", async () => {
    mount(
      <SearchPage />,
      `/search?tab=telegram&chatId=${chatId}&folder=6&start=${from}&end=${to}&author=27&direction=in&kind=voice&q=Meeting`,
    );
    const result = await screen.findByRole("link", { name: /Caption/ });
    expect(result).toHaveAttribute("href", `/messaging/${chatId}?messageId=tg-message`);
    expect(result).toHaveTextContent("Meeting notes");
    expect(screen.getByText(/Partial results/)).toBeVisible();
    expect(archive).toHaveBeenCalledWith(
      "search",
      expect.objectContaining({
        source: "bastion",
        chatId,
        query: "Meeting",
        kind: "voice",
        folder: 6,
        start: from,
        end: to,
        author: "27",
        outgoing: false,
      }),
      expect.any(AbortSignal),
    );
    fireEvent.click(screen.getByText("More results"));
    expect(await screen.findByText("More content")).toBeInTheDocument();
    expect(resource).not.toHaveBeenCalled();
  });
  it("keeps server failures distinct from empty results and clears filters when switching source", async () => {
    mount(<SearchPage />, "/search?tab=telegram&folder=6&author=27&q=unavailable");
    expect(await screen.findByRole("alert")).toHaveTextContent("Telegram search failed.");
    expect(screen.queryByText("No matching messages.")).toBeNull();
    fireEvent.change(screen.getByLabelText("Archive"), { target: { value: "mac" } });
    fireEvent.change(screen.getByLabelText("Telegram messages"), { target: { value: "notes" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() =>
      expect(archive).toHaveBeenCalledWith(
        "search",
        expect.objectContaining({
          source: "mac",
          remote: true,
          query: "notes",
          folder: undefined,
          author: undefined,
        }),
        expect.any(AbortSignal),
      )
    );
    expect(resource).not.toHaveBeenCalled();
  });
  it("links by numeric Telegram ID and shows dated direct and shared chats", async () => {
    mount(<PersonTelegram personId="person" />);
    fireEvent.click(await screen.findByText("Link Telegram user"));
    const input = screen.getByLabelText("Telegram user ID");
    fireEvent.change(input, { target: { value: "Amal" } });
    expect(input).toBeInvalid();
    fireEvent.change(input, { target: { value: "27" } });
    fireEvent.click(screen.getByText("Save link"));
    expect(await screen.findByText(/Direct · Amal/)).toBeVisible();
    expect(screen.getByText(/Group · News/)).toBeVisible();
    expect(archive).toHaveBeenCalledWith("link", { personId: "person", authorId: "27" });
    expect(screen.getByRole("link", { name: /Caption/ })).toHaveAttribute(
      "href",
      `/messaging/${chatId}?messageId=tg-message`,
    );
    fireEvent.click(await screen.findByText("Manage link"));
    fireEvent.click(screen.getByText("Remove manual link"));
    expect(await screen.findByText("Link Telegram user")).toBeVisible();
    expect(archive).toHaveBeenCalledWith("link", { personId: "person", authorId: null });
  });
  it("zooms activity buckets, links search by period, and opens exact messages from the keyboard", async () => {
    const start = new Date(from), end = new Date(to);
    useTimelineRange.getState().setRange(start, end);
    const zoomTo = vi.fn();
    mount(
      <TelegramTrack
        scale={scaleTime().domain([start, end]).range([0, 240])}
        transform={zoomIdentity}
        height={40}
        width={240}
        items={[]}
        zoomTo={zoomTo}
      />,
      "/timeline?track=telegram",
    );
    fireEvent.click(await screen.findByRole("button", { name: /45 messages/ }));
    expect(zoomTo).toHaveBeenCalledWith(start, new Date("2025-01-01T01:00:00Z"));
    const url = new URL(
      screen.getByRole("link", { name: "View this period" }).getAttribute("href")!,
      "https://example.test",
    );
    expect(url.searchParams.get("start")).toBe(from);
    expect(url.searchParams.get("end")).toBe(to);
    fireEvent.keyDown(screen.getByRole("button", { name: /News/ }), { key: "Enter" });
    expect(screen.getByTestId("address")).toHaveTextContent(`/messaging/${chatId}?messageId=tg-message`);
  });
});
