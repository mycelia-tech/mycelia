// File ASR is shared by several clients. Only opt into FLAC when the selected
// endpoint explicitly advertises it. Never retry an ambiguous POST here.
// Short direct uploads often finish sooner without an FFmpeg process.
const MIN_BYTES = 16000 * 2 * 90;

function frameCount(wav: Uint8Array): number {
  if (wav.length < MIN_BYTES || wav.length > 16000 * 7200 + 1048576) return 0;
  const v = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  if (
    v.getUint32(0) !== 0x52494646 || v.getUint32(8) !== 0x57415645 ||
    v.getUint32(4, true) !== wav.length - 8
  ) return 0;
  let mono16 = false;
  for (let at = 12; at + 8 <= wav.length;) {
    const size = v.getUint32(at + 4, true);
    const start = at + 8;
    if (start + size > wav.length) return 0;
    const id = v.getUint32(at);
    if (id === 0x666d7420) { // fmt
      mono16 = size >= 16 && v.getUint16(start, true) === 1 &&
        v.getUint16(start + 2, true) === 1 &&
        v.getUint32(start + 4, true) === 16000 &&
        v.getUint16(start + 12, true) === 2 &&
        v.getUint16(start + 14, true) === 16;
    } else if (id === 0x64617461) { // data
      return mono16 && size % 2 === 0 && size <= 16000 * 7200 ? size / 2 : 0;
    }
    at = start + size + size % 2;
  }
  return 0;
}

async function lossless(file: File, signal: AbortSignal): Promise<File> {
  if (file.size < MIN_BYTES || file.size > 16000 * 7200 + 1048576) return file;
  const frames = frameCount(new Uint8Array(await file.arrayBuffer()));
  if (!frames) return file;
  let path: string | undefined;
  try {
    // A seekable private file lets FFmpeg finalize STREAMINFO length and checksum.
    path = await Deno.makeTempFile({ suffix: ".flac" });
    const child = new Deno.Command("ffmpeg", {
      args: [
        "-nostdin",
        "-v",
        "error",
        "-threads",
        "1",
        "-f",
        "wav",
        "-i",
        "pipe:0",
        "-map",
        "0:a:0",
        "-map_metadata",
        "-1",
        "-c:a",
        "flac",
        "-compression_level",
        "3",
        "-sample_fmt",
        "s16",
        "-threads",
        "1",
        "-y",
        path,
      ],
      stdin: "piped",
      stdout: "null",
      stderr: "null",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    }).spawn();
    const [input, status] = await Promise.allSettled([
      file.stream().pipeTo(child.stdin),
      child.status,
    ]);
    if (
      input.status === "rejected" || status.status === "rejected" ||
      !status.value.success
    ) return file;
    const bytes = await Deno.readFile(path);
    if (bytes.length > file.size * 0.9 || bytes.length < 42) return file;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const info = view.getBigUint64(18);
    if (
      view.getUint32(0) !== 0x664c6143 || info >> 44n !== 16000n ||
      ((info >> 36n) & 255n) !== 15n ||
      (info & 0xfffffffffn) !== BigInt(frames) ||
      !bytes.subarray(26, 42).some(Boolean)
    ) return file;
    return new File([bytes], "audio.flac", { type: "audio/flac" });
  } catch {
    signal.throwIfAborted();
    return file;
  } finally {
    if (path) await Deno.remove(path);
  }
}

export function listedModels(
  parsed: { data?: unknown; models?: unknown },
): string[] {
  const entries: unknown[] = Array.isArray(parsed?.data)
    ? parsed.data
    : Array.isArray(parsed?.models)
    ? parsed.models
    : [];
  const modelIds = entries.map((entry: unknown): string => {
    if (typeof entry === "string") return entry;
    if (!entry || typeof entry !== "object") return "";
    const candidate = entry as Record<string, unknown>;
    return [candidate.id, candidate.model, candidate.name].find(
      (value): value is string => typeof value === "string",
    ) || "";
  }).map((model: string) => model.trim().replace(/^models\//, ""))
    .filter(Boolean);
  return [...new Set(modelIds)].sort();
}

// The authenticated model list pins the route. A successful OpenAI response
// can omit the model entirely, but an explicit contradiction is an error.
export function checkReportedModel(
  expected: string,
  model: unknown,
  header: string | null,
) {
  for (const value of [model, header]) {
    if (value == null || value === "") continue;
    if (
      typeof value !== "string" ||
      value.trim().replace(/^models\//, "") !== expected
    ) throw new Error("Unexpected file ASR model");
  }
}

type FileRoute = { baseUrl: string; apiKey: string; model: string };

export async function sendFileAudio(
  provider: FileRoute,
  body: FormData,
  timeoutMs = fileRequestLimit(provider.model),
  request: typeof fetch = fetch,
) {
  const base = provider.baseUrl.replace(/\/$/, "") + "/v1";
  const headers = { Authorization: "Bearer " + provider.apiKey };
  if (timeoutMs <= 0) throw new Error("No time left for file ASR");
  const signal = AbortSignal.timeout(timeoutMs);
  const check = await request(base + "/models", {
    headers,
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
  });
  if (!check.ok) {
    await check.body?.cancel();
    throw new Error("File ASR preflight failed: HTTP " + check.status);
  }
  const info = await check.json();
  if (
    !listedModels(info).includes(provider.model) ||
    body.get("model") !== provider.model
  ) throw new Error("File ASR route mismatch");
  const file = body.get("file");
  if (
    file instanceof File && Array.isArray(info.audio_formats) &&
    info.audio_formats.includes("flac")
  ) {
    body.set("file", await lossless(file, signal));
  }
  signal.throwIfAborted();
  const response = await request(base + "/audio/transcriptions", {
    method: "POST",
    headers,
    body,
    signal,
    redirect: "error",
  });
  // Reading the body is part of the same deadline, even after HTTP 200.
  return { response, text: await response.text() };
}

// The shared Photon service permits 180 seconds of admission wait and
// 240 seconds of inference. Leave room for a typical upload as well.
export function fileRequestLimit(model: string) {
  return model === "moondream/parakeet-ultra" ||
      model === "nvidia/parakeet-tdt-0.6b-v3"
    ? 540_000
    : 300_000;
}

export function remainingFileBudget(
  deadline: number | undefined,
  model: string,
  now = Date.now(),
): number {
  const limit = fileRequestLimit(model);
  return deadline === undefined
    ? limit
    : Math.max(0, Math.min(limit, deadline - now));
}

export function supportsFileTransport(model: string | undefined) {
  return model === "gigaam-v4-rnnt" || model === "moondream/parakeet-ultra" ||
    model === "nvidia/parakeet-tdt-0.6b-v3";
}

// An already queued job can outlive an edit to its pinned profile. Check
// both directions before choosing either HTTP transport.
export function checkFileRoute(configured: string, requested?: string) {
  if (
    requested && requested !== configured &&
    (supportsFileTransport(configured) || supportsFileTransport(requested))
  ) throw new Error("File ASR route mismatch");
}
