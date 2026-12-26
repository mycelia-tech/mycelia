import { alignWords, wordPieces } from "@myceliasdk/word-alignment.ts";
import { normalizeObjectId } from "./diarization";
import type { ConversationTurn } from "./conversationSpeakers";
export type Word = { start: number; end: number; word?: string; text?: string };
export type Segment = Word & { text: string; words?: Word[] };
export function assignWords(
  source: string,
  start: number,
  segments: Segment[],
  turns: ConversationTurn[],
  completeCoverage = true,
) {
  const intervals = turns.filter((t) =>
    source && normalizeObjectId(t.original_id ?? t.original) === source
  ).map((turn) => ({
    start: +new Date(turn.start),
    end: +new Date(turn.end),
    turn,
  }));
  return segments.flatMap((s) => {
    const words = s.words?.length ? s.words : [s];
    const matches = alignWords(
      words.map((w) => ({
        start: start + Math.round(w.start * 1000),
        end: start + Math.round(w.end * 1000),
      })),
      intervals,
      completeCoverage,
    );
    return words.map((w, i) => ({
      ...matches[i],
      turn: matches[i].turn?.turn,
      start: w.start,
      end: w.end,
      text: w.word ?? w.text ?? "",
    }));
  });
}

// Only split where the provider's actual words reproduce the stored text.
// Leave edited transcripts and legacy segment-only providers intact.
export function speakerLines(
  source: string,
  base: number,
  segment: Segment,
  turns: ConversationTurn[],
  completeCoverage = true,
) {
  const groups: {
    start: number;
    end: number;
    text: string;
    turnId: unknown;
    overlap: boolean;
    inferred: boolean;
  }[] = [];
  if (!segment.words?.length || !turns.length) return groups;
  const words = assignWords(source, base, [segment], turns, completeCoverage);
  const pieces = wordPieces(segment.text, words.map(w => w.text));
  if (!pieces) return [];
  for (const [i, w] of words.entries()) {
    const text = pieces[i];
    if (!text.trim()) continue;
    const last = groups.at(-1);
    if (
      last && last.turnId === (w.turn?._id ?? null) &&
      last.overlap === w.overlap && last.inferred === w.inferred
    ) {
      last.end = w.end;
      last.text += text;
    } else {
      groups.push({
        start: w.start,
        end: w.end,
        text,
        turnId: w.turn?._id ?? null,
        overlap: w.overlap,
        inferred: w.inferred,
      });
    }
  }
  return groups;
}
