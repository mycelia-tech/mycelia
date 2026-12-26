import { describe, expect, it } from "vitest";
import { listSpeakerTurns } from "@myceliasdk/word-alignment.ts";
import { turnNumbers, conversationProcessingStatus, conversationTurnLabel, overlappingSpeakerTurns, type ConversationTurn } from "./conversationSpeakers";
import { measureVoiceSampleSignal } from "./voiceSampleSignal";

const directory = new Map([["one", { id: "one", name: "Alex" }]]);
const turn: ConversationTurn = {
  _id: "turn", original_id: { $oid: "recording" }, start: new Date(1), end: new Date(40),
  matched_speaker: { profile_id: "one", name: "Alex" },
};

describe("speaker turns", () => {
  it("distinguishes partial processing from a range without coverage", () => {
    expect(conversationProcessingStatus({ buckets: [], buildingRuns: [] })).toBe("");
    expect(conversationProcessingStatus({ buckets: [{counts: {diarized: 2, pending: 1}}, {counts: {diarized: 3}}], buildingRuns: [] }))
      .toBe("Audio chunks · 5 processed · 1 pending");
  });
  it("keeps stale and legacy suggestions distinct from manually confirmed speech", () => {
    expect(conversationTurnLabel(turn, directory, "one")).toBe("Alex · legacy suggestion");
    expect(conversationTurnLabel({ ...turn, speakerIdentity: { profileId: "one", validity: "stale" } }, directory, "one")).toBe("Needs reclassification");
    expect(conversationTurnLabel({ ...turn, speakerIdentity: { profileId: "one", state: "matched", source: "manual_projection" } }, directory, "one")).toBe("Alex (me) · confirmed");
    expect(conversationTurnLabel({ ...turn, speakerIdentity: { state: "rejected", source: "manual_projection", excludedProfileIds: ["one"] } }, directory, "one")).toBe("Other voice · confirmed not me");
  });
  it("never borrows the speaker from a different recording or an adjacent turn", () => {
    expect(overlappingSpeakerTurns([turn], "recording", new Date(39), new Date(50))).toEqual([turn]);
    for (const id of [null, "another"]) expect(overlappingSpeakerTurns([turn], id, new Date(1), new Date(40))).toEqual([]);
    expect(overlappingSpeakerTurns([turn], "recording", new Date(40), new Date(50))).toEqual([]);
  });
});

it("measures full-scale and silent samples before waveform normalization across channels", () => {
  const measured = measureVoiceSampleSignal([new Float32Array([1, -1]), new Float32Array([0, 0])]);
  expect(measured?.peakDb).toBe(0);
  expect(measured?.nearLimitPercent).toBe(50);
  expect(measured?.rmsDb).toBeCloseTo(-3.01);
  expect(measureVoiceSampleSignal([new Float32Array([0])])?.rmsDb).toBeNull();
});

it("scopes anonymous numbers by recording and run even for rejected voices", () => {
  const rows = ["a", "a", "b", "a"].map((original_id, i) => ({
    ...turn, original_id, speaker: "SPEAKER_00", runId: i === 3 ? "new" : "first",
    speakerIdentity: { state: "rejected" },
  }));
  const numbers = turnNumbers(rows);
  expect([...numbers.values()]).toEqual([1, 1, 2, 3]);
  expect(conversationTurnLabel(rows[2], directory, null, numbers.get(rows[2]))).toBe("Speaker 2 · Unidentified voice");
});
it("loads a saturated time range without dropping later turns or duplicating crossing turns", async () => {
  const result = await listSpeakerTurns(0, 20, async (a,b,limit) =>
    +b - +a === 20 ? Array.from({length:limit}, (_,i)=>({_id:String(i)})) :
      +a === 0 ? [{_id:"first"},{_id:"cross"}] : [{_id:"cross"},{_id:"last"}]);
  expect(result.map(r => r._id)).toEqual(["first","cross","last"]);
});
