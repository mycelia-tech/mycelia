import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ObjectPlayerTranscript } from "./ObjectPlayerTranscript";

// JSDOM does not implement the viewport scroll used during playback.
const originalScroll = HTMLElement.prototype.scrollTo;
beforeAll(() => {
  if (!originalScroll) HTMLElement.prototype.scrollTo = vi.fn();
});
afterAll(() => {
  if (!originalScroll) Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
});

vi.mock("@/modules/audio/player", () => ({ useAudioPlayer: () => ({}) }));
vi.mock("@/modules/audio/useShortConversationAudio", () => ({
  SHORT_CONVERSATION_MS: 60_000,
  useShortConversationAudio: () => ({ ready: false, seconds: 0 }),
}));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({ volume: 1, playbackRate: 1, timeFormat: "24h" }),
}));
vi.mock("@/lib/api", () => ({
  callResource: async (_resource: string, request: { action: string; collection?: string; query?: { start?: { $lt?: Date } } }) => {
    if (request.collection === "speaker_profiles") return [{ _id: "alice", name: "Alice", is_primary: true }];
    if (request.collection === "transcriptions") {
      if (Number(request.query?.start?.$lt) === 8000) return [{
        original: "boundary", start: new Date(0), end: new Date(12000),
        segments: [
          {
            start: 3, end: 8, text: "Before. Inside.", words: [
              { start: 3, end: 4, word: "Before." },
              { start: 6, end: 8, word: " Inside." },
            ],
          },
          { start: 7, end: 10, text: "Edited outside" },
        ],
      }];
      return [...["first", "second"].map((original) => ({
        original, start: new Date(0), end: new Date(3000), segments: [{ start: 1, end: 3, text: original }],
      })), {
        original: "third", start: new Date(0), end: new Date(5000),
        segments: [{ start: 3, end: 5, text: "Yes. No.", words: [
          { start: 3, end: 4, word: "Yes." }, { start: 4, end: 5, word: " No." },
        ] }],
      }];
    }
    if (request.action === "coverage") return { buckets: [{ counts: { diarized: 2, pending: 1 } }], buildingRuns: [] };
    if (request.action === "list") return { segments: [{
      _id: "turn-1", original_id: "first", start: new Date(1000), end: new Date(3000),
      speakerIdentity: { state: "matched", source: "manual_projection", profileId: "alice" },
    }, ...Array.from({length: 500}, (_,i) => ({
      _id: "extra-"+i, original_id:"elsewhere", start:new Date(0),end:new Date(200),
    })), ...[0,1].map(i => ({
      _id:"change-"+i, original_id:"third", speaker:"SPEAKER_0"+i,
      start:new Date(3000+1000*i),end:new Date(4000+1000*i),
    }))] };
    throw new Error("Unexpected request");
  },
}));

it("opens the correct turn from a conversation and shows partial processing", async () => {
  render(<MemoryRouter><QueryClientProvider client={new QueryClient()}>
    <ObjectPlayerTranscript showSpeakers timeRange={{ start: new Date(0), end: new Date(5000) }} />
  </QueryClientProvider></MemoryRouter>);
  expect(await screen.findByText("Audio chunks · 2 processed · 1 pending")).toBeVisible();
  const first = (await screen.findByText("first")).parentElement!;
  const speaker = await within(first).findByRole("link", { name: "Alice (me) · confirmed" });
  expect(speaker).toHaveAttribute("href", "/diarizations/turn-1");
  const yes = (await screen.findByText("Yes.")).parentElement!;
  const no = (await screen.findByText("No.")).parentElement!;
  expect(within(yes).getByRole("link", { name: "Speaker 1" })).toHaveAttribute("href", "/diarizations/change-0");
  expect(within(no).getByRole("link", { name: "Speaker 2" })).toHaveAttribute("href", "/diarizations/change-1");
  expect(within(screen.getByText("second").parentElement!).queryByRole("link")).toBeNull();
});

it("shows just aligned speech in a clip even when speaker labels are off", async () => {
  render(<MemoryRouter><QueryClientProvider client={new QueryClient()}>
    <ObjectPlayerTranscript timeRange={{ start: new Date(6000), end: new Date(8000) }} />
  </QueryClientProvider></MemoryRouter>);
  const visible = (await screen.findByText("Inside.")).parentElement!;
  expect(within(visible).getByText("(2s)")).toBeVisible();
  expect(screen.queryByText(/Before|Edited outside/)).toBeNull();
});

it("clips words before splitting a crossing line by speaker", async () => {
  render(<MemoryRouter><QueryClientProvider client={new QueryClient()}>
    <ObjectPlayerTranscript showSpeakers timeRange={{ start: new Date(4000), end: new Date(5000) }} />
  </QueryClientProvider></MemoryRouter>);
  const visible = (await screen.findByText("No.")).parentElement!;
  expect(await within(visible).findByRole("link", { name: "Speaker 2" }))
    .toHaveAttribute("href", "/diarizations/change-1");
  expect(within(visible).getByText("(1s)")).toBeVisible();
  expect(screen.queryByText(/Yes\./)).toBeNull();
});
