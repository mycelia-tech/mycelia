import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { callResource } from "@/lib/api";
import TranscriptPage from "./TranscriptPage";

vi.mock("@/lib/api", () => ({ callResource: vi.fn() }));
vi.mock("@/hooks/useSelectedVoiceProfile", () => ({
  useSelectedVoiceProfile: () => ({ profiles: [] }),
}));
vi.mock("@/modules/audio/player", () => ({ useAudioPlayer: () => ({}) }));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: Object.assign(() => ({ timeFormat: "24h" }), {
    getState: () => ({ timeFormat: "24h" }),
  }),
}));
vi.mock("@/components/DateRangePicker", () => ({ DateRangePicker: () => null }));
vi.mock("@/modules/speakers", () => ({ SpeakerBadge: () => null }));
vi.mock("@/components/voice/VoiceProfileContextBar", () => ({
  VoiceProfileContextBar: () => null,
}));

it.each([false, true])("shows only cited words at a summary link (diarization %s)", async (diarized) => {
  const base = Date.UTC(2026, 0, 1);
  const words = [
    { start: 3, end: 4, word: "Before." },
    { start: 6, end: 7, word: " We" },
    { start: 7, end: 8, word: " agree!" },
  ];
  const doc = {
    original: "recording",
    start: new Date(base), end: new Date(base + 10_000),
    segments: [
      { start: 3, end: 8, text: "Before. We agree!", words },
      { start: 3, end: 8, text: "Ambiguous edit", words },
      { start: 5, end: 7, text: "No word times" },
      { start: 6, end: 7, text: "Contained" },
    ],
  };
  const turns = diarized ? [{
    _id: "turn", original: doc.original, speaker: "speaker",
    start: doc.start, end: doc.end, embedding: [1, 0],
  }] : [];
  vi.mocked(callResource).mockImplementation(async (resource) =>
    resource === "mongo" ? [doc] : { segments: turns }
  );
  render(
    <MemoryRouter initialEntries={["/transcript?start=" + (base + 6000) + "&end=" + (base + 8000)]}>
      <TooltipProvider><TranscriptPage /></TooltipProvider>
    </MemoryRouter>,
  );
  expect(await screen.findByText("Contained")).toBeTruthy();
  expect(screen.queryAllByText(/Before\.|Ambiguous edit|No word times/)).toHaveLength(0);
  expect(screen.getByText("We agree!")).toBeTruthy();
  expect(doc.segments[0].words).toHaveLength(3);
});
