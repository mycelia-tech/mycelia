import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DiarizationJobStatus,
  type DiarizationSchedulerStatus,
} from "@/components/DiarizationScheduler";
import { api } from "@/lib/api";
import AudioPipelinePage from "./AudioPipelinePage";

vi.mock("@/components/AudioOperationsCard", () => ({
  AudioOperationsCard: () => null,
}));
vi.mock("@/components/VoiceIdentityStatusCard", () => ({
  VoiceIdentityStatusCard: () => null,
}));
vi.mock("@/components/ServiceHealthBanner", () => ({
  ServiceHealthBanner: () => null,
}));
vi.mock("@/components/ActionDialogProvider", () => ({
  useActionDialog: () => ({ confirmAction: vi.fn() }),
}));
vi.mock("@/lib/api", () => ({
  api: { baseURL: "", getJWT: vi.fn(), callResource: vi.fn() },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function showPipeline(scheduler: DiarizationSchedulerStatus | null) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.includes("/sources?")) return Response.json({ items: [] });
      if (url !== "/api/audio/pipeline/live") throw new Error(url);
      return Response.json({
        checkedAt: new Date(),
        scheduler,
        campaign: null,
        jobs: { available: true, active: 3, waiting: 0, delayed: 0 },
      });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <AudioPipelinePage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("archive diarization scheduling", () => {
  it("shows actual recordings separately from queue activity and refreshes after changing mode", async () => {
    const status: DiarizationSchedulerStatus = {
      mode: "auto",
      running: 1,
      limit: 3,
      reason: "recordings_busy",
      nextRetryAt: null,
    };
    vi.mocked(api.callResource).mockImplementation(async () => {
      status.mode = "eco";
      status.limit = 1;
      status.reason = "mode_limit";
    });
    showPipeline(status);
    expect(await screen.findByText("1 active recording · limit 3"))
      .toBeTruthy();
    expect(screen.getByText("All eligible recordings are in progress"))
      .toBeTruthy();
    const eco = screen.getByRole("button", { name: "Eco" });
    fireEvent.click(eco);
    expect(await screen.findByText("1 active recording · limit 1"))
      .toBeTruthy();
    expect(api.callResource).toHaveBeenCalledExactlyOnceWith("config", {
      action: "patch",
      updates: { diarizationMode: "eco" },
    });
    expect(eco.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("At the current mode limit")).toBeTruthy();
  });

  it("keeps the confirmed mode when the user cannot modify config", async () => {
    vi.mocked(api.callResource).mockRejectedValue(new Error("Forbidden"));
    showPipeline({
      mode: "auto",
      running: 0,
      limit: 2,
      reason: "waiting_retry",
      nextRetryAt: new Date(2026, 11, 30, 15, 10),
    });
    expect(await screen.findByText("Next retry Dec 30, 15:10:00")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turbo" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Forbidden",
    );
    expect(screen.getByRole("button", { name: "Auto", pressed: true }))
      .toBeTruthy();
  });

  it("still renders the pipeline when an older server omits scheduler data", async () => {
    showPipeline(null);
    await waitFor(() =>
      expect(screen.getByText(/No global diarization/)).toBeTruthy()
    );
    expect(screen.queryByRole("group", { name: "Diarization mode" }))
      .toBeNull();
  });
});

it("Jobs counts actual Python recordings separately from active queue entries", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url !== "/api/audio/pipeline/live") throw new Error(url);
      return Response.json({
        checkedAt: new Date(),
        scheduler: {
          mode: "auto",
          running: 0,
          limit: 2,
          reason: "local_capacity",
        },
        jobs: { available: true, active: 2 },
      });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <DiarizationJobStatus />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const status = await screen.findByRole("status", {
    name: "Diarization scheduler",
  });
  await waitFor(() =>
    expect(status.textContent).toContain("0 active recordings · limit 2")
  );
  expect(status.textContent).toContain("Waiting for a local process slot");
  expect(
    screen.getByRole("link", { name: "Diarization mode · Auto" }).getAttribute(
      "href",
    ),
  )
    .toBe("/audio/pipeline");
});
