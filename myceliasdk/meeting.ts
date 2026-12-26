// Absolute epoch milliseconds, half-open. A discontinuous selection is played
// back to back. A gap *within* a range stays on the playback clock.
export type MeetingRange = { start: number; end: number };
export const maxMeetingMs = 6 * 3600_000;

export function mergeRanges(input: MeetingRange[]): MeetingRange[] {
  const ranges: MeetingRange[] = [];
  for (const { start, end } of [...input].sort((a, b) => a.start - b.start)) {
    if (
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start
    ) {
      throw new Error("Invalid meeting range");
    }
    const last = ranges.at(-1);
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else ranges.push({ start, end });
  }
  return ranges;
}

export function durationMs(ranges: MeetingRange[]) {
  return ranges.reduce((total, r) => total + r.end - r.start, 0);
}

export type MeetingPreview = {
  sources: { id: string; name: string }[];
  gaps: MeetingRange[];
  conflict: boolean;
  transcript: string;
  anonymousTranscript?: string;
  omitted: number;
  speakers?: { count: number; uncertain: number; unassigned: number };
  revision: string;
};
