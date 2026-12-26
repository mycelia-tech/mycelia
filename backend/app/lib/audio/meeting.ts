import { strToU8, zipSync } from "fflate";
import { meetingReader } from "./meeting-reader.ts";
import type { MeetingRange } from "@myceliasdk/meeting.ts";

import {
  alignWords,
  speakerNumbers,
  turnMarginMs,
  wordPieces,
} from "@myceliasdk/word-alignment.ts";
type Word = { start: number; end: number; word?: string; text?: string };
type Segment = { start: number; end: number; text: string; words?: Word[] };
export type Transcript = {
  original?: unknown;
  original_id?: unknown;
  start: Date;
  end: Date;
  text?: string;
  segments?: Segment[];
};
export type MeetingTurn = MeetingRange & {
  source: string;
  speaker?: string;
  runId?: string;
  confirmedName?: string;
};
type Cue = MeetingRange & {
  text: string;
  turn?: MeetingTurn;
  uncertain?: boolean;
};

function clock(ms: number, subtitles = false) {
  const time = new Date(ms).toISOString();
  return subtitles ? time.slice(11, 23).replace(".", ",") : time.slice(11, 19);
}

function splitCue(
  cue: Cue,
  words: (MeetingRange & { word: string })[],
  turns: MeetingTurn[],
) {
  const pieces = wordPieces(cue.text, words.map((w) => w.word));
  // Never infer a change within an edited sentence or without word timing.
  if (
    !pieces || !words.length || words.some((w, i) =>
      !w.word.trim() ||
      !(w.start < w.end && w.start >= cue.start && w.end <= cue.end) ||
      i > 0 && w.start < words[i - 1].end
    )
  ) {
    const hits = turns.filter((t) => t.start < cue.end && t.end > cue.start);
    const distinct = new Set(
      hits.map((t) => JSON.stringify([t.runId, t.speaker, t.confirmedName])),
    );
    return [{
      ...cue,
      turn: distinct.size === 1 ? hits[0] : undefined,
      uncertain: hits.length > 0,
    }];
  }
  const groups: Cue[] = [];
  const matches = alignWords(words, turns);
  for (const [i, match] of matches.entries()) {
    const w = words[i];
    const last = groups.at(-1);
    const uncertain = match.overlap || match.inferred;
    if (last && last.turn === match.turn) {
      last.end = w.end;
      last.text += pieces[i];
      last.uncertain ||= uncertain;
    } else {
      groups.push({
        start: w.start,
        end: w.end,
        text: pieces[i],
        turn: match.turn,
        uncertain,
      });
    }
  }
  return groups;
}

export function meetingText(
  docs: Transcript[],
  ranges:
    (MeetingRange & { source?: string; at?: number; atSourceEnd?: boolean })[],
  turns: MeetingTurn[] = [],
  includeNames = false,
) {
  const cues: Cue[] = [];
  let offset = 0;
  let omitted = 0;
  for (const range of ranges) {
    // Source coverage is already positioned on the joined audio clock.
    // A hole in coverage keeps its duration but contributes no words.
    offset = range.at ?? offset;
    const selected = turns.filter((t) =>
      t.start < range.end && t.end > range.start
    );
    for (const doc of docs) {
      if (
        range.source !== undefined &&
        String(doc.original_id ?? doc.original ?? "") !== range.source
      ) continue;
      const base = +doc.start;
      if (base >= range.end || +doc.end <= range.start) continue;
      // Match Date construction in transcriptionToUtterances: a full
      // conversation must retain its last word without extending a user cut.
      const absolute = (seconds: number) => Math.trunc(base + seconds * 1000);
      const local = selected.filter((t) =>
        t.source === String(doc.original_id ?? doc.original ?? "") && t.source
      );
      const segments: Segment[] = doc.segments?.length ? doc.segments : [{
        start: 0,
        end: (+doc.end - base) / 1000,
        text: doc.text ?? "",
      }];
      for (const segment of segments) {
        let start = absolute(segment.start);
        let end = absolute(segment.end);
        if (!(start < end && start < range.end && end > range.start)) continue;
        let text = segment.text?.trim();
        if (!text) continue;
        let words = (segment.words ?? []).map((w) => ({
          start: absolute(w.start),
          end: absolute(w.end),
          word: w.word ?? w.text ?? "",
        }));
        // Concatenated Opus can outlast the declared source by part of
        // one packet. Never extend a user cut or bridge missing audio.
        if (range.atSourceEnd) {
          if (end > range.end && end <= range.end + 20) end = range.end;
          for (const word of words) {
            if (
              word.start < range.end && word.end > range.end &&
              word.end <= range.end + 20
            ) {
              word.end = range.end;
            }
          }
        }
        if (
          start < range.start || end > range.end ||
          words.some((w) =>
            w.start < range.start || w.start >= range.end || w.end > range.end
          )
        ) {
          // A cut must not reintroduce words removed by manual edits.
          const pieces = wordPieces(text, words.map((w) => w.word));
          const indices = words.flatMap((w, i) =>
            w.start >= range.start && w.end <= range.end && w.start < w.end
              ? [i]
              : []
          );
          if (!pieces || !indices.length) {
            omitted++;
            continue;
          }
          words = indices.map((i) => words[i]);
          start = words[0].start;
          end = words.at(-1)!.end;
          text = indices.map((i) => pieces[i]).join("").trim();
        }
        const nearby = local.filter((t) =>
          t.start < end + turnMarginMs && t.end > start - turnMarginMs
        );
        const cue = { start, end, text };
        for (
          const part of nearby.length ? splitCue(cue, words, nearby) : [cue]
        ) {
          cues.push({
            ...part,
            start: offset + part.start - range.start,
            end: offset + part.end - range.start,
            text: part.text.replace(/\s+/g, " ").trim(),
          });
        }
      }
    }
    offset += range.end - range.start;
  }
  cues.sort((a, b) => a.start - b.start);
  // Number all selected turns in the same order as Transcript, including
  // voices Whisper missed. Only count numbers that appear in the export.
  const numbers = speakerNumbers(turns, (t) => t);
  const count =
    new Set(cues.map((c) => c.turn && numbers.get(c.turn)).filter(Boolean))
      .size;
  const speakers = { count, uncertain: 0, unassigned: 0 };
  const rows = cues.map(({ start, end, text, turn, uncertain }) => {
    const number = turn && numbers.get(turn);
    const name = includeNames && !uncertain && number
      ? turn?.confirmedName?.replace(/\s+/g, " ").trim()
      : undefined;
    if (!number) speakers.unassigned++;
    else if (uncertain) speakers.uncertain++;
    const label = number
      ? `Speaker ${number}${uncertain ? " ?" : name ? " · " + name : ""}`
      : turns.length
      ? "Speaker ?"
      : "";
    return { start, end, text, label, number };
  });
  const line = (row: typeof rows[number]) =>
    (row.label ? row.label + " — " : "") + row.text;
  const transcript = rows.map((c) => `[${clock(c.start)}] ${line(c)}\n`).join(
    "",
  );
  const srt = rows.map((c, i) =>
    `${i + 1}\n${clock(c.start, true)} --> ${clock(c.end, true)}\n${
      line(c)
    }\n\n`
  ).join("");
  return { transcript, srt, omitted, rows, speakers };
}

export function meetingZip(
  audio: Uint8Array,
  text: ReturnType<typeof meetingText>,
  recap: string,
) {
  return zipSync({
    "meeting.m4a": [audio, { level: 0 }],
    ...(text.transcript
      ? {
        "transcript.txt": strToU8(text.transcript),
        "meeting.srt": strToU8(text.srt),
        "index.html": strToU8(meetingReader(text.rows, recap)),
      }
      : {}),
    ...(recap.trim() ? { "recap.txt": strToU8(recap.trim() + "\n") } : {}),
  });
}

// One clip per source chunk, possibly split between multiple selected ranges.
// File positions are relative to the joined recording, never to the wall clock.
export type AudioPart = MeetingRange & { id: string; source: string };
export function planAudio(parts: AudioPart[], ranges: MeetingRange[]) {
  const clips: { id: string; skip: number; at: number; length: number }[] = [];
  const gaps: MeetingRange[] = [];
  const coverage: (MeetingRange & { source: string; at: number })[] = [];
  let conflict = false;
  let offset = 0;
  for (const range of ranges) {
    let cursor = range.start;
    let previousSource: string | undefined;
    for (const part of parts) {
      if (part.end <= range.start || part.start >= range.end) continue;
      const from = Math.max(part.start, range.start);
      const end = Math.min(part.end, range.end);
      if (from >= end) continue;
      if (previousSource && previousSource !== part.source && from < cursor) {
        conflict = true;
      }
      if (from > cursor) gaps.push({ start: cursor, end: from });
      const start = Math.max(from, cursor);
      if (start >= end) continue;
      const last = coverage.at(-1);
      if (last?.source === part.source && last.end === start) {
        last.end = end;
      } else {
        coverage.push({
          start,
          end,
          source: part.source,
          at: offset + start - range.start,
        });
      }
      clips.push({
        id: part.id,
        skip: start - part.start,
        at: offset + start - range.start,
        length: end - start,
      });
      cursor = end;
      previousSource = part.source;
    }
    if (cursor < range.end) gaps.push({ start: cursor, end: range.end });
    offset += range.end - range.start;
  }
  return { clips, coverage, gaps, conflict, duration: offset };
}
