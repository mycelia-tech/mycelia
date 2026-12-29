import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import { useObject } from "@/hooks/useObjectQueries";
import { callResource } from "@/lib/api";
import { SummarySection } from "./SummarySection";
import { SummarizeDialog } from "./dialogs/SummarizeDialog";

vi.mock("@/lib/api", () => ({ callResource: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/ModelSelector", () => ({
  ModelSelector: ({ onChange, onSelectWithProvider }: {
    onChange: (model: string) => void;
    onSelectWithProvider: (model: string, provider: string) => void;
  }) => (
    <button
      type="button"
      onClick={() => {
        onChange("local-model");
        onSelectWithProvider("local-model", "local");
      }}
    >
      Pin model
    </button>
  ),
}));

const id = "65b000000000000000000000";
const start = new Date(1000);
const end = new Date(41000);
const auto = {
  _id: "65b000000000000000000001",
  name: "Recording Notes · Auto",
  text: "Auto prompt",
};
const detailed = {
  _id: "65b000000000000000000002",
  name: "Recording Notes · Detailed",
  text: "Detailed prompt",
};
const old = {
  jobId: "old",
  text: "First version",
  model: "small",
  starred: true,
  date: start,
  recordingNotes: "Old focus",
};
const latest = {
  jobId: "new",
  text:
    "New result\n\n## Задачи\n- [ ] Проверить оплату [00:08](/transcript?start=9000&end=15000)",
  model: "local-model",
  date: end,
  recordingNotes: "New focus",
};

function Recording() {
  const { data } = useObject(id);
  return data && <SummarySection object={data} onStarSummary={() => {}} />;
}

beforeEach(() => {
  vi.clearAllMocks();
  let complete = false;
  vi.mocked(callResource).mockImplementation(async (resource, request) => {
    if (resource === "objects") {
      return {
        _id: id,
        isConversation: true,
        timeRanges: [{ start, end }],
        summaries: complete ? [old, latest] : [old],
      };
    }
    if (request.collection === "configs") {
      return {
        features: {},
        createdAt: start,
        updatedAt: end,
        prompts: { summarization_system: auto._id },
      };
    }
    if (request.collection === "prompts") return [auto, detailed];
    if (request.action === "get_worker_defaults") {
      return { defaults: { model: "medium" } };
    }
    if (request.action === "enqueue") return { jobId: "new" };
    if (request.action === "get" && request.id === "new") {
      complete = true;
      return { state: "completed" };
    }
    throw new Error("Unexpected request");
  });
});

it("regenerates with personal notes and the pinned model, then opens the new version beside the original", async () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <Recording />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Regenerate" }));
  await screen.findByText(auto.name);
  fireEvent.click(screen.getByText("Pin model"));
  fireEvent.keyDown(screen.getByLabelText("Prompt Template"), {
    key: "ArrowDown",
  });
  fireEvent.click(await screen.findByRole("option", { name: detailed.name }));
  const notes = screen.getByLabelText(
    /Notes for this recording/,
  ) as HTMLTextAreaElement;
  expect(notes.value).toBe("Old focus");
  fireEvent.change(notes, { target: { value: "  New focus " } });
  fireEvent.click(screen.getByRole("button", { name: "Generate summary" }));
  await screen.findByText("New result");
  expect(callResource).toHaveBeenCalledWith(
    "jobs",
    expect.objectContaining({
      action: "enqueue",
      data: {
        type: "summarization",
        objectId: id,
        start,
        end,
        allowExisting: true,
        recordingNotes: "New focus",
        promptName: detailed.name,
        prompt: detailed.text,
        model: "local-model",
        providerProfileId: "local",
      },
    }),
  );
  expect(screen.getByRole("link", { name: "00:08" }).getAttribute("href")).toBe(
    "/transcript?start=9000&end=15000",
  );
  expect(screen.getByLabelText("Action item")).toBeTruthy();
  expect(screen.getByText("New focus")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Previous summary" }));
  expect(screen.getByText("First version")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Unstar summary" })).toBeTruthy();
});

it("keeps the initially starred version open when its star is removed", () => {
  const client = new QueryClient();
  const show = (starred: boolean) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SummarySection
          object={{ summaries: [{ ...old, starred }, latest] } as unknown as Parameters<typeof SummarySection>[0]["object"]}
          onStarSummary={() => {}}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(show(true));
  fireEvent.click(screen.getByRole("button", { name: "Unstar summary" }));
  view.rerender(show(false));
  expect(screen.getByText("First version")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Star summary" })).toBeTruthy();
});

it("keeps new timeline ranges separate from retries and omits empty context", async () => {
  const close = vi.fn();
  render(
    <MemoryRouter>
      <SummarizeDialog
        open
        onOpenChange={close}
        startDate={start}
        endDate={end}
      />
    </MemoryRouter>,
  );
  await screen.findByText(auto.name);
  fireEvent.click(screen.getByRole("button", { name: "Generate summary" }));
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(callResource).toHaveBeenCalledWith(
    "jobs",
    expect.objectContaining({
      action: "enqueue",
      data: {
        type: "summarization",
        start,
        end,
        model: "medium",
        promptName: auto.name,
        prompt: auto.text,
      },
    }),
  );
});
