// A manual voice label confirms the speaker interval, not the words in an ASR segment.
export type VoiceSearch = {
  query?: string;
  from?: number;
  until?: number;
  confirmed?: boolean;
  timedOnly?: boolean;
};

export function phrasePattern(query: string) {
  return new RegExp(query.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
}

type Clip = {
  id: string;
  start: Date | string;
  confirmed: boolean;
  text?: string;
  context?: boolean;
};
type Conversation = { name: string; turnIds: string[] };

export function searchVoicePage<C extends Clip, T extends Conversation>(
  activity: { clips: C[]; conversations: T[] },
  filter: VoiceSearch,
) {
  const pattern = phrasePattern(filter.query ?? "");
  const matchingTitles = new Set(
    activity.conversations.filter((c) =>
      !filter.timedOnly && pattern.test(c.name ?? "")
    ),
  );
  const named = new Set([...matchingTitles].flatMap((c) => c.turnIds));
  const speech = new Set<string>();
  const clips = activity.clips.filter((c) => {
    const time = +new Date(c.start);
    if (
      filter.from != null && time < filter.from ||
      filter.until != null && time >= filter.until ||
      filter.confirmed && !c.confirmed ||
      filter.timedOnly && (!c.text || c.context)
    ) return false;
    if (pattern.test(c.text ?? "")) speech.add(c.id);
    return named.has(c.id) || speech.has(c.id);
  });
  const rank = new Map(clips.map((c, i) => [c.id, i]));
  const conversations = activity.conversations.flatMap((c) => {
    const turnIds = c.turnIds.filter((id) =>
      rank.has(id) &&
      (matchingTitles.has(c) || speech.has(id))
    ).sort((a, b) => rank.get(a)! - rank.get(b)!);
    return turnIds.length ? [{ ...c, turnIds }] : [];
  }).sort((a, b) => rank.get(a.turnIds[0])! - rank.get(b.turnIds[0])!);
  return { clips, conversations };
}
