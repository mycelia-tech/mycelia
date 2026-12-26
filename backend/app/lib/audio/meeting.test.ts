import { expect } from "@std/expect";
import { strFromU8, unzipSync } from "fflate";
import { mergeRanges } from "@myceliasdk/meeting.ts";
import { meetingText, meetingZip, planAudio } from "./meeting.ts";
import {
  decodedMilliseconds,
  encodeMeeting,
  measureChunks,
} from "./meeting-audio.ts";

Deno.test("Overlapping and touching selections count once without spanning exclusions", () => {
  const ranges = [{ start: 3000, end: 5000 }, { start: 0, end: 1000 }, {
    start: 1000,
    end: 2000,
  }, { start: 4000, end: 6000 }];
  expect(mergeRanges(ranges)).toEqual([{ start: 0, end: 2000 }, {
    start: 3000,
    end: 6000,
  }]);
  expect(ranges[0].end).toBe(5000);
  expect(() => mergeRanges([{ start: 10, end: 10 }])).toThrow();
});

Deno.test("Clipping a transcript uses only whole words within cuts and rebases subtitles", () => {
  const docs = [{
    start: new Date(1000),
    end: new Date(16000),
    segments: [
      {
        start: 0,
        end: 3,
        text: "outside hello world",
        words: [
          { start: 0, end: 1, word: "outside" },
          { start: 1, end: 2, word: "hello" },
          { start: 2, end: 3, word: "world" },
        ],
      },
      { start: 2, end: 4, text: "boundary without timing" },
      { start: 3, end: 5, text: "excluded" },
      { start: 10, end: 12, text: "again" },
      { start: 12, end: 15, text: "next conversation" },
    ],
  }];
  const result = meetingText(docs, [{ start: 2000, end: 4000 }, {
    start: 11000,
    end: 13000,
  }]);
  expect(result.transcript).toBe("[00:00:00] hello world\n[00:00:02] again\n");
  expect(result.omitted).toBe(1);
  expect(result.srt).toContain("00:00:02,000 --> 00:00:04,000\nagain");
  const files = unzipSync(meetingZip(new Uint8Array([1, 2]), result, "Рекап"));
  expect(Object.keys(files)).toEqual([
    "meeting.m4a",
    "transcript.txt",
    "meeting.srt",
    "index.html",
    "recap.txt",
  ]);
  expect(strFromU8(files["recap.txt"])).toBe("Рекап\n");
  expect(strFromU8(files["transcript.txt"])).toBe(result.transcript);
  const html = strFromU8(files["index.html"]);
  expect(html).toContain('data-time="2"');
  expect(html).not.toContain("outside");
  const escaped = unzipSync(
    meetingZip(new Uint8Array([0]), result, "</article><script>bad()</script>"),
  );
  expect(strFromU8(escaped["index.html"])).toContain(
    "&lt;script&gt;bad()&lt;/script&gt;",
  );
  expect(
    Object.keys(
      unzipSync(meetingZip(new Uint8Array([1]), meetingText([], []), "")),
    ),
  ).toEqual(["meeting.m4a"]);
});

Deno.test("Within-range gaps stay silent, disjoint cuts skip the interval, overlapping sources require a choice", () => {
  const parts = [{ id: "a", source: "A", start: 0, end: 10000 }, {
    id: "b",
    source: "B",
    start: 12500,
    end: 20500,
  }];
  const plan = planAudio(parts, [{ start: 500, end: 1000 }, {
    start: 8000,
    end: 13000,
  }]);
  expect(plan.duration).toBe(5500);
  expect(plan.conflict).toBe(false);
  expect(plan.gaps).toEqual([{ start: 10000, end: 12500 }]);
  expect(plan.clips).toEqual([{ id: "a", skip: 500, at: 0, length: 500 }, {
    id: "a",
    skip: 8000,
    at: 500,
    length: 2000,
  }, { id: "b", skip: 0, at: 5000, length: 500 }]);
  parts[1].start = 9500;
  expect(planAudio(parts, [{ start: 5000, end: 13000 }]).conflict).toBe(true);
});

Deno.test("AAC contains only chosen tones and silence at the right offsets", async () => {
  async function ffmpeg(args: string[]) {
    const out = await new Deno.Command("ffmpeg", {
      args: ["-v", "error", ...args],
    }).output();
    if (!out.success) throw new Error(new TextDecoder().decode(out.stderr));
    return out.stdout;
  }
  const data = await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=2",
    "-af",
    "volume=0:enable='between(t,1,2)'",
    "-c:a",
    "libopus",
    "-f",
    "ogg",
    "pipe:1",
  ]);
  const plan = planAudio([{ id: "a", source: "A", start: 0, end: 2000 }], [{
    start: 1250,
    end: 1750,
  }, { start: 1800, end: 2500 }]);
  const audio = await encodeMeeting(plan, () => Promise.resolve([data]));
  const dir = await Deno.makeTempDir();
  try {
    const file = dir + "/output.m4a";
    await Deno.writeFile(file, audio);
    const samples = await ffmpeg(["-i", file, "-f", "s16le", "pipe:1"]);
    expect(Math.abs(samples.length / 32000 - 1.2)).toBeLessThan(0.07);
    expect(samples.every((x) => x === 0)).toBe(true);
    const joined = await encodeMeeting(
      planAudio([{ id: "a", source: "A", start: 0, end: 2000 }], [{
        start: 0,
        end: 500,
      }, { start: 1200, end: 1700 }]),
      () => Promise.resolve([data]),
    );
    await Deno.writeFile(file, joined);
    const joinedSamples = await ffmpeg(["-i", file, "-f", "s16le", "pipe:1"]);
    expect(joinedSamples.slice(2000, 12000).some((x) => x > 0)).toBe(true);
    expect(joinedSamples.slice(22000).every((x) => x === 0)).toBe(true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Local numbers stay distinct by run and recording, names require opt-in and clean alignment", () => {
  const segment = {
    start: 0,
    end: 2,
    text: "Hi. Yes!",
    words: [{ start: 0, end: 1, word: "Hi." }, {
      start: 1,
      end: 2,
      word: " Yes!",
    }],
  };
  const docs = ["a", "b"].map((original, i) => ({
    original,
    start: new Date(i * 3000),
    end: new Date(i * 3000 + 2000),
    segments: [segment],
  }));
  const turns = docs.flatMap((doc, i) =>
    [0, 1].map((j) => ({
      source: doc.original,
      runId: "run" + j,
      speaker: "SPEAKER_00",
      start: i * 3000 + j * 1000,
      end: i * 3000 + j * 1000 + 1000,
      confirmedName: "Private <Name>",
    }))
  );
  const ranges = [{ start: 0, end: 2000 }, { start: 3000, end: 5000 }];
  const data = meetingText(docs, ranges, turns);
  expect(data.rows.map((r) => r.label)).toEqual([
    "Speaker 1",
    "Speaker 2",
    "Speaker 3",
    "Speaker 4",
  ]);
  expect(data.transcript).toContain("[00:00:02] Speaker 3 — Hi.");
  expect(data.srt).toContain("00:00:01,000 --> 00:00:02,000\nSpeaker 2 — Yes!");
  expect(JSON.stringify(data)).not.toContain("Private");
  const zip = unzipSync(meetingZip(new Uint8Array([1]), data, ""));
  const html = strFromU8(zip["index.html"]);
  expect(html).toContain("Speaker 4");
  expect(html).not.toContain("Private");
  const named = meetingText(docs, ranges, turns, true);
  expect(named.transcript).toContain("Private <Name>");
  expect(
    strFromU8(
      unzipSync(meetingZip(new Uint8Array([1]), named, ""))["index.html"],
    ),
  ).toContain("Private &lt;Name&gt;");
  const ambiguous = meetingText(docs, ranges, [turns[0], {
    ...turns[0],
    speaker: "Other",
  }], true);
  expect(ambiguous.rows[0].label).toBe("Speaker ?");
  expect(ambiguous.transcript).not.toContain("Private");
});
Deno.test("Edited and untimed text survive without inventing speakers or leaking removed words", () => {
  const doc = {
    original: "a",
    start: new Date(0),
    end: new Date(3000),
    segments: [{
      start: 0,
      end: 3,
      text: "Edited",
      words: [{ start: 1, end: 2, word: "deleted" }],
    }],
  };
  const turns = [{ source: "a", speaker: "x", start: 0, end: 1500 }, {
    source: "a",
    speaker: "y",
    start: 1500,
    end: 3000,
  }];
  expect(meetingText([doc], [{ start: 0, end: 3000 }], turns).transcript).toBe(
    "[00:00:00] Speaker ? — Edited\n",
  );
  expect(meetingText([doc], [{ start: 1000, end: 2000 }], turns).omitted).toBe(
    1,
  );
});

Deno.test("A turn without words keeps its number across the player and export", () => {
  const doc = {
    original_id: "x",
    start: new Date(1000),
    end: new Date(2000),
    segments: [{
      start: 0,
      end: 1,
      text: "Hear me",
      words: [{ start: 0, end: 1, word: "Hear me" }],
    }],
  };
  const turns = [{ source: "x", speaker: "silent", start: 0, end: 900 }, {
    source: "x",
    speaker: "next",
    start: 1000,
    end: 2000,
  }];
  const result = meetingText([doc], [{ start: 0, end: 2000 }], turns);
  expect(result.rows[0].label).toBe("Speaker 2");
  expect(result.speakers.count).toBe(1);
});

Deno.test("Coverage follows B, silence, A, then B, preserving the selected clock", () => {
  const ranges = [{ start: 0, end: 5000 }, { start: 8000, end: 9000 }];
  const plan = planAudio([
    { id: "1", source: "B", start: 0, end: 1000 },
    { id: "2", source: "A", start: 3000, end: 4000 },
    { id: "3", source: "A", start: 4000, end: 5000 },
    { id: "4", source: "B", start: 8000, end: 9000 },
  ], ranges);
  const doc = (original: string, start: number, end: number, text: string) => ({
    original,
    start: new Date(start),
    end: new Date(end),
    text,
  });
  const result = meetingText([
    doc("B", 0, 1000, "one"),
    doc("B", 1500, 2000, "hole"),
    doc("B", 3200, 4200, "wrong"),
    doc("A", 3000, 5000, "two"),
    doc("B", 8000, 9000, "three"),
    doc("A", 2000, 3100, "cut"),
  ], plan.coverage);
  expect(result.transcript).toBe(
    "[00:00:00] one\n[00:00:03] two\n[00:00:05] three\n",
  );
  expect(result.omitted).toBe(1);
});

Deno.test("A one-millisecond overlap cannot export a confirmed name", () => {
  const result = meetingText(
    [{
      original: "A",
      start: new Date(0),
      end: new Date(1000),
      segments: [{
        start: 0,
        end: 1,
        text: "Hello",
        words: [{ start: 0, end: 1, word: "Hello" }],
      }],
    }],
    [{ start: 0, end: 1000 }],
    [{
      source: "A",
      speaker: "S",
      start: 999,
      end: 1500,
      confirmedName: "Private",
    }],
    true,
  );
  expect(result.transcript).toBe("[00:00:00] Speaker ? — Hello\n");
  expect(result.srt).not.toContain("Private");
});

Deno.test("Decoded speech and words retain fractional millisecond tails without extending a cut", async () => {
  const samples = 84586;
  const out = await new Deno.Command("ffmpeg", {
    args: [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=sample_rate=16000:duration=6",
      "-af",
      "atrim=end_sample=84586",
      "-c:a",
      "libopus",
      "-ar",
      "16000",
      "-f",
      "opus",
      "pipe:1",
    ],
  }).output();
  expect(out.success).toBe(true);
  const measured = await measureChunks(
    ["1"],
    () => Promise.resolve([out.stdout]),
    () => false,
  );
  const end = measured.get("1")!.ms;
  expect(end).toBe(5286);
  const storedEnd = new Date(samples / 16000 * 1000);
  expect(+storedEnd).toBe(end);
  for (
    const words of [undefined, [{
      word: "Final",
      start: 5,
      end: samples / 16000,
    }]]
  ) {
    const docs = [{
      original: "A",
      start: new Date(0),
      end: storedEnd,
      segments: [{ text: "Final", start: 5, end: samples / 16000, words }],
    }];
    const audio = [{ id: "1", source: "A", start: 0, end }];
    const full = meetingText(
      docs,
      planAudio(audio, [{ start: 0, end: 6000 }]).coverage,
    );
    expect(full.omitted).toBe(0);
    expect(full.transcript).toBe("[00:00:05] Final\n");
    expect(
      meetingText(docs, planAudio(audio, [{ start: 0, end }]).coverage)
        .transcript,
    )
      .toBe("[00:00:05] Final\n");
    expect(
      meetingText(docs, planAudio(audio, [{ start: 0, end: end - 1 }]).coverage)
        .transcript,
    ).toBe("");
  }
});
Deno.test("An empty decoded tail adds no coverage, while invalid Opus fails", async () => {
  const parts = [{ id: "1", source: "A", start: 0, end: 10000 }, {
    id: "2",
    source: "A",
    start: 10000,
    end: 10000 + decodedMilliseconds(0),
  }];
  const plan = planAudio(parts, [{ start: 0, end: 11000 }]);
  expect(plan.clips.length).toBe(1);
  expect(plan.gaps).toEqual([{ start: 10000, end: 11000 }]);
  await expect(
    measureChunks(
      ["bad"],
      () => Promise.resolve([new Uint8Array([0])]),
      () => false,
    ),
  )
    .rejects.toThrow("Could not decode");
});

Deno.test("Only the declared physical end can absorb an Opus packet overrun", () => {
  const fileEnd = Math.round(12.777 * 1000);
  const parts = [
    { id: "1", source: "a", start: 0, end: 10000 },
    { id: "2", source: "a", start: 10000, end: fileEnd },
  ];
  function render(
    cut: number,
    tail: number,
    timed: boolean,
    known = true,
    extra = false,
    edited = false,
  ) {
    const coverage = planAudio(parts, [{ start: 0, end: cut }]).coverage.map(
      (part) => ({
        ...part,
        atSourceEnd: known && part.end === fileEnd,
      }),
    );
    return meetingText([{
      original: "a",
      start: new Date(0),
      end: new Date(13000),
      segments: [
        {
          start: 12,
          end: tail,
          text: edited ? "Edited" : extra ? "Last Hidden" : "Last",
          words: timed
            ? [
              { word: "Last", start: 12, end: tail },
              ...(extra
                ? [{ word: " Hidden", start: 12.777, end: 12.79 }]
                : []),
            ]
            : undefined,
        },
        { start: 12.777, end: 12.79, text: "Outside" },
      ],
    }], coverage);
  }
  for (const timed of [true, false]) {
    for (const cut of [12777, 14000]) {
      const result = render(cut, 12.787, timed);
      expect(result.transcript).toBe("[00:00:12] Last\n");
      expect(result.omitted).toBe(0);
      expect(result.srt).toContain("00:00:12,000 --> 00:00:12,777");
      expect(render(cut, 12.797, timed).transcript).toBe(result.transcript);
      expect(render(cut, 12.798, timed).transcript).toBe("");
      expect(render(cut, 12.787, timed, false).transcript).toBe("");
    }
    expect(render(12776, 12.787, timed).transcript).toBe("");
  }
  expect(render(12777, 12.787, true, true, true).transcript).toBe(
    "[00:00:12] Last\n",
  );
  expect(render(12777, 12.787, true, true, true, true).omitted).toBe(1);
});
