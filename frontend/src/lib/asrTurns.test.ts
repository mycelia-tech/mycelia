import { expect, it } from "vitest";
import { assignWords, speakerLines } from "./asrTurns";
const segment = {
  start: 0,
  end: 2,
  text: "One two.",
  words: [{ word: "One", start: 0, end: 1 }, {
    word: " two.",
    start: 1,
    end: 2,
  }],
};
const voice = (id: string, source: string, start: number, end: number) => ({
  _id: id,
  original_id: source,
  start: new Date(start),
  end: new Date(end),
});
const turns = [
  voice("a", "x", 0, 1000),
  voice("b", "x", 1000, 2000),
  voice("c", "y", 0, 2000),
];
it("splits a sentence by source and word overlap, preserving punctuation", () => {
  const lines = speakerLines("x", 0, segment, turns);
  expect(lines.map((l) => l.turnId)).toEqual(["a", "b"]);
  expect(lines.map((l) => l.text).join("")).toBe(segment.text);
  expect(speakerLines("x", 0, { ...segment, text: "edited" }, turns)).toEqual(
    [],
  );
});
it("does not invent an identity for simultaneous speech or uncovered words", () => {
  const words = assignWords("x", 0, [segment], [
    turns[0],
    voice("d", "x", 0, 1000),
    turns[2],
  ]);
  expect(words[0].ambiguous).toBe(true);
  expect(words.map((w) => w.turn)).toEqual([undefined, undefined]);
});
it("recomputes turns without mutating the transcript or manual decisions", () => {
  const before = structuredClone(segment);
  const updated = {
    ...turns[0],
    speakerIdentity: {
      source: "manual_projection" as const,
      state: "rejected" as const,
    },
  };
  expect(assignWords("x", 0, [segment], [updated])[0].turn).toBe(updated);
  expect(segment).toEqual(before);
  expect(assignWords("x", 0, [{ ...segment, words: undefined }], [turns[0]]))
    .toHaveLength(1);
});

const phrase = {
  start: 0,
  end: 0.9,
  text: "A B C D",
  words: [
    { word: "A", start: 0, end: 0.12 },
    { word: " B", start: 0.16, end: 0.56 },
    { word: " C", start: 0.6, end: 0.72 },
    { word: " D", start: 0.76, end: 0.9 },
  ],
};
const middle = voice("middle", "x", 160, 560);
it("keeps direct matches but disables estimation for truncated speaker data", () => {
  const words = assignWords("x", 0, [phrase], [middle], false);
  expect(words.map((w) => w.turn)).toEqual([
    undefined,
    middle,
    undefined,
    undefined,
  ]);
});
it("marks short leading and trailing estimates and never chains them", () => {
  const lines = speakerLines("x", 0, phrase, [middle, turns[2]]);
  expect(lines.map((l) => [l.text, l.turnId, l.inferred])).toEqual([
    ["A", "middle", true],
    [" B", "middle", false],
    [" C", "middle", true],
    [" D", null, false],
  ]);
});
it("protects speaker changes, long pauses, ties, and source boundaries", () => {
  for (const other of [voice("b", "x", 800, 900), voice("b", "x", 160, 560)]) {
    expect(assignWords("x", 0, [phrase], [middle, other])[2].turn)
      .toBeUndefined();
  }
  expect(assignWords("x", 0, [phrase], [turns[2]]).some((w) => w.turn)).toBe(
    false,
  );
  expect(assignWords("x", 0, [phrase], [voice("a", "x", 160, 450)])[2].turn)
    .toBeUndefined();
  expect(assignWords("x", 0, [phrase], []).some((w) => w.inferred)).toBe(false);
});
it("does not invent duration or extend from another sentence or a fallback segment", () => {
  const point = {
    ...phrase,
    words: [phrase.words[1], { word: " C", start: 0.6, end: 0.6 }],
  };
  expect(assignWords("x", 0, [point], [middle])[1].turn).toBeUndefined();
  const next = { ...phrase, words: phrase.words.slice(2) };
  expect(assignWords("x", 0, [point, next], [middle])[2].turn).toBeUndefined();
  expect(
    assignWords("x", 0, [{ start: 0.6, end: 0.7, text: "C" }], [middle])[0]
      .turn,
  ).toBeUndefined();
});
it("does not recover a sliver as a confident or inferred speaker", () => {
  const partial = [voice("a", "x", 999, 2000)];
  const words = assignWords("x", 0, [segment], partial);
  expect(words[0].turn).toBeUndefined();
  expect(words[0].inferred).toBe(false);
  expect(speakerLines("x", 0, segment, partial).map(line => line.turnId)).toEqual([null, "a"]);
});
