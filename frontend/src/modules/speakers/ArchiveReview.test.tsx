import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import { ArchiveReview } from "./ArchiveReview";

const { call, post, getBlob } = vi.hoisted(() => ({
  call: vi.fn(),
  post: vi.fn(),
  getBlob: vi.fn(),
}));
vi.mock(
  "@/lib/api",
  () => ({ callResource: call, apiClient: { post, getBlob } }),
);
vi.mock(
  "@/components/audio/WaveformPlayer",
  () => ({
    WaveformPlayer: ({ audioUrl }: { audioUrl: string }) => (
      <div data-testid="audio">{audioUrl}</div>
    ),
  }),
);
const profiles = [{ _id: "sky", name: "Sky", is_primary: true }, {
  _id: "b",
  name: "Other",
}];
const clip = (id: string) => ({
  id,
  originalId: "src-" + id,
  start: new Date(12000),
  end: new Date(27000),
  quality: { model: "dnsmos-p835", overall: 3.3, speech: 3.7, background: 3.8 },
});
const data = () => ({
  id: "review",
  profileId: "sky",
  profileRevision: 5,
  groups: [[clip("1"), clip("2"), clip("3")], [clip("4")]],
  samples: [{ ...clip("sample"), similarity: .786 }],
});
let review: ReturnType<typeof data>;
let files: unknown[];
beforeEach(() => {
  review = data();
  files = [];
  vi.clearAllMocks();
  call.mockImplementation(async (resource, body) => {
    if (resource === "fs") return files;
    if (body.action === "archive-review") return structuredClone(review);
    if (body.action === "skip-archive-clip") {
      Object.assign(review.groups[0].find((c) => c.id === body.segmentId)!, {
        skipped: body.skipped,
      });
    }
    if (body.action === "create-profile-from-segments") return { _id: "newId" };
    return {};
  });
  getBlob.mockResolvedValue({ arrayBuffer: async () => new ArrayBuffer(8) });
  post.mockResolvedValue({ file_id: "file" });
});
function show(personal = false) {
  return render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <ArchiveReview personal={personal} profiles={profiles} />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}
it("plays one clip at a time, navigates and annotates only the selected example", async () => {
  show();
  expect((await screen.findByTestId("audio")).textContent).toContain("src-1");
  fireEvent.click(screen.getByLabelText("Next candidate"));
  expect(screen.getByTestId("audio").textContent).toContain("src-4");
  fireEvent.click(screen.getByLabelText("Previous candidate"));
  fireEvent.click(screen.getByText("Clip 2"));
  expect(screen.getByTestId("audio").textContent).toContain("src-2");
  fireEvent.change(screen.getByLabelText("Identify this interval"), {
    target: { value: "b" },
  });
  fireEvent.click(screen.getByText("Confirm clip"));
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "speaker-segments",
      expect.objectContaining({
        action: "annotate",
        segmentId: "2",
        profileId: "b",
      }),
    )
  );
  expect(call.mock.calls.filter(([, x]) => x.action === "annotate"))
    .toHaveLength(1);
});
it("can name a new voice from one example", async () => {
  show();
  fireEvent.change(await screen.findByLabelText("Identify this interval"), {
    target: { value: "new" },
  });
  fireEvent.change(screen.getByLabelText("New speaker name"), {
    target: { value: "Ada" },
  });
  fireEvent.click(screen.getByText("Create & confirm clip"));
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "speaker-segments",
      expect.objectContaining({
        action: "annotate",
        segmentId: "1",
        profileId: "newId",
      }),
    )
  );
  expect(call).toHaveBeenCalledWith("speaker-segments", {
    action: "create-profile-from-segments",
    name: "Ada",
    segmentIds: ["1"],
  });
});
it("protects a clip labelled in another session", async () => {
  show();
  fireEvent.change(await screen.findByLabelText("Identify this interval"), {
    target: { value: "b" },
  });
  Object.assign(review.groups[0][0], { confirmed: true, profileId: "sky" });
  fireEvent.click(screen.getByText("Confirm clip"));
  expect(await screen.findByText("Confirmed · Sky")).toBeTruthy();
  expect(call.mock.calls.some(([, x]) => x.action === "annotate")).toBe(false);
});
it("skips and restores without creating a label", async () => {
  show();
  fireEvent.click(await screen.findByText("Skip"));
  await screen.findByText("Skipped");
  fireEvent.click(screen.getByText("Clip 1"));
  fireEvent.click(screen.getByText("Restore"));
  await waitFor(() => expect(screen.queryByText("Skipped")).toBeNull());
  expect(call.mock.calls.some(([, x]) => x.action === "annotate")).toBe(false);
});
it("requires a separate explicit save, locks the owner and queues only their rebuild", async () => {
  show(true);
  await screen.findByText("Similarity 0.786");
  const add = screen.getByText("Confirm & add sample…");
  await waitFor(() => expect(add.hasAttribute("disabled")).toBe(false));
  fireEvent.click(add);
  expect(await screen.findByText("Speaker · Sky")).toBeTruthy();
  expect(screen.getByText("Open interval").getAttribute("href")).toBe(
    "/diarizations/sample?profileId=sky",
  );
  expect(screen.getByText("Similarity 0.786 · Sky v5 at review")).toBeTruthy();
  expect(screen.getAllByText("Passes quality")).toHaveLength(2);
  expect(
    call.mock.calls.some(([, x]) =>
      ["voice-quality", "turn-similarity", "selection-quality"].includes(
        x.action,
      )
    ),
  ).toBe(false);
  expect(screen.queryByText("New speaker")).toBeNull();
  expect(post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Save and rebuild profile"));
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "jobs",
      expect.objectContaining({
        data: { type: "profileReenrollment", profileId: "sky" },
      }),
    )
  );
  expect(post).toHaveBeenCalledWith(
    "/api/files/upload",
    expect.objectContaining({
      metadata: expect.objectContaining({
        profile_id: "sky",
        source_original_id: "src-sample",
      }),
    }),
  );
});
it("prevents duplicate saves from another tab", async () => {
  show(true);
  const add = await screen.findByText("Confirm & add sample…");
  await waitFor(() => expect(add.hasAttribute("disabled")).toBe(false));
  fireEvent.click(add);
  files = [{
    metadata: {
      source_original_id: "src-sample",
      source_start: new Date(12000).toISOString(),
      source_end: new Date(27000).toISOString(),
    },
  }];
  fireEvent.click(screen.getByText("Save and rebuild profile"));
  await screen.findByText("Already sampled");
  expect(post).not.toHaveBeenCalled();
});
