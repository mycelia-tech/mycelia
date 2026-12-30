import { describe, expect, it, vi } from "vitest";
import {
  clipConversations,
  generateRecap,
  meetingLink,
  savedRecaps,
} from "./meetingExport";
import { api } from "./api";
import { applySummaryStars, summaryStarEdits } from "./summaryHistory";
vi.mock("./api", () => ({ api: { callResource: vi.fn() } }));
const times = [{ start: 1000, end: 2000 }, { start: 8000, end: 10000 }];
const item = {
  _id: "id",
  name: "Meeting",
  timeRanges: times.map((r) => ({
    start: new Date(r.start),
    end: new Date(r.end),
  })),
  summaries: [{ text: "Includes an unselected gap" }],
};
describe("Meeting export", () => {
  it("exports the latest note after removing A, selecting B and removing B before one save", () => {
    const a = { text: "Old", jobId: "a", date: new Date(0), starred: true };
    const b = { text: "New", jobId: "b", date: new Date(1), starred: false };
    const original = [a, b];
    const edits = summaryStarEdits(original, 0);
    edits.push(...summaryStarEdits(applySummaryStars(original, edits)!, 1));
    expect(applySummaryStars(original, edits)!.map((s) => s.starred)).toEqual([false, true]);
    edits.push(...summaryStarEdits(applySummaryStars(original, edits)!, 1));
    const saved = applySummaryStars(original, edits)!;
    expect(saved.map((s) => s.starred)).toEqual([false, false]);
    expect(savedRecaps([{ ...item, timeRanges: item.timeRanges.slice(0, 1), summaries: saved }], times))
      .toBe("Meeting\nNew");
    expect(a.starred).toBe(true);
    const c = { ...b, jobId: "c", starred: true };
    expect(applySummaryStars([{ ...a, starred: false }, b, c], edits)?.at(-1)).toEqual(c);
    expect(applySummaryStars([b], edits)).toBeUndefined();
  });

  it("does not restore a displaced favorite after toggling another version twice", () => {
    const history = [
      { date: new Date(0), starred: true },
      { date: new Date(1), starred: false },
    ];
    const edits = summaryStarEdits(history, 1);
    edits.push(...summaryStarEdits(applySummaryStars(history, edits)!, 1));
    expect(applySummaryStars(history, edits)?.some((s) => s.starred)).toBe(false);
  });
  it("opens every range, trims boundaries and omits summaries covering unselected speech", () => {
    expect(meetingLink([item])).toBe(
      "/audio/export?start=1000&end=10000&ids=id",
    );
    expect(clipConversations([item], { start: 1500, end: 9000 })).toEqual([{
      start: 1500,
      end: 2000,
    }, { start: 8000, end: 9000 }]);
    expect(savedRecaps([item], times)).toBe("");
    const saved = {
      ...item,
      summaries: [{ text: "Selected only", exportRanges: times }],
    };
    expect(savedRecaps([saved], times)).toBe("Meeting\nSelected only");
    expect(savedRecaps([saved], [times[1]])).toBe("");
  });
  it("keeps plain meeting recaps literal when reopening an export", () => {
    const text = "# Heading\n2**3 + 4**2\n**literal**\n- [ ] Original";
    const expected = "Meeting\n" + text;
    const recap = { text, model: "meeting" };
    const single = { ...item, timeRanges: item.timeRanges.slice(0, 1) };
    expect(savedRecaps([{
      ...item, summaries: [{ ...recap, exportRanges: times }],
    }], times)).toBe(expected);
    expect(savedRecaps([{ ...single, summaries: [recap] }], times)).toBe(expected);
    expect(savedRecaps([{ ...single, summary: text, summaries: [] }], times)).toBe(expected);
    expect(savedRecaps([{
      ...single, summaries: [{ text, model: "passthrough" }],
    }], times)).toBe(expected);
  });

  it("keeps full recaps without internal links or recording markup", () => {
    const detail = "Two weeks. ".repeat(70).trim();
    const text = "## Tasks\n- [ ] Send **draft**. [00:35](/transcript?start=35&end=40)\n" + detail;
    const expected = "Meeting\nTasks\n- Send draft.\n" + detail;
    expect(savedRecaps([{ ...item, summaries: [{ text, exportRanges: times }] }], times)).toBe(expected);
    expect(savedRecaps([{
      ...item, timeRanges: item.timeRanges.slice(0, 1), summaries: [{ text }],
    }], times)).toBe(expected);
  });

  it("removes recording markup without editing inline or fenced code", () => {
    const literal = "`2**3 + 4**2` and ``a ` **value**``\n\n" +
      "~~~text\n# **code**\n- [ ] [01:02](/transcript?start=1&end=2)\n~~~";
    const text = "## Tasks\n- [ ] **Calculate** " + literal;
    const summary = { model: "notes", text, exportRanges: times };
    expect(savedRecaps([{ ...item, summaries: [summary] }], times))
      .toBe("Meeting\nTasks\n- Calculate " + literal);
  });

  it("uses the starred summary and checks coverage metadata", () => {
    const single = {
      ...item,
      timeRanges: item.timeRanges.slice(0, 1),
      summaries: [{ text: "Starred", starred: true }, { text: "Latest" }],
    };
    expect(savedRecaps([single], times)).toBe("Meeting\nStarred");
    expect(
      savedRecaps([{
        ...single,
        summaries: [{
          text: "Too broad",
          sourceRefs: {
            coverageStart: new Date(1000).toISOString(),
            coverageEnd: new Date(3000).toISOString(),
          },
        }],
      }], times),
    ).toBe("");
  });
  it("summarizes longer selections in sections and returns a single recap", async () => {
    const call = vi.mocked(api.callResource);
    call.mockResolvedValueOnce({ choices: [{ message: { content: "A" } }] })
      .mockResolvedValueOnce({ choices: [{ message: { content: "B" } }] })
      .mockResolvedValueOnce({
        choices: [{ message: { content: "Combined" } }],
      });
    expect(await generateRecap("x".repeat(16000) + "\n" + "y".repeat(16000)))
      .toBe("Combined");
    expect(call.mock.lastCall?.[1].messages[1].content).toBe("A\n\nB");
  });
});
