// Inputs are absolute milliseconds from one recording, one ASR segment at a time.
export type Interval = { start: number; end: number };
export const turnMarginMs = 250;

export function alignWords<T extends Interval>(
  words: Interval[],
  turns: T[],
  allowEstimates = true,
) {
  const direct = words.map(({ start, end }) => {
    const hits = turns.flatMap((turn) => {
      const ms = Math.min(turn.end, end) - Math.max(turn.start, start);
      return ms > 0 ? [{ turn, ms }] : [];
    }).sort((a, b) => b.ms - a.ms);
    // A sliver of coverage is not an identity match. Do not reuse it
    // as an anchor or recover it through the neighbour estimate below.
    const ambiguous = (hits.length > 1 && hits[0].ms === hits[1].ms) ||
      (hits.length > 0 && hits[0].ms * 2 < end - start);
    return {
      turn: ambiguous ? undefined : hits[0]?.turn,
      overlap: hits.length > 1,
      ambiguous,
      inferred: false,
    };
  });

  if (!allowEstimates) return direct;
  // Extend only from a directly covered adjacent word. Never chain estimates
  // across silence, a competing voice, or the boundary of an ASR segment.
  return direct.map((match, i) => {
    if (match.turn || match.overlap || match.ambiguous) return match;
    const { start, end } = words[i];
    if (!(end > start && end - start <= 350)) return match;
    const nearby = turns.filter((t) =>
      t.start < t.end && t.end >= start - turnMarginMs &&
      t.start <= end + turnMarginMs
    );
    if (nearby.length !== 1) return match;
    const turn = nearby[0];
    const trailing = turn.end <= start;
    const gap = trailing ? start - turn.end : turn.start - end;
    const j = trailing ? i - 1 : i + 1;
    const anchor = direct[j];
    if (gap > 120 || anchor?.turn !== turn || anchor.overlap) return match;
    const adjacent = words[j];
    const pause = trailing ? start - adjacent.end : adjacent.start - end;
    const covered = Math.min(turn.end, adjacent.end) -
      Math.max(turn.start, adjacent.start);
    if (
      pause < 0 || pause > 150 || covered < (adjacent.end - adjacent.start) / 2
    ) return match;
    return { ...match, turn, inferred: true };
  });
}

// Local cluster labels are only comparable within a recording and a run.
// Assign short aliases by first appearance without revealing source IDs.
export function speakerNumbers<T>(
  turns: T[],
  key: (turn: T) => { source: string | null; runId?: string; speaker?: string },
) {
  const ids = new Map<string, number>();
  const numbers = new Map<T, number>();
  for (const turn of turns) {
    const { source, runId, speaker } = key(turn);
    if (!source || !speaker?.trim()) continue;
    const cluster = JSON.stringify([source, runId ?? "", speaker]);
    if (!ids.has(cluster)) ids.set(cluster, ids.size + 1);
    numbers.set(turn, ids.get(cluster)!);
  }
  return numbers;
}

// Use the original text (including punctuation and spaces). Stale word text
// after an edit must never resurrect deleted words in a split transcript.
export function wordPieces(text: string, words: string[]) {
  if (words.join("").replace(/\s/g, "") !== text.replace(/\s/g, "")) return;
  const pieces: string[] = [];
  let cursor = 0;
  for (const word of words) {
    const piece = word.trim();
    const at = text.indexOf(piece, cursor);
    if (at < 0) return;
    const end = at + piece.length;
    pieces.push(text.slice(cursor, end));
    cursor = end;
  }
  return pieces;
}

// The speaker resource limits a single list to 5000 rows. Split saturated
// windows, deduplicating intervals that straddle a boundary.
export async function listSpeakerTurns<T extends { _id: unknown }>(
  start: number,
  end: number,
  list: (start: Date, end: Date, limit: number) => Promise<T[]>,
): Promise<T[]> {
  const turns = new Map<string, T>();
  async function read(from: number, to: number): Promise<void> {
    const batch = await list(new Date(from), new Date(to), 5000);
    if (batch.length < 5000) {
      for (const turn of batch) turns.set(String(turn._id), turn);
      return;
    }
    if (to - from < 2) throw new Error("Too many simultaneous speaker turns");
    const mid = from + Math.floor((to - from) / 2);
    await read(from, mid);
    await read(mid, to);
  }
  await read(start, end);
  return [...turns.values()];
}
