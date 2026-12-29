import {
  checkFileRoute,
  checkReportedModel,
  remainingFileBudget,
  sendFileAudio,
} from "./file-transport.ts";
import { strict as assert } from "node:assert";
const route = {
  model: "gigaam-v4-rnnt",
  baseUrl: "http://localhost.invalid/",
  apiKey: "test",
};
function wav(seconds: number) {
  const raw = new Uint8Array(44 + 32000 * seconds);
  const view = new DataView(raw.buffer);
  const mark = (at: number, text: string) =>
    raw.set(new TextEncoder().encode(text), at);
  mark(0, "RIFF");
  mark(8, "WAVEfmt ");
  mark(36, "data");
  for (
    const [i, value] of [[4, raw.length - 8], [16, 16], [24, 16000], [
      28,
      32000,
    ], [40, raw.length - 44]]
  ) view.setUint32(i, value, true);
  for (const [i, value] of [[20, 1], [22, 1], [32, 2], [34, 16]]) {
    view.setUint16(i, value, true);
  }
  for (let i = 44; i < raw.length; i += 2) {
    view.setInt16(i, Math.round(8192 * Math.sin(i / 13)), true);
  }
  return raw;
}
function body(bytes: Uint8Array<ArrayBuffer>) {
  const form = new FormData();
  form.set("file", new File([bytes], "a.wav", { type: "audio/wav" }));
  form.set("model", route.model);
  form.set("language", "ru");
  return form;
}
function models(formats?: string[]) {
  return Response.json({ audio_formats: formats, data: [{ id: route.model }] });
}
Deno.test("FLAC round-trips every PCM sample and leaves request metadata intact", async () => {
  const input = wav(91);
  const form = body(input);
  let posts = 0;
  await sendFileAudio(route, form, 10000, (_url, init) => {
    if (init?.method !== "POST") {
      return Promise.resolve(models(["wav", "flac"]));
    }
    posts++;
    assert.equal(init.body, form);
    assert.equal(init.redirect, "error");
    return Promise.resolve(Response.json({ model: route.model }));
  });
  assert.equal(posts, 1);
  assert.equal(form.get("language"), "ru");
  const file = form.get("file") as File;
  assert.equal(file.type, "audio/flac");
  assert.ok(file.size < input.length);
  const decoder = new Deno.Command("ffmpeg", {
    args: ["-v", "error", "-nostdin", "-i", "pipe:0", "-f", "s16le", "pipe:1"],
    stdin: "piped",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const [, out] = await Promise.all([
    file.stream().pipeTo(decoder.stdin),
    decoder.output(),
  ]);
  assert.ok(out.success);
  assert.deepEqual(out.stdout, input.subarray(44));
});
Deno.test("short, unsupported, and legacy-server WAVs stay byte-identical", async () => {
  const wrong = wav(91);
  wrong[22] = 2;
  for (
    const [source, formats] of [[wav(10), ["flac"]], [wrong, ["flac"]], [
      wav(91),
      undefined,
    ]] as const
  ) {
    const form = body(source);
    await sendFileAudio(
      route,
      form,
      10000,
      (_url, init) =>
        Promise.resolve(
          init?.method === "POST"
            ? Response.json({})
            : models(formats ? [...formats] : undefined),
        ),
    );
    assert.deepEqual(
      new Uint8Array(await (form.get("file") as File).arrayBuffer()),
      source,
    );
  }
});
Deno.test("unavailable, expired or wrong model preflight sends no audio", async () => {
  for (
    const [index, response] of [
      new Response(null, { status: 503 }),
      Response.json({ data: [{ id: "other" }] }),
      models(),
    ].entries()
  ) {
    let posts = 0;
    await assert.rejects(
      sendFileAudio(
        route,
        body(wav(1)),
        index === 2 ? 0 : 1000,
        (_url, init) => {
          if (init?.method === "POST") posts++;
          return Promise.resolve(response);
        },
      ),
    );
    assert.equal(posts, 0);
  }
});
Deno.test("an ambiguous failure never triggers a second upload", async () => {
  let posts = 0;
  await assert.rejects(
    sendFileAudio(route, body(wav(1)), 2000, (_url, init) => {
      if (init?.method === "POST") {
        posts++;
        throw new Error("connection reset");
      }
      return Promise.resolve(models());
    }),
    /connection reset/,
  );
  assert.equal(posts, 1);
});
Deno.test("stalls before and after upload respect the same deadline", async () => {
  for (const stalled of ["GET", "POST", "body"]) {
    let posts = 0;
    await assert.rejects(
      sendFileAudio(route, body(wav(1)), 80, (_url, init) => {
        const signal = init!.signal!;
        if (init?.method === "POST") posts++;
        if (stalled === (init?.method ?? "GET")) {
          return new Promise<Response>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          });
        }
        if (init?.method === "POST") {
          return Promise.resolve(
            new Response(
              new ReadableStream({
                start(c) {
                  signal.addEventListener(
                    "abort",
                    () => c.error(signal.reason),
                    { once: true },
                  );
                },
              }),
            ),
          );
        }
        return Promise.resolve(models());
      }),
      { name: "TimeoutError" },
    );
    assert.equal(posts, stalled === "GET" ? 0 : 1);
  }
});
Deno.test("the final request cannot consume the batch cleanup reserve", () => {
  const deadline = 630000;
  assert.equal(remainingFileBudget(deadline, route.model, 0), 300000);
  assert.equal(remainingFileBudget(deadline, route.model, 550000), 80000);
  // 40 seconds lost between worker and backend must reduce the budget.
  assert.equal(remainingFileBudget(deadline, route.model, 590000), 40000);
  assert.equal(remainingFileBudget(deadline, route.model, 640000), 0);
  assert.equal(
    remainingFileBudget(undefined, "moondream/parakeet-ultra"),
    540000,
  );
  assert.equal(
    remainingFileBudget(deadline, "nvidia/parakeet-tdt-0.6b-v3", 180000),
    450000,
  );
});

Deno.test("file ASR accepts the same model list formats as settings", async () => {
  const model = "nvidia/parakeet-tdt-0.6b-v3";
  for (
    const list of [
      { data: [model] },
      { models: ["models/" + model] },
      { models: [{ model }] },
      { data: [{ name: model }] },
    ]
  ) {
    const form = new FormData();
    form.set("model", model);
    form.set("file", new File(["clip"], "a.wav"));
    let posts = 0;
    await sendFileAudio({ ...route, model }, form, 5000, (_, init) => {
      if (init?.method === "POST") posts++;
      return Promise.resolve(
        Response.json(init?.method === "POST" ? {} : list),
      );
    });
    assert.equal(posts, 1);
  }
});

Deno.test("file ASR accepts omitted model metadata but rejects conflicting IDs", () => {
  const id = route.model;
  checkReportedModel(id, undefined, null);
  checkReportedModel(id, undefined, id);
  checkReportedModel(id, "models/" + id, id);
  assert.throws(() => checkReportedModel(id, "other", id));
  assert.throws(() => checkReportedModel(id, id, "other"));
});

Deno.test("profile edits cannot silently move a pinned job between transports", () => {
  const photon = "moondream/parakeet-ultra";
  assert.throws(() => checkFileRoute("whisper", photon));
  assert.throws(() => checkFileRoute(photon, "whisper"));
  assert.throws(() => checkFileRoute(route.model, photon));
  checkFileRoute(photon, photon);
  checkFileRoute(route.model);
  checkFileRoute("whisper", "whisper-1");
});
