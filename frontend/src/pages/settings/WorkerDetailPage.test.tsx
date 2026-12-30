import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { callResource } from "@/lib/api";
import WorkerDetailPage from "./WorkerDetailPage";

vi.mock("@/lib/api", () => ({ callResource: vi.fn() }));

it("keeps recording notes and targets out of summary worker settings", async () => {
  const fields = ["recordingNotes", "objectId", "start", "end"];
  const properties = Object.fromEntries(
    ["model", ...fields].map((name) => [name, { type: "string" }]),
  );
  const defaults = { model: "small", recordingNotes: "one recording only" };
  vi.mocked(callResource)
    .mockResolvedValueOnce({
      workers: [{ name: "summarization", inputSchema: { properties } }],
    })
    .mockResolvedValueOnce({ defaults })
    .mockResolvedValueOnce({ success: true });

  render(
    <MemoryRouter initialEntries={["/settings/workers/summarization"]}>
      <Routes>
        <Route path="/settings/workers/:workerType" element={<WorkerDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByDisplayValue("small")).toBeTruthy();
  expect(screen.queryByDisplayValue(defaults.recordingNotes)).toBeNull();
  for (const name of fields) expect(screen.queryByText(name)).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Add Custom Field" }));
  const name = screen.getByPlaceholderText("fieldName");
  const add = screen.getByRole("button", { name: "Add Field" }) as HTMLButtonElement;
  for (const field of [...fields, "objectId.value"]) {
    fireEvent.change(name, { target: { value: field } });
    expect(add.disabled).toBe(true);
  }
  fireEvent.change(name, { target: { value: "batchSize" } });
  expect(add.disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  await waitFor(() => expect(callResource).toHaveBeenCalledWith("jobs", {
    action: "update_worker_defaults",
    workerType: "summarization",
    defaults: { model: "small" },
  }));
});
