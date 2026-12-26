import type { planAudio } from "./meeting.ts";

type Plan = ReturnType<typeof planAudio>;
const BYTES_PER_MS = 32; // 16 kHz signed 16-bit mono
const CHUNK_MS = 10_000;

async function ffmpeg(args: string[]) {
  const result = await new Deno.Command("ffmpeg", {
    args: [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-xerror",
      "-y",
      ...args,
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) {
    throw new Error("Could not decode or encode meeting audio");
  }
  return result.stdout;
}

// Opus packets can contain absolute PTS. Reset each stream independently.
// Fixed length slots let us cut at exact sample positions and keep the file
// clock in sync even when a chunk has encoder delay or is missing entirely.
async function decodeBatch(dir: string, data: Uint8Array[]) {
  const paths = data.map((_, i) => `${dir}/${i}.opus`);
  for (const [i, path] of paths.entries()) await Deno.writeFile(path, data[i]);
  const filters = paths.map((_, i) =>
    `[${i}:a]asetpts=PTS-STARTPTS,aresample=16000,aformat=channel_layouts=mono,apad=whole_len=160000,atrim=end_sample=160000[a${i}]`
  );
  filters.push(
    paths.map((_, i) => `[a${i}]`).join("") +
      `concat=n=${paths.length}:v=0:a=1[out]`,
  );
  const pcm = await ffmpeg([
    ...paths.flatMap((path) => ["-threads", "1", "-i", path]),
    "-filter_complex_threads",
    "1",
    "-filter_complex",
    filters.join(";"),
    "-map",
    "[out]",
    "-f",
    "s16le",
    "pipe:1",
  ]);
  if (pcm.length !== data.length * CHUNK_MS * BYTES_PER_MS) {
    throw new Error("Unexpected audio length");
  }
  return pcm;
}

export async function encodeMeeting(
  plan: Plan,
  load: (ids: string[]) => Promise<Uint8Array[]>,
  cancelled = () => false,
  compact = false,
) {
  const dir = await Deno.makeTempDir({ prefix: "mycelia-meeting-" });
  try {
    const raw = dir + "/meeting.pcm";
    const out = dir + "/meeting.m4a";
    const file = await Deno.open(raw, { createNew: true, write: true });
    try {
      await file.truncate(plan.duration * BYTES_PER_MS);
      for (let cursor = 0; cursor < plan.clips.length; cursor += 48) {
        if (cancelled()) throw new Error("Export cancelled");
        const clips = plan.clips.slice(cursor, cursor + 48);
        const ids = [...new Set(clips.map((c) => c.id))];
        const pcm = await decodeBatch(dir, await load(ids));
        for (const clip of clips) {
          const start = (ids.indexOf(clip.id) * CHUNK_MS + clip.skip) *
            BYTES_PER_MS;
          let bytes = pcm.subarray(start, start + clip.length * BYTES_PER_MS);
          await file.seek(clip.at * BYTES_PER_MS, Deno.SeekMode.Start);
          while (bytes.length) bytes = bytes.subarray(await file.write(bytes));
        }
      }
    } finally {
      file.close();
    }
    await ffmpeg([
      "-f",
      "s16le",
      "-ar",
      "16000",
      "-ac",
      "1",
      "-i",
      raw,
      "-map_metadata",
      "-1",
      "-c:a",
      "aac",
      "-b:a",
      compact ? "24k" : "48k",
      "-movflags",
      "+faststart",
      out,
    ]);
    return await Deno.readFile(out);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}
