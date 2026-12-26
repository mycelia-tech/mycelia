import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { QualityScores } from "./SampleQuality";
import { SelectionQuality } from "./SelectionQuality";
import { suggestedSample } from "@/lib/participants";

const call = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ callResource: call }));
const quality = {
  model: "dnsmos-p835",
  speech: 3.3,
  background: 3.5,
  overall: 3,
};

it("uses the same inclusive thresholds for the label and suggestions", () => {
  const view = render(<QualityScores quality={quality} />);
  expect(suggestedSample(quality)).toBe(true);
  expect(screen.getByText("Passes quality")).toBeTruthy();
  for (const key of ["speech", "background", "overall"] as const) {
    const low = { ...quality, [key]: quality[key] - .001 };
    expect(suggestedSample(low)).toBe(false);
    view.rerender(<QualityScores quality={low} />);
    expect(screen.getByText("Below threshold")).toBeTruthy();
    expect(screen.getByText(/<.*↓/)).toBeTruthy();
  }
});

it("keeps the quality of the audio when switching profiles and clears the old score", async () => {
  call.mockImplementation(async (_, req) =>
    req.action === "selection-quality"
      ? { quality, segmentId: "exact" }
      : { similarity: req.profileId === "a" ? .7 : null, revision: 8 }
  );
  const client = new QueryClient();
  const ui = (name: string) => (
    <QueryClientProvider client={client}>
      <SelectionQuality
        originalId="source"
        start={new Date(0)}
        end={new Date(15000)}
        profile={{ id: name, name }}
      />
    </QueryClientProvider>
  );
  const view = render(ui("a"));
  await screen.findByText("Similarity 0.700 · a v8");
  view.rerender(ui("b"));
  expect(screen.queryByText(/0.700/)).toBeNull();
  await screen.findByText("Similarity unavailable · b");
  expect(screen.getByText("Speech 3.30")).toBeTruthy();
  expect(
    call.mock.calls.filter(([, req]) => req.action === "selection-quality"),
  ).toHaveLength(1);
});
