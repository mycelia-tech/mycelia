import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import {
  filterActivity,
  mergeParticipantPages,
  sampleCandidate,
  suggestedSample,
} from "@/lib/participants";
import SpeakersPage from "./SpeakersPage";

const call = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ callResource: call }));
vi.mock("@/hooks/useJobsListener", () => ({ useJobsListener: () => {} }));
vi.mock(
  "@/components/audio/WaveformPlayer",
  () => ({ WaveformPlayer: () => <div>Player</div> }),
);
vi.mock(
  "@/stores/trackVisibilityStore",
  () => ({
    useTrackVisibilityStore: { getState: () => ({ setTrackVisible: vi.fn() }) },
  }),
);

const clip = {
  id: "turn",
  originalId: "record",
  start: new Date(20000),
  end: new Date(31000),
  confirmed: true,
};
const quality = {
  model: "dnsmos-p835",
  speech: 3.62,
  background: 3.98,
  overall: 3.29,
};
const page = {
  clips: [clip],
  conversations: [{ id: "chat", name: "Workshop", turnIds: ["turn"] }],
  next: null,
};
beforeEach(() => {
  call.mockReset();
  call.mockImplementation(async (resource, request) => {
    if (resource === "mongo") {
      return [{ _id: "a", name: "Ava", is_primary: true }, {
        _id: "b",
        name: "Sam",
      }];
    }
    if (resource === "fs") {
      return [{
        _id: "file",
        metadata: { profile_id: "a", voiceQuality: quality },
      }];
    }
    if (request.action === "archive-review") return null;
    if (request.action === "identity-status") {
      return { labels: { sky: 1, recordings: 1 }, canClassify: false };
    }
    if (request.action === "participant-activity") {
      return request.profileId === "a"
        ? page
        : { clips: [], conversations: [], next: null };
    }
    if (request.action === "discover-voices") {
      return { groups: [[clip, { ...clip, id: "second" }]], next: null };
    }
    if (request.action === "turn-similarity") {
      return { similarity: 0.791, revision: 4 };
    }
    if (request.action === "voice-quality") return { quality };
    if (request.action === "annotate") return {};
    throw new Error("Unexpected call");
  });
});

function show() {
  render(
    <MemoryRouter initialEntries={["/speakers?profileId=a"]}>
      <QueryClientProvider client={new QueryClient()}>
        <SpeakersPage />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

it("finds speakers, links a conversation and zooms the identity track to the matching speech", async () => {
  show();
  const link = await screen.findByRole("link", { name: /Workshop/ });
  expect(link).toHaveAttribute("href", "/objects/chat");
  expect(screen.getAllByText("Timeline")[0].getAttribute("href")).toContain(
    "profileId=a&speakerIdentity=selected&start=5000&end=46000",
  );
  fireEvent.change(screen.getByLabelText("Search speakers"), {
    target: { value: "sAM" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Sam" }));
  expect(await screen.findByText(/No linked conversations/)).toBeVisible();
  expect(screen.queryByText("Workshop")).toBeNull();
});

it("displays stored metrics and a qualifying suggestion without enrolling it", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Samples · 1" }));
  await screen.findByText("Add sample…");
  await screen.findByText("Similarity 0.791 · Ava v4");
  expect(screen.getAllByText("Speech 3.62")).toHaveLength(2);
  expect(screen.getAllByText("Background 3.98")).toHaveLength(2);
  expect(call.mock.calls.some(([resource]) => resource === "jobs")).toBe(false);
});

it("confirms only the chosen clip in a similarity group", async () => {
  show();
  fireEvent.click(await screen.findByText("Discover voices"));
  fireEvent.click(await screen.findByText("Next"));
  fireEvent.change(screen.getByLabelText("Identify this interval"), {
    target: { value: "b" },
  });
  fireEvent.click(screen.getByText("Confirm clip"));
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "speaker-segments",
      expect.objectContaining({
        action: "annotate",
        profileId: "b",
        segmentId: "second",
      }),
    )
  );
  expect(call.mock.calls.filter(([, request]) => request.action === "annotate"))
    .toHaveLength(1);
});

it("filters duplicate, short and noisy clips and merges conversation pages", () => {
  expect(sampleCandidate(clip, [])).toBe(true);
  expect(sampleCandidate({ ...clip, end: new Date(26000) }, [])).toBe(false);
  expect(
    sampleCandidate(clip, [{
      _id: "x",
      filename: "saved",
      metadata: {
        source_original_id: "record",
        source_start: clip.start.toISOString(),
        source_end: clip.end.toISOString(),
      },
    }]),
  ).toBe(false);
  expect(suggestedSample({ ...quality, background: 3.49 })).toBe(false);
  expect(suggestedSample({ ...quality, overall: 2.99 })).toBe(false);
  expect(mergeParticipantPages([page, page]).conversations).toEqual(
    page.conversations,
  );
});

it("finds a phrase in a standalone clip, keeps its provenance and clears filters", async () => {
  const original = call.getMockImplementation()!;
  call.mockImplementation((resource, request) =>
    request.action === "participant-activity"
      ? Promise.resolve({
        ...page,
        clips: [clip, {
          ...clip,
          id: "orphan",
          text: "Встреча у маяка",
          context: true,
          confirmed: false,
        }],
      })
      : original(resource, request)
  );
  show();
  await screen.findByText("Workshop");
  fireEvent.change(screen.getByLabelText("Search speech"), {
    target: { value: "МАЯКА" },
  });
  expect(screen.getByText("маяка").tagName).toBe("MARK");
  expect(screen.getByText(/Context can include/)).toBeVisible();
  expect(screen.getByRole("link", { name: "Source recording" }))
    .toHaveAttribute("href", "/audio/source_files/record");
  expect(screen.getByRole("link", { name: "Telegram" }).getAttribute("href"))
    .toContain("remote=0");
  fireEvent.click(screen.getByText("Confirmed only"));
  expect(screen.queryByText("маяка")).toBeNull();
  fireEvent.click(screen.getByText("Clear"));
  expect(screen.getByText("Workshop")).toBeVisible();
});

it("uses a local calendar day and the newest matching clip across pages", () => {
  const recent = {
    ...clip,
    id: "new",
    start: new Date(2026, 7, 11, 0, 1),
    text: "coffee",
  };
  const old = { ...clip, start: new Date(2026, 7, 10, 23, 59), text: "Coffee" };
  const all = mergeParticipantPages([{ ...page, clips: [old] }, {
    ...page,
    clips: [recent],
    conversations: [{ ...page.conversations[0], turnIds: ["new"] }],
  }]);
  expect(
    filterActivity(all, "coffee", "2026-08-11", true).conversations[0].turnIds,
  ).toEqual(["new"]);
  expect(filterActivity(all, "Workshop", "", false).conversations[0].turnIds)
    .toEqual(["new", "turn"]);
});

it("links a person only after explicit selection", async () => {
  const original = call.getMockImplementation()!;
  call.mockImplementation((resource, request) => {
    if (request.collection === "objects") {
      return Promise.resolve([{ _id: "person", name: "Ava Smith" }]);
    }
    if (request.action === "link-person") {
      return Promise.resolve({ personId: "person" });
    }
    return original(resource, request);
  });
  show();
  fireEvent.click(await screen.findByText("Link to a person"));
  const button = await screen.findByRole("button", { name: "Link" });
  expect(call.mock.calls.some(([, r]) => r.action === "link-person")).toBe(
    false,
  );
  fireEvent.click(button);
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("speaker-segments", {
      action: "link-person",
      profileId: "a",
      previousPersonId: null,
      personId: "person",
    })
  );
});

it("keeps title hits local to each conversation and separates timed words from context", () => {
  const all = mergeParticipantPages([{
    ...page,
    clips: [{ ...clip, context: true, text: "some phrase" }],
    conversations: [...page.conversations, {
      id: "other",
      name: "Unrelated",
      turnIds: [clip.id],
    }],
  }]);
  expect(
    filterActivity(all, "Workshop", "", false).conversations.map((c) => c.id),
  ).toEqual(["chat"]);
  expect(filterActivity(all, "phrase", "", true, true).clips).toEqual([]);
  expect(filterActivity(all, "phrase", "", true).clips).toHaveLength(1);
});

it("searches through empty pages, honors Unicode offsets and suppresses stale automatic results", async () => {
  const original = call.getMockImplementation()!;
  call.mockImplementation(async (resource, request) => {
    if (request.collection === "speaker_profiles") {
      return [{ _id: "a", name: "Ava" }];
    }
    if (request.action === "identity-status") {
      return {
        profile: { embeddingSpaceId: "x" },
        labels: { sky: 1, recordings: 1 },
        canClassify: true,
      };
    }
    if (request.action === "identity-model-set-head") {
      return { modelSet: { profileIds: ["a"], staleProfileIds: ["a"] } };
    }
    if (request.action === "participant-activity") {
      if (!request.search) return { ...page, next: "more" };
      if (!request.before) {
        return { clips: [], conversations: [], next: "more" };
      }
      return {
        clips: [{ ...clip, text: "İ coffee", context: false }],
        conversations: [],
        next: null,
      };
    }
    return original(resource, request);
  });
  show();
  expect(await screen.findByText(/Matches outdated/)).toBeVisible();
  fireEvent.change(screen.getByLabelText("Search speech"), {
    target: { value: "coffee" },
  });
  expect((await screen.findByText("coffee", {}, { timeout: 3000 })).tagName)
    .toBe("MARK");
  expect(await screen.findByText(/All clips searched/)).toBeVisible();
  expect(
    call.mock.calls.some(([, r]) =>
      r.search?.query === "coffee" && r.before === "more"
    ),
  ).toBe(true);
});
