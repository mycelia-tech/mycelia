import { createMemoryRouter, Link, RouterProvider } from "react-router-dom";
import { ObjectNavigationGuard } from "@/components/ObjectNavigationGuard";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { callResource } from "@/lib/api";
import { useObjectEdits } from "./useObjectEdits";
import { objectKeys, useObject } from "./useObjectQueries";

vi.mock("@/lib/api", () => ({ callResource: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const id = "6".repeat(24);
const first = { text: "First", date: new Date(1000), jobId: "a" };
const second = { text: "New", date: new Date(2000), jobId: "b" };
const initial = { _id: id, name: "Before", version: 1, summaries: [first] };
const regenerated = { ...initial, summaries: [first, second], version: 2 };
function conflict() {
  return Object.assign(new Error("Version changed"), { status: 409 });
}

function mount(autoSave = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(objectKeys.detail(id), initial);
  const { result } = renderHook(
    () => useObjectEdits(id, useObject(id).data, autoSave),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  return { result, client };
}

it("rebases autosaved stars and a name onto a concurrently appended version", async () => {
  const starred = { ...first, starred: true };
  const api = vi.mocked(callResource)
    .mockRejectedValueOnce(conflict())
    .mockResolvedValueOnce(regenerated)
    .mockResolvedValueOnce({
      ...regenerated,
      summaries: [starred, second],
      version: 3,
    })
    .mockResolvedValueOnce({
      ...regenerated,
      summaries: [starred, second],
      name: "Edited",
      version: 4,
    });
  const { result } = mount(true);
  act(() => {
    result.current.handleStarSummary(0);
    result.current.handleFieldUpdate("name", "Edited");
  });
  await waitFor(() => expect(result.current.hasPendingChanges).toBe(false), {
    timeout: 3000,
  });
  expect(api.mock.calls.map(([, body]) => body)).toEqual([
    { action: "update", id, version: 1, field: "summaries", value: [starred] },
    { action: "get", id },
    {
      action: "update",
      id,
      version: 2,
      field: "summaries",
      value: [starred, second],
    },
    { action: "update", id, version: 3, field: "name", value: "Edited" },
  ]);
});

it("asks before overwriting the same field and keeps the local draft", async () => {
  const api = vi.mocked(callResource)
    .mockRejectedValueOnce(conflict())
    .mockResolvedValueOnce({ ...regenerated, name: "Theirs" })
    .mockResolvedValueOnce({ ...regenerated, name: "Mine", version: 3 });
  const { result } = mount();
  act(() => result.current.handleFieldUpdate("name", "Mine"));
  await act(() => result.current.handleManualSave());
  expect(api).toHaveBeenCalledTimes(2);
  expect(result.current.saveError?.conflict).toBeDefined();
  expect(result.current.pendingChanges.name).toBe("Mine");
  await act(() => result.current.keepEdit());
  expect(api).toHaveBeenLastCalledWith("objects", {
    action: "update",
    id,
    version: 2,
    field: "name",
    value: "Mine",
  });
  expect(result.current.hasPendingChanges).toBe(false);
});

it("stops on a second conflict and discards only the failed field", async () => {
  const api = vi.mocked(callResource)
    .mockRejectedValueOnce(conflict()).mockResolvedValueOnce(regenerated)
    .mockRejectedValueOnce(conflict()).mockResolvedValueOnce({
      ...regenerated,
      version: 3,
    });
  const { result } = mount();
  act(() => {
    result.current.handleStarSummary(0);
    result.current.handleFieldUpdate("details", "Draft");
  });
  await act(() => result.current.handleManualSave());
  expect(api).toHaveBeenCalledTimes(4);
  expect(result.current.saveError?.field).toBe("summaries");
  act(() => result.current.discardEdit());
  expect(result.current.pendingChanges).toEqual({ details: "Draft" });
});

it("does not reassign a star to a different version if the target disappears", async () => {
  const { result, client } = mount();
  act(() => result.current.handleStarSummary(0));
  client.setQueryData(objectKeys.detail(id), {
    ...regenerated,
    summaries: [second],
  });
  await act(() => result.current.handleManualSave());
  expect(callResource).not.toHaveBeenCalled();
  expect(result.current.saveError?.field).toBe("summaries");
});

it("preserves a newer star edit made during a save without overlapping writes", async () => {
  const { result } = mount();
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const api = vi.mocked(callResource).mockReturnValueOnce(pending)
    .mockResolvedValueOnce({ ...initial, version: 3 });
  act(() => result.current.handleStarSummary(0));
  let saving!: Promise<void>;
  act(() => {
    saving = result.current.handleManualSave();
  });
  await waitFor(() => expect(api).toHaveBeenCalledOnce());
  act(() => result.current.handleStarSummary(0));
  await act(() => result.current.handleManualSave());
  expect(api).toHaveBeenCalledOnce();
  await act(async () => {
    finish({
      ...initial,
      summaries: [{ ...first, starred: true }],
      version: 2,
    });
    await saving;
  });
  expect(result.current.hasPendingChanges).toBe(true);
  await act(() => result.current.handleManualSave());
  expect(api).toHaveBeenLastCalledWith("objects", {
    action: "update",
    id,
    version: 2,
    field: "summaries",
    value: [{ ...first, starred: false }],
  });
});

it("detects a refresh while typing and asks again if the other edit changes", async () => {
  const { result, client } = mount();
  const key = objectKeys.detail(id);
  const before = client.getQueryData<Parameters<typeof useObjectEdits>[1]>(key);
  client.setQueryData(key, { ...regenerated, name: "From another tab" });
  act(() => result.current.handleFieldUpdate("name", "My draft", before));
  await act(() => result.current.handleManualSave());
  expect(result.current.saveError?.conflict).toBeDefined();
  client.setQueryData(key, {
    ...regenerated,
    version: 3,
    name: "Another change",
  });
  await act(() => result.current.keepEdit());
  expect(callResource).not.toHaveBeenCalled();
  expect(result.current.pendingChanges.name).toBe("My draft");
  expect(result.current.saveError?.conflict).toBeDefined();
});

it("never retries a server error as a version conflict", async () => {
  const api = vi.mocked(callResource).mockRejectedValueOnce(
    new Error("Offline"),
  );
  const { result } = mount();
  act(() => result.current.handleFieldUpdate("name", "My draft"));
  await act(() => result.current.handleManualSave());
  expect(api).toHaveBeenCalledOnce();
  expect(result.current.pendingChanges.name).toBe("My draft");
  expect(result.current.saveError?.field).toBe("name");
  expect(result.current.saveError?.conflict).toBeUndefined();
  const leaving = () =>
    globalThis.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  expect(leaving()).toBe(false);
  act(() => result.current.discardEdit());
  expect(leaving()).toBe(true);
});

function renderNavigation(autoSave = true) {
  // Router creates a Request even for local routes without loaders. Runtime
  // fetch rejects jsdom's AbortSignal, which belongs to a different realm.
  vi.stubGlobal(
    "Request",
    class extends Request {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        super(input, { ...init, signal: undefined });
      }
    },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const original = { ...initial, isConversation: true };
  client.setQueryData(objectKeys.detail(id), original);
  const prior = ["export-conversations", { start: 1, end: 2 }];
  client.setQueryData(prior, [original]);
  function Detail() {
    const edits = useObjectEdits(id, useObject(id).data, autoSave);
    return (
      <>
        <ObjectNavigationGuard
          pending={edits.hasPendingChanges}
          saving={edits.isSaving}
          autoSave={autoSave}
          saveFailed={!!edits.saveError}
          save={edits.handleManualSave}
        />
        <button type="button" onClick={() => edits.handleStarSummary(0)}>
          Star
        </button>
        <Link to="/audio/export">Export meeting</Link>
        {edits.saveError && <div role="alert">{edits.saveError.message}</div>}
      </>
    );
  }
  const router = createMemoryRouter([
    { path: "/", element: <Detail /> },
    { path: "/audio/export", element: <p>Export opened</p> },
  ]);
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByText("Star"));
  fireEvent.click(screen.getByText("Export meeting"));
  return { client, prior };
}

it("holds internal export until the star write settles and clears a cached recap", async () => {
  let finish!: (value: unknown) => void;
  vi.mocked(callResource).mockImplementationOnce(() =>
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const { client, prior } = renderNavigation();
  await waitFor(() => expect(callResource).toHaveBeenCalledTimes(1));
  expect(screen.queryByText("Export opened")).toBeNull();
  expect(callResource).toHaveBeenCalledWith(
    "objects",
    expect.objectContaining({
      action: "update",
      field: "summaries",
      value: [{ ...first, starred: true }],
    }),
  );
  await act(async () => {
    finish({
      ...initial,
      summaries: [{ ...first, starred: true }],
      version: 2,
    });
  });
  expect(await screen.findByText("Export opened")).toBeTruthy();
  expect(client.getQueryData(prior)).toBeUndefined();
  expect(callResource).toHaveBeenCalledTimes(1);
});

it("stays on the card when the pending write fails during navigation", async () => {
  vi.mocked(callResource).mockRejectedValueOnce(new Error("offline"));
  renderNavigation();
  expect((await screen.findByRole("alert")).textContent).toContain(
    "still here",
  );
  expect(screen.queryByText("Export opened")).toBeNull();
  expect(callResource).toHaveBeenCalledTimes(1);
});

it("asks before discarding an unsaved star when autosave is off", async () => {
  renderNavigation(false);
  fireEvent.click(await screen.findByText("Stay"));
  expect(screen.getByText("Star")).toBeTruthy();
  fireEvent.click(screen.getByText("Export meeting"));
  fireEvent.click(await screen.findByText("Discard and leave"));
  expect(await screen.findByText("Export opened")).toBeTruthy();
  expect(callResource).not.toHaveBeenCalled();
});

it("allows saving instead of discarding before manual export", async () => {
  vi.mocked(callResource).mockResolvedValueOnce({
    ...initial,
    summaries: [{ ...first, starred: true }],
    version: 2,
  });
  renderNavigation(false);
  fireEvent.click(await screen.findByText("Save and continue"));
  expect(await screen.findByText("Export opened")).toBeTruthy();
  expect(callResource).toHaveBeenCalledTimes(1);
});
